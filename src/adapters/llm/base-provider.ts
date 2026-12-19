import { requestUrl } from 'obsidian';
import {
  AI_PROVIDERS, getModelConfig, migrateModelId,
  type AIProviderType, type LLMMessage, type LLMCompletionResponse,
} from 'obsidian-llm-shared';
import type { IAIProvider, AIRequestOptions, StreamCallback } from '../../core/domain/interfaces/i-ai-provider';
import { GeminiKeyCheckError } from '../../core/domain/errors/ai-errors';
import { inputBudget } from '../../core/domain/constants/model-configs';
import { estimateTokens } from '../../core/domain/utils/token-estimator';
import { readCompletionStream } from './stream-response';

export abstract class BaseProvider implements IAIProvider {
  abstract readonly id: AIProviderType;
  protected abstract headers(apiKey: string): Record<string, string>;
  protected abstract url(model: string, stream: boolean): string;
  protected abstract build(messages: LLMMessage[], model: string, options: AIRequestOptions): Record<string, unknown>;
  protected abstract parse(raw: unknown): LLMCompletionResponse;

  get config() {
    return AI_PROVIDERS[this.id];
  }

  async testApiKey(apiKey: string): Promise<boolean> {
    const response = await requestUrl({
      url: `${this.config.endpoint}/models`,
      method: 'GET',
      headers: this.headers(apiKey),
      throw: false,
    });
    if (response.status === 401 || response.status === 403) return false;
    if (this.id === 'gemini' && response.status === 400) {
      // Obsidian parses response.json lazily and may throw for non-JSON errors.
      let details: unknown;
      try {
        details = response.json?.error?.details;
      } catch {
        throw new GeminiKeyCheckError();
      }
      if (Array.isArray(details) && details.some(detail => detail?.reason === 'API_KEY_INVALID')) return false;
      throw new GeminiKeyCheckError();
    }
    if (response.status !== 200 || !Array.isArray(this.id === 'gemini' ? response.json?.models : response.json?.data)) {
      throw new Error('Model listing failed');
    }
    return true;
  }

  protected fetchStream(url: string, headers: Record<string, string>, body: string): Promise<Response> {
    return fetch(url, { method: 'POST', headers, body });
  }

  generateText(messages: LLMMessage[], apiKey: string, options?: AIRequestOptions) {
    return this.complete(messages, apiKey, options);
  }

  streamText(messages: LLMMessage[], apiKey: string, onToken: StreamCallback, options?: AIRequestOptions) {
    return this.complete(messages, apiKey, options, onToken);
  }

  private async complete(
    messages: LLMMessage[], apiKey: string, options: AIRequestOptions = {}, onToken?: StreamCallback
  ): Promise<LLMCompletionResponse> {
    const model = migrateModelId(this.id, options.model || this.config.defaultModel);
    try {
      const config = getModelConfig(model);
      if (config && config.provider !== this.id) throw new Error('Choose a model for the selected provider');
      const budget = inputBudget(this.id, model, options.maxTokens);
      if (messages.reduce((sum, m) => sum + estimateTokens(m.content), 0) > budget) {
        throw new Error('Estimated input exceeds the model budget');
      }
      const body = this.build(messages, model, options);
      const url = this.url(model, !!onToken);
      const headers = this.headers(apiKey);
      let raw: unknown;
      if (onToken) {
        if (this.id !== 'gemini') body.stream = true;
        if (this.id === 'openai') body.stream_options = { include_usage: true };
        const response = await this.fetchStream(url, headers, JSON.stringify(body));
        raw = await readCompletionStream(response, this.id, onToken);
      } else {
        const response = await requestUrl({ url, method: 'POST', headers, body: JSON.stringify(body), throw: false });
        if (response.status >= 400) throw new Error(`API error (${response.status})`);
        raw = response.json;
      }

      const result = this.parse(raw);
      const data = raw as {
        stop_reason?: string;
        candidates?: { finishReason?: string }[];
        choices?: { finish_reason?: string }[];
      };
      const finish = this.id === 'claude' ? data?.stop_reason
        : this.id === 'gemini' ? data?.candidates?.[0]?.finishReason : data?.choices?.[0]?.finish_reason;
      if (result.success && !finish) {
        return { ...result, model, success: false, text: '', error: 'Missing completion status' };
      }
      return { ...result, model: result.model || model };
    } catch (error) {
      let message = error instanceof Error ? error.message : 'An unknown error occurred';
      if (message === 'API error (429)') message = 'Rate limit exceeded. Please try again later.';
      if (/^API error \((401|403)\)$/.test(message)) message = 'Invalid API key or unauthorized access.';
      if (/timeout|ETIMEDOUT/i.test(message)) message = 'Request timed out.';
      return {
        success: false, text: '', model,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: message,
      };
    }
  }
}
