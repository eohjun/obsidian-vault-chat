import { afterEach, expect, it, vi } from 'vitest';
import { requestUrl } from 'obsidian';
import { ClaudeProvider } from '../src/adapters/llm/claude-provider';
import { OpenAIProvider } from '../src/adapters/llm/openai-provider';
import { GeminiProvider } from '../src/adapters/llm/gemini-provider';
import { AIService } from '../src/core/application/services/ai-service';
import { RerankService } from '../src/core/application/services/rerank-service';
import { NoteExportService } from '../src/core/application/services/note-export-service';
import { createChatSession } from '../src/core/domain/entities/chat-session';
import { inputBudget, estimatedCost } from '../src/core/domain/constants/model-configs';
import { mergeSettings, migrateSettings } from '../src/settings';

vi.mock('obsidian', () => ({ requestUrl: vi.fn(), Platform: { isDesktopApp: true } }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const openai = new OpenAIProvider();
const claude = new ClaudeProvider();
const gemini = new GeminiProvider();
const messages = [{ role: 'user' as const, content: 'question' }];

function stream(events: unknown[]) {
  const body = events.map(e => 'data: ' + (typeof e === 'string' ? e : JSON.stringify(e))).join('\r\n\r\n');
  const bytes = new TextEncoder().encode(body);
  const response = new Response(new ReadableStream({
    start(controller) {
      const split = bytes.indexOf(0xed) + 1 || 3;
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    },
  }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
}

it('preserves visible split UTF-8, excludes thinking and accounts for separate Gemini reasoning', async () => {
  stream([
    { candidates: [{ content: { parts: [{ thought: true, text: 'internal' }, { text: '한' }, { text: '글' }] } }] },
    { candidates: [{ finishReason: 'STOP' }], usageMetadata: {
      promptTokenCount: 100, candidatesTokenCount: 2, thoughtsTokenCount: 10,
    } },
  ]);
  const tokens: string[] = [];
  const result = await gemini.streamText(messages, 'fixture', token => tokens.push(token));
  expect(result).toMatchObject({ success: true, text: '한글', usage: { inputTokens: 100, outputTokens: 12 } });
  expect(tokens.join('')).toBe('한글');
});

it('keeps only visible Claude text and accepts the final stop with cumulative usage', async () => {
  stream([
    { type: 'message_start', message: { usage: { input_tokens: 9 } } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', text: 'internal' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'visible' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ]);
  const token = vi.fn();
  const result = await claude.streamText(messages, 'fixture', token);
  expect(result).toMatchObject({ success: true, text: 'visible', usage: { inputTokens: 9, outputTokens: 30 } });
  expect(token).toHaveBeenCalledTimes(1);
});

const partial = { choices: [{ delta: { content: 'partial' } }] };
const claudeText = { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } };
it.each([
  { name: 'cut stream', provider: openai, events: [partial] },
  { name: 'missing finish', provider: openai, events: [partial, '[DONE]'] },
  { name: 'refusal', provider: openai, events: [partial, { choices: [{ delta: { refusal: 'no' }, finish_reason: 'stop' }] }] },
  { name: 'length', provider: openai, events: [partial, { choices: [{ finish_reason: 'length' }] }, '[DONE]'] },
  { name: 'Claude refusal', provider: claude, events: [claudeText, { type: 'message_delta', delta: { stop_reason: 'refusal' } }, { type: 'message_stop' }] },
  { name: 'Claude missing stop', provider: claude, events: [claudeText, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }] },
  { name: 'Gemini block', provider: gemini, events: [{ promptFeedback: { blockReason: 'SAFETY' } }] },
  { name: 'Gemini limit', provider: gemini, events: [{ candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'MAX_TOKENS' }] }] },
  { name: 'API error', provider: openai, events: [partial, { error: { message: 'unavailable' } }] },
])('rejects $name without returning partial text', async ({ provider, events }) => {
  stream(events);
  const result = await provider.streamText(messages, 'fixture', vi.fn());
  expect(result).toMatchObject({ text: '', success: false });
});

it('reserves output, caps inputs and applies migrated long-context pricing without quoting unknowns', () => {
  expect(inputBudget('openai', 'gpt-5.5')).toBe(922000);
  expect(inputBudget('claude', 'claude-opus-4-7')).toBe(1000000 - 8192);
  expect(inputBudget('gemini', 'gemini-3.1-pro-preview')).toBe(1048576 - 32768);
  expect(estimatedCost('openai', 'gpt-5.4', 300000, 1000)).toBeCloseTo(1.215);
  expect(estimatedCost('claude', 'claude-haiku-4-5', 110000, 1000)).toBeCloseTo(0.0575);
  expect(estimatedCost('gemini', 'gemini-2.5-pro', 100000, 1000)).toBeCloseTo(0.1575);
  expect(estimatedCost('openai', 'custom', 100, 30)).toBeUndefined();
  expect(estimatedCost('openai', 'gpt-6-luna', 0, 30)).toBeUndefined();
});

it('enforces the shared output cap and blocks an over-budget request before dispatch', async () => {
  vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, json: {
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }],
  } } as never);
  await gemini.generateText(messages, 'fixture', { model: 'gemini-3.1-pro-preview', maxTokens: 999999 });
  const req = vi.mocked(requestUrl).mock.calls[0][0] as { url: string; body: string };
  expect(req.url).toContain('/gemini-4-carbon:generateContent');
  expect(JSON.parse(req.body).generationConfig).toEqual({ maxOutputTokens: 32768 });
  const denied = await openai.generateText([{ role: 'user', content: 'a'.repeat(470000) }], 'fixture', { model: 'custom' });
  expect(denied.error).toContain('budget');
  expect(requestUrl).toHaveBeenCalledTimes(1);
});

