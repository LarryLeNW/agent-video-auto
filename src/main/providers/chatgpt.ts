import { CHATGPT_ACCOUNT_PROVIDER, type ProviderInfo } from '../../shared/types';
import { AppError } from '../errors';
import type { GenerateRequest, GenerationProvider, RemoteAsset } from './types';

export interface ChatGPTAccountHandle {
  id: number;
  label: string;
  secret: string | null;
}

/** Runs one image generation in the user's signed-in ChatGPT browser window. */
export interface ChatGPTRunner {
  generate(
    account: ChatGPTAccountHandle,
    req: GenerateRequest,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]>;
}

const INFO: ProviderInfo = {
  id: 'chatgpt-image',
  label: 'ChatGPT (ảnh)',
  media: 'image',
  requiresAccount: true,
  accountProvider: CHATGPT_ACCOUNT_PROVIDER,
  implemented: false,
  aspectRatios: ['16:9', '9:16', '1:1'],
};

export function createChatGPTImageProvider(runner: ChatGPTRunner | null): GenerationProvider {
  return {
    info: { ...INFO, implemented: runner !== null },
    async submit(req, ctx) {
      if (!runner) throw new AppError('not_implemented', 'ChatGPT ảnh chỉ chạy trong app (cần cửa sổ trình duyệt)');
      if (!ctx.account) throw new AppError('no_account', 'Chưa có tài khoản ChatGPT (thêm ở tab Tài khoản)');
      if (req.media !== 'image') throw new AppError('bad_request', 'ChatGPT hiện chỉ hỗ trợ tạo ảnh');
      const assets = await runner.generate({ ...ctx.account, secret: ctx.secret }, req, ctx);
      return { type: 'done', assets };
    },
  };
}
