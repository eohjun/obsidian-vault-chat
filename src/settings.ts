import {
  AIProviderType,
  AI_PROVIDERS,
  migrateModelId,
  migrateModelSelection,
} from 'obsidian-llm-shared';

export interface VaultChatSettings {
  ai: {
    provider: AIProviderType;
    models: Record<string, string>;
    apiKeys: Record<string, string>;
    temperature: number;
    grokReasoningEffort?: 'none';
  };
  retrieval: {
    topK: number;
    similarityThreshold: number;
    targetFolder: string;
    chunkSearch: boolean;
    topKChunks: number;
    maxChunkTokens: number;
    hybridSearch: boolean;
    hybridAlpha: number;
    rerank: boolean;
  };
  chat: {
    maxHistoryTurns: number;
    maxSessions: number;
    examplePrompts: string[];
  };
  export: {
    outputFolder: string;
  };
}

export const DEFAULT_SETTINGS: VaultChatSettings = {
  ai: {
    provider: 'openai',
    models: {
      claude: AI_PROVIDERS.claude.defaultModel,
      openai: AI_PROVIDERS.openai.defaultModel,
      gemini: AI_PROVIDERS.gemini.defaultModel,
    },
    apiKeys: {},
    temperature: 0.7,
  },
  retrieval: {
    topK: 10,
    similarityThreshold: 0.3,
    targetFolder: '04_Zettelkasten',
    chunkSearch: false,
    topKChunks: 15,
    maxChunkTokens: 1500,
    hybridSearch: true,
    hybridAlpha: 0.7,
    rerank: false,
  },
  chat: {
    maxHistoryTurns: 10,
    maxSessions: 5,
    examplePrompts: [
      'What are the key themes across my recent notes?',
      'Summarize what I know about...',
      'Find connections between my notes on...',
      'What have I written about that relates to...',
    ],
  },
  export: {
    outputFolder: '03_Resources/Literature_Notes',
  },
};

export const SUPPORTED_PROVIDERS: AIProviderType[] = ['claude', 'openai', 'gemini'];

// Persist only known replacements. Do not expand defaults into existing data on load.
export function migrateSettings(saved: Partial<VaultChatSettings> | null) {
  const ai = saved?.ai;
  if (!ai?.models) return saved;
  const models = { ...ai.models };
  let changed = false;
  let grokEffort = ai.grokReasoningEffort;
  for (const [provider, id] of Object.entries(ai.models)) {
    if (typeof id !== 'string') continue;
    if (provider === 'grok' || provider === 'xai') {
      const selection = migrateModelSelection(provider, id);
      models[provider] = selection.model;
      if (selection.reasoningEffort) grokEffort = selection.reasoningEffort;
    } else {
      models[provider] = migrateModelId(provider, id);
    }
    if (models[provider] !== id) changed = true;
  }
  if (!changed) return saved;
  const migrated = { ...ai, models };
  if (grokEffort) migrated.grokReasoningEffort = grokEffort;
  return { ...saved, ai: migrated };
}

export function mergeSettings(saved: Partial<VaultChatSettings> | null): VaultChatSettings {
  const models = { ...DEFAULT_SETTINGS.ai.models, ...saved?.ai?.models };
  for (const provider of SUPPORTED_PROVIDERS) {
    if (typeof models[provider] !== 'string' || !models[provider]) {
      models[provider] = AI_PROVIDERS[provider].defaultModel;
    }
  }

  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    ai: {
      ...DEFAULT_SETTINGS.ai,
      ...saved?.ai,
      models,
      apiKeys: { ...saved?.ai?.apiKeys },
    },
    retrieval: { ...DEFAULT_SETTINGS.retrieval, ...saved?.retrieval },
    chat: { ...DEFAULT_SETTINGS.chat, ...saved?.chat },
    export: { ...DEFAULT_SETTINGS.export, ...saved?.export },
  };
}
