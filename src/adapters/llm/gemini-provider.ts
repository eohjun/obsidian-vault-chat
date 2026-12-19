import { buildGeminiBody, getGeminiGenerateUrl, getGeminiHeaders, parseGeminiResponse } from 'obsidian-llm-shared';
import { BaseProvider } from './base-provider';

export class GeminiProvider extends BaseProvider {
  readonly id = 'gemini';
  protected headers = getGeminiHeaders;
  protected build = buildGeminiBody;
  protected parse = parseGeminiResponse;

  protected url(model: string, stream: boolean): string {
    const url = getGeminiGenerateUrl(model, undefined, this.config.endpoint);
    return stream ? url.replace(/:generateContent$/, ':streamGenerateContent?alt=sse') : url;
  }
}
