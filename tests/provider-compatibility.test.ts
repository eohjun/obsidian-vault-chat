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

async function loadSettings(saved: unknown) {
  const plugin = Object.assign(Object.create(VaultChatPlugin.prototype), {
    loadData: async () => saved, saveData: vi.fn(),
  });
  await plugin.loadSettings();
  expect(plugin.saveData).not.toHaveBeenCalled();
  return plugin.settings;
}

it('repairs incomplete, retired and cross-provider selections without overwriting saved keys', async () => {
  const model = getModelsByProvider('claude').find(m => !m.deprecated && m.id !== AI_PROVIDERS.claude.defaultModel)!.id;
  const ai = {
    provider: 'claude', temperature: 0, apiKeys: { claude: 'fixture', other: 'keep' },
    models: { claude: model, openai: model, gemini: 'gemini-2.0-flash', other: 'keep' },
  };
  const settings = await loadSettings({ ai, retrieval: { topK: 2 } });
  expect(settings.ai).toEqual({ ...ai, models: { ...DEFAULT_SETTINGS.ai.models, claude: model, other: 'keep' } });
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
    mock.mockResolvedValueOnce({ status: 401 } as never);
    expect(await service.testApiKey(id)).toBe(false);
    mock.mockRejectedValueOnce(new Error('offline'));
    await expect(service.testApiKey(id)).rejects.toThrow();
  });

  it(id + ' sends the same shared model and parameters over JSON and SSE', async () => {
    const messages = [{ role: 'user' as const, content: 'question' }];
    const json = id === 'openai' ? { choices: [{ message: { content: 'ok' } }] }
      : id === 'claude' ? { content: [{ type: 'text', text: 'ok' }] }
        : { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
    const event = id === 'openai' ? { choices: [{ delta: { content: 'ok' } }] }
      : id === 'claude' ? { type: 'content_block_delta', delta: { text: 'ok' } } : json;
    vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, json } as never);
    expect((await service.generateText(messages)).text).toBe('ok');
    const request = vi.mocked(requestUrl).mock.calls[0][0] as RequestInit & { url: string };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('data: ' + JSON.stringify(event) + '\n\n'));
    vi.stubGlobal('fetch', fetchMock);
    const token = vi.fn();
    expect((await service.streamText(messages, token)).text).toBe('ok');
    expect(token).toHaveBeenCalledWith('ok');
    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(request.body));
    expect(init?.headers).toEqual(request.headers);
    expect(JSON.stringify(init?.headers)).toContain(key);
    expect(JSON.parse(String(init?.body))).toEqual(id === 'gemini' ? body : { ...body, stream: true });
    if (id === 'gemini') {
      expect(request.url).toBe(config.endpoint + '/models/' + config.defaultModel + ':generateContent');
      expect(url).toBe(config.endpoint + '/models/' + config.defaultModel + ':streamGenerateContent?alt=sse');
    } else {
      expect(body.model).toBe(config.defaultModel);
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
