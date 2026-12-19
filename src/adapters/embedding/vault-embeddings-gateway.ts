import { App, normalizePath } from 'obsidian';
import type {
  IEmbeddingGateway,
  EmbeddingProviderInfo,
} from '../../core/domain/interfaces/i-embedding-gateway';

interface VaultEmbeddingsPluginAPI {
  // Vault Embeddings 0.3.3 exposes its runtime pause flag on the plugin instance.
  autoPaused?: boolean;
  settings?: { autoEmbed?: boolean; excludedFolders?: string[] };
  isConfigured(): boolean;
  embedQuery(text: string): Promise<number[]>;
  getProviderInfo(): { provider: string; model: string; dimensions: number } | null;
}

export class VaultEmbeddingsGateway implements IEmbeddingGateway {
  constructor(private readonly app: App) {}

  private getPlugin(): VaultEmbeddingsPluginAPI | null {
    const plugin = (this.app as any).plugins?.getPlugin?.('vault-embeddings');
    return plugin ?? null;
  }

  isAvailable(): boolean {
    const plugin = this.getPlugin();
    return plugin !== null && plugin.isConfigured();
  }

  canAutoEmbed(path: string): boolean {
    const plugin = this.getPlugin();
    return plugin?.settings?.autoEmbed === true && !plugin.autoPaused &&
      plugin.isConfigured() && !this.isExcluded(path);
  }

  isExcluded(path: string): boolean {
    const normalized = normalizePath(path);
    return this.getPlugin()?.settings?.excludedFolders?.some(folder => {
      const excluded = normalizePath(folder);
      return normalized === excluded || normalized.startsWith(excluded + '/');
    }) ?? false;
  }

  async embedText(text: string, notePath?: string): Promise<number[]> {
    const plugin = this.getPlugin();
    if (!plugin || !plugin.isConfigured()) {
      throw new Error('Vault Embeddings plugin is not available');
    }
    if (notePath && this.isExcluded(notePath)) throw new Error('Note excluded from embedding');
    return plugin.embedQuery(text);
  }

  getProviderInfo(): EmbeddingProviderInfo | null {
    const plugin = this.getPlugin();
    if (!plugin) return null;
    return plugin.getProviderInfo();
  }
}
