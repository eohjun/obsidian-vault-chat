import { Plugin, WorkspaceLeaf, Notice, TFile, TAbstractFile } from 'obsidian';
import { inSearchFolder, normalizedFolder, searchFolder } from './core/domain/utils/search-path';
import { ProgressModal } from './ui/progress-modal';
import { VaultChatSettings, mergeSettings, migrateSettings } from './settings';
import { AIService } from './core/application/services/ai-service';
import { ChatService } from './core/application/services/chat-service';
import { NoteExportService } from './core/application/services/note-export-service';
import { MessageApplyService } from './core/application/services/message-apply-service';
import { ChunkEmbeddingService, INoteFileProvider, NoteFile } from './core/application/services/chunk-embedding-service';
import { ChunkSearchService } from './core/application/services/chunk-search-service';
import { VaultEmbeddingsRetriever } from './adapters/retrieval/vault-embeddings-retriever';
import { VaultEmbeddingsGateway } from './adapters/embedding/vault-embeddings-gateway';
import { SessionRepository } from './adapters/storage/session-repository';
import { ChunkEmbeddingRepository } from './adapters/storage/chunk-embedding-repository';
import { VaultReader } from './adapters/vault/vault-reader';
import { NoteWriter } from './adapters/vault/note-writer';
import { ChatView, VIEW_TYPE_VAULT_CHAT } from './ui/chat-view';
import { VaultChatSettingTab } from './ui/settings-tab';
import { ClaudeProvider } from './adapters/llm/claude-provider';
import { OpenAIProvider } from './adapters/llm/openai-provider';
import { GeminiProvider } from './adapters/llm/gemini-provider';

class ObsidianNoteFileProvider implements INoteFileProvider {
  constructor(
    private readonly app: import('obsidian').App,
    private readonly gateway: VaultEmbeddingsGateway
  ) {}

  getNotesInFolder(targetFolder: string, excludeFolders: string[]): NoteFile[] {
    const root = normalizedFolder(targetFolder);
    if (!root) return [];
    return this.app.vault
      .getMarkdownFiles()
      .filter((f) => {
        if (!inSearchFolder(f.path, root) || this.gateway.isExcluded(f.path)) return false;
        return !excludeFolders.some((ex) => f.path.startsWith(ex + '/'));
      })
      .map((f) => ({ path: f.path, basename: f.basename }));
  }
}

export default class VaultChatPlugin extends Plugin {
  settings!: VaultChatSettings;
  aiService!: AIService;
  private chatService!: ChatService;
  private noteExportService!: NoteExportService;
  private messageApplyService!: MessageApplyService;
  private retrievalService!: VaultEmbeddingsRetriever;
  chunkEmbeddingService?: ChunkEmbeddingService;
  private chunkSearchService?: ChunkSearchService;
  private embeddingGateway?: VaultEmbeddingsGateway;
  private chunkRepository?: ChunkEmbeddingRepository;
  private noteFileProvider?: ObsidianNoteFileProvider;

  private unloaded = false;
  private pending = new Map<string, ReturnType<typeof setTimeout>>();

  async onload(): Promise<void> {
    // 1. Settings
    await this.loadSettings();
    if (this.unloaded) return;

    // 2. Services
    const providers = new Map();
    providers.set('claude', new ClaudeProvider());
    providers.set('openai', new OpenAIProvider());
    providers.set('gemini', new GeminiProvider());
    this.aiService = new AIService(this.settings.ai, providers);
    this.retrievalService = new VaultEmbeddingsRetriever(this.app);
    const sessionRepository = new SessionRepository(this);

    const vaultReader = new VaultReader(this.app, path =>
      this.isInTargetFolder(path) &&
      this.retrievalService.isPathAllowed(path)
    );
    const noteWriter = new NoteWriter(this.app);

    // 3. Chunk search services
    this.embeddingGateway = new VaultEmbeddingsGateway(this.app);
    this.chunkRepository = new ChunkEmbeddingRepository(this);
    await this.chunkRepository.initialize();
    if (this.unloaded) return;

    this.chunkSearchService = new ChunkSearchService(this.chunkRepository);
    this.noteFileProvider = new ObsidianNoteFileProvider(this.app, this.embeddingGateway);
    this.chunkEmbeddingService = new ChunkEmbeddingService(
      this.chunkRepository,
      this.embeddingGateway,
      vaultReader,
      this.noteFileProvider
    );

    // 4. Chat service (with optional chunk search)
    this.chatService = new ChatService(
      vaultReader,
      this.aiService,
      this.retrievalService,
      sessionRepository,
      this.settings,
      this.chunkSearchService,
      this.embeddingGateway,
      () => new Notice(
        'Vault Chat is using note search because this folder has no compatible indexed chunks. Existing chunks are preserved.',
        8000
      )
    );
    this.noteExportService = new NoteExportService(
      noteWriter,
      this.aiService,
      this.settings.export,
      vaultReader
    );
    this.messageApplyService = new MessageApplyService(
      noteWriter,
      this.settings.export
    );

    // 5. View
    this.registerView(VIEW_TYPE_VAULT_CHAT, (leaf) =>
      new ChatView(
        leaf,
        this.chatService,
        this.noteExportService,
        this.retrievalService,
        this.messageApplyService,
        this.settings
      )
    );

    // 6. Commands
    this.addCommand({
      id: 'open-vault-chat',
      name: 'Open Vault Chat',
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: 'build-chunk-index',
      name: 'Build Chunk Index',
      callback: () => this.buildChunkIndex(),
    });

    this.addCommand({
      id: 'update-stale-chunks',
      name: 'Update Stale Chunks',
      callback: () => this.buildChunkIndex(true),
    });

    this.addCommand({
      id: 'clear-chunk-index',
      name: 'Clear Chunk Index',
      callback: () => this.clearChunkIndex(),
    });

    // 7. Ribbon
    this.addRibbonIcon('message-circle', 'Vault Chat', () =>
      this.activateView()
    );

    // 8. Settings tab
    this.addSettingTab(new VaultChatSettingTab(this.app, this));

    // 9. Vault events for incremental chunk updates
    // During startup Obsidian emits create for files already in the vault.
    this.app.workspace.onLayoutReady(() => {
      if (!this.unloaded) this.registerVaultEvents();
    });
  }

