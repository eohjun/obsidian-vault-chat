import {
  AIProviderType,
  LLMMessage,
  LLMCompletionResponse,
  buildGeminiBody,
  parseGeminiResponse,
} from 'obsidian-llm-shared';
import { BaseProvider, AIRequestOptions, StreamCallback } from './base-provider';

export class GeminiProvider extends BaseProvider {
  readonly id: AIProviderType = 'gemini';

  protected headers(apiKey: string): Record<string, string> {
    return { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
  }

  async generateText(
    messages: LLMMessage[],
    apiKey: string,
    options?: AIRequestOptions
  ): Promise<LLMCompletionResponse> {
    const model = options?.model || this.config.defaultModel;
    const url = `${this.config.endpoint}/models/${model}:generateContent`;
    const body = buildGeminiBody(messages, model, {
      maxTokens: options?.maxTokens ?? 4096,
      temperature: options?.temperature,
    });

    try {
      const raw = await this.makeRequest<unknown>(
        url,
        'POST',
        this.headers(apiKey),
        JSON.stringify(body)
      );
      return parseGeminiResponse(raw);
    } catch (error) {
      const normalized = this.normalizeError(error);
      return {
        success: false,
        text: '',
        model,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: normalized.message,
      };
    }
  }

  async streamText(
    messages: LLMMessage[],
    apiKey: string,
    onToken: StreamCallback,
    options?: AIRequestOptions
  ): Promise<LLMCompletionResponse> {
    const model = options?.model || this.config.defaultModel;
    const body = buildGeminiBody(messages, model, {
      maxTokens: options?.maxTokens ?? 4096,
      temperature: options?.temperature,
    });

    // Gemini streaming uses streamGenerateContent with alt=sse
    const url = `${this.config.endpoint}/models/${model}:streamGenerateContent?alt=sse`;

    try {
      const fullText = await this.streamSSE(
        url,
        this.headers(apiKey),
        JSON.stringify(body),
        onToken,
        (json) => {
          const data = JSON.parse(json);
          if (data.error || data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason) {
            const result = parseGeminiResponse(data);
            if (!result.success) throw new Error(result.error);
          }
          return data.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
        }
      );

      return {
        success: true,
        text: fullText,
        model,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
    } catch (error) {
      const normalized = this.normalizeError(error);
      return {
        success: false,
        text: '',
        model,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: normalized.message,
      };
    }
  }
}
