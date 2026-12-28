import type { Session } from 'electron';
import { AppError } from '../errors';
import { runFlowJob, type FlowRunHooks } from '../flow/driver';
import { mediaExt, type FlowMedia } from '../flow/media-scan';
import type { FlowAccountHandle, FlowRunner } from '../providers/flow';
import type { GenerateRequest, RemoteAsset } from '../providers/types';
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
      const media = await runFlowJob(tab, req, {
        signal: ctx.signal,
        report: ctx.report,
        progress: ctx.progress,
        projectUrl: this.deps.store.get(projectKey) ?? null,
        saveProjectUrl: (url) => this.deps.store.set(projectKey, url),
        prepare: this.deps.prepare,
      });
      ctx.report(`Tải ${media.length} file từ Flow`);
      const assets: RemoteAsset[] = [];
      for (let i = 0; i < media.length; i++) {
        assets.push(await download(session, media[i], ctx.signal));
      }
      return assets;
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
  let bytes: Uint8Array;
  if (media.data) bytes = Buffer.from(media.data, 'base64');
  else {
    const res = await session.fetch(media.url!, { signal });
    if (!res.ok) throw new AppError('server', `Tải file từ Flow thất bại (HTTP ${res.status})`);
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (bytes.length === 0) throw new AppError('server', 'File Flow trả về rỗng');
  return { data: bytes, ext: mediaExt(bytes, media.kind, media.mime) };
}
