import { App } from 'obsidian';
import { allowsPath, EmbeddingPathPolicy } from './path-policy';
import type {
  IEmbeddingGateway,
  EmbeddingProviderInfo,
} from '../../core/domain/interfaces/i-embedding-gateway';

interface VaultEmbeddingsPluginAPI extends EmbeddingPathPolicy {
  // Vault Embeddings 0.3.3 exposes its runtime pause flag on the plugin instance.
  autoPaused?: boolean;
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
    const plugin = this.getPlugin();
    return !plugin || !allowsPath(plugin, path);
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
