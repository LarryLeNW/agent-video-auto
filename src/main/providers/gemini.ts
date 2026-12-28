import { GEMINI_ACCOUNT_PROVIDER, type ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';
import type { GenerateRequest, GenerationProvider, RemoteAsset } from './types';

export interface GeminiAccountHandle {
  id: number;
  label: string;
  secret: string | null;
}

/** Runs one image generation in the user's signed-in Gemini browser window. */
export interface GeminiRunner {
  generate(
    account: GeminiAccountHandle,
    req: GenerateRequest,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]>;
}

const INFO: ProviderInfo = {
  id: 'gemini-image',
  label: 'Gemini (ảnh)',
  media: 'image',
  requiresAccount: true,
  accountProvider: GEMINI_ACCOUNT_PROVIDER,
  implemented: false,
  aspectRatios: ['16:9', '9:16', '1:1'],
};

export function createGeminiImageProvider(runner: GeminiRunner | null): GenerationProvider {
  return {
    info: { ...INFO, implemented: runner !== null },
    async submit(req, ctx) {
      if (!runner) throw new AppError('not_implemented', 'Gemini ảnh chỉ chạy trong app (cần cửa sổ trình duyệt)');
      if (!ctx.account) throw new AppError('no_account', 'Chưa có tài khoản Gemini (thêm ở tab Tài khoản)');
      if (req.media !== 'image') throw new AppError('bad_request', 'Gemini hiện chỉ hỗ trợ tạo ảnh');
      const assets = await runner.generate({ ...ctx.account, secret: ctx.secret }, req, ctx);
      return { type: 'done', assets };
    },
  };
}
