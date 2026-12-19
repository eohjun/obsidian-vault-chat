import {
  calculateCost, getEffectiveMaxTokens, getModelConfig, migrateModelId,
} from 'obsidian-llm-shared';

export { getModelConfig, getModelsByProvider, MODEL_CONFIGS } from 'obsidian-llm-shared';
export type { ModelConfig } from 'obsidian-llm-shared';

export function inputBudget(provider: string, model: string, maxTokens = 4096): number {
  const id = migrateModelId(provider, model);
  const config = getModelConfig(id);
  if (!config || config.provider !== provider) return 128000;
  const output = getEffectiveMaxTokens(id, maxTokens);
  return Math.min(config.maxInputTokens ?? Infinity, config.contextWindow - output);
}

export function estimatedCost(provider: string, model: string, input: number, output: number): number | undefined {
  const id = migrateModelId(provider, model);
  if (getModelConfig(id)?.provider !== provider || input <= 0 || output <= 0) return undefined;
  return calculateCost(id, input, output);
}
