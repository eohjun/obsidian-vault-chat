import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import {
  AIProviderType,
  AI_PROVIDERS,
  getModelsByProvider,
} from 'obsidian-llm-shared';
import { GeminiKeyCheckError } from '../core/domain/errors/ai-errors';
import { SUPPORTED_PROVIDERS } from '../settings';
import type VaultChatPlugin from '../main';

export class VaultChatSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: VaultChatPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Vault Chat Settings' });

    this.renderAISection(containerEl);
    this.renderRetrievalSection(containerEl);
    this.renderChatSection(containerEl);
    this.renderExportSection(containerEl);
  }

  private renderAISection(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'AI Provider' });

    const providerOptions: Record<string, string> = {};
    for (const id of SUPPORTED_PROVIDERS) {
      providerOptions[id] = AI_PROVIDERS[id].displayName;
    }
    const currentProvider = this.plugin.settings.ai.provider;
    if (!SUPPORTED_PROVIDERS.includes(currentProvider)) {
      providerOptions[currentProvider] = 'Unsupported provider — choose another';
    }

    new Setting(containerEl)
      .setName('Provider')
      .setDesc('Select AI provider for chat responses')
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(providerOptions)
          .setValue(this.plugin.settings.ai.provider)
          .onChange(async (value) => {
            this.plugin.settings.ai.provider = value as AIProviderType;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    // API key
    if (!SUPPORTED_PROVIDERS.includes(currentProvider)) return;
    const providerConfig = AI_PROVIDERS[currentProvider];

    new Setting(containerEl)
      .setName(`${providerConfig.displayName} API Key`)
      .setDesc(`Enter your ${providerConfig.displayName} API key`)
      .addText((text) => {
        text.inputEl.type = 'password';
        text.inputEl.placeholder = providerConfig.apiKeyPrefix
          ? `${providerConfig.apiKeyPrefix}...`
          : 'Enter API key';
        text
          .setValue(this.plugin.settings.ai.apiKeys[currentProvider] || '')
          .onChange(async (value) => {
            this.plugin.settings.ai.apiKeys[currentProvider] = value;
            await this.plugin.saveSettings();
          });
      });

    // Model selector - use getModelsByProvider from obsidian-llm-shared
    const models = getModelsByProvider(currentProvider);
    const modelOptions: Record<string, string> = Object.create(null);
    const selected = this.plugin.settings.ai.models[currentProvider] || providerConfig.defaultModel;
    for (const model of models) {
      if (model.deprecated) continue;
      modelOptions[model.id] = `${model.displayName} ($${model.inputCostPer1M} / $${model.outputCostPer1M})`;
    }
    if (!modelOptions[selected]) modelOptions[selected] = `${selected} (custom, price unknown)`;

    new Setting(containerEl)
      .setName('Model')
      .setDesc('Standard USD per million input / output tokens. Long inputs may cost more.')
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(modelOptions)
          .setValue(selected)
          .onChange(async (value) => {
            this.plugin.settings.ai.models[currentProvider] = value;
            await this.plugin.saveSettings();
          })
      );

    // Test button
    new Setting(containerEl)
      .setName('Test Connection')
      .setDesc('Verify your API key works')
      .addButton((button) =>
        button
          .setButtonText('Test')
          .setCta()
          .onClick(async () => {
            button.setDisabled(true);
            button.setButtonText('Testing...');
            try {
              const ok = await this.plugin.aiService.testApiKey(currentProvider);
              new Notice(ok ? 'API key is valid!' : 'API key is invalid');
            } catch (error) {
              new Notice(error instanceof GeminiKeyCheckError ? error.message : 'Connection test failed');
            } finally {
              button.setDisabled(false);
              button.setButtonText('Test');
            }
          })
      );

    // Temperature
    new Setting(containerEl)
      .setName('Temperature')
      .setDesc('Used only by models that support temperature.')
      .addSlider((slider) =>
        slider
          .setLimits(0, 1, 0.1)
          .setValue(this.plugin.settings.ai.temperature)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.ai.temperature = value;
            await this.plugin.saveSettings();
          })
      );
  }

  private renderRetrievalSection(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'Retrieval' });

    new Setting(containerEl)
      .setName('Top K Notes')
      .setDesc('Number of relevant notes to include as context')
      .addSlider((slider) =>
        slider
          .setLimits(1, 20, 1)
          .setValue(this.plugin.settings.retrieval.topK)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.retrieval.topK = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Similarity Threshold')
      .setDesc('Minimum similarity score (0.0-1.0)')
      .addSlider((slider) =>
        slider
          .setLimits(0, 0.9, 0.05)
          .setValue(this.plugin.settings.retrieval.similarityThreshold)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.retrieval.similarityThreshold = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Target Folder')
      .setDesc('Folder to search for notes')
      .addText((text) =>
        text
          .setValue(this.plugin.settings.retrieval.targetFolder)
          .onChange(async (value) => {
            this.plugin.settings.retrieval.targetFolder = value;
            await this.plugin.saveSettings();
          })
      );

    // Chunk search settings
    containerEl.createEl('h4', { text: 'Chunk Search' });

    new Setting(containerEl)
      .setName('Enable Chunk Search')
      .setDesc(
        'Split notes into sections and search at section level for more precise results. Automatic updates require Auto-embed in Vault Embeddings.'
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.retrieval.chunkSearch)
          .onChange(async (value) => {
            this.plugin.settings.retrieval.chunkSearch = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.retrieval.chunkSearch) {
      new Setting(containerEl)
        .setName('Top K Chunks')
        .setDesc('Number of chunk results to include as context')
        .addSlider((slider) =>
          slider
            .setLimits(5, 30, 1)
            .setValue(this.plugin.settings.retrieval.topKChunks)
            .setDynamicTooltip()
            .onChange(async (value) => {
              this.plugin.settings.retrieval.topKChunks = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName('Hybrid Search (BM25 + Vector)')
        .setDesc(
          'Combine keyword matching with semantic search for better recall. Requires index rebuild to store chunk text.'
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.retrieval.hybridSearch)
            .onChange(async (value) => {
              this.plugin.settings.retrieval.hybridSearch = value;
              await this.plugin.saveSettings();
              this.display();
            })
        );

      if (this.plugin.settings.retrieval.hybridSearch) {
        new Setting(containerEl)
          .setName('Vector Weight (α)')
          .setDesc(
            'Balance between vector similarity (1.0) and keyword matching (0.0). Default: 0.7'
          )
          .addSlider((slider) =>
            slider
              .setLimits(0.1, 0.9, 0.1)
              .setValue(this.plugin.settings.retrieval.hybridAlpha)
              .setDynamicTooltip()
              .onChange(async (value) => {
                this.plugin.settings.retrieval.hybridAlpha = value;
                await this.plugin.saveSettings();
              })
          );
      }

      new Setting(containerEl)
        .setName('LLM Reranking')
        .setDesc(
          'Use LLM to reorder search results by relevance. Improves precision but adds one API call per query.'
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.retrieval.rerank)
            .onChange(async (value) => {
              this.plugin.settings.retrieval.rerank = value;
              await this.plugin.saveSettings();
            })
        );

      // Index Health Dashboard
      this.renderIndexDashboard(containerEl);

      new Setting(containerEl)
        .setName('Build Chunk Index')
        .setDesc('Note search works without a compatible chunk index. Building a new index re-embeds the target folder. Interrupted builds restart from the beginning and can incur repeat charges.')
        .addButton((button) =>
          button
            .setButtonText('Build Index')
            .setCta()
            .onClick(async () => {
              button.setDisabled(true);
              button.setButtonText('Building...');
              try {
                await this.plugin.buildChunkIndex();
                this.display(); // Refresh to update dashboard
              } catch (e) {
                new Notice(`Failed to build chunk index: ${e}`);
              } finally {
                button.setDisabled(false);
                button.setButtonText('Build Index');
              }
            })
        )
        .addButton((button) =>
          button
            .setButtonText('Clear Index')
            .setWarning()
            .onClick(async () => {
              await this.plugin.clearChunkIndex();
              this.display(); // Refresh to update dashboard
            })
        );
    }
  }

  private renderIndexDashboard(containerEl: HTMLElement): void {
    const dashboardEl = containerEl.createEl('div', { cls: 'vault-chat-index-dashboard' });
    dashboardEl.createEl('div', {
      cls: 'vault-chat-index-dashboard-loading',
      text: 'Loading index stats...',
    });

    this.plugin.getIndexStats().then((stats) => {
      dashboardEl.empty();
      if (!stats) {
        dashboardEl.createEl('div', { text: 'Index service not available' });
        return;
      }

      const { totalNotes, totalChunks, lastUpdated, notesInTargetFolder } = stats;
      const pending = notesInTargetFolder - totalNotes;

      // Status dot + label
      const statusEl = dashboardEl.createEl('div', { cls: 'vault-chat-index-status' });
      let dotCls: string;
      let statusText: string;
      if (totalChunks === 0) {
        dotCls = 'vault-chat-index-dot-gray';
        statusText = 'No index';
      } else if (pending <= 0) {
        dotCls = 'vault-chat-index-dot-green';
        statusText = 'Up to date';
      } else {
        dotCls = 'vault-chat-index-dot-yellow';
        statusText = `${pending} notes pending`;
      }
      statusEl.createEl('span', { cls: `vault-chat-index-dot ${dotCls}` });
      statusEl.createEl('span', { text: statusText });

      // Stats
      const statsEl = dashboardEl.createEl('div', { cls: 'vault-chat-index-stats' });
      statsEl.createEl('div', {
        cls: 'vault-chat-index-stat',
        text: `Indexed notes: ${totalNotes} / ${notesInTargetFolder}`,
      });
      statsEl.createEl('div', {
        cls: 'vault-chat-index-stat',
        text: `Total chunks: ${totalChunks.toLocaleString()}`,
      });
      if (lastUpdated) {
        statsEl.createEl('div', {
          cls: 'vault-chat-index-stat',
          text: `Last updated: ${lastUpdated.split('T')[0]}`,
        });
      }
    });
  }

  private renderChatSection(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'Chat' });

    new Setting(containerEl)
      .setName('Max History Turns')
      .setDesc('Number of previous turns sent to LLM')
      .addSlider((slider) =>
        slider
          .setLimits(2, 30, 1)
          .setValue(this.plugin.settings.chat.maxHistoryTurns)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.chat.maxHistoryTurns = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Max Sessions')
      .setDesc('Number of recent sessions to keep')
      .addSlider((slider) =>
        slider
          .setLimits(1, 20, 1)
          .setValue(this.plugin.settings.chat.maxSessions)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.chat.maxSessions = value;
            await this.plugin.saveSettings();
          })
      );
  }

  private renderExportSection(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: 'Export' });

    new Setting(containerEl)
      .setName('Output Folder')
      .setDesc('Folder for exported notes')
      .addText((text) =>
        text
          .setValue(this.plugin.settings.export.outputFolder)
          .onChange(async (value) => {
            this.plugin.settings.export.outputFolder = value;
            await this.plugin.saveSettings();
          })
      );
  }
}
