import { buildOpenAIBody, getOpenAIHeaders, parseOpenAIResponse } from 'obsidian-llm-shared';
import { BaseProvider } from './base-provider';

export class OpenAIProvider extends BaseProvider {
  readonly id = 'openai';
  protected headers = getOpenAIHeaders;
  protected build = buildOpenAIBody;
  protected parse = parseOpenAIResponse;

  protected url(): string {
    return `${this.config.endpoint}/chat/completions`;
  }
}
