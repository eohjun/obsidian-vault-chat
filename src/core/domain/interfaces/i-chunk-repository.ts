import type { EmbeddingProviderInfo } from './i-embedding-gateway';
import type { ChunkEmbedding, ChunkIndex } from '../entities/chunk-embedding';

export interface IChunkRepository {
  initialize(): Promise<void>;
  save(chunk: ChunkEmbedding): Promise<void>;
  findByChunkId(chunkId: string): Promise<ChunkEmbedding | null>;
  findByNoteId(noteId: string): Promise<ChunkEmbedding[]>;
  findAll(expected: EmbeddingProviderInfo, includePath?: (path: string) => boolean): Promise<ChunkEmbedding[]>;
  delete(chunkId: string): Promise<void>;
  getIndex(): Promise<ChunkIndex>;
  updateIndex(index: ChunkIndex, beforeCommit: () => void): Promise<void>;
  count(): Promise<number>;
}
