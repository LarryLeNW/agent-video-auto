import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import type { UpscaleInput } from '../../shared/types';
import { runChecked } from './process';
import { probe, realesrganCwd, type ToolPaths } from './tools';

export interface UpscaleRun {
  input: UpscaleInput;
  tools: ToolPaths;
  /** Concrete ffmpeg encoder ('auto' already resolved). */
  encoder: string;
  signal: AbortSignal;
  onProgress(value: number, message: string): void;
}

/**
 * ffmpeg mode: lanczos scale + CAS sharpen, one pass.
 * AI mode: extract frames → Real-ESRGAN (ncnn-vulkan) → re-encode with the source audio.
 * Writes to a .part file and renames at the end, so a half-done output never looks finished.
 */
export async function upscaleVideo(r: UpscaleRun): Promise<void> {
  const { input } = r;
  const info = await probe(r.tools.ffprobe, input.sourcePath, r.signal);
  await mkdir(dirname(input.outputPath), { recursive: true });
  const { dir, name, ext } = parse(input.outputPath);
  const partPath = join(dir, `${name}.part${ext}`);
  try {
    if (input.mode === 'ffmpeg' || info.height >= input.targetHeight) {
      await encode(r, ['-i', input.sourcePath, '-map', '0:v:0', '-map', '0:a?'], partPath, info.durationSec, 0, 1);
    } else {
      await aiUpscale(r, info, partPath);
    }
    await rename(partPath, input.outputPath);
  } finally {
    await rm(partPath, { force: true });
  }
}

async function aiUpscale(r: UpscaleRun, info: { height: number; fps: string; durationSec: number }, partPath: string) {
  const { input, tools, signal } = r;
  const work = await mkdtemp(join(tmpdir(), 'video-ai-upscale-'));
  const inDir = join(work, 'in');
  const outDir = join(work, 'out');
  await mkdir(inDir);
  await mkdir(outDir);
  try {
    r.onProgress(0, 'Tách frame');
    await runChecked(
      tools.ffmpeg,
      ['-hide_banner', '-y', '-i', input.sourcePath, '-map', '0:v:0', '-fps_mode', 'passthrough', join(inDir, '%08d.png')],
      { signal },
    );
    const total = (await readdir(inDir)).length;

    const scale = pickScale(input.model, info.height, input.targetHeight);
    const ticker = setInterval(() => {
      readdir(outDir)
        .then((files) => r.onProgress(0.1 + 0.8 * Math.min(1, files.length / total), `AI x${scale}: ${files.length}/${total} frame`))
        .catch(() => {});
    }, 1_000);
    try {
      await runChecked(
        tools.realesrgan,
        ['-i', inDir, '-o', outDir, '-n', input.model, '-s', String(scale), '-f', 'png'],
        { signal, cwd: realesrganCwd(tools.realesrgan) },
      );
    } finally {
      clearInterval(ticker);
    }

    await encode(
      r,
      ['-framerate', info.fps, '-i', join(outDir, '%08d.png'), '-i', input.sourcePath, '-map', '0:v:0', '-map', '1:a?', '-shortest'],
      partPath,
      info.durationSec,
      0.9,
      0.1,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** realesr-animevideov3 supports x2/x3/x4; the other Real-ESRGAN models are x4 only. */
function pickScale(model: string, height: number, target: number): number {
  if (model !== 'realesr-animevideov3') return 4;
  return [2, 3, 4].find((s) => height * s >= target) ?? 4;
}

/** Final encode: scale to target height, sharpen, encode; progress mapped into [from, from + span]. */
async function encode(r: UpscaleRun, inputArgs: string[], out: string, durationSec: number, from: number, span: number) {
  const { input, encoder, signal } = r;
  const filters = [`scale=-2:${input.targetHeight}:flags=lanczos`];
  if (input.casStrength > 0) filters.push(`cas=strength=${input.casStrength}`);
  filters.push('format=yuv420p');

  r.onProgress(from, `Encode ${encoder}`);
  await runChecked(
    r.tools.ffmpeg,
    [
      '-hide_banner', '-y', '-progress', 'pipe:1', '-nostats',
      ...inputArgs,
      '-vf', filters.join(','),
      ...encoderArgs(encoder, input.crf),
      '-c:a', 'copy', '-movflags', '+faststart',
      out,
    ],
    {
      signal,
      onStdoutLine: (line) => {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && durationSec > 0) {
          const done = Math.min(1, Number(m[1]) / 1e6 / durationSec);
          r.onProgress(from + span * done, `Encode ${encoder} ${Math.round(done * 100)}%`);
        }
      },
    },
  );
}

function encoderArgs(encoder: string, quality: number): string[] {
  const q = String(quality);
  if (encoder.endsWith('_nvenc')) return ['-c:v', encoder, '-preset', 'p5', '-rc', 'vbr', '-cq', q, '-b:v', '0'];
  if (encoder.endsWith('_qsv')) return ['-c:v', encoder, '-global_quality', q];
  if (encoder.endsWith('_amf')) return ['-c:v', encoder, '-rc', 'cqp', '-qp_i', q, '-qp_p', q];
  return ['-c:v', encoder, '-preset', 'medium', '-crf', q];
}
