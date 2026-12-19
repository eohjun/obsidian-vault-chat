import { sameEmbeddingModel } from '../../domain/entities/chunk-embedding';
import type { EmbeddingProviderInfo } from '../../domain/interfaces/i-embedding-gateway';
import type { IChunkRepository } from '../../domain/interfaces/i-chunk-repository';
import { buildBM25Index, scoreAllBM25 } from '../../domain/utils/bm25';

export interface ChunkSearchResult {
  chunkId: string;
  noteId: string;
  notePath: string;
  noteTitle: string;
  sectionHeading: string;
  sectionIndex: number;
  headingLevel: number;
  indexedContent?: string;
  repeatedHeading: boolean;
  similarity: number;
}

export interface ChunkSearchOptions {
  model: EmbeddingProviderInfo;
  limit: number;
  threshold: number;
  targetFolder?: string;
  excludeFolders?: string[];
  allowed?: (path: string) => boolean;
  /** Enable hybrid search (vector + BM25). Requires chunks to have content field. */
  hybridSearch?: boolean;
  /** Weight for vector similarity in hybrid mode (0-1). Default: 0.7 */
  hybridAlpha?: number;
  /** Original query text, required for hybrid search */
  queryText?: string;
}

export class ChunkSearchService {
  constructor(private readonly chunkRepository: IChunkRepository) {}

  async fallbackReason(model: EmbeddingProviderInfo, allowed: (path: string) => boolean): Promise<string | null> {
    const index = await this.chunkRepository.getIndex();
    // Choose a single retrieval path before paying for a query embedding.
    if (!Object.values(index.notes).some(entry => entry.chunkIds.length > 0 && allowed(entry.path))) {
      return 'no indexed sections in scope';
    }
    if (!index.model || !index.provider) return 'unknown legacy model';
    return sameEmbeddingModel(index, model) ? null : 'embedding model or dimensions changed';
  }

  async search(
    queryVector: number[],
    options: ChunkSearchOptions
  ): Promise<ChunkSearchResult[]> {
    if (queryVector.length !== options.model.dimensions) throw new Error('Invalid query dimensions');
    const includePath = (path: string) =>
      (!options.allowed || options.allowed(path)) &&
      (options.targetFolder === undefined || path.startsWith(options.targetFolder + '/')) &&
      !options.excludeFolders?.some(folder => path.startsWith(folder + '/'));
    const allChunks = await this.chunkRepository.findAll(options.model, includePath);

    // Stale files may disagree with the index. BM25 must not revive incompatible vectors.
    const chunks = allChunks.filter(chunk =>
      includePath(chunk.notePath) && chunk.vector.length === queryVector.length
    );

    // Compute vector similarities
    const vectorScores = chunks.map((chunk) =>
      cosineSimilarity(queryVector, chunk.vector)
    );

    // Compute BM25 scores if hybrid mode enabled
    let finalScores: number[];

    if (
      options.hybridSearch &&
      options.queryText &&
      chunks.some((c) => c.content)
    ) {
      const alpha = options.hybridAlpha ?? 0.7;
      const documents = chunks.map((c) => c.content || '');
      const bm25Index = buildBM25Index(documents);
      const bm25Scores = scoreAllBM25(options.queryText, bm25Index);

      finalScores = vectorScores.map(
        (vs, i) => alpha * vs + (1 - alpha) * bm25Scores[i]
      );
    } else {
      finalScores = vectorScores;
    }

    // Count before thresholding. A sibling may not score but can still be mistaken
    // for the hit if the indexed passage was deleted and only its sibling remains.
    const headingCounts = new Map<string, number>();
    const headingKey = (chunk: typeof chunks[number]) => chunk.notePath + '\0' + chunk.sectionHeading;
    for (const chunk of chunks) {
      if (chunk.sectionIndex === undefined) continue;
      const key = headingKey(chunk);
      headingCounts.set(key, (headingCounts.get(key) ?? 0) + 1);
    }

    // Build results, filter by threshold, sort, and limit
    const results: ChunkSearchResult[] = [];
    for (let i = 0; i < chunks.length; i++) {
      if (finalScores[i] >= options.threshold) {
        results.push({
          chunkId: chunks[i].chunkId,
          noteId: chunks[i].noteId,
          notePath: chunks[i].notePath,
          noteTitle: chunks[i].noteTitle,
          sectionHeading: chunks[i].sectionHeading,
          sectionIndex: chunks[i].sectionIndex,
          headingLevel: chunks[i].headingLevel,
          indexedContent: chunks[i].content,
          repeatedHeading: (headingCounts.get(headingKey(chunks[i])) ?? 0) > 1,
          similarity: finalScores[i],
        });
      }
    }

    results.sort((a, b) => b.similarity - a.similarity);
    return results.slice(0, options.limit);
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 0 : dotProduct / denominator;
}
