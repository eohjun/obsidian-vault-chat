import type { AIProviderType } from 'obsidian-llm-shared';
import type { StreamCallback } from '../../core/domain/interfaces/i-ai-provider';

interface StreamEvent {
  type?: string;
  error?: { message?: string };
  choices?: { index?: number; delta?: { content?: string; refusal?: string }; finish_reason?: string }[];
  delta?: { type?: string; text?: string; stop_reason?: string };
  message?: { usage?: Record<string, number> };
  usage?: Record<string, number>;
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: Record<string, number>;
}

// Assemble visible deltas and terminal metadata for the same parsers used by JSON requests.
export async function readCompletionStream(
  response: Response, provider: AIProviderType, onToken: StreamCallback
): Promise<unknown> {
  if (!response.ok) throw new Error(`API error (${response.status})`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');

  let text = '';
  let finish: string | undefined;
  let messageStopped = false;
  const usage = {};
  function append(token?: string) {
    if (typeof token !== 'string' || !token) return;
    if (finish || messageStopped) throw new Error('Text after completion');
    text += token;
    onToken(token);
  }

  function consume(line: string) {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      if (!finish) throw new Error('Missing completion status');
      return;
    }
    const event: StreamEvent = JSON.parse(payload);
    if (event.error || event.type === 'error') throw new Error(event.error?.message || 'API error');
    if (provider === 'claude') {
      Object.assign(usage, event.message?.usage, event.usage);
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') append(event.delta.text);
      if (event.type === 'message_delta' && event.delta?.stop_reason) finish ??= event.delta.stop_reason;
      if (event.type === 'message_stop') messageStopped = true;
    } else if (provider === 'gemini') {
      Object.assign(usage, event.usageMetadata);
      if (event.promptFeedback?.blockReason) throw new Error('Gemini blocked: ' + event.promptFeedback.blockReason);
      const candidate = event.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (!part.thought) append(part.text);
      }
      if (candidate?.finishReason) finish ??= candidate.finishReason;
    } else {
      Object.assign(usage, event.usage);
      const choice = event.choices?.[0];
      if (choice?.index !== undefined && choice.index !== 0) return;
      if (choice?.delta?.refusal) throw new Error('Model refused request');
      append(choice?.delta?.content);
      if (choice?.finish_reason) finish ??= choice.finish_reason;
    }
  }

  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) consume(line.trim());
      if (done) {
        if (buffer) consume(buffer.trim());
        break;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (!finish || (provider === 'claude' && !messageStopped)) throw new Error('Incomplete stream');
  if (provider === 'claude') return { content: [{ type: 'text', text }], stop_reason: finish, usage };
  if (provider === 'gemini') {
    return { candidates: [{ content: { parts: [{ text }] }, finishReason: finish }], usageMetadata: usage };
  }
  return { choices: [{ message: { content: text }, finish_reason: finish }], usage };
}