  onunload(): void {
    this.unloaded = true;
    this.cancelPending();
    this.chunkEmbeddingService?.dispose();
    this.aiService?.abort();
  }

  async loadSettings(): Promise<void> {
    const saved = await this.loadData();
    const migrated = migrateSettings(saved);
    this.settings = mergeSettings(migrated);
    if (migrated !== saved) await this.saveData(migrated);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.aiService.updateSettings(this.settings.ai);
    this.chatService.updateSettings(this.settings);
    this.noteExportService.updateSettings(this.settings.export);
    this.messageApplyService.updateSettings(this.settings.export);
  }

  async getIndexStats(): Promise<{
    totalChunks: number;
    totalNotes: number;
    lastUpdated: string | null;
    notesInTargetFolder: number;
  } | null> {
    if (!this.chunkEmbeddingService) return null;
    const stats = await this.chunkEmbeddingService.getStats();
    const notesInFolder = this.noteFileProvider
      ? this.noteFileProvider.getNotesInFolder(this.settings.retrieval.targetFolder, []).length
      : 0;
    return { ...stats, notesInTargetFolder: notesInFolder };
  }

  async buildChunkIndex(staleOnly = false): Promise<void> {
    if (!this.chunkEmbeddingService) {
      new Notice('Chunk embedding service not initialized');
      return;
    }

    const modal = new ProgressModal(this.app, 'Building Chunk Index');
    modal.open();

    try {
      const method = staleOnly ? 'updateStaleChunks' : 'buildIndex';
      const result = await this.chunkEmbeddingService[method](
        searchFolder(this.settings.retrieval.targetFolder),
        [],
        (progress) => {
          const pct = progress.total > 0
            ? (progress.completed / progress.total) * 100
            : 0;
          modal.updateProgress({
            current: progress.completed,
            total: progress.total,
            message: progress.currentNote
              ? `Processing: ${progress.currentNote}`
              : 'Preparing...',
            percentage: pct,
          });
        }
      );

      modal.setComplete(
        `Complete: ${result.embedded} chunks embedded, ${result.skipped} skipped`
      );
    } catch (e) {
      modal.setError(`Failed: ${e}`);
    }
  }

  private registerVaultEvents(): void {
    const vault = this.app.vault;
    const schedule = (file: TAbstractFile) => {
      if (!(file instanceof TFile) || file.extension !== 'md') return;
      const { path, basename } = file;
      this.cancelPending(path);
      const allowed = () => !this.unloaded && this.settings.retrieval.chunkSearch &&
        this.isInTargetFolder(path) && vault.getAbstractFileByPath(path) === file &&
        !!this.embeddingGateway?.canAutoEmbed(path);
      if (!allowed()) return;
      const timer = setTimeout(() => {
        this.pending.delete(path);
        if (!allowed()) return;
        void this.chunkEmbeddingService!.updateNote(path, basename, allowed).catch(() => {
          if (allowed()) console.warn('Vault Chat: automatic chunk update failed. Check the embedding model and index.');
        });
      }, 5000);
      this.pending.set(path, timer);
    };
    this.registerEvent(vault.on('create', schedule));
    this.registerEvent(vault.on('modify', schedule));
    this.registerEvent(vault.on('delete', file => {
      if (file instanceof TFile) this.moveOrRemove(file.path);
    }));
    this.registerEvent(vault.on('rename', (file, oldPath) => {
      if (!(file instanceof TFile)) return;
      this.moveOrRemove(oldPath, file);
      schedule(file);
    }));
  }

  private cancelPending(path?: string): void {
    if (path !== undefined) {
      clearTimeout(this.pending.get(path));
      this.pending.delete(path);
      return;
    }
    this.pending.forEach(timer => clearTimeout(timer));
    this.pending.clear();
  }

  private moveOrRemove(path: string, file?: TFile): void {
    this.cancelPending(path);
    if (this.unloaded || !this.settings.retrieval.chunkSearch ||
        !path.endsWith('.md') || !this.isInTargetFolder(path)) return;
    const service = this.chunkEmbeddingService!;
    const operation = file?.extension === 'md' && this.isInTargetFolder(file.path)
      ? service.renameNote(path, file.path, file.basename)
      : service.deleteNote(path);
    void operation.catch(() => {
      if (!this.unloaded) new Notice('Vault Chat could not update the chunk index after a move or deletion.');
    });
  }

  private isInTargetFolder(path: string): boolean {
    return inSearchFolder(path, normalizedFolder(this.settings.retrieval.targetFolder));
  }

  async clearChunkIndex(): Promise<void> {
    if (!this.chunkEmbeddingService) return;
    this.cancelPending();
    try {
      await this.chunkEmbeddingService.clearIndex();
      new Notice('Chunk index cleared');
    } catch {
      new Notice('Could not clear the chunk index.');
    }
  }

  private async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_VAULT_CHAT)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({
          type: VIEW_TYPE_VAULT_CHAT,
          active: true,
        });
        leaf = rightLeaf;
      }
    }
    if (leaf) {
      workspace.revealLeaf(leaf);
    }
  }
}
