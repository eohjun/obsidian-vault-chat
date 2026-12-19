import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TFile } from 'obsidian';
import VaultChatPlugin from '../src/main';
import { ChunkEmbeddingRepository } from '../src/adapters/storage/chunk-embedding-repository';

const a = 'Notes/A.md';
const b = 'Notes/B.md';
const two = '## One\n' + 'word '.repeat(100) + '\n## Two\n' + 'word '.repeat(100);
const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

async function fixture(legacy = false) {
  const root = mkdtempSync(join(tmpdir(), 'vault-chat-test-'));
  roots.push(root);
  const full = (path: string) => join(root, path);
  const adapter = {
    getFullPath: full,
    list: async (path: string) => ({ files: readdirSync(full(path)).map(name => path + '/' + name) }),
    exists: async (path: string) => existsSync(full(path)),
    mkdir: async (path: string) => mkdirSync(full(path), { recursive: true }),
    read: async (path: string) => readFileSync(full(path), 'utf8'),
    write: vi.fn(async (path: string, value: string) => writeFileSync(full(path), value)),
    remove: vi.fn(async (path: string) => unlinkSync(full(path))),
  };
  const snapshot = () => Object.fromEntries(readdirSync(full('mock/chunks')).map(
    name => [name, readFileSync(full('mock/chunks/' + name), 'utf8')]
  ));
  const provider = { provider: 'local', model: 'one', dimensions: legacy ? 3072 : 2 };
  if (legacy) {
    const chunkId = '1dddbfad__0';
    await adapter.mkdir('mock/chunks');
    await adapter.write('mock/chunks/index.json', JSON.stringify({
      version: '1.0.0', dimensions: 3072, totalChunks: 1, lastUpdated: '2026-01-01',
      notes: { '1dddbfad': { path: a, noteContentHash: 'old', chunkIds: [chunkId] } },
    }));
    await adapter.write('mock/chunks/' + chunkId + '.json', JSON.stringify({
      chunkId, dimensions: 3072, notePath: a, content: 'stale section', vector: Array(3072).fill(1),
    }));
  }
  const initial = legacy ? snapshot() : undefined;
  const api = {
    autoPaused: false,
    settings: { autoEmbed: true, excludedFolders: [] as string[] },
    isConfigured: () => true, getProviderInfo: () => provider,
    searchSimilar: vi.fn(async (query: string, options: { limit: number }) => [
      ...Array.from({ length: 24 }, (_, i) => ({
        noteId: String(i), notePath: 'Notes-old/' + i + '.md', title: 'Other', similarity: 1,
      })),
      { noteId: 'in', notePath: b, title: 'B', similarity: 0.9 },
    ].slice(0, options.limit)),
    embedQuery: vi.fn(async (text: string) => [text.length, 0]),
  };
  const contents = new Map<string, string>([[a, 'alpha'], [b, 'beta']]);
  const files = new Map([...contents.keys()].map(path => [path, Object.assign(new TFile(), {
    path, basename: path.slice(6, -3), extension: 'md',
  })]));
  const handlers = new Map<string, (file: TFile, old?: string) => void>();
  let ready!: () => void;
  const plugin = Object.assign(new VaultChatPlugin({} as never, {} as never), {
    app: {
      plugins: { getPlugin: () => api },
      workspace: { onLayoutReady: (cb: () => void) => { ready = cb; } },
      vault: {
        adapter, on: (name: string, cb: (file: TFile) => void) => handlers.set(name, cb),
        getMarkdownFiles: () => [...files.values()],
        getAbstractFileByPath: (path: string) => files.get(path),
        cachedRead: (file: TFile) => contents.get(file.path) ?? null,
      },
    },
    manifest: { dir: 'mock' },
    loadData: async () => ({ retrieval: { chunkSearch: true, targetFolder: 'Notes' } }),
    saveData: vi.fn(), registerEvent: vi.fn(), registerView: vi.fn(), addCommand: vi.fn(),
    addRibbonIcon: vi.fn(), addSettingTab: vi.fn(),
  });
  await plugin.onload();
  const service = plugin.chunkEmbeddingService!;
  const repo = new ChunkEmbeddingRepository(plugin);
  const emit = (name: string, path: string, old?: string) => handlers.get(name)?.(files.get(path)!, old);
  return { plugin, api, provider, contents, files, adapter, snapshot, initial, service, repo, emit, ready: () => ready() };
}

