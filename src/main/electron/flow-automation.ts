import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Session } from 'electron';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { AppError } from '../errors';
import { runFlowJob, type FlowRunHooks } from '../flow/driver';
import { mediaExt, type FlowMedia } from '../flow/media-scan';
import type { FlowAccountHandle, FlowRunner } from '../providers/flow';
import type { GenerateRequest, RemoteAsset } from '../providers/types';
import { captureFlowDownload } from './flow-download';
import type { FlowWindows } from './flow-window';

export interface FlowAutomationDeps {
  windows: FlowWindows;
  /** Small persistent values (the account's Flow project URL). */
  store: { get(key: string): string | undefined; set(key: string, value: string): void };
  /** Page steps before the prompt is typed (mode, aspect ratio, reference images). */
  prepare: FlowRunHooks['prepare'];
}

/** Runs generations in the accounts' Flow windows, one at a time per account (they share one prompt box). */
export class FlowAutomation implements FlowRunner {
  private readonly queues = new Map<number, Promise<void>>();

  constructor(private readonly deps: FlowAutomationDeps) {}

  generate(
    account: FlowAccountHandle,
    req: GenerateRequest,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]> {
    return this.exclusive(account.id, ctx, async () => {
      const { tab, session } = await this.deps.windows.tab(account);
      const projectKey = `flow.project.${account.id}`;
      ctx.signal.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort(ctx.signal.reason);
      let downloadStarted = false;
      const capture = captureFlowDownload(session, req.media, controller.signal, () => {
        downloadStarted = true;
      });
      ctx.signal.addEventListener('abort', abort, { once: true });
      let keepCapturedFile = false;
      try {
        const result = await Promise.race([
          runFlowJob(tab, req, {
            signal: controller.signal,
            report: ctx.report,
            progress: ctx.progress,
            downloadStarted: () => downloadStarted,
            projectUrl: this.deps.store.get(projectKey) ?? null,
            saveProjectUrl: (url) => this.deps.store.set(projectKey, url),
            prepare: this.deps.prepare,
          }).then((media) => ({ source: 'page' as const, media })),
          capture.promise.then((asset) => ({ source: 'download' as const, asset })),
        ]);
        if (result.source === 'download') {
          keepCapturedFile = true;
          ctx.report('Đã nhận file tải xuống trực tiếp từ Flow');
          return [result.asset];
        }
        ctx.report(`Tải ${result.media.length} file từ Flow`);
        const assets: RemoteAsset[] = [];
        try {
          for (const media of result.media) assets.push(await download(session, media, ctx.signal));
        } catch (err) {
          await Promise.all(assets.map((asset) => asset.localPath ? rm(asset.localPath, { force: true }) : Promise.resolve()));
          throw err;
        }
        return assets;
      } finally {
        ctx.signal.removeEventListener('abort', abort);
        controller.abort();
        capture.dispose(keepCapturedFile);
      }
    });
  }

  private async exclusive<T>(id: number, ctx: { signal: AbortSignal; report(m: string): void; progress(value: number, message?: string): void }, run: () => Promise<T>): Promise<T> {
    const before = this.queues.get(id);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = (before ?? Promise.resolve()).then(() => mine);
    this.queues.set(id, tail);
    try {
      if (before) {
        ctx.report('Chờ job khác của tài khoản này xong');
        await before;
      }
      ctx.signal.throwIfAborted();
      return await run();
    } finally {
      release();
      if (this.queues.get(id) === tail) this.queues.delete(id);
    }
  }
}

/** Fetched with the account's own cookies: some Flow file URLs are only served to the signed-in user. */
async function download(session: Session, media: FlowMedia, signal: AbortSignal): Promise<RemoteAsset> {
  if (media.data) {
    const bytes = Buffer.from(media.data, 'base64');
    if (bytes.length === 0) throw new AppError('server', 'File Flow trả về rỗng');
    return { data: bytes, ext: mediaExt(bytes, media.kind, media.mime) };
  }

  const res = await session.fetch(media.url!, { signal });
  if (!res.ok) throw new AppError('server', `Tải file từ Flow thất bại (HTTP ${res.status})`);
  if (!res.body) throw new AppError('server', 'Flow không trả về nội dung file');
  const mime = res.headers.get('content-type')?.split(';', 1)[0] ?? media.mime;
  const ext = mediaExt(new Uint8Array(), media.kind, mime);
  const localPath = join(tmpdir(), `flow-media-${randomUUID()}.${ext}`);
  try {
    await pipeline(Readable.fromWeb(res.body as unknown as NodeReadableStream), createWriteStream(localPath), { signal });
    return { localPath, ext };
  } catch (err) {
    await rm(localPath, { force: true });
    throw err;
  }
}
