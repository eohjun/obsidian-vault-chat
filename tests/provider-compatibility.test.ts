import { afterEach, expect, it, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import { AI_PROVIDERS, getModelsByProvider } from 'obsidian-llm-shared';
import VaultChatPlugin from '../src/main';
import { DEFAULT_SETTINGS } from '../src/settings';
import { ClaudeProvider } from '../src/adapters/llm/claude-provider';
import { OpenAIProvider } from '../src/adapters/llm/openai-provider';
import { GeminiProvider } from '../src/adapters/llm/gemini-provider';
import { AIService } from '../src/core/application/services/ai-service';

vi.mock('obsidian', async (load) => ({
  ...await load<typeof import('obsidian')>(),
  requestUrl: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function loadSettings(saved: unknown, expectedSave?: unknown) {
  const plugin = Object.assign(Object.create(VaultChatPlugin.prototype), {
    loadData: async () => saved, saveData: vi.fn(),
  });
  await plugin.loadSettings();
  if (expectedSave) {
    expect(plugin.saveData).toHaveBeenCalledTimes(1);
    expect(plugin.saveData).toHaveBeenCalledWith(expectedSave);
  } else {
    expect(plugin.saveData).not.toHaveBeenCalled();
  }
  return plugin.settings;
}

it('migrates only provider-matched IDs without overwriting keys or unrecognized values', async () => {
  const model = getModelsByProvider('claude').find(m => !m.deprecated && m.id !== AI_PROVIDERS.claude.defaultModel)!.id;
  const ai = {
    provider: 'claude', temperature: 0, apiKeys: { claude: 'fixture', other: 'keep' },
    models: { claude: model, openai: model, gemini: 'gemini-2.0-flash', other: 'keep' },
  };
  const saved = { ai, retrieval: { topK: 2 }, other: ['retained'] };
  const migrated = { ...ai, models: { ...ai.models, gemini: 'gemini-3.5-flash-lite' } };
  const settings = await loadSettings(saved, { ...saved, ai: migrated });
  expect(settings.ai).toEqual(migrated);
  expect(settings.retrieval).toEqual({ ...DEFAULT_SETTINGS.retrieval, topK: 2 });
  expect(ai.models.gemini).toBe('gemini-2.0-flash');
  expect((await loadSettings({ ai: { models: {} } })).ai.models).toEqual(DEFAULT_SETTINGS.ai.models);
  const fresh = await loadSettings(null);
  expect(fresh.ai.models).not.toBe(DEFAULT_SETTINGS.ai.models);
  expect(fresh.ai.apiKeys).not.toBe(DEFAULT_SETTINGS.ai.apiKeys);
});

it('keeps unsupported providers inactive instead of routing to another keyed provider', async () => {
  const { ai } = await loadSettings({ ai: { provider: 'grok', apiKeys: { openai: 'fixture' } } });
  const service = new AIService(ai, new Map([['openai', new OpenAIProvider()]]));
  expect((await service.generateText([])).success).toBe(false);
  expect(requestUrl).not.toHaveBeenCalled();
});

for (const provider of [new OpenAIProvider(), new ClaudeProvider(), new GeminiProvider()]) {
  const id = provider.id;
  const config = AI_PROVIDERS[id];
  const key = 'mock-only';
  const service = new AIService({
    ...DEFAULT_SETTINGS.ai, provider: id, apiKeys: { [id]: key },
  }, new Map([[id, provider]]));

  it(id + ' tests via model listing without generation or false success on outage', async () => {
    const mock = vi.mocked(requestUrl);
    mock.mockResolvedValueOnce({ status: 200, json: { data: [], models: [] } } as never);
    expect(await service.testApiKey(id)).toBe(true);
    const [request] = mock.mock.calls[0];
    expect(request).toMatchObject({ url: config.endpoint + '/models', method: 'GET' });
    expect(request).not.toHaveProperty('body');
    expect(request).not.toHaveProperty('headers.anthropic-dangerous-direct-browser-access');
    mock.mockResolvedValueOnce({ status: 401 } as never);
    expect(await service.testApiKey(id)).toBe(false);
    mock.mockRejectedValueOnce(new Error('offline'));
    await expect(service.testApiKey(id)).rejects.toThrow();
  });

  it(id + ' sends the same shared model and parameters over JSON and SSE', async () => {
    const messages = [{ role: 'user' as const, content: 'question' }];
    const json = id === 'openai' ? { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }
      : id === 'claude' ? { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }
        : { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] };
    const events = id === 'openai' ? [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]
      : id === 'claude' ? [
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
      ] : [json];
    vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, json } as never);
    expect((await service.generateText(messages)).text).toBe('ok');
    const request = vi.mocked(requestUrl).mock.calls[0][0] as RequestInit & { url: string };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')));
    vi.stubGlobal('fetch', fetchMock);
    const token = vi.fn();
    expect((await service.streamText(messages, token)).text).toBe('ok');
    expect(token).toHaveBeenCalledWith('ok');
    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(request.body));
    expect(request.headers).not.toHaveProperty('anthropic-dangerous-direct-browser-access');
    if (id === 'claude') {
      expect(init?.redirect).toBe('error');
      expect(init?.credentials).toBe('omit');
      expect(init?.headers).toEqual({ ...request.headers, 'anthropic-dangerous-direct-browser-access': 'true' });
    } else {
      expect(init?.headers).toEqual(request.headers);
      expect(init?.redirect).toBeUndefined();
    }
    expect(JSON.stringify(init?.headers)).toContain(key);
    const streamBody = JSON.parse(String(init?.body));
    expect(streamBody).toEqual(id === 'gemini' ? body : {
      ...body, stream: true, ...(id === 'openai' ? { stream_options: { include_usage: true } } : {}),
    });
    if (id === 'gemini') {
      expect(body.generationConfig).toEqual({ maxOutputTokens: 4096 });
      expect(request.url).toBe(config.endpoint + '/models/' + config.defaultModel + ':generateContent');
      expect(url).toBe(config.endpoint + '/models/' + config.defaultModel + ':streamGenerateContent?alt=sse');
    } else {
      expect(body.model).toBe(config.defaultModel);
      expect(body).not.toHaveProperty('temperature');
      if (id === 'openai') {
        expect(body).toMatchObject({ max_completion_tokens: 8192, reasoning_effort: 'none' });
      } else {
        expect(body).toMatchObject({ max_tokens: 4096, thinking: { type: 'adaptive' } });
        expect(init?.headers).toMatchObject({ 'anthropic-version': '2026-10-21' });
      }
      expect(url).toBe(config.endpoint + (id === 'openai' ? '/chat/completions' : '/messages'));
      expect(request.url).toBe(url);
    }
  });
}

