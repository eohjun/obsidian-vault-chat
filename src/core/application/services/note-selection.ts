import type { ChatMessage, MatchKind, SourceNote } from '../../domain/entities/chat-message';
import type { IVaultReader, NoteMetadata } from '../../domain/interfaces/i-vault-reader';
import type { ChunkSearchResult } from './chunk-search-service';

export interface Candidate extends SourceNote {
  chunk?: ChunkSearchResult;
  nameMatch?: { via: 'title' | 'alias'; similarity: number };
  via: MatchKind;
  subject?: boolean;
}

function intent(text: string): 'new' | 'follow' | 'compare' {
  const question = text.trim().replace(/[?.!？]+$/, '').trim().replace(/^(?:그럼|그러면|그리고)\s+/, '');
  if (/(?:말고|대신|다른 주제|새 주제|^(?:그|이)\s*외에)/.test(question)) return 'new';
  const refersBack = /^(?:그|이|그런|해당|앞서 말한|위)\s+/.test(question);
  if (refersBack && /(?:에도|에서도|와도|과도|비슷|유사|비교|차이|같은|다른)/.test(question)) return 'compare';
  if (question.includes('[[')) return 'new';
  if (refersBack && /^[가-힣\s]+$/u.test(question)) return 'follow';
  return /^(?:(?:그럼|그러면|그리고)\s*)?(?:(?:그|이|해당|위)\s*)?(?:기능|사용법|장단점|단점|장점|가격|비용|예시|용도|원리|한계|차이점|이유|위험|방법|문제점|근거|출처|것|부분|거)(?:은|는|이|가|을|를|에 대해)?(?:\s*(?:뭐야|뭔데|어때|어떤데|알려줘|설명해줘|더 알려줘))?$/u.test(question) ||
    /^(?:더 자세히|자세히 설명해줘|어떻게 (?:써|사용해|작동해)|왜|예를 들어|그게 뭐야|tell me more|how does it work|what about (?:it|its .+|that feature))$/i.test(question) ? 'follow' : 'new';
}

export function previousTopic(query: string, history: ChatMessage[], turns: number, folder: string) {
  const kind = intent(query);
  if (turns <= 0 || kind === 'new') return;
  for (const msg of history.slice(-turns * 2).reverse()) {
    if (msg.search && msg.search.folder !== folder) return;
    if (msg.role === 'user' && intent(msg.content) !== 'follow') return { message: msg, compare: kind === 'compare' };
  }
}

const noise = new Set([
  '그', '이', '저', '쓸', '때', '좀', '줘', '에', '의', '은', '는', '을', '를', '어떤', '기능인지', '무슨', '자세히', '설명해', '대해서', '대해', '알려줘', '알려주세요',
  '설명해줘', '설명해주세요', '설명', '뭐야', '무엇인가요', '궁금해', '정리해줘', '찾아줘',
  'what', 'is', 'the', 'about', 'tell', 'me', 'explain', 'please', '그럼', '그러면',
]);

// Keep short names, leading zeros, decimals and dotted tickers intact. Never use
// substring matching to decide which note gets the reserved subject position.
function words(text: string): string[] {
  return text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)*/gu) ?? [];
}

