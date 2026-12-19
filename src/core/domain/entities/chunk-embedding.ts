import type { EmbeddingProviderInfo } from '../interfaces/i-embedding-gateway';

export interface ChunkEmbedding {
  chunkId: string;
  noteId: string;
  notePath: string;
  noteTitle: string;
  sectionHeading: string;
  headingLevel: number;
  sectionIndex: number;
  contentHash: string;
  content?: string;
  vector: number[];
  dimensions: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChunkIndex {
  version: string;
  // Older indexes have only dimensions, which cannot identify a vector space.
  provider?: string;
  model?: string;
  totalChunks: number;
  lastUpdated: string;
  dimensions: number;
  notes: Record<
    string,
    {
      path: string;
      noteContentHash: string;
      chunkIds: string[];
      updatedAt: string;
    }
  >;
}

export function createChunkId(noteId: string, sectionIndex: number): string {
  return `${noteId}__${sectionIndex}__${crypto.randomUUID()}`;
}

export function sameEmbeddingModel(
  actual: Pick<ChunkIndex, 'provider' | 'model' | 'dimensions'> | null,
  expected: EmbeddingProviderInfo
): boolean {
  return !!expected.provider && !!expected.model && expected.dimensions > 0 &&
    actual?.provider === expected.provider && actual.model === expected.model &&
    actual.dimensions === expected.dimensions;
}

export function assertCompatible(index: ChunkIndex, expected: EmbeddingProviderInfo): void {
  if (Object.keys(index.notes).length && !sameEmbeddingModel(index, expected)) {
    throw new Error('Unknown or changed embedding model. Run Build Chunk Index to re-embed the target folder.');
  }
}

export function createEmptyChunkIndex(): ChunkIndex {
  return {
    version: '1.1.0',
    totalChunks: 0,
    lastUpdated: new Date().toISOString(),
    dimensions: 0,
    notes: {},
  };
}
