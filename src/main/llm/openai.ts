import type { ProviderInfo } from '../../shared/types';
import { AppError, httpError } from '../errors';
import { parseSecret } from '../providers/types';
import { requireVideoSupport, type LlmContext, type LlmRequest, type TextLlm } from './types';

const BASE_URL = 'https://api.openai.com/v1';

export const DEFAULT_OPENAI_MODEL = 'gpt-5.6';

export const OPENAI_TEXT: ProviderInfo = {
  id: 'openai-text',
  label: 'ChatGPT (OpenAI)',
  media: 'text',
  requiresAccount: true,
  implemented: true,
  aspectRatios: [],
  models: ['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.5'],
  defaultModel: DEFAULT_OPENAI_MODEL,
};

interface ChatResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  error?: { message?: string; type?: string; code?: string };
}

const auth = (apiKey: string) => ({ authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' });

async function openaiGenerate(req: LlmRequest, ctx: LlmContext): Promise<string> {
  requireVideoSupport(req, OPENAI_TEXT);
  const { apiKey, baseUrl = BASE_URL } = parseSecret(ctx.secret);
  if (!req.model.trim()) throw new AppError('bad_request', 'Chưa chọn model OpenAI (tab Cài đặt)');
  const messages = [
    ...(req.json ? [{ role: 'system', content: 'Only output valid JSON. No markdown, no code fences, no commentary.' }] : []),
    { role: 'user', content: req.prompt },
  ];
  const res = await ctx.fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: auth(apiKey),
    body: JSON.stringify({ model: req.model.trim(), messages, ...(req.json && { response_format: { type: 'json_object' } }) }),
    signal: ctx.signal,
  });
  if (!res.ok) throw openaiError(res.status, await res.text(), res.headers.get('retry-after'));

  const data = (await res.json()) as ChatResponse;
  const choice = data.choices?.[0];
  const text = (choice?.message?.content ?? '').trim();
  if (choice?.finish_reason === 'content_filter') throw new AppError('content_policy', 'OpenAI chặn nội dung (bộ lọc)');
  if (choice?.finish_reason === 'length') {
    throw new AppError('bad_request', 'Kết quả OpenAI bị cắt vì quá dài: giảm số cảnh mỗi phần hoặc thời lượng');
  }
  if (!text) throw new AppError('server', `OpenAI không trả về nội dung${choice?.finish_reason ? ` (${choice.finish_reason})` : ''}`);
  return text;
}

async function openaiListModels(ctx: LlmContext): Promise<string[]> {
  const { apiKey, baseUrl = BASE_URL } = parseSecret(ctx.secret);
  const res = await ctx.fetch(`${baseUrl}/models`, { headers: auth(apiKey), signal: ctx.signal });
  if (!res.ok) throw openaiError(res.status, await res.text(), res.headers.get('retry-after'));
  const data = (await res.json()) as { data?: { id?: string }[] };
  return (data.data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => !!id && /^(gpt|o\d|chatgpt)/i.test(id) && !/audio|realtime|image|tts|whisper|embedding|moderation|transcribe/i.test(id))
    .sort();
}

/** OpenAI's quota error is a 429 whose body says insufficient_quota: treat it as out-of-credit, not rate-limit. */
function openaiError(status: number, body: string, retryAfter: string | null): AppError {
  try {
    const err = (JSON.parse(body) as ChatResponse).error;
    if (err?.code === 'insufficient_quota' || err?.type === 'insufficient_quota') {
      return new AppError('quota', `Hết hạn mức OpenAI: ${err.message ?? ''}`.trim());
    }
  } catch {
    // not JSON: fall through
  }
  return httpError(status, body, retryAfter);
}

export const openaiLlm: TextLlm = {
  info: OPENAI_TEXT,
  defaultModel: DEFAULT_OPENAI_MODEL,
  generate: openaiGenerate,
  listModels: openaiListModels,
};
