import { Platform } from 'obsidian';
import { buildAnthropicBody, getAnthropicHeaders, parseAnthropicResponse } from 'obsidian-llm-shared';
import { BaseProvider } from './base-provider';

export class ClaudeProvider extends BaseProvider {
  readonly id = 'claude';
  protected headers = getAnthropicHeaders;
  protected build = buildAnthropicBody;
  protected parse = parseAnthropicResponse;

  protected async fetchStream(url: string, headers: Record<string, string>, body: string): Promise<Response> {
    if (!Platform.isDesktopApp || url !== 'https://api.anthropic.com/v1/messages' || !headers['x-api-key']?.trim()) {
      throw new Error('Claude streaming requires Obsidian desktop, the official Messages endpoint and your API key.');
    }

    // Browser access is scoped to this single request. Never forward credentials on redirects.
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'anthropic-dangerous-direct-browser-access': 'true' },
      redirect: 'error',
      credentials: 'omit',
      body,
    }).catch(() => {
      throw new Error('Claude streaming failed. Check network access and browser request policies.');
    });
    if (response.status === 401) {
      const data = await response.json().catch(() => null);
      if (data?.error?.type === 'authentication_error' &&
          typeof data.error.message === 'string' &&
          data.error.message.startsWith('CORS requests are not allowed for this Organization')) {
        throw new Error('Claude streaming is blocked by your organization or workspace. Contact your administrator.');
      }
    }
    return response;
  }

  protected url(): string {
    return `${this.config.endpoint}/messages`;
  }
}
