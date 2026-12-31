import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { DownloadItem, Event as ElectronEvent, Session } from 'electron';
import type { MediaKind } from '../../shared/types';
import { AppError } from '../errors';
import { mediaExt } from '../flow/media-scan';
import type { RemoteAsset } from '../providers/types';

export interface FlowDownloadCapture {
  promise: Promise<RemoteAsset>;
  dispose(keepCapturedFile?: boolean): void;
}

/** Captures Flow's browser download path, which can carry the video without exposing a media URL in its RPC. */
export function captureFlowDownload(
  session: Pick<Session, 'on' | 'removeListener'>,
  kind: MediaKind,
  signal: AbortSignal,
  onStarted?: () => void,
): FlowDownloadCapture {
  let resolveCapture!: (asset: RemoteAsset) => void;
  let rejectCapture!: (error: unknown) => void;
  let settled = false;
  let activeItem: DownloadItem | null = null;
  let filePath: string | null = null;

  const promise = new Promise<RemoteAsset>((resolve, reject) => {
    resolveCapture = resolve;
    rejectCapture = reject;
  });

  const removeListener = () => session.removeListener('will-download', onWillDownload);
  const removeFile = () => {
    if (filePath) void rm(filePath, { force: true }).catch(() => {});
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    removeListener();
    removeFile();
    rejectCapture(error);
  };

  const onWillDownload = (_event: ElectronEvent, item: DownloadItem): void => {
    if (activeItem || !isFlowInitiated(item) || !matchesKind(item, kind)) return;

    activeItem = item;
    removeListener();
    onStarted?.();
    const mime = item.getMimeType();
    const ext = preferredExtension(item.getFilename(), mime, kind);
    filePath = join(tmpdir(), `flow-download-${randomUUID()}.${ext}`);
    item.setSavePath(filePath);
    item.once('done', (_doneEvent, state) => {
      if (state !== 'completed' || !filePath) {
        fail(new AppError('server', `Flow download ${state}`));
        return;
      }
      const capturedPath = filePath;
      void stat(capturedPath)
        .then((info) => {
          if (info.size === 0) throw new AppError('server', 'Flow tải về file rỗng');
          if (settled) return;
          settled = true;
          resolveCapture({ localPath: capturedPath, ext });
        })
        .catch(fail);
    });
  };

  const onAbort = () => {
    removeListener();
    if (activeItem?.getState() === 'progressing') activeItem.cancel();
  };

  session.on('will-download', onWillDownload);
  signal.addEventListener('abort', onAbort, { once: true });

  return {
    promise,
    dispose(keepCapturedFile = false) {
      removeListener();
      signal.removeEventListener('abort', onAbort);
      if (activeItem?.getState() === 'progressing') activeItem.cancel();
      if (!keepCapturedFile) removeFile();
    },
  };
}

function isFlowInitiated(item: DownloadItem): boolean {
  try {
    const url = new URL(item.getInitiatorOrigin());
    return url.protocol === 'https:' && (url.hostname === 'flow.google.com' || url.hostname === 'labs.google' || url.hostname.endsWith('.labs.google'));
  } catch {
    return false;
  }
}

function matchesKind(item: DownloadItem, kind: MediaKind): boolean {
  const mime = item.getMimeType().toLowerCase();
  const extension = extname(item.getFilename()).toLowerCase();
  return kind === 'video'
    ? mime.startsWith('video/') || ['.mp4', '.webm', '.mov', '.m4v'].includes(extension)
    : mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp'].includes(extension);
}

function preferredExtension(filename: string, mime: string, kind: MediaKind): string {
  const extension = extname(filename).slice(1).toLowerCase();
  if (/^[a-z0-9]{2,5}$/.test(extension)) return extension;
  return mediaExt(new Uint8Array(), kind, mime);
}
