import type { ChatMessage, MatchKind, SourceNote } from '../../domain/entities/chat-message';
import type { IVaultReader, NoteMetadata } from '../../domain/interfaces/i-vault-reader';
import { tokenize } from '../../domain/utils/bm25';

export interface Candidate extends SourceNote {
  via: MatchKind;
  direct?: boolean;
}

function isFollowUp(text: string): boolean {
  const question = text.trim().replace(/[?.!？]+$/, '').trim();
  return /^(?:(?:그럼|그러면|그리고)\s*)?(?:(?:그|이|해당|위)\s*)?(?:기능|사용법|장단점|단점|장점|가격|비용|예시|용도|원리|한계|차이점|이유|위험|방법|문제점|근거|출처|것|부분|거)(?:은|는|이|가|을|를|에 대해)?(?:\s*(?:뭐야|뭔데|어때|어떤데|알려줘|설명해줘|더 알려줘))?$/u.test(question) ||
    /^(?:더 자세히|자세히 설명해줘|어떻게 (?:써|사용해|작동해)|왜|예를 들어|그게 뭐야|tell me more|how does it work|what about (?:it|its .+|that feature))$/i.test(question);
}

export function previousTopic(query: string, history: ChatMessage[], turns: number, folder: string): ChatMessage | undefined {
  if (turns <= 0 || !isFollowUp(query)) return;
  for (const msg of history.slice(-turns * 2).reverse()) {
    if (msg.search && msg.search.folder !== folder) return;
    if (msg.role === 'user' && !isFollowUp(msg.content)) return msg;
  }
}

const noise = new Set([
  '어떤', '기능인지', '무슨', '자세히', '설명해', '대해서', '대해', '알려줘', '알려주세요',
  '설명해줘', '설명해주세요', '설명', '뭐야', '무엇인가요', '궁금해', '정리해줘', '찾아줘',
  'what', 'is', 'the', 'about', 'tell', 'me', 'explain', 'please',
]);

export function queryTerms(query: string): string[] {
  return [...new Set(tokenize(query.normalize('NFC'))
    .filter(word => !noise.has(word))
    .map(word => word.replace(/^(.{2,}?)(?:에서는|에서|에게|으로|이란|이랑|이나|에|은|는|을|를|과|와|이|가|도|란|의)$/u, '$1'))
    .filter(word => !noise.has(word)))].slice(0, 16);
}

function match(note: NoteMetadata, terms: string[]): Candidate | null {
  const coverage = (text: string) => {
    const words = new Set(tokenize(text.normalize('NFC')));
    return terms.filter(term => words.has(term)).length / terms.length;
  };
  const title = coverage(note.basename);
  const alias = coverage(note.aliases.join(' '));
  const keyword = coverage(note.keywords.join(' '));
  const best = Math.max(title, alias, keyword);
  if (!best) return null;
  const via = title === best ? 'title' : alias === best ? 'alias' : 'keyword';
  return {
    notePath: note.path, title: note.basename, via,
    similarity: via === 'keyword' ? 0.8 * best : best,
    direct: best === 1 && via !== 'keyword',
  };
}

export async function selectCandidates(
  reader: IVaultReader, allowed: (path: string) => boolean, terms: string[],
  vectors: Candidate[], limit: number, alpha: number
): Promise<Candidate[]> {
  if (!terms.length || !reader.metadata) return vectors.slice(0, limit);
  const hits: Candidate[] = [];
  for await (const note of reader.metadata(allowed)) {
    if (!allowed(note.path)) continue;
    const hit = match(note, terms);
    if (hit) hits.push(hit);
  }

  // Exact title and alias matches lead even when a vector has not been created yet.
  // Other metadata competes with the ranked vectors, keeping the selected top K bounded.
  const byPath = new Map(hits.map(hit => [hit.notePath, hit]));
  const ranked = vectors.map(candidate => {
    const hit = byPath.get(candidate.notePath);
    const score = alpha * candidate.similarity + (1 - alpha) * (hit?.similarity ?? 0);
    return { candidate, score };
  }).filter(({ candidate }) => !byPath.get(candidate.notePath)?.direct);
  const indexed = new Map(vectors.map(v => [v.notePath, v.similarity]));
  for (const hit of hits) {
    const vector = indexed.get(hit.notePath);
    if (!hit.direct && vector !== undefined) continue;
    ranked.push({
      candidate: hit,
      score: hit.direct ? (hit.via === 'title' ? 3 : 2) + (vector ?? 0) : (1 - alpha) * hit.similarity,
    });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map(item => item.candidate);
}