it('rejects a Gemini safety stop even after an earlier token', async () => {
  const events = [
    { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
    { candidates: [{ finishReason: 'SAFETY' }] },
  ];
  const body = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
  const result = await new GeminiProvider().streamText([], 'mock-only', vi.fn());
  expect(result).toMatchObject({ success: false, text: '' });
  expect(result.error).toContain('SAFETY');
});

it('starts on shared defaults and preserves migrated tiers and Grok none through restart', async () => {
  expect((await loadSettings(null)).ai.models).toMatchObject({
    claude: 'claude-haiku-5-5', openai: 'gpt-6-luna', gemini: 'gemini-3.5-flash-lite',
  });
  const saved = { ai: {
    provider: 'openai', apiKeys: { openai: 'fixture', grok: 'unused' },
    models: { openai: 'gpt-5.4-mini', claude: 'claude-sonnet-4-6', gemini: 'gemini-2.5-pro',
      grok: 'grok-4-1-fast-non-reasoning', extra: 'keep' },
  }, export: { outputFolder: 'other' } };
  const migrated = { ...saved, ai: { ...saved.ai, grokReasoningEffort: 'none',
    models: { openai: 'gpt-6.1-terra', claude: 'claude-sonnet-5-5', gemini: 'gemini-helium',
      grok: 'grok-4.3', extra: 'keep' } } };
  const first = await loadSettings(saved, migrated);
  expect(first.ai).toMatchObject(migrated.ai);
  const second = await loadSettings(JSON.parse(JSON.stringify(migrated)));
  expect(second).toEqual(first);
});

it('keeps custom model IDs, encodes Gemini URLs and never sends the key in the URL', async () => {
  const custom = 'custom/a?x=1';
  const { ai } = await loadSettings({ ai: {
    provider: 'gemini', models: { gemini: custom }, apiKeys: { gemini: 'fixture' },
  } });
  const service = new AIService(ai, new Map([['gemini', new GeminiProvider()]]));
  vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, json: {
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
  } } as never);
  expect((await service.generateText([{ role: 'user', content: 'question' }])).success).toBe(true);
  expect(vi.mocked(requestUrl).mock.calls[0][0]).toMatchObject({
    url: AI_PROVIDERS.gemini.endpoint + '/models/' + encodeURIComponent(custom) + ':generateContent',
    headers: { 'x-goog-api-key': 'fixture' },
  });
});

