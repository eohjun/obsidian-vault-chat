import { expect, it, vi } from 'vitest';
import type { Plugin } from 'obsidian';
import { VaultEmbeddingsRetriever } from '../src/adapters/retrieval/vault-embeddings-retriever';
import { ChunkEmbeddingRepository } from '../src/adapters/storage/chunk-embedding-repository';
import { ChunkSearchService } from '../src/core/application/services/chunk-search-service';
import { ChatService } from '../src/core/application/services/chat-service';
import { mergeSettings } from '../src/settings';

const model = { provider: 'local', model: 'one', dimensions: 2 };
function fixture(ids?: string[]) {
  const notes = {
    inside: { path: 'Notes/sub/a.md', chunkIds: ids ?? ['first', 'second', 'missing', 'wrong', 'stale'] },
    sibling: { path: 'Notes-old/b.md', chunkIds: ['outside'] },
    excluded: { path: 'Notes/private/c.md', chunkIds: ['private'] },
  };
  const reads: string[] = [];
  let active = 0;
  let peak = 0;
  const adapter = {
    exists: async (path: string) => !path.endsWith('/missing.json'),
    read: async (path: string) => {
      if (path.endsWith('/index.json')) return JSON.stringify({ notes, ...model });
      const chunkId = path.split('/').pop()!.replace('.json', '');
      reads.push(chunkId);
      peak = Math.max(++active, peak);
      await new Promise(resolve => setTimeout(resolve, chunkId === 'first' ? 5 : 0));
      active--;
      const notePath = chunkId === 'outside' || chunkId === 'stale' ? notes.sibling.path
        : chunkId === 'private' ? notes.excluded.path : notes.inside.path;
      const vector = chunkId === 'wrong' ? [1, 0, 0] : [1, 0];
      return JSON.stringify({
        notePath, chunkId, noteId: 'id', noteTitle: 'a', sectionHeading: chunkId,
        vector, dimensions: vector.length, content: 'keyword',
      });
    },
  };
  const repo = new ChunkEmbeddingRepository({
    app: { vault: { adapter } }, manifest: { dir: 'mock' },
  } as unknown as Plugin);
  return { service: new ChunkSearchService(repo), reads, peak: () => peak };
}

it('prunes index paths before I/O and excludes incompatible vectors before hybrid scoring', async () => {
  const { service, reads, peak } = fixture();
  const results = await service.search([1, 0], {
    model,
    targetFolder: 'Notes', excludeFolders: ['Notes/private'], limit: 10, threshold: 0,
    hybridSearch: true, queryText: 'keyword',
  });
  expect(reads).toEqual(['first', 'second', 'wrong', 'stale']);
  expect(peak()).toBeGreaterThan(1);
  expect(results.map(r => r.chunkId)).toEqual(['first', 'second']);
  expect(results.map(r => r.similarity)).toEqual([1, 1]);
});

it('reads each source note once per chat turn while retaining both sections', async () => {
  const { service } = fixture();
  const settings = mergeSettings(null);
  Object.assign(settings.retrieval, { targetFolder: 'Notes/sub', chunkSearch: true });
  const reader = { readNote: vi.fn(async () => '## first\nOne\n## second\nTwo') };
  const chat = new ChatService(
    reader,
    { generateText: async () => ({ success: true, text: 'answer', usage: { inputTokens: 1000, outputTokens: 200 } }) } as never,
    {} as never,
    { deleteOldest: vi.fn(), save: vi.fn() } as never,
    settings, service,
    { isAvailable: () => true, embedText: async () => [1, 0], getProviderInfo: () => model },
  );
  for (const n of [1, 2]) {
    const message = await chat.sendMessage('question');
    expect(message.estimatedCostUSD).toBeCloseTo(0.0002, 8);
    expect(message.sources.map(s => s.sectionHeading)).toEqual(['first', 'second']);
    expect(reader.readNote).toHaveBeenCalledTimes(n);
    expect(reader.readNote).toHaveBeenLastCalledWith('Notes/sub/a.md');
  }
});

it('bounds concurrent chunk reads and preserves tie order across batches', async () => {
  const ids = Array.from({ length: 35 }, (_, i) => String(i));
  const { service, peak } = fixture(ids);
  const results = await service.search([1, 0], {
    model,
    targetFolder: 'Notes/sub', limit: 17, threshold: 0.5,
  });
  expect(peak()).toBe(8);
  expect(results.map(r => r.chunkId)).toEqual(ids.slice(0, 17));
});

it('applies top K after folder filtering while preserving order with one search', async () => {
  const ranked = Array.from({ length: 36 }, (_, i) => ({
    noteId: String(i), title: String(i), similarity: 1 - i / 100,
    notePath: (i < 24 ? 'Notes-old/' : 'Notes/') + i + '.md',
  }));
  const searchSimilar = vi.fn(async (query: string, options: { limit: number }) =>
    ranked.slice(0, options.limit)
  );
  const retriever = new VaultEmbeddingsRetriever({
    plugins: { getPlugin: () => ({ isConfigured: () => true, searchSimilar }) },
  } as never);
  const matches = await retriever.search('question', { targetFolder: 'Notes', limit: 10, threshold: 0.3 });
  expect(matches.map(m => m.title)).toEqual(ranked.slice(24, 34).map(m => m.title));
  expect(searchSimilar).toHaveBeenCalledOnce();
});
