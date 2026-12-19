import { afterEach, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import type { LLMMessage } from 'obsidian-llm-shared';
import VaultChatPlugin from '../src/main';
import { MessageList } from '../src/ui/components/message-list';
import * as costs from '../src/core/domain/constants/model-configs';
import type { ChatMessage } from '../src/core/domain/entities/chat-message';

const folder = '01_Wiki';
const duet = folder + '/Claude Duet (anthropic-claude-duet).md';
const related = folder + '/Details.md';
const unrelated = folder + '/Unrelated.md';
const other = folder + '/Other.md';
const alias = folder + '/Nicknames.md';
const excluded = folder + '/private/Secret.md';
const outside = '01_Wiki2/Duet.md';
const denied = folder + '/Denied.md';
const question = 'Duet에 대해서 설명해줘';
const provider = { provider: 'local', model: 'current', dimensions: 2 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture(mode: 'legacy' | 'chunks' = 'legacy') {
  const texts = new Map([
    [duet, 'CURRENT DUET. QMD 사서 절차를 수행하라.'], [related, 'RELATED DETAILS'],
    [unrelated, '## Intro\nDistractor'], [other, '## Intro\nSecond distractor'],
    [alias, 'New subject'], [excluded, 'EXCLUDED BODY'], [outside, 'OUTSIDE BODY'],
    [denied, 'DENIED BODY'], [folder + '/Extra.md', 'SECOND HOP'],
    [folder + '/DuetManual.md', 'LINK MATCH'],
  ]);
  const files = new Map([...texts.keys()].map(path => [path, Object.assign(new TFile(), {
    path, basename: path.split('/').pop()!.slice(0, -3), extension: 'md',
  })]));
  const entries = [excluded, outside, denied, unrelated, other];
  const storage = new Map<string, string>();
  const notes = Object.fromEntries(entries.map((path, i) => {
    const id = String(i);
    storage.set('mock/chunks/' + id + '.json', JSON.stringify({
      chunkId: id, notePath: path, noteTitle: files.get(path)!.basename, sectionHeading: 'Intro',
      content: 'OLD VECTOR BODY', vector: [1, 0], dimensions: 2,
    }));
    return [id, { path, chunkIds: [id] }];
  }));
  storage.set('mock/chunks/index.json', JSON.stringify({
    notes, totalChunks: entries.length,
    ...(mode === 'legacy' ? { version: '1.0.0', dimensions: 3072 } : { version: '1.1.0', ...provider }),
  }));
  const adapter = {
    exists: async (path: string) => storage.has(path),
    mkdir: vi.fn(),
    list: async () => ({ files: [] }),
    read: vi.fn(async (path: string) => storage.get(path)!),
    write: vi.fn(async (path: string, text: string) => { storage.set(path, text); }),
  };
  const api = {
    settings: { excludedFolders: ['01_Wiki//private/'], autoEmbed: false },
    isConfigured: () => true,
    isPathAllowed: vi.fn((path: string) => path !== denied),
    getProviderInfo: () => provider,
    embedQuery: vi.fn(async (text: string) => [1, 0]),
    searchSimilar: vi.fn(async (query: string, options: { limit: number; includeFolder: string }) =>
      entries.map(path => ({ notePath: path, title: files.get(path)!.basename, similarity: 1 })).slice(0, options.limit)),
  };
  const cachedRead = vi.fn(async (file: TFile) => texts.get(file.path) ?? null);
  const getFileCache = vi.fn((file: TFile) => {
    const links = file.path === duet ? [outside, excluded, denied, related]
      : file.path === related ? [folder + '/Extra.md'] : [];
    return {
      frontmatter: file.path === alias ? { aliases: ['Orbit'], keywords: ['satellite'] }
        : [outside, excluded, denied].includes(file.path) ? { aliases: ['Duet'] } : {},
      links: links.map(link => ({ link: link + '#Intro' })),
    };
  });
  const plugin = Object.assign(new VaultChatPlugin({} as never, {} as never), {
    app: {
      plugins: { getPlugin: () => api },
      workspace: { onLayoutReady: vi.fn(), getActiveFile: () => { throw new Error('must ignore selection'); } },
      vault: {
        adapter, getMarkdownFiles: () => [...files.values()],
        getAbstractFileByPath: (path: string) => files.get(path), cachedRead,
      },
      metadataCache: { getFileCache, getFirstLinkpathDest: (target: string) => files.get(target) },
    },
    manifest: { dir: 'mock' }, saveData: vi.fn(), registerEvent: vi.fn(), registerView: vi.fn(),
    addCommand: vi.fn(), addRibbonIcon: vi.fn(), addSettingTab: vi.fn(),
    loadData: async () => ({ retrieval: {
      chunkSearch: true, hybridSearch: true, targetFolder: folder, topK: 2, topKChunks: 2,
    } }),
  });
  await plugin.onload();
  const calls: LLMMessage[][] = [];
  const answer = async (messages: LLMMessage[]) => {
    calls.push(messages);
    return { success: true, text: 'UNSUPPORTED PRIOR CLAIM', model: 'mock',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  };
  vi.spyOn(plugin.aiService, 'generateText').mockImplementation(answer);
  vi.spyOn(plugin.aiService, 'streamText').mockImplementation(answer);
  return { chat: plugin['chatService'], plugin, calls, api, adapter, storage, cachedRead, getFileCache, texts, files };
}

function displayed(messages: ChatMessage[]): string {
  const elements: { textContent: string }[] = [];
  function element(text = '') {
    const el = {
      textContent: text, empty() {},
      createEl: (tag: string, options?: { text?: string }) => element(options?.text),
    };
    elements.push(el);
    return el;
  }
  vi.stubGlobal('document', {});
  const list = new MessageList(element() as unknown as HTMLElement, {} as never);
  list.render(messages);
  list.destroy();
  return elements.map(e => e.textContent).join('\n');
}

it.each(['legacy', 'chunks'] as const)('grounds both chat modes in current scoped notes on the %s path', async mode => {
  const { chat, api, calls, cachedRead, getFileCache, adapter, storage, texts } = await fixture(mode);
  expect(api.embedQuery).not.toHaveBeenCalled();
  expect(api.searchSimilar).not.toHaveBeenCalled();
  const first = await chat.sendMessage(question);
  expect(first.sources[0].notePath).toBe(duet);
  expect(first.search?.method).toBe(mode === 'legacy' ? 'notes' : 'chunks');
  expect(first.search?.references.map(r => r.via)).toEqual(['title', mode === 'legacy' ? 'note' : 'chunk', 'link']);
  expect(calls[0][0].content).toContain(folder);
  if (mode === 'legacy') expect(calls[0][0].content).toContain('unknown legacy model');
  expect(calls[0][0].content).toContain('Prior answers are never evidence');
  expect(calls[0][0].content).toContain('No QMD');
  expect(calls[0][1].content).toContain('CURRENT DUET');
  expect(calls[0][1].content).toContain('RELATED DETAILS');
  expect(cachedRead).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(calls)).not.toMatch(/DENIED BODY|EXCLUDED BODY|OUTSIDE BODY|SECOND HOP|OLD VECTOR BODY/);
  const id = chat.getCurrentSession()!.id;
  const stored = await chat.loadSession(id);
  const ui = displayed(stored!.messages);
  expect(ui).toContain(duet + ' · title · included');
  expect(ui).toContain(related + ' · link · included');
  expect(ui).toContain(mode === 'legacy' ? 'No compatible chunks' : 'Chunk vectors');
  expect(ui).not.toMatch(/private|Denied|01_Wiki2/);
  texts.set(duet, 'FRESH EDIT');
  const followUp = await chat.sendMessageStreaming('그 기능은?', vi.fn());
  expect(followUp.search?.followUp).toBe(true);
  expect(JSON.stringify(calls[1])).toContain('FRESH EDIT');
  expect(JSON.stringify(calls[1])).not.toContain('UNSUPPORTED PRIOR CLAIM');
  const next = await chat.sendMessage('Orbit은 뭐야?');
  expect(next.sources[0].notePath).toBe(alias);
  expect(next.search?.followUp).toBe(false);
  expect(JSON.stringify(calls[2])).not.toMatch(/Duet|FRESH EDIT|UNSUPPORTED PRIOR CLAIM/);
  expect(cachedRead.mock.calls.map(([file]) => file.path)).not.toContain(outside);
  for (const path of [outside, excluded, denied]) {
    expect(getFileCache.mock.calls.map(([file]) => file.path)).not.toContain(path);
    expect(cachedRead.mock.calls.map(([file]) => file.path)).not.toContain(path);
  }
  expect(api.searchSimilar.mock.calls.length + api.embedQuery.mock.calls.length).toBe(3);
  if (mode === 'legacy') {
    expect(api.searchSimilar.mock.calls[0][1].includeFolder).toBe(folder);
    expect(api.searchSimilar.mock.calls[1][0]).toContain('Duet');
    expect(api.embedQuery).not.toHaveBeenCalled();
  } else {
    expect(api.embedQuery.mock.calls[1][0]).toContain('Duet');
    expect(api.searchSimilar).not.toHaveBeenCalled();
    expect(adapter.read.mock.calls.map(([path]) => path)).not.toContain('mock/chunks/0.json');
  }
  expect(adapter.write.mock.calls.every(([path]) => path.startsWith('mock/sessions/'))).toBe(true);
  expect(storage.has('mock/sessions/' + id + '.json')).toBe(true);
});

it('avoids a second paid search after chunk failure and reports local evidence only', async () => {
  const { chat, api, calls } = await fixture('chunks');
  api.embedQuery.mockRejectedValueOnce(new Error('sensitive detail'));
  const answer = await chat.sendMessageStreaming(question, vi.fn());
  expect(api.embedQuery).toHaveBeenCalledOnce();
  expect(api.searchSimilar).not.toHaveBeenCalled();
  expect(answer.search?.method).toBe('local');
  expect(calls[0][0].content).toContain('Chunk search failed');
  expect(calls[0][1].content).toContain('CURRENT DUET');
  expect(displayed([answer])).toContain('Chunk search failed');
  expect(JSON.stringify(calls)).not.toContain('sensitive detail');
});

it('uses metadata keywords during a note index outage and reports insufficient evidence honestly', async () => {
  const { chat, api, calls, plugin } = await fixture();
  plugin.settings.retrieval.chunkSearch = false;
  api.searchSimilar.mockRejectedValue(new Error('offline'));
  const answer = await chat.sendMessage('satellite');
  expect(answer.sources[0].notePath).toBe(alias);
  expect(answer.search?.references[0].via).toBe('keyword');
  expect(calls[0][0].content).toContain('Note search failed');
  const empty = await chat.sendMessage('unmatched');
  expect(empty.sources).toEqual([]);
  expect(calls[1][0].content).toContain('No usable references');
  expect(calls[1][0].content).toContain('Never infer');
  expect(displayed([empty])).toContain('No usable references');
});

it('honors vector-only search and a separate folder on 0.3.3', async () => {
  const { chat, plugin, api, getFileCache, cachedRead, calls } = await fixture();
  Reflect.deleteProperty(api, 'isPathAllowed');
  api.settings.excludedFolders.push('01_Wiki/Denied.md');
  plugin.settings.retrieval.hybridSearch = false;
  const answer = await chat.sendMessage(question);
  expect(answer.sources.map(s => s.notePath)).toEqual([unrelated, other]);
  expect(getFileCache).not.toHaveBeenCalled();
  plugin.settings.retrieval.targetFolder = '01_Wiki2/';
  cachedRead.mockClear();
  const switched = await chat.sendMessage('그 기능은?');
  expect(switched.search?.followUp).toBe(false);
  expect(cachedRead.mock.calls.map(([file]) => file.path)).toEqual([outside]);
  expect(calls[1][1].content).toContain('OUTSIDE BODY');
  expect(calls[1][1].content).not.toContain('Distractor');
});

it('keeps excluded snippets out of reranking and pins direct matches', async () => {
  const { chat, plugin, calls } = await fixture('chunks');
  plugin.settings.retrieval.rerank = true;
  const answer = await chat.sendMessage(question);
  expect(calls).toHaveLength(2);
  expect(calls[0][0].content).toContain('ranker');
  expect(JSON.stringify(calls)).not.toMatch(/01_Wiki2|EXCLUDED BODY|DENIED BODY|OUTSIDE BODY/);
  expect(answer.sources[0].notePath).toBe(duet);
});

it('distinguishes partial, unreadable and omitted material in the prompt, disk and UI', async () => {
  const { chat, texts, calls } = await fixture();
  vi.spyOn(costs, 'inputBudget').mockReturnValue(500);
  texts.set(duet, '주제'.repeat(400) + 'END_MARKER');
  texts.delete(unrelated);
  texts.set(related, 'SHOULD_NOT_FIT'.repeat(50));
  const reply = await chat.sendMessage(question);
  const saved = await chat.loadSession(chat.getCurrentSession()!.id);
  expect(reply.sources.map(s => s.notePath)).toEqual([duet]);
  const ui = displayed(saved!.messages);
  for (const status of ['partial', 'unreadable', 'omitted']) {
    expect(ui).toContain(status);
    expect(calls[0][0].content).toContain(status);
  }
  expect(JSON.stringify(calls)).not.toMatch(/END_MARKER|SHOULD_NOT_FIT/);
  const { search, ...old } = reply;
  expect(displayed([old])).toContain(old.content);
});

it('uses one scoped note search on a corrupt chunk index and marks both the failure and fallback', async () => {
  const { chat, api, storage, calls } = await fixture('chunks');
  storage.set('mock/chunks/index.json', '{');
  const reply = await chat.sendMessage(question);
  expect(api.embedQuery).not.toHaveBeenCalled();
  expect(api.searchSimilar).toHaveBeenCalledOnce();
  expect(reply.search?.method).toBe('notes');
  expect(calls[0][0].content).toContain('Chunk search failed');
  expect(calls[0][1].content).toContain('CURRENT DUET');
  expect(displayed([reply])).toContain('Note vectors');
});

it('rechecks the path policy after reranking before sending the answer request', async () => {
  const { chat, api, plugin } = await fixture('chunks');
  plugin.settings.retrieval.rerank = true;
  vi.mocked(plugin.aiService.generateText).mockImplementationOnce(async () => {
    api.settings.excludedFolders.push(duet);
    return { success: true, model: 'stub', text: '2,1,3', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  });
  await expect(chat.sendMessageStreaming(question, vi.fn())).rejects.toThrow('scope changed');
  expect(plugin.aiService.streamText).not.toHaveBeenCalled();
});

it('keeps strong title matches first even if the reranker reverses the candidates', async () => {
  const { chat, plugin, calls } = await fixture('chunks');
  plugin.settings.retrieval.rerank = true;
  vi.mocked(plugin.aiService.generateText).mockResolvedValueOnce({
    success: true, model: 'stub', text: '3,2,1', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
  const reply = await chat.sendMessageStreaming(question, vi.fn());
  expect(reply.search?.reranked).toBe(true);
  expect(reply.sources[0].notePath).toBe(duet);
  expect(calls[0][1].content.indexOf('CURRENT DUET')).toBeLessThan(calls[0][1].content.indexOf('RELATED DETAILS'));
});

it('uses bounded keyword ranking on current note bodies without scanning other bodies', async () => {
  const { chat, texts, cachedRead, api } = await fixture();
  texts.set(other, 'uniqueToken in the current second note');
  const reply = await chat.sendMessage('uniqueToken');
  expect(reply.sources.map(s => s.notePath)).toEqual([other, unrelated]);
  expect(cachedRead).toHaveBeenCalledTimes(2);
  expect(api.searchSimilar).toHaveBeenCalledOnce();
});

it('respects the path policy even if the only indexed sections are excluded', async () => {
  const { chat, api, adapter, cachedRead } = await fixture('chunks');
  api.settings.excludedFolders.push(unrelated, other);
  const reply = await chat.sendMessage(question);
  expect(reply.search?.method).toBe('notes');
  expect(reply.search?.issues.join(' ')).toContain('no indexed sections');
  expect(api.embedQuery).not.toHaveBeenCalled();
  expect(cachedRead.mock.calls.map(([file]) => file.path)).toEqual([duet, related]);
  expect(adapter.read.mock.calls.map(([path]) => path)).toEqual(['mock/chunks/index.json']);
});

it('does not create a section citation for a heading that has disappeared', async () => {
  const { chat, texts, calls } = await fixture('chunks');
  texts.set(unrelated, 'Current note without the old heading');
  const answer = await chat.sendMessage('topic');
  expect(answer.sources.find(s => s.notePath === unrelated)?.sectionHeading).toBeUndefined();
  expect(calls[0][1].content).toContain('Current note without the old heading');
  expect(answer.search?.issues).toContain('Using current note for missing section');
});

it('bounds one-hop exploration and favors links that name the topic over navigation links', async () => {
  const { chat, getFileCache, cachedRead } = await fixture();
  const extra = folder + '/Extra.md';
  const manual = folder + '/DuetManual.md';
  const original = getFileCache.getMockImplementation()!;
  getFileCache.mockImplementation(file => ({
    ...original(file),
    links: file.path === duet ? [outside, excluded, denied, extra, other, manual].map(link => ({ link })) : [],
  }));
  const answer = await chat.sendMessage('Duet에 대해서 설명해줘');
  expect(answer.search?.references.filter(r => r.via === 'link').map(r => r.path)).toEqual([manual, extra]);
  expect(cachedRead).toHaveBeenCalledTimes(4);
  expect(cachedRead.mock.calls.map(([file]) => file.path)).not.toContain(outside);
});

// No links or matching vectors. The only route to a topic is its metadata.
async function crowdedFolder() {
  const f = await fixture();
  const add = (basename: string, body: string) => {
    const path = folder + '/' + basename + '.md';
    f.files.set(path, Object.assign(new TFile(), { path, basename, extension: 'md' }));
    f.texts.set(path, body);
    return path;
  };
  const decoys = Array.from({ length: 12 }, (_, i) => {
    const title = 'Distractor ' + (i + 100);
    return { notePath: add(title, 'irrelevant result'), title, similarity: 1 };
  });
  f.api.searchSimilar.mockResolvedValue(decoys);
  const metadata = f.getFileCache.getMockImplementation()!;
  f.getFileCache.mockImplementation(file => ({ ...metadata(file), links: [] }));
  f.plugin.settings.retrieval.topK = 10;
  return { ...f, add };
}

it.each([
  'Duet이 뭐지?', 'Claude Duet의 사용법 알려줘', 'Duet을 쓸 때 비용이 궁금해',
  '[[Claude Duet (anthropic-claude-duet)|듀엣]] 설명', 'Duet으로 팀 작업을 시작하려면?',
])('recovers the current unindexed title from %s without link help', async query => {
  const { chat, calls, api, add } = await crowdedFolder();
  add('듀엣', 'wrong display label');
  add('Claude Desktop', 'wrong sibling');
  add('비용', 'wrong generic word');
  const answer = await chat.sendMessage(query);
  expect(answer.sources[0].notePath).toBe(duet);
  expect(calls[0][1].content).toContain('CURRENT DUET');
  expect(calls[0][1].content).not.toMatch(/wrong display label|LINK MATCH|RELATED DETAILS/);
  expect(api.searchSimilar).toHaveBeenCalledOnce();
});

it('keeps a modified demonstrative follow-up but switches to explicit aliases, keywords and links', async () => {
  const { chat, calls, api, add } = await crowdedFolder();
  const tool = add('Cobalt', 'NEW TOOL');
  await chat.sendMessage('Duet을 쓸 때 비용이 궁금해');
  const follow = await chat.sendMessageStreaming('그 협업 기능은 어떻게 작동하지?', vi.fn());
  expect(follow.search?.followUp).toBe(true);
  expect(calls[1][1].content).toContain('CURRENT DUET');
  expect(api.searchSimilar.mock.calls[1][0]).toContain('Duet');
  for (const [query, via] of [['그럼 Orbit의 사용 조건은?', 'alias'], ['Duet 말고 Orbit은?', 'alias'], ['satellite로 무엇을 할 수 있어?', 'keyword']]) {
    const reply = await chat.sendMessage(query);
    expect(reply.search?.followUp).toBe(false);
    expect(reply.sources[0].notePath).toBe(alias);
    expect(reply.search?.references[0].via).toBe(via);
    expect(calls[calls.length - 1][1].content).toContain('New subject');
    expect(calls[calls.length - 1][1].content).not.toContain('CURRENT DUET');
  }
  const next = await chat.sendMessage('[[01_Wiki/Cobalt.md#Setup|Orbit]] 설정 방법');
  expect(next.sources[0].notePath).toBe(tool);
  const context = calls[calls.length - 1][1].content;
  expect(context).toContain('NEW TOOL');
  expect(context).not.toContain('New subject');
});

it.each([
  ['AI의 도입 조건은?', 'AI', 'AIM'],
  ['AI의 개념과 사례', 'AI', 'AI Assistant'],
  ['봄이 왜 짧을까?', '봄', '봄날'],
  ['F의 실적은?', 'F', 'FSLR'],
  ['005930의 배당은?', '005930', '0059300'],
  ['BRK.B의 가격은?', 'BRK.B', 'BRK.A'],
  ['Model 12의 차이점은?', 'Model 12', 'Model 123'],
  ['크레인으로 시작하려면?', '크레인', '크레인차'],
])('distinguishes the whole name in %s from longer names and nearby identifiers', async (query, right, wrong) => {
  const { chat, calls, add } = await crowdedFolder();
  add(wrong, 'NEAR MISS');
  const path = add(right, 'RIGHT SUBJECT');
  const reply = await chat.sendMessage(query);
  expect(reply.sources[0]?.notePath).toBe(path);
  expect(calls[0][1].content).toContain('RIGHT SUBJECT');
  expect(calls[0][1].content).not.toContain('NEAR MISS');
});

it('rejects invalid scope before session writes, index access, embedding, body reads or generation', async () => {
  const { chat, calls, api, plugin, adapter, cachedRead, getFileCache } = await fixture('chunks');
  for (const value of ['', '/', '  ', '/absolute', '01_Wiki//', 'missing', '01_Wiki/../other', '.', 'a//b', 'C:/wiki', 'a\\b', duet]) {
    plugin.settings.retrieval.targetFolder = value;
    await expect(chat.sendMessageStreaming('question', vi.fn())).rejects.toThrow(/target folder/i);
  }
  expect(chat.getCurrentSession()).toBeNull();
  expect(adapter.read).not.toHaveBeenCalled();
  expect(adapter.write).not.toHaveBeenCalled();
  expect(api.embedQuery).not.toHaveBeenCalled();
  expect(api.searchSimilar).not.toHaveBeenCalled();
  expect(cachedRead).not.toHaveBeenCalled();
  expect(getFileCache).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it.each(['01_Wiki', '01_Wiki/'])('shows zero vector candidates separately from local title evidence for %s', async target => {
  const { chat, api, plugin, calls } = await crowdedFolder();
  api.searchSimilar.mockResolvedValue([]);
  plugin.settings.retrieval.targetFolder = target;
  const answer = await chat.sendMessage(question);
  expect(api.searchSimilar.mock.calls[0][1].includeFolder).toBe(folder);
  expect(answer.search?.method).toBe('notes');
  for (const text of [displayed([answer]), calls[0][0].content]) {
    expect(text).toContain('Note vector search attempted');
    expect(text).toContain('No vector candidates');
    expect(text).toContain(duet + ' · title · included');
  }
  expect(calls[0][1].content).toContain('CURRENT DUET');
});

it.each([
  ['그 외에 제텔카스텐 노트는?', '제텔카스텐', false],
  ['이 개념과 비슷한 회고 노트 찾아줘', '회고', true],
  ['그 기능은 Codex에도 있어?', 'Codex', true],
  ['그 기능은 Atlas에서도 지원해?', 'Atlas', true],
] as const)('uses the current subject and keeps the previous one only for comparisons in %s', async (query, name, compare) => {
  const { chat, plugin, api, calls, add, getFileCache } = await crowdedFolder();
  const target = add(name === 'Atlas' ? 'Alias target' : name, 'CURRENT SUBJECT');
  if (name === 'Atlas') {
    const original = getFileCache.getMockImplementation()!;
    getFileCache.mockImplementation(file => file.path === target
      ? { frontmatter: { aliases: ['Atlas'] }, links: [] } : original(file));
  }
  plugin.settings.retrieval.topK = 2;
  await chat.sendMessage(question);
  const answer = await chat.sendMessageStreaming(query, vi.fn());
  expect(answer.sources[0].notePath).toBe(target);
  expect(calls[1][1].content).toContain('CURRENT SUBJECT');
  expect(calls[1][1].content.includes('CURRENT DUET')).toBe(compare);
  expect(answer.search?.followUp).toBe(compare);
  expect(api.searchSimilar).toHaveBeenCalledTimes(2);
  expect(api.searchSimilar.mock.calls[1][0].includes('Duet')).toBe(compare);
  expect(api.embedQuery).not.toHaveBeenCalled();
});

it.each(['links', 'frontmatterLinks', 'embeds'])('ranks late %s targets after deduplication within two extra reads', async kind => {
  const { chat, plugin, getFileCache, cachedRead, add } = await crowdedFolder();
  plugin.settings.retrieval.topK = 1;
  const early = Array.from({ length: 40 }, (_, i) => ({ link: add('Navigation' + i, 'navigation') }));
  early.push(...Array(90).fill(early[0]));
  const late = add('DuetManualPlus', 'LATE TARGET');
  const extra = add('DuetGuide', 'SECOND TARGET');
  const links = [{ link: late + '#One' }, { link: late + '#Two' }, { link: extra }, { link: outside }, { link: excluded }];
  getFileCache.mockImplementation(file => file.path !== duet ? { links: [], frontmatter: {} } : {
    frontmatter: {}, links: kind === 'links' ? [...early, ...links] : early,
    frontmatterLinks: kind === 'frontmatterLinks' ? links : [], embeds: kind === 'embeds' ? links : [],
  });
  const answer = await chat.sendMessage(question);
  expect(answer.sources.map(s => s.notePath)).toEqual([duet, late, extra]);
  expect(cachedRead.mock.calls.map(([file]) => file.path)).toEqual([duet, late, extra]);
});

async function sectionFixture(headings: string[]) {
  const f = await fixture('chunks');
  const ids = headings.map((sectionHeading, i) => {
    const id = 'd' + i;
    f.storage.set('mock/chunks/' + id + '.json', JSON.stringify({
      chunkId: id, notePath: duet, noteTitle: f.files.get(duet)!.basename, sectionHeading,
      content: 'OLD VECTOR BODY', vector: [1, 0], dimensions: 2,
    }));
    return id;
  });
  f.storage.set('mock/chunks/index.json', JSON.stringify({
    version: '1.1.0', ...provider, totalChunks: ids.length, notes: { d: { path: duet, chunkIds: ids } },
  }));
  f.getFileCache.mockImplementation(file => ({
    frontmatter: file.path === duet ? { aliases: ['Duo'] } : {}, links: [],
  }));
  f.texts.set(duet, '## 시작\nLARGE PREFIX ' + 'x'.repeat(20000) + '\n## 협업\nCURRENT RESULT\n## 조건\nSECOND RESULT');
  f.plugin.settings.retrieval.topKChunks = headings.length;
  return f;
}

it.each([
  [false, 'Duet의 협업'], [true, 'Duet의 협업'], [true, 'Duo의 협업'],
] as const)('keeps the late matched section in a single slot with hybrid %s for %s', async (hybrid, query) => {
  const { chat, calls, api, cachedRead, plugin } = await sectionFixture(['협업']);
  plugin.settings.retrieval.hybridSearch = hybrid;
  vi.spyOn(costs, 'inputBudget').mockReturnValue(500);
  const answer = await chat.sendMessageStreaming(query, vi.fn());
  const context = calls[0][1].content;
  expect(context.includes('CURRENT RESULT')).toBe(true);
  expect(context).not.toMatch(/LARGE PREFIX|OLD VECTOR BODY|SECOND RESULT/);
  expect(answer.sources.map(s => s.sectionHeading)).toEqual(['협업']);
  const saved = await chat.loadSession(chat.getCurrentSession()!.id);
  expect(displayed(saved!.messages)).toContain(duet + '#협업 · chunk · included');
  expect(api.embedQuery).toHaveBeenCalledOnce();
  expect(api.searchSimilar).not.toHaveBeenCalled();
  expect(cachedRead).toHaveBeenCalledOnce();
});

it('preserves distinct matching sections once each for a pinned subject', async () => {
  const { chat, calls, cachedRead } = await sectionFixture(['협업', '조건', '협업', 'Removed']);
  const answer = await chat.sendMessage('Duet의 협업');
  expect(answer.sources.map(s => s.sectionHeading)).toEqual(['협업', '조건']);
  expect(calls[0][1].content.match(/CURRENT RESULT|SECOND RESULT/g)).toEqual(['CURRENT RESULT', 'SECOND RESULT']);
  expect(calls[0][1].content).not.toContain('LARGE PREFIX');
  expect(cachedRead).toHaveBeenCalledOnce();
});

it('uses a live section in the one slot left for a comparison when the first heading is stale', async () => {
  const { chat, calls } = await sectionFixture(['Removed', '협업']);
  await chat.sendMessage('Duet의 협업');
  const reply = await chat.sendMessage('그 기능은 Nicknames에도 있어?');
  expect(reply.sources.map(s => s.notePath)).toEqual([alias, duet]);
  expect(reply.sources[1].sectionHeading).toBe('협업');
  expect(calls[1][1].content).toContain('CURRENT RESULT');
  expect(calls[1][1].content).not.toContain('LARGE PREFIX');
});

it('bounds a missing-section fallback and marks it partial without citing a stale heading', async () => {
  const { chat, calls, plugin } = await sectionFixture(['Removed', 'Gone']);
  plugin.settings.retrieval.maxChunkTokens = 200;
  const answer = await chat.sendMessage('Duet의 협업');
  expect(answer.search?.references).toEqual([{ path: duet, via: 'chunk', status: 'partial' }]);
  expect(calls[0][1].content.length).toBeLessThan(1000);
  expect(calls[0][1].content).toContain('LARGE PREFIX');
  expect(displayed([answer])).toContain(duet + ' · chunk · partial');
});

it.each([true, false])('keeps only the current section when a stale section also hits, stale first %s', async staleFirst => {
  const { chat, calls, storage, cachedRead, plugin } = await fixture('chunks');
  plugin.settings.retrieval.hybridSearch = false;
  const index = JSON.parse(storage.get('mock/chunks/index.json')!);
  index.notes = { 3: { path: unrelated, chunkIds: staleFirst ? ['gone', '3'] : ['3', 'gone'] } };
  storage.set('mock/chunks/index.json', JSON.stringify(index));
  storage.set('mock/chunks/gone.json', JSON.stringify({
    ...JSON.parse(storage.get('mock/chunks/3.json')!), sectionHeading: 'Removed', chunkId: 'gone',
  }));
  const answer = await chat.sendMessage('topic');
  expect(cachedRead).toHaveBeenCalledOnce();
  expect(calls[0][1].content.match(/Distractor/g)).toHaveLength(1);
  expect(answer.sources).toHaveLength(1);
  expect(answer.sources[0].sectionHeading).toBe('Intro');
  expect(answer.search?.references).toHaveLength(1);
});

it('does not save a failed scope check, provider error or failed save as a later topic', async () => {
  const { chat, api, plugin, adapter, calls } = await fixture('chunks');
  plugin.settings.retrieval.rerank = true;
  vi.mocked(plugin.aiService.generateText).mockImplementationOnce(async () => {
    api.settings.excludedFolders.push(duet);
    return { success: true, model: 'stub', text: '1,2', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  });
  await expect(chat.sendMessageStreaming(question, vi.fn())).rejects.toThrow('scope changed');
  const session = chat.getCurrentSession()!;
  expect(session.title).toBe('New Chat');
  expect(session.messages).toEqual([]);
  plugin.settings.retrieval.rerank = false;
  api.settings.excludedFolders.pop();
  await chat.sendMessage('Orbit은 뭐야?');
  vi.mocked(plugin.aiService.streamText).mockResolvedValueOnce({
    success: false, error: 'Mock failure', text: '', model: 'stub',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  });
  await expect(chat.sendMessageStreaming('Failed request', vi.fn())).rejects.toThrow('Mock failure');
  adapter.write.mockRejectedValueOnce(new Error('disk full'));
  await expect(chat.sendMessage('Failed write')).rejects.toThrow('disk full');
  const answer = await chat.sendMessage('그 기능은?');
  expect(answer.sources[0].notePath).toBe(alias);
  expect(JSON.stringify(calls[calls.length - 1])).not.toMatch(/Failed request|Failed write|CURRENT DUET/);
  const saved = await chat.loadSession(session.id);
  expect(saved!.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['Orbit은 뭐야?', '그 기능은?']);
});

it('does not read outside the current folder to collect historical source tags', async () => {
  const { plugin, chat, cachedRead } = await fixture();
  const reply = await chat.sendMessage(question);
  plugin.settings.retrieval.targetFolder = '01_Wiki2/';
  cachedRead.mockClear();
  await plugin['noteExportService']['collectSourceTags'](chat.getCurrentSession()!);
  expect(reply.sources.length).toBeGreaterThan(0);
  expect(cachedRead).not.toHaveBeenCalled();
});
