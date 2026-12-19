import { App } from 'obsidian';
import { SourceNote } from '../../core/domain/entities/chat-message';
import {
  IRetrievalService,
  RetrievalOptions,
} from '../../core/domain/interfaces/i-retrieval-service';
import { VaultEmbeddingsUnavailableError } from '../../core/domain/errors/ai-errors';
import { allowsPath, EmbeddingPathPolicy } from '../embedding/path-policy';
import { inSearchFolder, searchFolder } from '../../core/domain/utils/search-path';

interface VaultEmbeddingsPlugin extends EmbeddingPathPolicy {
  isConfigured(): boolean;
  searchSimilar(
    query: string,
    options?: {
      limit?: number;
      threshold?: number;
      includeFolder?: string;
      excludeFolders?: string[];
    }
  ): Promise<
    Array<{
      noteId: string;
      notePath: string;
      title: string;
      similarity: number;
    }>
  >;
  embedQuery(text: string): Promise<number[]>;
  getProviderInfo(): { provider: string; model: string; dimensions: number } | null;
}

export class VaultEmbeddingsRetriever implements IRetrievalService {
  constructor(private readonly app: App) {}

  private getPlugin(): VaultEmbeddingsPlugin | null {
    const plugin = (this.app as any).plugins?.getPlugin?.('vault-embeddings');
    return plugin ?? null;
  }

  hasPathPolicy(): boolean {
    const plugin = this.getPlugin();
    return !!(plugin?.settings || plugin?.isPathAllowed);
  }

  isPathAllowed(path: string): boolean {
    const plugin = this.getPlugin();
    return !!plugin && allowsPath(plugin, path);
  }

  isAvailable(): boolean {
    const plugin = this.getPlugin();
    return plugin !== null && plugin.isConfigured();
  }

  async search(
    query: string,
    options: RetrievalOptions
  ): Promise<SourceNote[]> {
    const folder = searchFolder(options.targetFolder);
    const plugin = this.getPlugin();
    if (!plugin || !plugin.isConfigured()) {
      throw new VaultEmbeddingsUnavailableError();
    }

    // 0.3.3 ignores includeFolder. Filter before the local top K on either API.
    const results = await plugin.searchSimilar(query, {
      includeFolder: folder,
      limit: Number.MAX_SAFE_INTEGER,
      threshold: options.threshold,
    });

    return results
      .filter(r => inSearchFolder(r.notePath, folder) && this.isPathAllowed(r.notePath))
      .slice(0, options.limit)
      .map((r) => ({
        notePath: r.notePath,
        title: r.title,
        similarity: r.similarity,
      }));
  }
}
