import { join } from 'node:path';
import type {
  FlowChain,
  FlowItem,
  GenerateOptions,
  ImageOptions,
  Job,
  Settings,
  UpscaleOptions,
  VideoOptions,
} from '../../shared/types';
import type { CharactersRepo, FlowRepo, LibraryRepo } from '../db/repositories';
import { parseScript } from '../flow/script-parser';
import type { JobEngine } from '../jobs/engine';
import { upscaleOutputPath } from '../media/scan';
import { safeFileName } from '../util/files';
import { isObject } from '../util/json';

const pad = (n: number) => String(n).padStart(3, '0');

/** Adds character voices to a video prompt: as a "voices" key for JSON prompts, else as a closing line. */
export function addVoices(prompt: string, voices: [handle: string, voice: string][]): string {
  if (voices.length === 0) return prompt;
  try {
    const data: unknown = JSON.parse(prompt);
    if (isObject(data)) return JSON.stringify({ ...data, voices: Object.fromEntries(voices) });
  } catch {
    // plain-text prompt
  }
  return `${prompt.trim()}\n\nVoices: ${voices.map(([h, v]) => `${h}: ${v}`).join('; ')}`;
}

export class FlowService {
  constructor(
    private readonly flow: FlowRepo,
    private readonly library: LibraryRepo,
    private readonly characters: CharactersRepo,
    private readonly engine: JobEngine,
    private readonly settings: () => Settings,
  ) {}

  importScript(scriptId: number, project?: string): { project: string; count: number } {
    const script = this.library.get(scriptId);
    if (script?.kind !== 'script') throw new Error('Kịch bản không tồn tại');
    const parsed = parseScript(script.content);
    const name = (project?.trim() || parsed.title || script.name).trim();
    return { project: name, count: this.flow.insertMany(name, parsed.scenes) };
  }

  /** Sequential: only the first row starts now; each finished row starts the next (see onJobFinished). */
  generateImages(ids: number[], opts: ImageOptions): Job[] {
    const items = this.flow.getMany(ids);
    const empty = items.find((it) => !it.imagePrompt.trim());
    if (empty) throw new Error(`Dòng ${empty.idx} chưa có prompt ảnh`);
    if (!opts.sequential) return items.map((item) => this.enqueueImage(item, opts, [], null));
    const [first, ...rest] = items;
    return first ? [this.enqueueImage(first, opts, rest.map((i) => i.id), null)] : [];
  }

  generateVideos(ids: number[], opts: VideoOptions): Job[] {
    const items = this.flow.getMany(ids);
    // In sequential mode only the first row starts from its own image; the others start from the previous clip.
    const needImage = opts.imageToVideo ? (opts.sequential ? items.slice(0, 1) : items) : [];
    const problem = items.find((it) => !it.videoPrompt.trim()) ?? needImage.find((it) => !it.imagePath);
    if (problem) {
      throw new Error(
        problem.videoPrompt.trim()
          ? `Dòng ${problem.idx} chưa có ảnh: tạo ảnh trước hoặc tắt "Image to Video"`
          : `Dòng ${problem.idx} chưa có prompt video`,
      );
    }
    if (!opts.sequential) return items.map((item) => this.enqueueVideo(item, opts, [], null));
    const [first, ...rest] = items;
    return first ? [this.enqueueVideo(first, opts, rest.map((i) => i.id), null)] : [];
  }

  /** Stores finished results on their rows, chains upscale and sequential runs. Returns true if a row changed. */
  onJobFinished(job: Job): boolean {
    const target = job.target;
    if (!target) return false;
    const output = job.status === 'done' ? job.outputs[0] : undefined;
    switch (target.type) {
      case 'flow-image': {
        const stored = !!output && this.flow.setResult(target.id, 'image', job.id, output);
        // A failed image does not block the next one; a cancelled one stops the run.
        const next =
          !!target.chain && job.status !== 'cancelled' && this.continueImages(target.chain, output ?? null, job.id);
        return stored || next;
      }
      case 'flow-video': {
        if (!output) return false; // the next clip needs this one's last frame: the run stops here
        const stored = this.flow.setResult(target.id, 'video', job.id, output);
        if (stored && target.upscale) this.enqueueUpscale(target.id, output, target.upscale);
        const next = !!target.chain && this.continueVideos(target.chain, output, job.id);
        return stored || next;
      }
      case 'flow-upscale':
        return !!output && this.flow.setResult(target.id, 'upscale', job.id, output);
      default:
        return false;
    }
  }

