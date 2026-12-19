import { estimatedCost, inputBudget } from '../../domain/constants/model-configs';
import { ChatMessage, Reference, SearchReport, SourceNote, createChatMessage } from '../../domain/entities/chat-message';
import { ChatSession, createChatSession } from '../../domain/entities/chat-session';
import { IVaultReader, NoteFile } from '../../domain/interfaces/i-vault-reader';
import { IRetrievalService } from '../../domain/interfaces/i-retrieval-service';
import { ISessionRepository } from '../../domain/interfaces/i-session-repository';
import type { IEmbeddingGateway } from '../../domain/interfaces/i-embedding-gateway';
import type { StreamCallback } from '../../domain/interfaces/i-ai-provider';
import { AIService } from './ai-service';
import { RerankService } from './rerank-service';
import { ContextBuilder, NoteContent } from './context-builder';
import { sameEmbeddingModel } from '../../domain/entities/chunk-embedding';
import { ChunkSearchService } from './chunk-search-service';
import { inSearchFolder, searchFolder } from '../../domain/utils/search-path';
import { Candidate, previousTopic, queryHints, selectCandidates } from './note-selection';
import { buildBM25Index, scoreAllBM25 } from '../../domain/utils/bm25';
import { sectionLookup, stripFrontmatter } from './note-chunker';

export interface ChatServiceConfig {
  ai: { provider: string; models: Record<string, string> };
  retrieval: {
    topK: number;
    similarityThreshold: number;
    targetFolder: string;
    chunkSearch?: boolean;
    topKChunks?: number;
    maxChunkTokens?: number;
    hybridSearch?: boolean;
    hybridAlpha?: number;
    rerank?: boolean;
  };
  chat: { maxHistoryTurns: number; maxSessions: number };
}

export class ChatService {
  private currentSession: ChatSession | null = null;
  private rerankService: RerankService;

  constructor(
    private readonly vaultReader: IVaultReader,
    private readonly aiService: AIService,
    private readonly retrievalService: IRetrievalService,
    private readonly sessionRepository: ISessionRepository,
    private settings: ChatServiceConfig,
    private chunkSearchService?: ChunkSearchService,
    private embeddingGateway?: IEmbeddingGateway,
    private onNoteFallback?: () => void
  ) {
    this.rerankService = new RerankService(aiService);
  }

  updateSettings(settings: ChatServiceConfig): void {
    this.settings = settings;
  }

  getCurrentSession(): ChatSession | null {
    return this.currentSession;
  }

  async createSession(): Promise<ChatSession> {
    const session = createChatSession();
    this.currentSession = session;

    // Enforce max sessions
    await this.sessionRepository.deleteOldest(this.settings.chat.maxSessions - 1);
    await this.sessionRepository.save(session);
    return session;
  }

  async loadSession(sessionId: string): Promise<ChatSession | null> {
    const session = await this.sessionRepository.load(sessionId);
    if (session) {
      this.currentSession = session;
    }
    return session;
  }

  async listSessions(): Promise<ChatSession[]> {
    return this.sessionRepository.list();
  }

  sendMessageStreaming(query: string, onToken: StreamCallback): Promise<ChatMessage> {
    return this.sendMessage(query, onToken);
  }

