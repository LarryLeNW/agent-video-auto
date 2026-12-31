import { readdir } from 'node:fs/promises';
import { extname, join, parse } from 'node:path';
import type {
  FlowChain,
  FlowItem,
  FlowMediaLoadResult,
  GenerateOptions,
  ImageOptions,
  Job,
  Settings,
  UpscaleOptions,
  VideoOptions,
} from '../../shared/types';
import type { CharactersRepo, FlowRepo, LibraryRepo } from '../db/repositories';
import { extractHandles, normalizeHandle } from '../flow/handles';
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

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi']);

/** Extracts a leading scene index from filenames like "001.mp4", "001_12.png", "scene_005.mp4", or "step-3.webp". */
export function parseSceneIndex(filePath: string): number | null {
  const stem = parse(filePath).name;
  const match = stem.match(/^(?:scene|step|clip|shot|img|vid)?[\s_-]*0*(\d+)(?:\D|$)/i);
  if (!match) return null;
  const idx = Number(match[1]);
  return Number.isInteger(idx) && idx > 0 ? idx : null;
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

  renameProject(oldName: string, newName: string): { project: string; count: number } {
    const project = newName.trim();
    if (!project) throw new Error('Tên dự án không được để trống');
    return { project, count: this.flow.renameProject(oldName, project) };
  }

  /**
   * Scans `dir` (and immediate subfolders such as "images"/"videos") for numbered image and video files,
   * attaching them to matching Flow rows by scene index (`idx`). Skips "Upscale" and hidden folders.
   */
  async loadMediaFromDir(project: string, dir: string): Promise<FlowMediaLoadResult> {
    const items = this.flow.list(project);
    if (items.length === 0) throw new Error('Dự án chưa có dòng nào để gắn ảnh/video');
    const byIdx = new Map(items.map((it) => [it.idx, it]));
    const imageMap = new Map<number, string>();
    const videoMap = new Map<number, string>();

    const scan = async (folder: string, depth: number) => {
      const entries = await readdir(folder, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (depth < 1 && entry.name.toLowerCase() !== 'upscale' && entry.name.toLowerCase() !== 'frames') {
            await scan(full, depth + 1);
          }
          continue;
        }
        if (entry.name.includes('.part.')) continue;
        const ext = extname(entry.name).toLowerCase();
        const idx = parseSceneIndex(entry.name);
        if (idx === null || !byIdx.has(idx)) continue;
        if (IMAGE_EXT.has(ext)) imageMap.set(idx, full);
        else if (VIDEO_EXT.has(ext)) videoMap.set(idx, full);
      }
    };

    await scan(dir, 0);
    for (const [idx, path] of imageMap) this.flow.setMedia(byIdx.get(idx)!.id, 'image', path);
    for (const [idx, path] of videoMap) this.flow.setMedia(byIdx.get(idx)!.id, 'video', path);
    return { matchedImages: imageMap.size, matchedVideos: videoMap.size };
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
    const refs = this.characterReferences(item.imagePrompt, item.characters, opts.providerId);
    if (previousImage) refs.push({ path: previousImage, label: 'previous image' });
    const job = this.engine.enqueue({
      spec: {
        kind: 'generate',
        input: {
          ...this.baseInput(item, opts, 'images'),
          media: 'image',
          prompt: this.promptForProvider(item.imagePrompt, opts.providerId),
          referenceImages: refs.map((reference) => reference.path),
          referenceImageLabels: refs.map((reference) => reference.label),
        },
      },
      target: { type: 'flow-image', id: item.id, ...(remaining.length > 0 && { chain: { remaining, opts } }) },
    });
    this.flow.setJob(item.id, 'image', job.id);
    return job;
  }

  private enqueueVideo(item: FlowItem, opts: VideoOptions, remaining: number[], previousVideo: string | null): Job {
    const route = opts.actionRoutes?.[item.action.trim().toLowerCase()];
    const providerId = route?.providerId ?? opts.providerId;
    const sourcePrompt = opts.withVoices ? this.withVoices(item) : item.videoPrompt;
    const references = this.characterReferences(item.videoPrompt, item.characters, providerId);
    const job = this.engine.enqueue({
      spec: {
        kind: 'generate',
        input: {
          ...this.baseInput(item, opts, 'videos'),
          ...(route && {
            providerId: route.providerId,
            model: route.model || undefined,
            quality: route.quality || undefined,
          }),
          media: 'video',
          prompt: this.promptForProvider(sourcePrompt, providerId),
          durationSec: item.durationSec,
          referenceImages: references.map((reference) => reference.path),
          referenceImageLabels: references.map((reference) => reference.label),
          ...(!previousVideo && opts.imageToVideo && item.imagePath && { startFrameImage: item.imagePath }),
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
      .getByHandles(this.handlesIn(item.videoPrompt, item.characters))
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

  private characterReferences(prompt: string, explicitHandles: string[], providerId: string): { path: string; label: string }[] {
    const handles = this.handlesIn(prompt, explicitHandles);
    const byHandle = new Map(this.characters.getByHandles(handles).map((character) => [character.handle, character]));
    const missing = providerId === 'flow-image' || providerId === 'flow-video'
      ? handles.filter((handle) => !byHandle.get(handle)?.imagePath)
      : [];
    if (missing.length > 0) {
      throw new Error(`Chưa có file ảnh cho nhân vật ${missing.join(', ')}. Hãy tạo hoặc nhập ảnh trong trang Nhân vật.`);
    }
    const seen = new Set<string>();
    return handles.flatMap((handle) => {
      const path = byHandle.get(handle)?.imagePath;
      if (!path || seen.has(path)) return [];
      seen.add(path);
      return [{ path, label: parse(path).name }];
    });
  }

  private handlesIn(prompt: string, explicitHandles: string[]): string[] {
    const handles = new Set<string>();
    for (const raw of [...explicitHandles, ...extractHandles(prompt)]) {
      try {
        handles.add(normalizeHandle(raw));
      } catch {
        // Ignore malformed legacy character labels; only valid @HANDLE tags can match a character record.
      }
    }
    return [...handles];
  }

  private promptForProvider(prompt: string, providerId: string): string {
    if (providerId !== 'flow-image' && providerId !== 'flow-video') return prompt;
    return prompt.replace(/@[A-Za-z0-9_]+/g, (handle) => handle.slice(1));
  }
}
