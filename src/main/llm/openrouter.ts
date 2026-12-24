import type { ProviderInfo } from '../../shared/types';
import { AppError, httpError } from '../errors';
import { parseSecret } from '../providers/types';
import { requireVideoSupport, type LlmContext, type LlmRequest, type TextLlm } from './types';

/** OpenRouter speaks the OpenAI chat-completions protocol, so this mirrors openai.ts with a different host. */
const BASE_URL = 'https://openrouter.ai/api/v1';

/** A free model, so the app works with a no-cost OpenRouter key out of the box. Pick any via "Lấy danh sách". */
export const DEFAULT_OPENROUTER_MODEL = 'z-ai/glm-5.3:free';

export const OPENROUTER_TEXT: ProviderInfo = {
  id: 'openrouter-text',
  label: 'OpenRouter',
  media: 'text',
  requiresAccount: true,
  implemented: true,
  aspectRatios: [],
  // Suggestions only; the live list comes from listModels. ":free" models cost nothing.
  models: ['z-ai/glm-5.3:free', 'google/gemma-4-31b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  defaultModel: DEFAULT_OPENROUTER_MODEL,
};

interface ChatResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  error?: { message?: string; code?: string | number };
}

const auth = (apiKey: string) => ({ authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' });

async function openrouterGenerate(req: LlmRequest, ctx: LlmContext): Promise<string> {
  requireVideoSupport(req, OPENROUTER_TEXT);
  const { apiKey, baseUrl = BASE_URL } = parseSecret(ctx.secret);
  if (!req.model.trim()) throw new AppError('bad_request', 'Chưa chọn model OpenRouter (tab Cài đặt)');
  // Free models vary in whether they honour response_format, so we steer JSON with a system message
  // and lean on the tolerant parser (parseJsonReply) instead of a strict JSON mode that some models reject.
  const messages = [
    ...(req.json ? [{ role: 'system', content: 'Only output valid JSON. No markdown, no code fences, no commentary.' }] : []),
    { role: 'user', content: req.prompt },
  ];
  const res = await ctx.fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: auth(apiKey),
    body: JSON.stringify({ model: req.model.trim(), messages }),
    signal: ctx.signal,
  });
  if (!res.ok) throw openrouterError(res.status, await res.text(), res.headers.get('retry-after'));

  const data = (await res.json()) as ChatResponse;
  const choice = data.choices?.[0];
  const text = (choice?.message?.content ?? '').trim();
  if (choice?.finish_reason === 'content_filter') throw new AppError('content_policy', 'OpenRouter chặn nội dung (bộ lọc)');
  if (choice?.finish_reason === 'length') {
    throw new AppError('bad_request', 'Kết quả OpenRouter bị cắt vì quá dài: giảm số cảnh mỗi phần hoặc thời lượng');
  }
  if (!text) throw new AppError('server', `OpenRouter không trả về nội dung${choice?.finish_reason ? ` (${choice.finish_reason})` : ''}`);
  return text;
}

async function openrouterListModels(ctx: LlmContext): Promise<string[]> {
  const { apiKey, baseUrl = BASE_URL } = parseSecret(ctx.secret);
  const res = await ctx.fetch(`${baseUrl}/models`, { headers: auth(apiKey), signal: ctx.signal });
  if (!res.ok) throw openrouterError(res.status, await res.text(), res.headers.get('retry-after'));
  const data = (await res.json()) as { data?: { id?: string }[] };
  const ids = (data.data ?? []).map((m) => m.id).filter((id): id is string => !!id);
  // Free models first (this app targets no-cost use), then everything else, each group A→Z.
  const free = (id: string) => /:free$/.test(id);
  return ids.sort((a, b) => Number(free(b)) - Number(free(a)) || a.localeCompare(b));
}

/** OpenRouter errors look like OpenAI's; httpError already maps 402/429 to quota/rate-limit, so defer to it. */
function openrouterError(status: number, body: string, retryAfter: string | null): AppError {
  return httpError(status, body, retryAfter);
}

export const openrouterLlm: TextLlm = {
  info: OPENROUTER_TEXT,
  defaultModel: DEFAULT_OPENROUTER_MODEL,
  generate: openrouterGenerate,
  listModels: openrouterListModels,
};
