import { buildAnthropicBody, getAnthropicHeaders, parseAnthropicResponse } from 'obsidian-llm-shared';
import { BaseProvider } from './base-provider';

export class ClaudeProvider extends BaseProvider {
  readonly id = 'claude';
  protected headers = getAnthropicHeaders;
  protected build = buildAnthropicBody;
  protected parse = parseAnthropicResponse;

  protected url(): string {
    return `${this.config.endpoint}/messages`;
  }
}
