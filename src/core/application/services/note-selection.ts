import type { ChatMessage, MatchKind, SourceNote } from '../../domain/entities/chat-message';
import type { IVaultReader, NoteMetadata } from '../../domain/interfaces/i-vault-reader';

export interface Candidate extends SourceNote {
  via: MatchKind;
}

function isFollowUp(text: string): boolean {
  const question = text.trim().replace(/[?.!？]+$/, '').trim().replace(/^(?:그럼|그러면|그리고)\s+/, '');
  if (question.includes('[[') || /(?:말고|대신|다른 주제|새 주제)/.test(question)) return false;
  // A demonstrative can modify a noun phrase, not just a single noun.
  if (/^(?:그|이|그런|해당|앞서 말한|위)\s+[가-힣\s]+$/u.test(question)) return true;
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
  const subject = query.split(/\s+(?:말고|대신)\s+/).pop()!;
  const text = subject.replace(/\[\[([^\]\n]+)\]\]/g, (_, inside: string) => {
    const target = inside.split(/[|#]/)[0].trim().replace(/\.md$/i, '').normalize('NFC').toLowerCase();
    if (target) targets.add(target);
    return ' ' + target.slice(target.lastIndexOf('/') + 1) + ' ';
  });
  const terms = new Set<string>();
  for (const word of words(text)) {
    if (noise.has(word)) continue;
    const stem = word.replace(/^(.+?)(?:에서는|에서|에게|으로|이란|이랑|이나|로|에|은|는|을|를|과|와|이|가|도|란|의)$/u, '$1');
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
    const keyword = overlap(note.keywords.join(' '), 'keyword');
    if (keyword.count > field.count) field = keyword;
    if (!field.count) return null;
  }
  const candidate: Candidate = {
    notePath: note.path, title: note.basename, via: field.via,
    similarity: explicit ? 1 : field.count / terms.length,
  };
  return { candidate, explicit, ...field };
}

export async function selectCandidates(
  reader: IVaultReader, allowed: (path: string) => boolean, hints: QueryHints,
  vectors: Candidate[], limit: number, alpha: number
): Promise<Candidate[]> {
  if ((!hints.terms.length && !hints.targets.size) || !reader.metadata) return vectors.slice(0, limit);
  const hits: NonNullable<ReturnType<typeof match>>[] = [];
  for await (const note of reader.metadata(allowed)) {
    if (!allowed(note.path)) continue;
    const hit = match(note, hints);
    if (hit) hits.push(hit);
  }
  if (!hits.length) return vectors.slice(0, limit);

  // Reserve one place for the best subject, even without a vector. Request
  // modifiers need not occur in the file name. Break ties by the earliest term.
  const priority = { title: 2, alias: 1, keyword: 0 };
  hits.sort((a, b) => Number(b.explicit) - Number(a.explicit) || b.count - a.count ||
    a.first - b.first || Number(b.whole) - Number(a.whole) || priority[b.via] - priority[a.via]);
  const [best, ...others] = hits.map(hit => hit.candidate);
  const byPath = new Map(others.map(hit => [hit.notePath, hit]));
  const ranked = vectors.filter(v => v.notePath !== best.notePath).map(candidate => ({
    candidate, score: alpha * candidate.similarity + (1 - alpha) * (byPath.get(candidate.notePath)?.similarity ?? 0),
  }));
  const indexed = new Set(vectors.map(v => v.notePath));
  for (const candidate of others) {
    if (!indexed.has(candidate.notePath)) ranked.push({ candidate, score: (1 - alpha) * candidate.similarity });
  }
  ranked.sort((a, b) => b.score - a.score);
  return [best, ...ranked.map(item => item.candidate)].slice(0, limit);
}
