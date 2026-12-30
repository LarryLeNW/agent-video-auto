import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { httpError } from '../errors';
import type { RemoteAsset } from '../providers/types';

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** Windows-safe file or folder name. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim();
  return cleaned || 'untitled';
}

export async function saveAssets(
  assets: RemoteAsset[],
  dir: string,
  stem: string,
  http: typeof fetch,
  signal: AbortSignal,
): Promise<string[]> {
  try {
    await mkdir(dir, { recursive: true });
    const saved: string[] = [];
    for (const [i, asset] of assets.entries()) {
      signal.throwIfAborted();
      const file = join(dir, `${stem}${assets.length > 1 ? `_${i + 1}` : ''}.${asset.ext}`);
      const tmp = `${file}.part`;
      try {
        if (asset.localPath) {
          try {
            await rename(asset.localPath, tmp);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
            await pipeline(createReadStream(asset.localPath), createWriteStream(tmp), { signal });
          }
        } else if (asset.data) await writeFile(tmp, asset.data, { signal });
        else if (asset.url) await download(asset.url, tmp, asset.headers, http, signal);
        else continue;
        await rename(tmp, file);
      } finally {
        await rm(tmp, { force: true });
      }
      saved.push(file);
    }
    return saved;
  } finally {
    await Promise.all(assets.map((asset) => asset.localPath ? rm(asset.localPath, { force: true }) : Promise.resolve()));
  }
}

async function download(
  url: string,
  dest: string,
  headers: Record<string, string> | undefined,
  http: typeof fetch,
  signal: AbortSignal,
): Promise<void> {
  const res = await http(url, { headers, signal, redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw httpError(res.status, await res.text().catch(() => ''), res.headers.get('retry-after'));
  }
  await pipeline(Readable.fromWeb(res.body as unknown as NodeReadableStream), createWriteStream(dest), { signal });
}
