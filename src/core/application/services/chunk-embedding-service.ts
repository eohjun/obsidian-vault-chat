import type {
  ChunkEmbedding,
  ChunkIndex,
} from '../../domain/entities/chunk-embedding';
import {
  assertCompatible,
  sameEmbeddingModel,
  createChunkId,
  createEmptyChunkIndex,
} from '../../domain/entities/chunk-embedding';
import type { IChunkRepository } from '../../domain/interfaces/i-chunk-repository';
import type { EmbeddingProviderInfo, IEmbeddingGateway } from '../../domain/interfaces/i-embedding-gateway';
import type { IVaultReader } from '../../domain/interfaces/i-vault-reader';
import { generateNoteId } from '../../domain/utils/note-id';
import { chunkNote } from './note-chunker';

export interface ChunkBuildProgress {
  total: number;
  completed: number;
  skipped: number;
  currentNote: string | null;
}

export type ProgressCallback = (progress: ChunkBuildProgress) => void;

export interface NoteFile {
  path: string;
  basename: string;
}

export interface INoteFileProvider {
  getNotesInFolder(
    targetFolder: string,
    excludeFolders: string[]
  ): NoteFile[];
}

interface Draft {
  index: ChunkIndex;
  save: (chunk: ChunkEmbedding) => Promise<void>;
}

