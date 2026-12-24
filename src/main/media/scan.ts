import { access, readdir, stat } from 'node:fs/promises';
import { dirname, extname, join, parse, resolve } from 'node:path';
import type { ScanOptions, VideoFile } from '../../shared/types';

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi']);
export const UPSCALE_DIR = 'Upscale';

/** Upscaled copies go to an "Upscale" folder next to the source; the source is never touched. */
export function upscaleOutputPath(source: string, targetHeight: number): string {
  return join(dirname(source), UPSCALE_DIR, `${parse(source).name}_${targetHeight}p.mp4`);
}

export async function scanVideos(opts: ScanOptions): Promise<VideoFile[]> {
  const seen = new Set<string>();
  const found: VideoFile[] = [];

  const visit = async (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    const outputPath = upscaleOutputPath(path, opts.targetHeight);
    const hasOutput = await access(outputPath).then(
      () => true,
      () => false,
    );
    if (opts.skipDone && hasOutput) return;
    const { size } = await stat(path);
    found.push({ path, dir: dirname(path), name: parse(path).base, sizeMb: size / 1024 / 1024, outputPath, hasOutput });
  };

  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (opts.recursive && entry.name !== UPSCALE_DIR && !entry.name.startsWith('.')) await walk(path);
      } else if (VIDEO_EXT.has(extname(entry.name).toLowerCase()) && !entry.name.includes('.part.')) {
        await visit(path);
      }
    }
  };

  for (const dir of opts.dirs) await walk(resolve(dir));
  return found;
}
