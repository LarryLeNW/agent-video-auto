import type { GenerateInput, ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';

/** A generated file, either inline or behind a URL. */
export interface RemoteAsset {
  data?: Uint8Array;
  url?: string;
  /** Headers needed to download `url` (e.g. an API key). */
  headers?: Record<string, string>;
  ext: string;
}

export type SubmitResult =
  | { type: 'done'; assets: RemoteAsset[] } // synchronous APIs (most image APIs)
  | { type: 'pending'; remoteId: string }; // long-running APIs (video)

export type PollResult = { type: 'done'; assets: RemoteAsset[] } | { type: 'pending'; progress?: number };

export type GenerateRequest = Omit<GenerateInput, 'providerId' | 'outputDir' | 'fileStem' | 'startFrameFromVideo'> & {
  /** On a retried Flow job, first look for the matching video already rendered in its project. */
  recoverExisting?: boolean;
};

export interface ProviderContext {
  /** Decrypted account secret; null when the provider needs no account. */
  secret: string | null;
  /** The leased account; null when the provider needs no account. */
  account: { id: number; label: string } | null;
  signal: AbortSignal;
  fetch: typeof fetch;
  /** Shows what the provider is doing in the job's status line. */
  report(message: string): void;
  /** Progress from 0 to 1, with an optional status line. */
  progress(value: number, message?: string): void;
}

/**
 * One adapter per AI service. Failures are thrown as AppError (see httpError) so the engine
 * knows whether to retry and the account pool knows whether to cool down or retire the account.
 * Adding a service = one new file implementing this, registered in registry.ts.
 */
export interface GenerationProvider {
  readonly info: ProviderInfo;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  submit(req: GenerateRequest, ctx: ProviderContext): Promise<SubmitResult>;
  /** Required when submit can return 'pending'. */
  poll?(remoteId: string, ctx: ProviderContext): Promise<PollResult>;
}

export interface ApiCredentials {
  apiKey: string;
  baseUrl?: string;
}

/** Account secret is either a bare API key or JSON: {"apiKey":"...","baseUrl":"https://proxy/v1"}. */
export function parseSecret(secret: string | null): ApiCredentials {
  if (!secret) throw new AppError('auth', 'Tài khoản chưa có API key');
  if (!secret.trimStart().startsWith('{')) return { apiKey: secret.trim() };
  try {
    const parsed = JSON.parse(secret) as Partial<ApiCredentials>;
    if (!parsed.apiKey) throw new Error('missing apiKey');
    return { apiKey: parsed.apiKey, baseUrl: parsed.baseUrl?.replace(/\/+$/, '') };
  } catch {
    throw new AppError('auth', 'Secret JSON không hợp lệ: cần {"apiKey": "...", "baseUrl": "..."}');
  }
}