const query = 'Duet의 장비';
const first = 'WRONG_FIRST ' + 'older '.repeat(60);
const last = 'LIVE_ANSWER ' + 'equipment '.repeat(60);
const repeated = '## 실험\n' + first + '\n## 실험\n' + last;

async function indexExperiments(markdown: string, both = false) {
  const f = await fixture();
  const path = 'Notes/Duet.md';
  f.files.set(path, Object.assign(new TFile(), { path, basename: 'Duet', extension: 'md' }));
  f.contents.set(path, markdown);
  f.plugin.settings.retrieval.similarityThreshold = 0.65;
  f.api.embedQuery.mockImplementation(async text =>
    text === query || text.includes('LIVE_ANSWER') || both ? [1, 0] : [0, 1]);
  expect((await f.service.updateNote(path, 'Duet')).embedded).toBe(2);
  const stored = await f.repo.findAll(f.provider);
  expect(stored.map(c => c.sectionIndex)).toEqual([0, 1]);
  expect(stored.map(c => c.vector)).toEqual([both ? [1, 0] : [0, 1], [1, 0]]);
  const generate = vi.spyOn(f.plugin.aiService, 'generateText').mockResolvedValue({
    success: true, text: 'answer', model: 'offline', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
  const chat = f.plugin['chatService'];
  f.api.embedQuery.mockResolvedValue([1, 0]);
  const ask = async (current = markdown, question = query) => {
    f.contents.set(path, current);
    f.api.embedQuery.mockClear();
    generate.mockClear();
    const reply = await chat.sendMessage(question);
    expect(f.api.embedQuery).toHaveBeenCalledOnce();
    expect(f.api.embedQuery.mock.calls[0][0]).toContain(question);
    expect(generate).toHaveBeenCalledOnce();
    expect(f.api.searchSimilar).not.toHaveBeenCalled();
    expect(reply.search?.method).toBe('chunks');
    expect(reply.search?.vectorCandidates).toBe(both ? 2 : 1);
    return { reply, prompt: generate.mock.calls[0][0].map(m => m.content).join('\n') };
  };
  return { ask, path, chat, plugin: f.plugin, files: f.files };
}

it.each([
  ['distinct H2', '## 구형\n' + first + '\n## 실험\n' + last],
  ['repeated H2', repeated],
  ['H4 under different parents', '## 구형\n#### 실험\n' + first + '\n## 상세 설명\n#### 실험\n' + last],
  ['repeated H4', '## 상세 설명\n#### 실험\n' + first + '\n#### 실험\n' + last],
  ['reordered H2', repeated, '## 실험\n' + last + '\n## 실험\n' + first],
])('cites only the indexed live passage after updateNote for %s', async (kind, indexed, current = indexed) => {
  const { ask, path, chat } = await indexExperiments(indexed);
  const { reply, prompt } = await ask(current);
  expect(reply.sources.map(s => s.notePath)).toEqual([path]);
  expect(reply.search?.references[0].status).toBe('included');
  expect(prompt).toContain('LIVE_ANSWER');
  expect(prompt).not.toContain('WRONG_FIRST');
  if (kind.startsWith('repeated') || kind.startsWith('reordered')) {
    const occurrence = kind.startsWith('reordered') ? 1 : 2;
    expect(prompt).toContain('실험 (occurrence ' + occurrence + ')');
    const saved = await chat.loadSession(chat.getCurrentSession()!.id);
    expect(saved!.messages[1].search?.references[0]).toMatchObject({ path, occurrence, status: 'included' });
  }
});

it.each([
  ['edited', repeated.replace('LIVE_ANSWER', 'CHANGED')],
  ['removed', '## 실험\n' + first],
  ['duplicated', '## 실험\n' + last + '\n## 실험\n' + last],
  ['edited and moved', '## 실험\nCHANGED ' + last + '\n## 실험\n' + first],
])('omits the unresolved repeated heading for vector-only matches when the passage was %s', async (kind, current) => {
  const { ask, path, chat } = await indexExperiments(repeated);
  const { reply, prompt } = await ask(current, '장비');
  expect(reply.sources).toEqual([]);
  expect(prompt).not.toMatch(/WRONG_FIRST|LIVE_ANSWER|CHANGED/);
  expect(prompt).toContain('Ambiguous section');
  const saved = await chat.loadSession(chat.getCurrentSession()!.id);
  expect(saved!.messages[1].search?.references).toMatchObject([{ path, status: 'omitted' }]);
});

it.each(['title', 'alias'] as const)('recovers the fresh note once through its %s after both sections change', async via => {
  const { ask, path, chat, plugin, files } = await indexExperiments(repeated, true);
  plugin.settings.retrieval.rerank = true;
  const outside = 'Notes-old/Duet.md';
  files.set(outside, Object.assign(new TFile(), { path: outside, basename: 'Duet', extension: 'md' }));
  Object.assign(plugin.app, { metadataCache: {
    getFileCache: (file: TFile) => file.path === path
      ? { frontmatter: { aliases: ['Duo'], keywords: ['Duo', '장비'] } } : {},
  } });
  const read = vi.spyOn(plugin.app.vault, 'cachedRead');
  const updated = '---\nmeta: PRIVATE_META\n---\n## 실험\nCURRENT_FIRST\n## 실험\nCURRENT_LAST';
  const { reply, prompt } = await ask(updated, via === 'title' ? query : 'Duo의 장비');
  expect(read.mock.calls.map(([file]) => file.path)).toEqual([path]);
  expect(prompt.match(/CURRENT_FIRST|CURRENT_LAST/g)).toEqual(['CURRENT_FIRST', 'CURRENT_LAST']);
  expect(prompt).toContain('Do not identify a specific section');
  expect(prompt).not.toMatch(/WRONG_FIRST|LIVE_ANSWER|PRIVATE_META|Notes-old|#### 실험/);
  expect(reply.sources.map(s => [s.notePath, s.sectionHeading])).toEqual([[path, undefined]]);
  const saved = await chat.loadSession(chat.getCurrentSession()!.id);
  expect(saved!.messages[1].search?.references).toEqual([
    { path, via: 'chunk', sectionHeading: '실험', status: 'omitted' },
    { path, via: 'chunk', sectionHeading: '실험', status: 'omitted' },
    { path, via, status: 'included' },
  ]);
  plugin.settings.retrieval.maxChunkTokens = 200;
  const follow = await ask(updated + 'x'.repeat(9000) + 'BEYOND_LIMIT', '그 기능은?');
  expect(follow.reply.search?.followUp).toBe(true);
  expect(follow.reply.search?.references.slice(-1)).toEqual([{ path, via, status: 'partial' }]);
  expect(follow.prompt).toContain('CURRENT_FIRST');
  expect(follow.prompt).not.toContain('BEYOND_LIMIT');
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not recover an ambiguous note by keyword or when hybrid search is off', async () => {
  const { ask, plugin, path } = await indexExperiments(repeated);
  Object.assign(plugin.app, { metadataCache: {
    getFileCache: (file: TFile) => file.path === path ? { frontmatter: { keywords: ['gear'] } } : {},
  } });
  const current = repeated.replace('LIVE_ANSWER', 'EDITED');
  expect((await ask(current, 'gear')).reply.sources).toEqual([]);
  plugin.settings.retrieval.hybridSearch = false;
  expect((await ask(current)).reply.sources).toEqual([]);
});

it('keeps a valid sibling instead of adding a title fallback for an ambiguous section', async () => {
  const { ask } = await indexExperiments(repeated, true);
  const { reply, prompt } = await ask(repeated.replace('WRONG_FIRST', 'EDITED'));
  expect(reply.sources.map(s => s.sectionHeading)).toEqual(['실험']);
  expect(prompt).toContain('LIVE_ANSWER');
  expect(prompt).not.toContain('EDITED');
});

it('uses the normal context budget only while a whole-note chunk still has no H2', async () => {
  const { plugin, service, repo, provider, contents, api } = await fixture();
  contents.set(a, 'old input');
  await service.updateNote(a, 'A');
  expect((await repo.findAll(provider))[0].headingLevel).toBe(1);
  api.embedQuery.mockClear();
  const stream = vi.spyOn(plugin.aiService, 'streamText').mockResolvedValue({
    success: true, text: 'answer', model: 'offline', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
  const chat = plugin['chatService'];
  const text = '# A\n' + 'x'.repeat(12000) + '\nEND_ANSWER';
  contents.set(a, '---\nmeta: PRIVATE_META\n---\n' + text);
  const live = await chat.sendMessageStreaming('A의 장비', vi.fn());
  expect(live.search?.issues).toEqual([]);
  expect(live.search?.references).toEqual([{ path: a, via: 'chunk', status: 'included' }]);
  expect(live.sources[0].sectionHeading).toBeUndefined();
  const prompt = stream.mock.calls[0][0].map(m => m.content).join('\n');
  expect(prompt.includes('END_ANSWER')).toBe(true);
  expect(prompt).not.toMatch(/PRIVATE_META|old input|#### A|missing section/);
  contents.set(a, '## New section\n' + text);
  const changed = await chat.sendMessageStreaming('A의 장비', vi.fn());
  expect(changed.search?.issues).toContain('Using current note for missing section');
  expect(changed.search?.references[0].status).toBe('partial');
  expect(stream.mock.calls[1][0][1].content).not.toContain('END_ANSWER');
  expect(api.embedQuery).toHaveBeenCalledTimes(2);
});

it('retains both distinct hits under a repeated heading without duplicating either one', async () => {
  const { ask } = await indexExperiments(repeated, true);
  const { prompt } = await ask();
  expect(prompt.match(/WRONG_FIRST|LIVE_ANSWER/g)).toEqual(['WRONG_FIRST', 'LIVE_ANSWER']);
  expect(prompt).toContain('#### 실험 (occurrence 1)\nWRONG_FIRST');
  expect(prompt).toContain('#### 실험 (occurrence 2)\nLIVE_ANSWER');
});

it('uses the current text of an edited unique heading', async () => {
  const indexed = repeated.replace('## 실험', '## 구형');
  const { ask } = await indexExperiments(indexed);
  const { prompt } = await ask(indexed.replace('LIVE_ANSWER', 'LATEST_EDIT'));
  expect(prompt).toContain('LATEST_EDIT');
  expect(prompt).not.toMatch(/LIVE_ANSWER|WRONG_FIRST/);
});

it('ignores startup creates, then debounces create and modify independently per path', async () => {
  const { api, ready, emit, plugin, repo } = await fixture();
  vi.useFakeTimers();
  expect(plugin.registerEvent).not.toHaveBeenCalled();
  emit('create', a);
  await vi.advanceTimersByTimeAsync(6000);
  expect(api.embedQuery).not.toHaveBeenCalled();
  ready();
  emit('create', a);
  emit('modify', b);
  emit('modify', a);
  await vi.advanceTimersByTimeAsync(4999);
  expect(api.embedQuery).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(async () => expect(await repo.count()).toBe(2));
  expect(api.embedQuery).toHaveBeenCalledTimes(2);
  plugin.onunload();
});

it('keeps both concurrent updates and skips an identical queued update', async () => {
  const { service, api, repo, provider } = await fixture();
  await Promise.all([service.updateNote(a, 'A'), service.updateNote(b, 'B'), service.updateNote(a, 'A')]);
  expect.soft(api.embedQuery).toHaveBeenCalledTimes(2);
  expect((await repo.findAll(provider)).map(c => c.notePath).sort()).toEqual([a, b]);
});

it('preserves the previous index and vectors on embedding failure', async () => {
  const { service, api, contents, snapshot } = await fixture();
  await service.updateNote(a, 'A');
  const before = snapshot();
  contents.set(a, 'changed');
  api.embedQuery.mockRejectedValueOnce(new Error('offline'));
  await expect(service.updateNote(a, 'A')).rejects.toThrow('offline');
  expect(snapshot()).toEqual(before);
});

it('requires autoEmbed at schedule and dispatch, respects exclusions and cancels pending work', async () => {
  vi.useFakeTimers();
  const { api, ready, emit, plugin, service } = await fixture();
  const update = vi.spyOn(service, 'updateNote');
  ready();
  api.settings.autoEmbed = false;
  emit('create', a);
  api.settings.autoEmbed = true;
  api.settings.excludedFolders = ['Notes'];
  emit('modify', b);
  api.settings.excludedFolders = [];
  await vi.advanceTimersByTimeAsync(5000);
  emit('modify', a);
  api.settings.autoEmbed = false;
  await vi.advanceTimersByTimeAsync(5000);
  api.settings.autoEmbed = true;
  emit('modify', a);
  emit('delete', a);
  emit('modify', b);
  await plugin.clearChunkIndex();
  emit('modify', b);
  plugin.onunload();
  await vi.advanceTimersByTimeAsync(6000);
  expect(update).not.toHaveBeenCalled();
  expect(api.embedQuery).not.toHaveBeenCalled();
});

it('does not install listeners if the layout becomes ready after unload', async () => {
  const { ready, plugin } = await fixture();
  plugin.onunload();
  ready();
  expect(plugin.registerEvent).not.toHaveBeenCalled();
});

it('orders a build, edit, deletion and clear without resurrecting notes', async () => {
  const { repo, service, contents, provider, snapshot, api } = await fixture();
  api.embedQuery.mockImplementationOnce(async () => {
    contents.set(a, 'edited');
    return [1, 0];
  });
  await Promise.all([
    service.buildIndex('Notes', []),
    service.updateNote(a, 'A'),
    service.deleteNote(b),
  ]);
  expect((await repo.findAll(provider)).map(c => c.content)).toEqual(['# A\n\nedited']);
  expect(await repo.count()).toBe(1);
  expect(Object.keys(snapshot())).toHaveLength(2);
  await Promise.all([service.updateStaleChunks('Notes', []), service.clearIndex()]);
  expect(await repo.count()).toBe(0);
  expect(Object.keys(snapshot())).toEqual(['index.json']);
});

it('rolls back partial chunk writes, failed index swaps and failed deletion, then continues', async () => {
  const { service, contents, snapshot, adapter, repo } = await fixture();
  await service.updateNote(a, 'A');
  const before = snapshot();
  contents.set(a, two);
  const write = adapter.write.getMockImplementation()!;
  adapter.write.mockImplementationOnce(write).mockImplementationOnce(async (path, value) => {
    await write(path, value.slice(0, 5));
    throw new Error('disk full');
  });
  await expect(service.updateNote(a, 'A')).rejects.toThrow('disk full');
  expect(snapshot()).toEqual(before);
  const full = adapter.getFullPath;
  adapter.getFullPath = path => full(path.endsWith('.tmp') ? 'missing' : path);
  await expect(service.updateNote(a, 'A')).rejects.toThrow();
  await expect(service.deleteNote(a)).rejects.toThrow();
  await expect(service.clearIndex()).rejects.toThrow();
  expect(snapshot()).toEqual(before);
  adapter.getFullPath = full;
  await service.updateNote(a, 'A');
  expect(await repo.count()).toBe(2);
  expect(Object.keys(snapshot())).toHaveLength(3);
});

it('keeps the committed replacement if garbage collection fails', async () => {
  const { service, contents, adapter, repo, provider } = await fixture();
  await service.updateNote(a, 'A');
  contents.set(a, 'replacement');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    adapter.remove.mockRejectedValueOnce(new Error('locked'));
    await service.updateNote(a, 'A');
    expect(warning).toHaveBeenCalledOnce();
    expect((await repo.findAll(provider)).map(c => c.content)).toEqual(['# A\n\nreplacement']);
  } finally {
    warning.mockRestore();
  }
});

it('handles rename locally with autoEmbed off and preserves the original on failed moves', async () => {
  const { service, emit, ready, repo, api, provider, adapter, snapshot } = await fixture();
  await service.updateNote(a, 'A');
  const before = snapshot();
  adapter.write.mockRejectedValueOnce(new Error('disk full'));
  await expect(service.renameNote(a, b, 'B')).rejects.toThrow('disk full');
  expect(snapshot()).toEqual(before);
  api.settings.autoEmbed = false;
  ready();
  emit('rename', b, a);
  await service.deleteNote(a);
  expect((await repo.findAll(provider)).map(c => c.notePath)).toEqual([b]);
  emit('delete', b);
  await service.deleteNote(a);
  expect(await repo.count()).toBe(0);
  expect(api.embedQuery).toHaveBeenCalledOnce();
});

it.each(['model', 'provider', 'legacy'])('blocks incompatible %s writes and reads until successful explicit rebuild', async kind => {
  const { service, api, provider, adapter, snapshot, repo } = await fixture();
  await service.buildIndex('Notes', []);
  if (kind === 'legacy') {
    const index = await repo.getIndex();
    delete index.provider;
    delete index.model;
    index.version = '1.0.0';
    await adapter.write('mock/chunks/index.json', JSON.stringify(index));
  } else if (kind === 'model') provider.model = 'two';
  else provider.provider = 'other';
  const before = snapshot();
  api.embedQuery.mockClear();
  await expect(service.updateNote(a, 'A')).rejects.toThrow('Build Chunk Index');
  await expect(service.updateStaleChunks('Notes', [])).rejects.toThrow('Build Chunk Index');
  await expect(repo.findAll(provider)).rejects.toThrow('Build Chunk Index');
  expect(api.embedQuery).not.toHaveBeenCalled();
  api.embedQuery.mockResolvedValueOnce([1, 0]).mockRejectedValueOnce(new Error('offline'));
  await expect(service.buildIndex('Notes', [])).rejects.toThrow('offline');
  expect(snapshot()).toEqual(before);
  expect(await service.buildIndex('Notes', [])).toMatchObject({ embedded: 2 });
  expect(await repo.getIndex()).toMatchObject({ ...provider, totalChunks: 2 });
  expect(await repo.findAll(provider)).toHaveLength(2);
  expect(Object.keys(snapshot())).toHaveLength(3);
  expect(await service.updateStaleChunks('Notes', [])).toMatchObject({ skipped: 2 });
});

it('rejects model changes during embedding and invalid vectors before publication', async () => {
  const { service, provider, api, contents, snapshot } = await fixture();
  await service.updateNote(a, 'A');
  const before = snapshot();
  contents.set(a, two);
  api.embedQuery.mockImplementationOnce(async () => {
    provider.model = 'two';
    return [1, 0];
  });
  await expect(service.updateNote(a, 'A')).rejects.toThrow('model changed');
  provider.model = 'one';
  for (const result of [[0], [NaN, 1]]) {
    api.embedQuery.mockResolvedValueOnce(result);
    await expect(service.updateNote(a, 'A')).rejects.toThrow('Invalid embedding');
  }
  contents.delete(a);
  await expect(service.buildIndex('Notes', [])).rejects.toThrow('read note');
  expect(snapshot()).toEqual(before);
});

it('stops in-flight and queued work on unload, including during index staging', async () => {
  for (const phase of ['embedding', 'swap']) {
    const { plugin, service, api, contents, snapshot, adapter } = await fixture();
    await service.updateNote(a, 'A');
    const before = snapshot();
    contents.set(a, two);
    api.embedQuery.mockClear();
    if (phase === 'embedding') {
      api.embedQuery.mockImplementationOnce(async () => {
        plugin.onunload();
        return [1, 0];
      });
    } else {
      const write = adapter.write.getMockImplementation()!;
      adapter.write.mockImplementation(async (path, value) => {
        await write(path, value);
        if (path.endsWith('.tmp')) plugin.onunload();
      });
    }
    const active = service.updateNote(a, 'A');
    const queued = service.updateNote(b, 'B');
    await expect(active).rejects.toThrow('stopped');
    await expect(queued).rejects.toThrow('stopped');
    expect(api.embedQuery).toHaveBeenCalledTimes(phase === 'embedding' ? 1 : 2);
    expect(snapshot()).toEqual(before);
  }
});

it('rechecks automatic permission between sections and when queued work starts', async () => {
  const { service, api, contents, snapshot } = await fixture();
  await service.updateNote(a, 'A');
  const before = snapshot();
  contents.set(a, two);
  api.embedQuery.mockClear().mockImplementationOnce(async () => {
    api.settings.autoEmbed = false;
    return [1, 0];
  });
  const allowed = () => api.settings.autoEmbed;
  const results = await Promise.allSettled([
    service.updateNote(a, 'A', allowed),
    service.updateNote(b, 'B', allowed),
  ]);
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(api.embedQuery).toHaveBeenCalledOnce();
  expect(snapshot()).toEqual(before);
});

it('keeps legacy 3072-dimension chat usable via note search without reading or rewriting old vectors', async () => {
  const { plugin, api, emit, ready, snapshot, initial, adapter } = await fixture(true);
  const read = vi.spyOn(adapter, 'read');
  const result = { success: true, text: 'answer', model: 'offline', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const generate = vi.spyOn(plugin.aiService, 'generateText').mockResolvedValue(result);
  const stream = vi.spyOn(plugin.aiService, 'streamText').mockResolvedValue(result);
  emit('create', a);
  ready();
  expect(api.searchSimilar).not.toHaveBeenCalled();
  expect(api.embedQuery).not.toHaveBeenCalled();
  const chat = plugin['chatService'];
  const first = await chat.sendMessage('first');
  const second = await chat.sendMessageStreaming('second', vi.fn());
  expect(api.searchSimilar.mock.calls).toEqual(['first', 'second'].map(query => [
    query, { limit: Number.MAX_SAFE_INTEGER, threshold: 0.3, includeFolder: 'Notes' },
  ]));
  for (const message of [first, second]) {
    expect(message.sources).toEqual([{ notePath: b, title: 'B', similarity: 0.9 }]);
  }
  for (const messages of [generate.mock.calls[0][0], stream.mock.calls[0][0]]) {
    expect(messages[1].content).toContain('beta');
    expect(messages[1].content).not.toContain('stale section');
  }
  expect(api.embedQuery).not.toHaveBeenCalled();
  expect(read.mock.calls.filter(([path]) => path.startsWith('mock/chunks/'))).toEqual([
    ['mock/chunks/index.json'], ['mock/chunks/index.json'],
  ]);
  expect(snapshot()).toEqual(initial);
  expect(plugin.settings.retrieval.chunkSearch).toBe(true);
  plugin.onunload();
});

it.each(['cleared', 'different model', 'different provider', 'empty'])('uses one note search with the first match ranked 25th when the index is %s', async kind => {
  const { plugin, api, service, provider, snapshot } = await fixture();
  if (kind !== 'empty') await service.buildIndex('Notes', []);
  if (kind === 'cleared') await service.clearIndex();
  if (kind === 'different model') provider.model = 'two';
  if (kind === 'different provider') provider.provider = 'other';
  api.embedQuery.mockClear();
  const before = snapshot();
  const result = { success: true, text: 'answer', model: 'offline', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  vi.spyOn(plugin.aiService, 'streamText').mockResolvedValue(result);
  vi.spyOn(plugin.aiService, 'generateText').mockResolvedValue(result);
  const reply = kind === 'different model'
    ? await plugin['chatService'].sendMessage('question')
    : await plugin['chatService'].sendMessageStreaming('question', vi.fn());
  expect(reply.sources.map(s => s.notePath)).toEqual([b]);
  expect(api.searchSimilar).toHaveBeenCalledOnce();
  expect(api.embedQuery).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);
  plugin.onunload();
});

it('detects colliding note IDs at the end of a rebuild before charging for the first note', async () => {
  const { service, files, contents, api, provider, snapshot } = await fixture();
  await service.buildIndex('Notes', []);
  provider.model = 'two';
  const before = snapshot();
  for (const basename of ['Aa', 'BB']) {
    const path = 'Notes/' + basename + '.md';
    files.set(path, Object.assign(new TFile(), { path, basename, extension: 'md' }));
    contents.set(path, 'content');
  }
  api.embedQuery.mockClear();
  await expect(service.buildIndex('Notes', [])).rejects.toThrow('Conflicting note IDs');
  expect(snapshot()).toEqual(before);
  expect(api.embedQuery).not.toHaveBeenCalled();
});

it('honors runtime pause at schedule and dispatch and normalized exclusions without suppressing siblings', async () => {
  const { service, api, ready, emit, plugin } = await fixture();
  vi.useFakeTimers();
  const update = vi.spyOn(service, 'updateNote').mockResolvedValue({ embedded: 0, skipped: true });
  ready();
  api.autoPaused = true;
  emit('modify', a);
  api.autoPaused = false;
  await vi.advanceTimersByTimeAsync(5000);
  emit('modify', b);
  api.autoPaused = true;
  await vi.advanceTimersByTimeAsync(5000);
  api.autoPaused = false;
  api.settings.excludedFolders = ['Notes/'];
  emit('modify', a);
  await vi.advanceTimersByTimeAsync(5000);
  api.settings.excludedFolders = ['Notes//A.md', 'Notes-old/'];
  emit('create', a);
  emit('create', b);
  await vi.advanceTimersByTimeAsync(5000);
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0]).toBe(b);
  plugin.onunload();
});

it('retires zero-section notes only when the entire update succeeds', async () => {
  const { service, api, contents, snapshot, repo, provider } = await fixture();
  await service.buildIndex('Notes', []);
  const before = snapshot();
  contents.set(a, '## 참고 자료\nonly metadata');
  contents.set(b, 'updated');
  api.embedQuery.mockRejectedValueOnce(new Error('offline'));
  await expect(service.updateStaleChunks('Notes', [])).rejects.toThrow('offline');
  expect(snapshot()).toEqual(before);
  await service.updateStaleChunks('Notes', []);
  expect((await repo.findAll(provider)).map(c => c.notePath)).toEqual([b]);
  expect(Object.keys(snapshot())).toHaveLength(2);
  contents.set(b, '');
  await service.updateNote(b, 'B');
  expect(await repo.count()).toBe(0);
  expect(Object.keys(snapshot())).toEqual(['index.json']);
});

it('tolerates removal between exists and read but propagates other storage failures', async () => {
  const { service, repo, adapter } = await fixture();
  await service.updateNote(a, 'A');
  const id = Object.values((await repo.getIndex()).notes)[0].chunkIds[0];
  const read = vi.spyOn(adapter, 'read');
  read.mockRejectedValueOnce(new Error('permission denied'));
  await expect(repo.findByChunkId(id)).rejects.toThrow('permission denied');
  const original = read.getMockImplementation()!;
  read.mockImplementationOnce(async path => {
    await adapter.remove(path);
    return original(path);
  });
  expect(await repo.findByChunkId(id)).toBeNull();
});

it('checks exclusions before bulk indexing and again before each section leaves the vault', async () => {
  const { service, api, contents, snapshot } = await fixture();
  api.settings.excludedFolders = ['Notes//A.md'];
  await service.buildIndex('Notes', []);
  expect(api.embedQuery.mock.calls).toEqual([['# B\n\nbeta']]);
  const before = snapshot();
  contents.set(b, two);
  api.embedQuery.mockImplementationOnce(async () => {
    api.settings.excludedFolders = ['Notes/'];
    return [1, 0];
  });
  await expect(service.buildIndex('Notes', [])).rejects.toThrow('excluded');
  expect(api.embedQuery).toHaveBeenCalledTimes(2);
  expect(snapshot()).toEqual(before);
});

it('uses a trailing slash consistently for the dashboard, indexing and live events', async () => {
  const { plugin, service, contents, emit, ready, repo } = await fixture();
  plugin.settings.retrieval.targetFolder = 'Notes/';
  expect((await plugin.getIndexStats())?.notesInTargetFolder).toBe(2);
  expect((await service.buildIndex('Notes/', [])).embedded).toBe(2);
  vi.useFakeTimers();
  ready();
  contents.set(a, 'edited');
  emit('modify', a);
  await vi.advanceTimersByTimeAsync(5000);
  await service.deleteNote('Notes/absent.md');
  expect((await repo.findAll({ provider: 'local', model: 'one', dimensions: 2 })).some(c => c.content?.includes('edited'))).toBe(true);
});

it('keeps invalid target folders inert during layout, dashboard and vault events', async () => {
  const { plugin, service, api, ready, emit } = await fixture();
  const update = vi.spyOn(service, 'updateNote');
  plugin.settings.retrieval.targetFolder = '/';
  vi.useFakeTimers();
  ready();
  for (const value of ['/', '', 'Notes//', '../', 'Notes/../Notes', ' Notes']) {
    plugin.settings.retrieval.targetFolder = value;
    expect((await plugin.getIndexStats())?.notesInTargetFolder).toBe(0);
    emit('modify', a);
    await vi.advanceTimersByTimeAsync(5000);
  }
  expect(update).not.toHaveBeenCalled();
  expect(api.embedQuery).not.toHaveBeenCalled();
  plugin.onunload();
});