it('routes reranking and export through the migrated model and refuses incomplete exports', async () => {
  const { ai } = mergeSettings(migrateSettings({ ai: {
    provider: 'openai', temperature: 0.3, models: { openai: 'gpt-5.5-pro' }, apiKeys: { openai: 'fixture' },
  } }));
  const service = new AIService(ai, new Map([['openai', openai]]));
  const createNote = vi.fn();
  const exporter = new NoteExportService({ createNote } as never, service, { outputFolder: 'Mock' });
  for (const choice of [
    { message: { content: '2,1' }, finish_reason: 'stop' },
    { message: { content: 'partial' }, finish_reason: 'length' },
    { message: { content: 'refused', refusal: 'no' }, finish_reason: 'stop' },
    { message: { content: 'unfinished' } },
  ]) vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, json: { choices: [choice] } } as never);
  const order = await new RerankService(service).rerank('query', [0, 1].map(index =>
    ({ index, title: 'title', sectionHeading: '', content: 'content' })));
  expect(order).toEqual([1, 0]);
  for (let i = 0; i < 3; i++) await expect(exporter.export(createChatSession())).rejects.toThrow('Failed to generate');
  expect(createNote).not.toHaveBeenCalled();
  expect(requestUrl).toHaveBeenCalledTimes(4);
  for (const [req] of vi.mocked(requestUrl).mock.calls) {
    const body = JSON.parse((req as { body: string }).body);
    expect(body.model).toBe('gpt-6.3-astra');
    expect(body.max_completion_tokens).toBe(16384);
    expect(body).not.toHaveProperty('reasoning_effort');
  }
});

it('validates the provider before dispatch without replacing a saved model from another catalog', async () => {
  const result = await openai.generateText(messages, 'fixture', { model: 'claude-haiku-5-5' });
  expect(result.success).toBe(false);
  expect(requestUrl).not.toHaveBeenCalled();
});

it('keeps OpenAI usage after the stop delta without counting reasoning twice', async () => {
  stream([partial, { choices: [{ finish_reason: 'stop' }] }, { choices: [], usage: {
    prompt_tokens: 10, completion_tokens: 6, completion_tokens_details: { reasoning_tokens: 3 },
  } }, '[DONE]']);
  const result = await openai.streamText(messages, 'fixture', vi.fn());
  expect(result).toMatchObject({ success: true, text: 'partial', usage: { inputTokens: 10, outputTokens: 6 } });
});