  async sendMessage(query: string, onToken?: StreamCallback): Promise<ChatMessage> {
    const settings = { ...this.settings.retrieval };
    const folder = searchFolder(settings.targetFolder);
    if (this.vaultReader.hasFolder?.(folder) === false) {
      throw new Error('Target folder not found. Choose an existing subfolder in Vault Chat settings.');
    }
    const session = this.currentSession ?? await this.createSession();
    const turns = this.settings.chat.maxHistoryTurns;
    const previous = previousTopic(query, session.messages, turns, folder);
    const topic = previous?.message;
    const searchText = topic ? topic.content.slice(0, 500) + '\n' + query : query;
    const hints = queryHints(topic && !previous?.compare ? topic.content : query);
    const comparison = previous?.compare ? queryHints(previous.message.content) : undefined;
    const terms = [...hints.terms, ...(comparison?.terms ?? [])];
    const report: SearchReport = {
      folder, method: 'local', hybrid: !!settings.hybridSearch, followUp: !!topic,
      issues: [], references: [],
    };
    const allowed = (path: string) => settings.targetFolder === this.settings.retrieval.targetFolder &&
      inSearchFolder(path, folder) &&
      (this.retrievalService.isPathAllowed?.(path) ?? true);
    const ensureScope = () => {
      if (settings.targetFolder !== this.settings.retrieval.targetFolder ||
          report.references.some(ref => !allowed(ref.path))) {
        throw new Error('Search scope changed. Please ask again.');
      }
    };

    const user = createChatMessage('user', query);

    const vectors = await this.vectorCandidates(searchText, terms, settings, allowed, report);
    if (report.method !== 'local') report.vectorCandidates = vectors.length;
    const limit = report.method === 'chunks' ? settings.topKChunks ?? 15 : settings.topK;
    let candidates = vectors;
    if (report.hybrid) {
      try {
        candidates = await selectCandidates(
          this.vaultReader, allowed, hints, vectors, limit, settings.hybridAlpha ?? 0.7, comparison
        );
      } catch {
        report.issues.push('Metadata search failed');
      }
    }

    const notes = await this.readCandidates(candidates, vectors, allowed, report, terms);
    // Score only the selected, freshly read excerpts. Never read the vault for BM25.
    if (report.hybrid && report.method === 'notes' && terms.length && notes.length > 1) {
      const alpha = settings.hybridAlpha ?? 0.7;
      const index = buildBM25Index(notes.map(n => n.content.slice(0, 12000)));
      const scores = scoreAllBM25(terms.join(' '), index);
      const ranked = notes.map((note, i) => ({
        note, score: alpha * note.similarity + (1 - alpha) * scores[i],
      }));
      ranked.sort((a, b) => b.score - a.score);
      notes.splice(0, notes.length, ...ranked.map(r => r.note));
    }
    ensureScope();
    // Rerank only on the existing opt-in chunk path. Keep direct matches first.
    if (settings.rerank && report.method === 'chunks' && vectors.length > 1 &&
        notes.filter(n => n.sectionFallback !== 'ambiguous').length > 1) {
      report.reranked = true;
      const order = await this.rerankService.rerank(searchText, notes.map((note, index) => ({
        index, title: note.title, sectionHeading: note.sectionHeading ?? '', content: note.content,
      })), () => {
        report.reranked = false;
        report.issues.push('Reranking failed');
      });
      notes.splice(0, notes.length, ...order.map(i => notes[i]));
    }
    const subjects = new Map(candidates.filter(c => c.subject).map((c, index) => [c.notePath, index]));
    const priority = (note: NoteContent) => subjects.get(note.path) ?? subjects.size;
    if (subjects.size) notes.sort((a, b) => priority(a) - priority(b));

    const provider = this.settings.ai.provider;
    const model = this.settings.ai.models[provider];
    const builder = new ContextBuilder(inputBudget(provider, model), settings.maxChunkTokens);
    const { messages } = builder.build(query, notes, topic ? [topic] : [], turns, report);
    ensureScope();
    const response = onToken
      ? await this.aiService.streamText(messages, onToken)
      : await this.aiService.generateText(messages);

    if (!response.success) throw new Error(response.error || 'Answer generation failed');
    const sources: SourceNote[] = notes
      .filter(note => note.reference?.status === 'included' || note.reference?.status === 'partial')
      .map(note => ({
        notePath: note.path, title: note.title, similarity: note.similarity,
        ...(note.sectionHeading ? { sectionHeading: note.sectionHeading } : {}),
      }));
    const answer = createChatMessage('assistant', response.text, sources);
    answer.search = report;
    answer.estimatedCostUSD = estimatedCost(provider, model, response.usage.inputTokens, response.usage.outputTokens);
    // A failed turn must never become the next question's topic, even if saving fails.
    const updated = { ...session, messages: [...session.messages, user, answer] };
    if (!session.messages.length) updated.title = query.slice(0, 50) + (query.length > 50 ? '...' : '');
    await this.sessionRepository.save(updated);
    Object.assign(session, updated);
    return answer;
  }

  private async vectorCandidates(
    query: string, terms: string[], settings: ChatServiceConfig['retrieval'],
    allowed: (path: string) => boolean, report: SearchReport
  ): Promise<Candidate[]> {
    const gateway = this.embeddingGateway;
    if (settings.chunkSearch && this.chunkSearchService && gateway?.isAvailable()) {
      let sent = false;
      try {
        const info = gateway.getProviderInfo();
        const model = info && { ...info };
        const reason = model
          ? await this.chunkSearchService.fallbackReason(model, allowed)
          : 'embedding model unavailable';
        if (model && !reason) {
          if (!sameEmbeddingModel(gateway.getProviderInfo(), model)) throw new Error('Model changed');
          sent = true;
          const vector = await gateway.embedText(query);
          if (!sameEmbeddingModel(gateway.getProviderInfo(), model)) throw new Error('Model changed');
          const chunks = await this.chunkSearchService.search(vector, {
            model, allowed, targetFolder: report.folder, limit: settings.topKChunks ?? 15,
            threshold: settings.similarityThreshold, hybridSearch: report.hybrid,
            hybridAlpha: settings.hybridAlpha, queryText: terms.join(' ') || query,
          });
          report.method = 'chunks';
          return chunks.filter(c => allowed(c.notePath)).map(c => ({
            via: 'chunk', chunk: c, notePath: c.notePath, title: c.noteTitle,
            sectionHeading: c.sectionHeading, similarity: c.similarity,
          }));
        }
        report.issues.push('No compatible chunks (' + reason + ')');
        this.onNoteFallback?.();
        this.onNoteFallback = undefined;
      } catch {
        report.issues.push('Chunk search failed');
        if (sent) return [];
      }
    }
    try {
      const results = await this.retrievalService.search(query, {
        limit: settings.topK, threshold: settings.similarityThreshold, targetFolder: report.folder,
      });
      report.method = 'notes';
      return results.filter(r => allowed(r.notePath)).map(r => ({ ...r, via: 'note' }));
    } catch {
      report.issues.push('Note search failed');
      return [];
    }
  }