it('distinguishes Gemini API_KEY_INVALID from other 400s without exposing response content', async () => {
  const mock = vi.mocked(requestUrl);
  const provider = new GeminiProvider();
  const body = (reason: string) => ({ status: 400, json: { error: {
    status: 'INVALID_ARGUMENT', message: 'fixture-only API_KEY_INVALID',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }],
  } } });
  mock.mockResolvedValueOnce(body('API_KEY_INVALID') as never);
  expect(await provider.testApiKey('fixture-only')).toBe(false);
  for (const response of [body('OTHER'), { status: 400, get json() { throw new Error('fixture-only'); } }]) {
    mock.mockResolvedValueOnce(response as never);
    await expect(provider.testApiKey('fixture-only')).rejects.toThrow(/^Gemini.*HTTP 400.*key could not be verified\.$/);
  }
});

it('restricts Claude streaming to desktop and the exact official Messages URL', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const provider = new ClaudeProvider();
  const { Platform } = await import('obsidian');
  const api = vi.spyOn(provider, 'config', 'get');
  try {
    for (const endpoint of ['https://api.anthropic.com.example.org/v1', 'http://api.anthropic.com/v1', 'https://api.anthropic.com/v1/other']) {
      api.mockReturnValue({ ...AI_PROVIDERS.claude, endpoint });
      expect((await provider.streamText([], 'mock-only', vi.fn())).success).toBe(false);
    }
    api.mockRestore();
    Object.assign(Platform, { isDesktopApp: false });
    expect((await provider.streamText([], 'mock-only', vi.fn())).success).toBe(false);
    Object.assign(Platform, { isDesktopApp: true });
    expect((await provider.streamText([], '', vi.fn())).success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    api.mockRestore();
    Object.assign(Platform, { isDesktopApp: true });
  }
});

it('reports Claude organization policy once without disclosing the body or retrying', async () => {
  const blocked = new Response(JSON.stringify({ error: {
    type: 'authentication_error', message: 'CORS requests are not allowed for this Organization fixture-only',
  } }), { status: 401 });
  const fetchMock = vi.fn().mockResolvedValue(blocked);
  vi.stubGlobal('fetch', fetchMock);
  const result = await new ClaudeProvider().streamText([], 'fixture-only', vi.fn());
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/organization or workspace/i);
  expect(result.error).not.toContain('fixture-only');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(requestUrl).not.toHaveBeenCalled();
});

it('keeps ordinary Claude authentication failures separate and never follows redirects', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response('untrusted body', { status: 401 }))
    .mockRejectedValueOnce(new TypeError('redirect fixture-only'));
  vi.stubGlobal('fetch', fetchMock);
  const provider = new ClaudeProvider();
  expect((await provider.streamText([], 'fixture-only', vi.fn())).error).toContain('Invalid API key');
  const redirected = await provider.streamText([], 'fixture-only', vi.fn());
  expect(redirected.success).toBe(false);
  expect(redirected.error).not.toContain('fixture-only');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.redirect).toBe('error');
  }
  expect(requestUrl).not.toHaveBeenCalled();
});
