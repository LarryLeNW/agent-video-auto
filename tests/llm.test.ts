import { describe, expect, it } from 'vitest';
import { claudeLlm } from '../src/main/llm/anthropic';
import { openaiLlm } from '../src/main/llm/openai';
import { openrouterLlm } from '../src/main/llm/openrouter';
import { getTextLlm, TEXT_LLMS, textLlmOrDefault } from '../src/main/llm/registry';
import type { LlmContext } from '../src/main/llm/types';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Captures the one request the client makes and replies with `res`. */
function capture(res: Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const ctx: LlmContext = {
    secret: 'sk-test',
    signal: new AbortController().signal,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return res;
    }) as typeof fetch,
  };
  return { ctx, calls };
}
const body = (calls: { init?: RequestInit }[]) => JSON.parse(String(calls[0].init?.body));
const header = (calls: { init?: RequestInit }[], name: string) => new Headers(calls[0].init?.headers).get(name);

describe('registry', () => {
  it('lists the text providers and resolves by id', () => {
    expect(TEXT_LLMS.map((l) => l.info.id)).toEqual(['claude-text', 'openai-text', 'openrouter-text']);
    expect(getTextLlm('claude-text').info.label).toBe('Claude (Anthropic)');
    expect(getTextLlm('openrouter-text').info.label).toBe('OpenRouter');
    expect(() => getTextLlm('nope')).toThrow(/provider/);
    expect(textLlmOrDefault('bad').info.id).toBe('claude-text'); // unknown → first
    expect(claudeLlm.info.textVideo).toBeFalsy();
    expect(openaiLlm.info.textVideo).toBeFalsy();
  });
});

describe('Claude', () => {
  it('posts a Messages request and returns the joined text', async () => {
    const { ctx, calls } = capture(json({ content: [{ type: 'text', text: 'hi ' }, { type: 'text', text: 'there' }], stop_reason: 'end_turn' }));
    const out = await claudeLlm.generate({ model: 'claude-sonnet-5-5', prompt: 'p', json: true }, ctx);
    expect(out).toBe('hi there');
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(header(calls, 'x-api-key')).toBe('sk-test');
    expect(header(calls, 'anthropic-version')).toBe('2023-06-01');
    const sent = body(calls);
    expect(sent).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: expect.any(Number), messages: [{ role: 'user', content: 'p' }] });
    expect(sent.system).toContain('JSON');
  });

  it('maps refusal, truncation, overload and auth', async () => {
    const run = (res: Response) => claudeLlm.generate({ model: 'm', prompt: 'p', json: false }, capture(res).ctx);
    await expect(run(json({ content: [{ type: 'text', text: 'x' }], stop_reason: 'refusal' }))).rejects.toMatchObject({ code: 'content_policy' });
    await expect(run(json({ content: [{ type: 'text', text: 'x' }], stop_reason: 'max_tokens' }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(run(json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 529))).rejects.toMatchObject({ code: 'server' });
    await expect(run(json({ error: { type: 'authentication_error' } }, 401))).rejects.toMatchObject({ code: 'auth' });
  });

  it('refuses a clone (YouTube) request', async () => {
    await expect(
      claudeLlm.generate({ model: 'm', prompt: 'p', json: false, video: { url: 'https://youtu.be/a' } }, capture(json({})).ctx),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('lists model ids', async () => {
    const { ctx } = capture(json({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }] }));
    expect(await claudeLlm.listModels(ctx)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5']);
  });
});

describe('OpenAI', () => {
  it('posts a chat completion with JSON mode and returns the content', async () => {
    const { ctx, calls } = capture(json({ choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }] }));
    const out = await openaiLlm.generate({ model: 'gpt-5.6', prompt: 'p', json: true }, ctx);
    expect(out).toBe('{"a":1}');
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(header(calls, 'authorization')).toBe('Bearer sk-test');
    const sent = body(calls);
    expect(sent.model).toBe('gpt-5.6');
    expect(sent.response_format).toEqual({ type: 'json_object' });
    expect(sent.messages[0]).toEqual({ role: 'system', content: expect.stringContaining('JSON') });
    expect(sent.messages[1]).toEqual({ role: 'user', content: 'p' });
  });

  it('omits response_format when not asking for JSON', async () => {
    const { ctx, calls } = capture(json({ choices: [{ message: { content: 'plain' } }] }));
    await openaiLlm.generate({ model: 'gpt-5.6', prompt: 'p', json: false }, ctx);
    expect('response_format' in body(calls)).toBe(false);
    expect(body(calls).messages).toEqual([{ role: 'user', content: 'p' }]);
  });

  it('maps content filter, truncation and insufficient quota', async () => {
    const run = (res: Response) => openaiLlm.generate({ model: 'm', prompt: 'p', json: false }, capture(res).ctx);
    await expect(run(json({ choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }] }))).rejects.toMatchObject({ code: 'content_policy' });
    await expect(run(json({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(run(json({ error: { code: 'insufficient_quota', message: 'no funds' } }, 429))).rejects.toMatchObject({ code: 'quota' });
  });

  it('keeps only chat model ids from the list', async () => {
    const { ctx } = capture(json({ data: [{ id: 'gpt-5.6' }, { id: 'o4' }, { id: 'whisper-1' }, { id: 'text-embedding-3' }, { id: 'dall-e-3' }] }));
    expect(await openaiLlm.listModels(ctx)).toEqual(['gpt-5.6', 'o4']);
  });
});

describe('OpenRouter', () => {
  it('posts an OpenAI-style chat completion to the OpenRouter host', async () => {
    const { ctx, calls } = capture(json({ choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }] }));
    const out = await openrouterLlm.generate({ model: 'z-ai/glm-5.3:free', prompt: 'p', json: true }, ctx);
    expect(out).toBe('{"a":1}');
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(header(calls, 'authorization')).toBe('Bearer sk-test');
    const sent = body(calls);
    expect(sent.model).toBe('z-ai/glm-5.3:free');
    // JSON is steered by a system message, not a strict response_format (free models vary).
    expect('response_format' in sent).toBe(false);
    expect(sent.messages[0]).toEqual({ role: 'system', content: expect.stringContaining('JSON') });
    expect(sent.messages[1]).toEqual({ role: 'user', content: 'p' });
  });

  it('maps 402 (out of credit) to quota and sorts free models first', async () => {
    await expect(
      openrouterLlm.generate({ model: 'm', prompt: 'p', json: false }, capture(json({ error: { message: 'no credit' } }, 402)).ctx),
    ).rejects.toMatchObject({ code: 'quota' });

    const { ctx } = capture(json({ data: [{ id: 'paid/model-b' }, { id: 'z/model-a:free' }, { id: 'paid/model-a' }] }));
    expect(await openrouterLlm.listModels(ctx)).toEqual(['z/model-a:free', 'paid/model-a', 'paid/model-b']);
  });
});
