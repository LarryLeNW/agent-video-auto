import { mkdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Settings, ToolReport, ToolStatus } from '../../shared/types';
import { AppError } from '../errors';
import { run, runChecked } from './process';

export interface ToolPaths {
  ffmpeg: string;
  ffprobe: string;
  realesrgan: string;
}

export function toolPaths(s: Settings): ToolPaths {
  const ffprobe = s.ffprobePath || join(dirname(s.ffmpegPath), basename(s.ffmpegPath).replace(/ffmpeg/i, 'ffprobe'));
  return { ffmpeg: s.ffmpegPath, ffprobe, realesrgan: s.realesrganPath };
}

/** realesrgan-ncnn-vulkan looks for its models/ folder next to the working directory. */
export function realesrganCwd(path: string): string | undefined {
  return isAbsolute(path) ? dirname(path) : undefined;
}

export interface VideoInfo {
  width: number;
  height: number;
  /** Frame rate as ffprobe reports it, e.g. "24000/1001". */
  fps: string;
  durationSec: number;
}

export async function probe(ffprobe: string, file: string, signal?: AbortSignal): Promise<VideoInfo> {
  const { stdout } = await runChecked(
    ffprobe,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate:format=duration', '-of', 'json', file],
    { signal },
  );
  const data = JSON.parse(stdout) as {
    streams?: { width?: number; height?: number; avg_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const stream = data.streams?.[0];
  if (!stream?.width || !stream.height) throw new AppError('tool_failed', `Không đọc được luồng video: ${file}`);
  const fps = stream.avg_frame_rate && stream.avg_frame_rate !== '0/0' ? stream.avg_frame_rate : '30';
  return { width: stream.width, height: stream.height, fps, durationSec: Number(data.format?.duration) || 0 };
}

/** Last frame of a video as an image (start frame of the next clip in a sequential run). */
export async function extractLastFrame(ffmpeg: string, video: string, out: string, signal?: AbortSignal): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  // Decode the last second and keep overwriting one image: what remains is the final frame.
  await runChecked(
    ffmpeg,
    ['-hide_banner', '-loglevel', 'error', '-y', '-sseof', '-1', '-i', video, '-update', '1', '-q:v', '2', out],
    { signal },
  );
}

const GPU_ENCODERS = ['h264_nvenc', 'hevc_nvenc', 'h264_qsv', 'h264_amf'];

export async function checkTools(paths: ToolPaths): Promise<ToolReport> {
  const [ffmpeg, ffprobe, realesrgan] = await Promise.all([
    versionOf(paths.ffmpeg),
    versionOf(paths.ffprobe),
    realesrganStatus(paths.realesrgan),
  ]);
  // Listing an encoder does not mean the GPU is there: encode one frame to be sure.
  const encoders = ffmpeg.ok
    ? await Promise.all(GPU_ENCODERS.map(async (name) => ({ name, ok: await encoderWorks(paths.ffmpeg, name) })))
    : [];
  return { ffmpeg, ffprobe, realesrgan, encoders, autoEncoder: encoders.find((e) => e.ok)?.name ?? 'libx264' };
}

async function versionOf(cmd: string): Promise<ToolStatus> {
  try {
    const r = await run(cmd, ['-version']);
    return r.code === 0 ? { ok: true, detail: r.stdout.split('\n')[0] ?? '' } : { ok: false, detail: `exit ${r.code}` };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

async function realesrganStatus(cmd: string): Promise<ToolStatus> {
  try {
    await run(cmd, ['-h'], { cwd: realesrganCwd(cmd) }); // prints usage; exit code varies by build
    return { ok: true, detail: cmd };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

async function encoderWorks(ffmpeg: string, encoder: string): Promise<boolean> {
  try {
    const r = await run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1',
      '-frames:v', '1', '-c:v', encoder, '-f', 'null', '-',
    ]);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** Tool paths come from settings; the auto-detected encoder is cached until settings change. */
export class MediaTools {
  private autoEncoder: Promise<string> | null = null;

  constructor(private readonly getPaths: () => ToolPaths) {}

  paths(): ToolPaths {
    return this.getPaths();
  }

  async check(): Promise<ToolReport> {
    const report = await checkTools(this.paths());
    this.autoEncoder = Promise.resolve(report.autoEncoder);
    return report;
  }

  resolveEncoder(encoder: string): Promise<string> {
    if (encoder !== 'auto') return Promise.resolve(encoder);
    this.autoEncoder ??= checkTools(this.paths()).then((r) => r.autoEncoder);
    return this.autoEncoder;
  }

  invalidate(): void {
    this.autoEncoder = null;
  }
}