export function queryHints(query: string) {
  const targets = new Set<string>();
  let subject = query.split(/\s+(?:말고|대신)\s+/).pop()!.replace(/^(?:그|이)\s*외에\s*/, '');
  if (intent(query) === 'compare') {
    subject = subject.replace(/^(?:그|이|해당)\s+[가-힣]+(?:은|는|과|와)\s+(?:(?:비슷한|유사한|같은|다른)\s+)?/, '');
  }
  const text = subject.replace(/\[\[([^\]\n]+)\]\]/g, (_, inside: string) => {
    const target = inside.split(/[|#]/)[0].trim().replace(/\.md$/i, '').normalize('NFC').toLowerCase();
    if (target) targets.add(target);
    return ' ' + target.slice(target.lastIndexOf('/') + 1) + ' ';
  });
  const terms = new Set<string>();
  for (const word of words(text)) {
    if (noise.has(word)) continue;
    const stem = word.replace(/^(.+?)(?:에서도|에서는|에도|에서|에게|으로|이란|이랑|이나|와도|과도|로|에|은|는|을|를|과|와|이|가|도|란|의)$/u, '$1');
    // A Korean name can itself end in what looks like a particle.
    if (stem !== word && /^[가-힣]+$/.test(word)) terms.add(word);
    if (!noise.has(stem)) terms.add(stem);
  }
  return { terms: [...terms].slice(0, 16), targets };
}

type QueryHints = ReturnType<typeof queryHints>;

function match(note: NoteMetadata, { terms, targets }: QueryHints) {
  const name = note.basename.normalize('NFC').toLowerCase();
  const explicit = targets.has(name) || targets.has(note.path.slice(0, -3).normalize('NFC').toLowerCase());
  const overlap = (text: string, via: 'title' | 'alias' | 'keyword') => {
    const tokens = new Set(words(text));
    const matched = terms.filter(term => tokens.has(term));
    return {
      via, count: matched.length, first: terms.indexOf(matched[0]),
      whole: via !== 'keyword' && tokens.size > 0 && tokens.size === matched.length,
    };
  };
  let field = overlap(name, 'title');
  if (!explicit) {
    for (const alias of note.aliases) {
      const hit = overlap(alias, 'alias');
      if (hit.count > field.count || (hit.count === field.count && hit.whole && !field.whole)) field = hit;
    }
  }
  // Retain the name evidence even when keywords score higher or a chunk takes the slot.
  const nameMatch = (explicit || field.count > 0) && field.via !== 'keyword'
    ? { via: field.via, similarity: explicit ? 1 : field.count / terms.length } : undefined;
  if (!explicit) {
    const keyword = overlap(note.keywords.join(' '), 'keyword');
    if (keyword.count > field.count) field = keyword;
    if (!field.count) return null;
  }
  const candidate: Candidate = {
    nameMatch,
    notePath: note.path, title: note.basename, via: field.via,
    similarity: explicit ? 1 : field.count / terms.length,
  };
  return { candidate, explicit, ...field };
}

export async function selectCandidates(
  reader: IVaultReader, allowed: (path: string) => boolean, hints: QueryHints,
  vectors: Candidate[], limit: number, alpha: number, previous?: QueryHints
): Promise<Candidate[]> {
  if ((!hints.terms.length && !hints.targets.size && !previous) || !reader.metadata) return vectors.slice(0, limit);
  type Hit = NonNullable<ReturnType<typeof match>>;
  const priority = { title: 2, alias: 1, keyword: 0 };
  const rank = (a: Hit, b: Hit) => Number(b.explicit) - Number(a.explicit) || b.count - a.count ||
    a.first - b.first || Number(b.whole) - Number(a.whole) || priority[b.via] - priority[a.via];
  const hits: Hit[] = [];
  let prior: Hit | undefined;
  for await (const note of reader.metadata(allowed)) {
    if (!allowed(note.path)) continue;
    const hit = match(note, hints);
    if (hit) hits.push(hit);
    const earlier = previous && match(note, previous);
    if (earlier && (!prior || rank(earlier, prior) < 0)) prior = earlier;
  }

  // A comparison needs both subjects. Resolve both in one metadata scan.
  hits.sort(rank);
  const subjects = [hits[0], prior].filter((hit): hit is Hit => !!hit);
  if (!subjects.length) return vectors.slice(0, limit);
  const pinned = new Map<string, Candidate>();
  for (const { candidate } of subjects) {
    const path = candidate.notePath;
    if (pinned.has(path)) continue;
    // Promote one matching chunk into the reserved slot. Other sections still compete for space.
    const evidence = vectors.find(v => v.notePath === path && v.via === 'chunk') ?? candidate;
    pinned.set(path, { ...evidence, nameMatch: candidate.nameMatch, title: candidate.title, subject: true });
  }
  const others = hits.map(h => h.candidate).filter(c => !pinned.has(c.notePath));
  const byPath = new Map(others.map(hit => [hit.notePath, hit]));
  const remaining = vectors.filter(v => {
    const subject = pinned.get(v.notePath);
    return !subject || (v.via === 'chunk' &&
      (v.sectionHeading !== subject.sectionHeading || v.chunk?.sectionIndex !== subject.chunk?.sectionIndex));
  });
  const ranked = remaining.map(candidate => {
    const metadata = byPath.get(candidate.notePath);
    return {
      candidate: metadata?.nameMatch ? { ...candidate, nameMatch: metadata.nameMatch } : candidate,
      score: alpha * candidate.similarity + (1 - alpha) * (metadata?.similarity ?? 0),
    };
  });
  const indexed = new Set(vectors.map(v => v.notePath));
  for (const candidate of others) {
    if (!indexed.has(candidate.notePath)) ranked.push({ candidate, score: (1 - alpha) * candidate.similarity });
  }
  ranked.sort((a, b) => b.score - a.score);
  return [...pinned.values(), ...ranked.map(item => item.candidate)].slice(0, limit);
}