export class ChunkEmbeddingService {
  private tail = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly chunkRepository: IChunkRepository,
    private readonly embeddingGateway: IEmbeddingGateway,
    private readonly vaultReader: IVaultReader,
    private readonly noteFileProvider: INoteFileProvider
  ) {}

  dispose(): void {
    this.stopped = true;
  }

  private assertActive(): void {
    if (this.stopped) throw new Error('Chunk indexing stopped');
  }

  private async cleanup(ids: Iterable<string>): Promise<void> {
    for (const id of ids) {
      try {
        await this.chunkRepository.delete(id);
      } catch {
        console.warn('Vault Chat: unable to remove an unreferenced chunk');
      }
    }
  }

  // Serialize the entire read/modify/write operation. Only the index swap publishes
  // new files. Neither rollback nor a failed cleanup can remove live vectors.
  private mutate<T>(edit: (draft: Draft) => Promise<T>, check?: () => void): Promise<T> {
    const guard = () => {
      this.assertActive();
      check?.();
    };
    const result = this.tail.then(async () => {
      guard();
      const original = await this.chunkRepository.getIndex();
      const staged: string[] = [];
      const draft: Draft = {
        index: { ...original, notes: { ...original.notes } },
        save: async chunk => {
          guard();
          staged.push(chunk.chunkId);
          await this.chunkRepository.save(chunk);
        },
      };
      let value: T;
      let retired: string[];
      try {
        guard();
        value = await edit(draft);
        guard();
        const next = draft.index;
        retired = Object.keys(original.notes).filter(id => next.notes[id] !== original.notes[id]);
        if (!staged.length && !retired.length) return value;
        next.totalChunks = Object.values(next.notes).reduce((n, entry) => n + entry.chunkIds.length, 0);
        next.lastUpdated = new Date().toISOString();
        await this.chunkRepository.updateIndex(next, guard);
      } catch (error) {
        await this.cleanup(staged);
        throw error;
      }
      for (const id of retired) await this.cleanup(original.notes[id].chunkIds);
      return value;
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async buildIndex(targetFolder: string, excludeFolders: string[], onProgress?: ProgressCallback) {
    return this.indexNotes(
      () => this.noteFileProvider.getNotesInFolder(targetFolder, excludeFolders), true, onProgress
    );
  }

  async updateStaleChunks(targetFolder: string, excludeFolders: string[], onProgress?: ProgressCallback) {
    return this.indexNotes(
      () => this.noteFileProvider.getNotesInFolder(targetFolder, excludeFolders), false, onProgress
    );
  }

  async updateNote(notePath: string, noteBasename: string, canUpdate?: () => boolean) {
    if (!this.embeddingGateway.isAvailable()) return { embedded: 0, skipped: true };
    const result = await this.indexNotes(
      () => [{ path: notePath, basename: noteBasename }], false, undefined, canUpdate
    );
    return { embedded: result.embedded, skipped: result.skipped > 0 };
  }

  private async indexNotes(
    list: () => NoteFile[],
    allowRebuild: boolean,
    onProgress?: ProgressCallback,
    canUpdate?: () => boolean
  ) {
    const info = this.embeddingGateway.getProviderInfo();
    if (!info || !this.embeddingGateway.isAvailable()) throw new Error('Embedding model unavailable');
    const { provider, model: name, dimensions } = info;
    const model = { provider, model: name, dimensions };
    const check = () => {
      this.assertActive();
      if (canUpdate && !canUpdate()) throw new Error('Automatic update cancelled');
      if (!this.embeddingGateway.isAvailable() || !sameEmbeddingModel(this.embeddingGateway.getProviderInfo(), model)) {
        throw new Error('Embedding model changed');
      }
    };

    return this.mutate(async draft => {
      const rebuild = !sameEmbeddingModel(draft.index, model);
      if (rebuild) {
        // Never infer a legacy model from dimensions or relabel existing vectors.
        if (!allowRebuild) assertCompatible(draft.index, model);
        draft.index = { ...createEmptyChunkIndex(), ...model };
      }
      const notes = list();
      // Catch deterministic path hash collisions before spending any embedding calls.
      const paths = new Map<string, string>();
      for (const note of notes) {
        const id = generateNoteId(note.path);
        const other = paths.get(id) ?? draft.index.notes[id]?.path;
        if (other && other !== note.path) {
          throw new Error(`Conflicting note IDs for ${other} and ${note.path}. Rename one before retrying.`);
        }
        paths.set(id, note.path);
      }
      const progress: ChunkBuildProgress = {
        total: notes.length, completed: 0, skipped: 0, currentNote: null,
      };
      let embedded = 0;
      for (const note of notes) {
        check();
        progress.currentNote = note.basename;
        onProgress?.(progress);
        const count = await this.stageNote(draft, note, model, check);
        if (!count) progress.skipped++;
        embedded += count;
        progress.completed++;
        onProgress?.(progress);
      }
      if (rebuild && allowRebuild && !embedded) throw new Error('No indexable notes. Index unchanged.');
      return { embedded, skipped: progress.skipped };
    }, check);
  }

  private async stageNote(draft: Draft, note: NoteFile, model: EmbeddingProviderInfo, check: () => void) {
    const noteId = generateNoteId(note.path);
    const existing = draft.index.notes[noteId];
    const content = await this.vaultReader.readNote(note.path);
    if (content === null) throw new Error('Unable to read note. Index unchanged.');
    const noteContentHash = await hashContent(content);
    if (existing?.noteContentHash === noteContentHash) return 0;

    const chunks = chunkNote(content, note.basename);
    if (!chunks.length) {
      delete draft.index.notes[noteId];
      return 0;
    }
    const chunkIds: string[] = [];
    const now = new Date().toISOString();
    for (const chunk of chunks) {
      const contentHash = await hashContent(chunk.content);
      check();
      const vector = await this.embeddingGateway.embedText(chunk.content, note.path);
      check();
      if (!Array.isArray(vector) || vector.length !== model.dimensions || !vector.every(Number.isFinite)) {
        throw new Error('Invalid embedding vector');
      }
      const chunkId = createChunkId(noteId, chunk.sectionIndex);
      await draft.save({
        chunkId, noteId, notePath: note.path, noteTitle: note.basename,
        sectionHeading: chunk.heading, headingLevel: chunk.headingLevel,
        sectionIndex: chunk.sectionIndex, contentHash, content: chunk.content,
        vector, dimensions: model.dimensions, createdAt: now, updatedAt: now,
      });
      chunkIds.push(chunkId);
    }
    draft.index.notes[noteId] = { path: note.path, noteContentHash, chunkIds, updatedAt: now };
    return chunkIds.length;
  }

  deleteNote(path: string): Promise<void> {
    return this.mutate(async ({ index }) => {
      const id = generateNoteId(path);
      if (index.notes[id]?.path === path) delete index.notes[id];
    });
  }

  renameNote(oldPath: string, path: string, basename: string): Promise<void> {
    return this.mutate(async ({ index, save }) => {
      const oldId = generateNoteId(oldPath);
      const entry = index.notes[oldId];
      if (entry?.path !== oldPath) return;
      const noteId = generateNoteId(path);
      if (oldId !== noteId && index.notes[noteId]) throw new Error('Conflicting rename target');
      const chunkIds: string[] = [];
      for (const id of entry.chunkIds) {
        const chunk = await this.chunkRepository.findByChunkId(id);
        if (!chunk) throw new Error('Missing chunk during rename');
        const chunkId = createChunkId(noteId, chunk.sectionIndex);
        await save({ ...chunk, chunkId, noteId, notePath: path, noteTitle: basename });
        chunkIds.push(chunkId);
      }
      // Preserve the last vectors locally until the title can be embedded again.
      delete index.notes[oldId];
      index.notes[noteId] = { ...entry, path, chunkIds, noteContentHash: '' };
    });
  }

  clearIndex(): Promise<void> {
    return this.mutate(async draft => { draft.index = createEmptyChunkIndex(); });
  }

  async getStats(): Promise<{
    totalChunks: number;
    totalNotes: number;
    lastUpdated: string | null;
  }> {
    const index = await this.chunkRepository.getIndex();
    return {
      totalChunks: index.totalChunks,
      totalNotes: Object.keys(index.notes).length,
      lastUpdated: index.lastUpdated || null,
    };
  }
}

async function hashContent(content: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(content);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}