  private async readCandidates(
    candidates: Candidate[], vectors: Candidate[], allowed: (path: string) => boolean, report: SearchReport, terms: string[]
  ): Promise<NoteContent[]> {
    const contents: NoteContent[] = [];
    const seen = new Set<string>();
    const read = async (candidate: Candidate) => {
      const { notePath: path, title, similarity, via } = candidate;
      if (seen.has(path) || !allowed(path)) return;
      seen.add(path);
      const body = await this.vaultReader.readNote(path).catch(() => null);
      if (!allowed(path)) return;
      if (!body?.trim()) {
        const sectionHeading = candidate.chunk?.headingLevel === 1 ? undefined : candidate.sectionHeading;
        report.references.push({ path, sectionHeading, via, status: 'unreadable' });
        return;
      }
      const add = (
        content: string, score: number, source: Pick<Reference, 'via' | 'sectionHeading' | 'occurrence'>,
        sectionFallback?: NoteContent['sectionFallback']
      ) => {
        const reference: Reference = { path, ...source, status: content ? 'omitted' : 'unreadable' };
        report.references.push(reference);
        if (content) contents.push({
          path, title, similarity: score, sectionHeading: source.sectionHeading, content, reference, sectionFallback,
        });
      };
      if (via === 'chunk') {
        // Fill only this path's selected slots with distinct live passages.
        const slots = candidates.filter(c => c.notePath === path).length;
        const lookup = sectionLookup(body);
        const passages = new Set<string>();
        let ambiguous = false;
        for (const hit of vectors) {
          const heading = hit.sectionHeading;
          if (hit.notePath !== path || !heading) continue;
          const section = lookup(heading, hit.chunk);
          if (section === 'ambiguous') {
            ambiguous = true;
            report.references.push({ path, sectionHeading: heading, via, status: 'omitted' });
            const issue = 'Ambiguous section omitted';
            if (!report.issues.includes(issue)) report.issues.push(issue);
            continue;
          }
          if (section?.wholeNote) return add(section.text, hit.similarity, { via });
          if (!section?.text) continue;
          const key = heading + '\0' + (section.occurrence ?? 0);
          if (passages.has(key)) continue;
          passages.add(key);
          add(section.text, hit.similarity, { via, sectionHeading: heading, occurrence: section.occurrence });
          if (passages.size === slots) break;
        }
        if (passages.size) return;
        if (ambiguous) {
          // A named subject supports a note excerpt, never an inferred section citation.
          const name = candidate.nameMatch;
          if (name) add(stripFrontmatter(body).trim(), name.similarity, { via: name.via }, 'ambiguous');
          return;
        }
        if (!report.issues.includes('Using current note for missing section')) {
          report.issues.push('Using current note for missing section');
        }
        return add(body, similarity, { via }, 'missing');
      }
      add(body, similarity, { via });
    };
    for (const candidate of candidates) await read(candidate);

    // One hop from the best readable match. Never fetch bodies to discover links.
    const root = contents.find(n => n.sectionFallback !== 'ambiguous');
    if (report.hybrid && root && this.vaultReader.linkedNotes) {
      try {
        const links: { link: NoteFile; matches: number }[] = [];
        for await (const link of this.vaultReader.linkedNotes(root.path, allowed)) {
          if (!allowed(link.path) || seen.has(link.path)) continue;
          const name = link.basename.normalize('NFC').toLowerCase();
          const matches = terms.filter(term => name.includes(term)).length;
          if (links.length === 2 && matches <= links[1].matches) continue;
          links.push({ link, matches });
          links.sort((a, b) => b.matches - a.matches);
          if (links.length > 2) links.pop();
        }
        for (const { link } of links) {
          await read({ notePath: link.path, title: link.basename, via: 'link', similarity: 0 });
        }
      } catch {
        report.issues.push('Link lookup failed');
      }
    }
    return contents;
  }
}
