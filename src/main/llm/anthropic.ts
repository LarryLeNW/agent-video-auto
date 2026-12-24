import type { ProviderInfo } from '../../shared/types';
import { AppError, httpError } from '../errors';
import { parseSecret } from '../providers/types';
import { requireVideoSupport, type LlmContext, type LlmRequest, type TextLlm } from './types';

const BASE_URL = 'https://api.anthropic.com/v1';
const API_VERSION = '2023-06-01';
/** Scripts and outlines can be long; Anthropic requires an explicit cap. */
const MAX_TOKENS = 8192;

export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5';

export const CLAUDE_TEXT: ProviderInfo = {
  id: 'claude-text',
  label: 'Claude (Anthropic)',
  media: 'text',
  requiresAccount: true,
  implemented: true,
  aspectRatios: [],
  models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  defaultModel: DEFAULT_CLAUDE_MODEL,
};

interface MessagesResponse {
  content?: { type?: string; text?: string }[];
  stop_reason?: string;
  error?: { type?: string; message?: string };
}

function headers(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': API_VERSION, 'content-type': 'application/json' };
}

async function claudeGenerate(req: LlmRequest, ctx: LlmContext): Promise<string> {
  requireVideoSupport(req, CLAUDE_TEXT);
  const { apiKey, baseUrl = BASE_URL } = parseSecret(ctx.secret);
  if (!req.model.trim()) throw new AppError('bad_request', 'Chưa chọn model Claude (tab Cài đặt)');
  const body = {
    model: req.model.trim(),
    max_tokens: MAX_TOKENS,
    messages: [{ role: 'user', content: req.prompt }],
    ...(req.json && { system: 'Only output valid raw JSON. No markdown, no code fences, no commentary.' }),
  };
  const res = await ctx.fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: headers(apiKey),
    body: JSON.stringify(body),
    signal: ctx.signal,
  });
  if (!res.ok) throw anthropicError(res.status, await res.text(), res.headers.get('retry-after'));

  const data = (await res.json()) as MessagesResponse;
  const text = (data.content ?? [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text ?? '')
    .join('')
    .trim();
  if (data.stop_reason === 'refusal') throw new AppError('content_policy', 'Claude từ chối prompt (bộ lọc nội dung)');
  if (data.stop_reason === 'max_tokens') {
    throw new AppError('bad_request', 'Kết quả Claude bị cắt vì quá dài: giảm số cảnh mỗi phần hoặc thời lượng');
  }
  if (!text) throw new AppError('server', `Claude không trả về nội dung${data.stop_reason ? ` (${data.stop_reason})` : ''}`);
  return text;
}

async function claudeListModels(ctx: LlmContext): Promise<string[]> {
  const { apiKey, baseUrl = BASE_URL } = parseSecret(ctx.secret);
  const res = await ctx.fetch(`${baseUrl}/models?limit=1000`, { headers: headers(apiKey), signal: ctx.signal });
  if (!res.ok) throw anthropicError(res.status, await res.text(), res.headers.get('retry-after'));
  const data = (await res.json()) as { data?: { id?: string }[] };
  return (data.data ?? []).map((m) => m.id).filter((id): id is string => !!id);
}

/** Anthropic errors carry {type:'error', error:{type, message}}; map the ones httpError can't tell from status. */
function anthropicError(status: number, body: string, retryAfter: string | null): AppError {
  try {
    const type = (JSON.parse(body) as MessagesResponse).error?.type;
    if (type === 'overloaded_error') return new AppError('server', 'Claude đang quá tải, thử lại sau');
  } catch {
    // not JSON: fall through to the status-based mapping
  }
  return httpError(status, body, retryAfter);
}

export const claudeLlm: TextLlm = {
  info: CLAUDE_TEXT,
  defaultModel: DEFAULT_CLAUDE_MODEL,
  generate: claudeGenerate,
  listModels: claudeListModels,
};
