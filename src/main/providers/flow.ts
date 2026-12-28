import { FLOW_ACCOUNT_PROVIDER, type MediaKind, type ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';
import type { GenerateRequest, GenerationProvider, RemoteAsset } from './types';

export interface FlowAccountHandle {
  id: number;
  label: string;
  secret: string | null;
}

/**
 * Runs one generation in the account's Flow window (types the prompt, presses generate, waits for the files).
 * Implemented on the Electron side; null outside Electron (tests, CLI).
 */
export interface FlowRunner {
  generate(
    account: FlowAccountHandle,
    req: GenerateRequest,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]>;
}

const INFO: Record<MediaKind, Omit<ProviderInfo, 'implemented'>> = {
  image: {
    id: 'flow-image',
    label: 'Google Flow (ảnh)',
    media: 'image',
    requiresAccount: true,
    accountProvider: FLOW_ACCOUNT_PROVIDER,
    aspectRatios: ['16:9', '9:16', '1:1'],
  },
  video: {
    id: 'flow-video',
    label: 'Google Flow (video)',
    media: 'video',
    requiresAccount: true,
    accountProvider: FLOW_ACCOUNT_PROVIDER,
    aspectRatios: ['16:9', '9:16'],
    imageToVideo: true,
  },
};

/** Images and videos made in Google Flow with the user's own signed-in accounts (one job per account at a time). */
export function createFlowProvider(media: MediaKind, runner: FlowRunner | null): GenerationProvider {
  const info: ProviderInfo = { ...INFO[media], implemented: runner !== null };
  return {
    info,
    async submit(req: GenerateRequest, ctx) {
      if (!runner) throw new AppError('not_implemented', 'Google Flow chỉ chạy trong app (cần cửa sổ trình duyệt)');
      if (!ctx.account) throw new AppError('no_account', 'Chưa có tài khoản Google Flow (thêm ở tab Tài khoản)');
      const assets = await runner.generate({ ...ctx.account, secret: ctx.secret }, req, ctx);
      return { type: 'done', assets };
    },
  };
}
