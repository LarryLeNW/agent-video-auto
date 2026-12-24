export type ErrorCode =
  | 'rate_limited' // 429: cool the account down, retry later
  | 'auth' // 401/403: account is dead, retry with another one
  | 'quota' // out of credit: long cooldown, retry with another account
  | 'server' // 5xx or remote generation failed
  | 'network'
  | 'timeout'
  | 'no_account' // no usable account configured for the provider
  | 'bad_request'
  | 'content_policy'
  | 'not_implemented'
  | 'tool_missing' // ffmpeg / Real-ESRGAN not found
  | 'tool_failed'
  | 'unknown';

const RETRYABLE = new Set<ErrorCode>(['rate_limited', 'auth', 'quota', 'server', 'network', 'timeout']);

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AppError';
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.code);
  }
}

/** Thrown by a task to put its job back in the queue without counting a failed attempt. */
export class DeferError extends Error {
  constructor(
    readonly delayMs: number,
    message: string,
  ) {
    super(message);
    this.name = 'DeferError';
  }
}

export function httpError(status: number, body: string, retryAfter?: string | null): AppError {
  const text = body.slice(0, 400).trim();
  const lower = text.toLowerCase();
  if (status < 500 && /moderation|content.?policy|safety|blocked/.test(lower)) {
    return new AppError('content_policy', `Bị bộ lọc nội dung chặn: ${text}`);
  }
  if (status === 401 || status === 403) return new AppError('auth', `Xác thực thất bại (${status}): ${text}`);
  if (status === 402 || (status === 429 && /quota|billing|insufficient|credit/.test(lower))) {
    return new AppError('quota', `Hết hạn mức (${status}): ${text}`);
  }
  if (status === 429) return new AppError('rate_limited', `Bị giới hạn tốc độ (429): ${text}`, parseRetryAfter(retryAfter));
  if (status >= 500) return new AppError('server', `Lỗi server (${status}): ${text}`);
  return new AppError('bad_request', `Yêu cầu không hợp lệ (${status}): ${text}`);
}

function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error) {
    if (err.name === 'TimeoutError') return new AppError('timeout', err.message);
    const code = (err as NodeJS.ErrnoException).code ?? (err.cause as NodeJS.ErrnoException | undefined)?.code;
    if (err.message === 'fetch failed' || (code && /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR)/.test(code))) {
      return new AppError('network', `Lỗi mạng: ${code ?? err.message}`);
    }
    return new AppError('unknown', err.message);
  }
  return new AppError('unknown', String(err));
}