  private enqueueImage(item: FlowItem, opts: ImageOptions, remaining: number[], previousImage: string | null): Job {
    const refs = this.characterImages(item.characters);
    if (previousImage) refs.push(previousImage);
    const job = this.engine.enqueue({
      spec: {
        kind: 'generate',
        input: { ...this.baseInput(item, opts, 'images'), media: 'image', prompt: item.imagePrompt, referenceImages: refs },
      },
      target: { type: 'flow-image', id: item.id, ...(remaining.length > 0 && { chain: { remaining, opts } }) },
    });
    this.flow.setJob(item.id, 'image', job.id);
    return job;
  }

  private enqueueVideo(item: FlowItem, opts: VideoOptions, remaining: number[], previousVideo: string | null): Job {
    const startImage = !previousVideo && opts.imageToVideo && item.imagePath ? [item.imagePath] : [];
    const job = this.engine.enqueue({
      spec: {
        kind: 'generate',
        input: {
          ...this.baseInput(item, opts, 'videos'),
          media: 'video',
          prompt: opts.withVoices ? this.withVoices(item) : item.videoPrompt,
          durationSec: item.durationSec,
          referenceImages: startImage,
          ...(previousVideo && { startFrameFromVideo: previousVideo }),
        },
      },
      target: {
        type: 'flow-video',
        id: item.id,
        ...(opts.upscale && { upscale: opts.upscale }),
        ...(remaining.length > 0 && { chain: { remaining, opts } }),
      },
    });
    this.flow.setJob(item.id, 'video', job.id);
    return job;
  }

  /**
   * Starts the next row of a sequential run; rows deleted meanwhile are skipped. Nothing is started if the next
   * row already has a newer job: the run moved on before (e.g. this job is a retry of a failed image).
   */
  private continueImages(chain: FlowChain<ImageOptions>, previousImage: string | null, afterJobId: number): boolean {
    for (const [i, id] of chain.remaining.entries()) {
      const next = this.flow.get(id);
      if (!next?.imagePrompt.trim()) continue;
      if ((next.imageJobId ?? 0) > afterJobId) return false;
      this.enqueueImage(next, chain.opts, chain.remaining.slice(i + 1), previousImage);
      return true;
    }
    return false;
  }

  private continueVideos(chain: FlowChain<VideoOptions>, previousVideo: string, afterJobId: number): boolean {
    for (const [i, id] of chain.remaining.entries()) {
      const next = this.flow.get(id);
      if (!next?.videoPrompt.trim()) continue;
      if ((next.videoJobId ?? 0) > afterJobId) return false;
      this.enqueueVideo(next, chain.opts, chain.remaining.slice(i + 1), previousVideo);
      return true;
    }
    return false;
  }

  private withVoices(item: FlowItem): string {
    const voices = this.characters
      .getByHandles(item.characters)
      .filter((c) => c.voice?.trim())
      .map((c): [string, string] => [c.handle, c.voice!.trim()]);
    return addVoices(item.videoPrompt, voices);
  }

  private enqueueUpscale(itemId: number, source: string, opts: UpscaleOptions): void {
    const job = this.engine.enqueue({
      spec: { kind: 'upscale', input: { ...opts, sourcePath: source, outputPath: upscaleOutputPath(source, opts.targetHeight) } },
      target: { type: 'flow-upscale', id: itemId },
      maxAttempts: 1,
    });
    this.flow.setJob(itemId, 'upscale', job.id);
  }

  private baseInput(item: FlowItem, opts: GenerateOptions, folder: string) {
    return {
      providerId: opts.providerId,
      aspectRatio: opts.aspectRatio,
      model: opts.model,
      quality: opts.quality,
      outputDir: join(this.settings().outputDir, safeFileName(item.project), folder),
      fileStem: pad(item.idx),
    };
  }

  private characterImages(handles: string[]): string[] {
    return this.characters
      .getByHandles(handles)
      .map((c) => c.imagePath)
      .filter((p): p is string => !!p);
  }
}
