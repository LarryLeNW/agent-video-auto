import { join } from 'node:path';
import { acquireLease, type AccountPool } from '../../accounts/pool';
import { AppError } from '../../errors';
import type { ProviderRegistry } from '../../providers/registry';
import type { GenerationProvider, ProviderContext, RemoteAsset } from '../../providers/types';
import { saveAssets } from '../../util/files';
import type { TaskContext, TaskHandler } from '../engine';

interface Checkpoint {
  remoteId?: string;
  accountId?: number;
}

export interface GenerateTaskDeps {
  providers: ProviderRegistry;
  pool: AccountPool;
  fetch?: typeof fetch;
  /** Writes the last frame of `video` to `out` (PNG). Needed for sequential video. */
  extractLastFrame?: (video: string, out: string, signal: AbortSignal) => Promise<void>;
}

/** submit → (poll until done) → download. Resumes polling from the checkpoint after a restart. */
export function createGenerateTask(deps: GenerateTaskDeps): TaskHandler<'generate'> {
  const http = deps.fetch ?? fetch;

  return async (job, ctx) => {
    const { input } = job;
    const provider = deps.providers.get(input.providerId);
    let checkpoint = (job.checkpoint ?? {}) as Checkpoint;

    const accounts = provider.info.accountProvider ?? provider.info.id;
    const lease = provider.info.requiresAccount
      ? acquireLease(deps.pool, accounts, checkpoint.accountId, provider.info.label)
      : null;
    // A remote job can only be polled with the account that created it.
    if (checkpoint.accountId !== undefined && lease?.account.id !== checkpoint.accountId) checkpoint = {};

    const pctx: ProviderContext = {
      secret: lease?.account.secret ?? null,
      account: lease ? { id: lease.account.id, label: lease.account.label } : null,
      signal: ctx.signal,
      fetch: http,
      report: (message) => ctx.setStatus('running', message),
      progress: (value, message) => ctx.progress(value, message),
    };
    try {
      let assets: RemoteAsset[] | undefined;
      let remoteId = checkpoint.remoteId;

      if (!remoteId) {
        const { prompt, media, aspectRatio, durationSec, quality, model } = input;
        let startFrameImage = input.startFrameImage;
        if (input.startFrameFromVideo) {
          ctx.setStatus('running', 'Lấy khung cuối của video trước');
          if (!deps.extractLastFrame) throw new AppError('tool_missing', 'Không có ffmpeg để lấy khung cuối video');
          const frame = join(input.outputDir, 'frames', `${input.fileStem}_${job.id}_start.png`);
          await deps.extractLastFrame(input.startFrameFromVideo, frame, ctx.signal);
          startFrameImage = frame;
        }
        ctx.setStatus('running', lease ? `Gửi yêu cầu (${lease.account.label})` : 'Gửi yêu cầu');
        const submitted = await provider.submit(
          {
            prompt,
            media,
            aspectRatio,
            durationSec,
            quality,
            model,
            referenceImages: input.referenceImages,
            startFrameImage,
            recoverExisting: job.attempts > 0 && provider.info.id === 'flow-video',
          },
          pctx,
        );
        if (submitted.type === 'done') assets = submitted.assets;
        else {
          remoteId = submitted.remoteId;
          ctx.checkpoint({ remoteId, accountId: lease?.account.id });
        }
      }

      assets ??= await pollUntilDone(provider, remoteId!, pctx, ctx);

      ctx.setStatus('downloading', 'Đang tải kết quả');
      const outputs = await saveAssets(assets, input.outputDir, `${input.fileStem}_${job.id}`, http, ctx.signal);
      ctx.checkpoint(null);
      return { outputs };
    } catch (err) {
      if (err instanceof AppError) {
        // Keep the remote job only for transient network errors; otherwise the next attempt resubmits.
        if (err.code !== 'network') ctx.checkpoint(null);
        if (lease) {
          deps.pool.reportError(lease.account.id, err);
          // The account now sits out its Retry-After; the job itself retries soon on another account.
          if (err.retryAfterMs !== undefined) throw new AppError(err.code, err.message);
        }
      }
      throw err;
    } finally {
      lease?.release();
    }
  };
}

async function pollUntilDone(
  provider: GenerationProvider,
  remoteId: string,
  pctx: ProviderContext,
  ctx: TaskContext,
): Promise<RemoteAsset[]> {
  if (!provider.poll) throw new AppError('bad_request', `${provider.info.id} trả về pending nhưng không có poll()`);
  const interval = provider.pollIntervalMs ?? 5_000;
  const deadline = Date.now() + (provider.timeoutMs ?? 15 * 60_000);
  ctx.setStatus('polling', 'Đang chờ kết quả');
  for (;;) {
    await ctx.sleep(interval);
    const result = await provider.poll(remoteId, pctx);
    if (result.type === 'done') return result.assets;
    if (result.progress !== undefined) ctx.progress(result.progress);
    if (Date.now() > deadline) throw new AppError('timeout', 'Quá thời gian chờ kết quả');
  }
}
