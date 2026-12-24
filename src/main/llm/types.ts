import type { ProviderInfo, VideoSource } from '../../shared/types';
import { AppError } from '../errors';

/** Shared shape of a text (LLM) provider: Claude, OpenAI, OpenRouter. Image/video providers live under providers/. */
export interface LlmContext {
  /** Account secret: an API key, or {"apiKey","baseUrl"}. */
  secret: string | null;
  signal: AbortSignal;
  fetch: typeof fetch;
}

export interface LlmRequest {
  model: string;
  prompt: string;
  /** Ask for JSON output (script/scenes/characters formats). */
  json: boolean;
  /** A YouTube URL the model watches before answering (legacy clone; no current provider supports it). */
  video?: VideoSource;
}

export interface TextLlm {
  readonly info: ProviderInfo;
  readonly defaultModel: string;
  /** One completion; returns the reply text. Throws AppError (httpError) so the engine/pool can react. */
  generate(req: LlmRequest, ctx: LlmContext): Promise<string>;
  /** Model ids the key can use, for the Settings datalist. */
  listModels(ctx: LlmContext): Promise<string[]>;
}

/** Rejects a clone (YouTube) request on a provider that cannot watch video. */
export function requireVideoSupport(req: LlmRequest, info: ProviderInfo): void {
  if (req.video && !info.textVideo) {
    throw new AppError('bad_request', `${info.label} không xem được video YouTube (tính năng clone đã gỡ).`);
  }
}
