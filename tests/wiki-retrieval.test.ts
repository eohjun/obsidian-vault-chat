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
  return { chat: plugin['chatService'], plugin, calls, api, adapter, storage, cachedRead, getFileCache, texts };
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
