import { renameSync } from 'fs';
import type { EmbeddingProviderInfo } from '../../core/domain/interfaces/i-embedding-gateway';
import { FileSystemAdapter, Plugin, normalizePath } from 'obsidian';
import type { ChunkEmbedding, ChunkIndex } from '../../core/domain/entities/chunk-embedding';
import { assertCompatible, createEmptyChunkIndex } from '../../core/domain/entities/chunk-embedding';
import type { IChunkRepository } from '../../core/domain/interfaces/i-chunk-repository';

const CHUNKS_FOLDER = 'chunks';
const INDEX_FILE = 'index.json';

export class ChunkEmbeddingRepository implements IChunkRepository {
  private readonly basePath: string;

  constructor(private readonly plugin: Plugin) {
    // Store in plugin's data folder: .obsidian/plugins/vault-chat/chunks/
    const pluginDir = (this.plugin.manifest as any).dir ?? `${this.plugin.app.vault.configDir}/plugins/${this.plugin.manifest.id}`;
    this.basePath = normalizePath(`${pluginDir}/${CHUNKS_FOLDER}`);
  }

  async initialize(): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    if (!(await adapter.exists(this.basePath))) {
      await adapter.mkdir(this.basePath);
    }
  }

  async save(chunk: ChunkEmbedding): Promise<void> {
    const filePath = this.chunkPath(chunk.chunkId);
    await this.plugin.app.vault.adapter.write(
      filePath,
      JSON.stringify(chunk)
    );
  }

  async findByChunkId(chunkId: string): Promise<ChunkEmbedding | null> {
    const filePath = this.chunkPath(chunkId);
    const adapter = this.plugin.app.vault.adapter;
    if (!(await adapter.exists(filePath))) return null;
    let content: string;
    try {
      content = await adapter.read(filePath);
    } catch (error) {
      // A committed update may retire this immutable file after the existence check.
      if (!(await adapter.exists(filePath))) return null;
      throw error;
    }
    return JSON.parse(content) as ChunkEmbedding;
  }

  async findByNoteId(noteId: string): Promise<ChunkEmbedding[]> {
    const index = await this.getIndex();
    const entry = index.notes[noteId];
    if (!entry) return [];

    const results: ChunkEmbedding[] = [];
    for (const chunkId of entry.chunkIds) {
      const chunk = await this.findByChunkId(chunkId);
      if (chunk) results.push(chunk);
    }
    return results;
  }

  async findAll(expected: EmbeddingProviderInfo, includePath?: (path: string) => boolean): Promise<ChunkEmbedding[]> {
    const index = await this.getIndex();
    assertCompatible(index, expected);
    const ids: string[] = [];
    for (const entry of Object.values(index.notes)) {
      if (!includePath || includePath(entry.path)) ids.push(...entry.chunkIds);
    }

    // Limit concurrent adapter reads and preserve index order for tied scores.
    const results: ChunkEmbedding[] = [];
    const batchSize = 8;
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = await Promise.all(
        ids.slice(i, i + batchSize).map(id => this.findByChunkId(id))
      );
      for (const chunk of batch) {
        if (chunk) results.push(chunk);
      }
    }
    return results;
  }

  async delete(chunkId: string): Promise<void> {
    const filePath = this.chunkPath(chunkId);
    const adapter = this.plugin.app.vault.adapter;
    if (await adapter.exists(filePath)) {
      await adapter.remove(filePath);
    }
  }

  async getIndex(): Promise<ChunkIndex> {
    const indexPath = normalizePath(`${this.basePath}/${INDEX_FILE}`);
    const adapter = this.plugin.app.vault.adapter;

    if (!(await adapter.exists(indexPath))) {
      return createEmptyChunkIndex();
    }

    const content = await adapter.read(indexPath);
    return JSON.parse(content) as ChunkIndex;
  }

  async updateIndex(index: ChunkIndex, beforeCommit: () => void): Promise<void> {
    const adapter = this.plugin.app.vault.adapter as FileSystemAdapter;
    const indexPath = normalizePath(`${this.basePath}/${INDEX_FILE}`);
    const temp = `${indexPath}.${crypto.randomUUID()}.tmp`;
    try {
      await adapter.write(temp, JSON.stringify(index, null, 2));
      // Desktop only. Keep the unload check and atomic replacement in one JS turn.
      beforeCommit();
      renameSync(adapter.getFullPath(temp), adapter.getFullPath(indexPath));
    } catch (error) {
      if (await adapter.exists(temp)) await adapter.remove(temp);
      throw error;
    }
  }

  async count(): Promise<number> {
    const index = await this.getIndex();
    return index.totalChunks;
  }

  private chunkPath(chunkId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(chunkId) || chunkId.toLowerCase() === 'index') {
      throw new Error('Invalid chunk ID');
    }
    return normalizePath(`${this.basePath}/${chunkId}.json`);
  }
}
