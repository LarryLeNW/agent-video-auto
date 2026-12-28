import { readFileSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Character, GenerateOptions, Job, Settings } from '../../shared/types';
import type { CharactersRepo, LibraryRepo } from '../db/repositories';
import { AppError } from '../errors';
import type { JobEngine } from '../jobs/engine';
import { extractCharacters } from '../scripts/outline';
import { renderTemplate } from '../scripts/templates';
import { safeFileName } from '../util/files';
import { parseJsonReply } from '../util/json';
import { textLlmOrDefault } from '../llm/registry';

export function defaultCharacterPrompt(c: Character): string {
  return [
    `Character reference sheet. ${c.description}`.trim(),
    'Show the same person three times full body (front, three-quarter, back) and one close-up portrait on the right.',
    'Plain white background, neutral studio lighting, photorealistic, identical face and outfit in every view.',
  ].join(' ');
}

export class CharacterService {
  constructor(
    private readonly repo: CharactersRepo,
    private readonly library: LibraryRepo,
    private readonly engine: JobEngine,
    private readonly settings: () => Settings,
  ) {}

  generate(ids: number[], opts: GenerateOptions): Job[] {
    const outputDir = join(this.settings().outputDir, 'characters');
    return ids.map((id) => {
      const character = this.repo.get(id);
      if (!character) throw new Error(`Nhân vật ${id} không tồn tại`);
      const job = this.engine.enqueue({
        spec: {
          kind: 'generate',
          input: {
            providerId: opts.providerId,
            media: 'image',
            prompt: character.prompt || defaultCharacterPrompt(character),
            aspectRatio: opts.aspectRatio,
            model: opts.model,
            quality: opts.quality,
            outputDir,
            fileStem: safeFileName(character.handle.slice(1)),
          },
        },
        target: { type: 'character', id },
      });
      this.repo.setJob(id, job.id);
      return job;
    });
  }

  async importImage(id: number, sourcePath: string): Promise<Character> {
    const character = this.repo.get(id);
    if (!character) throw new Error(`Nhân vật ${id} không tồn tại`);
    const ext = extname(sourcePath).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
      throw new AppError('bad_request', 'Ảnh cần có định dạng PNG, JPG, WEBP hoặc GIF');
    }
    const dir = join(this.settings().outputDir, 'characters', 'imported');
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${safeFileName(character.handle.slice(1))}_${Date.now()}${ext}`);
    await copyFile(sourcePath, file);
    this.repo.setImage(id, file);
    return this.repo.get(id)!;
  }

  /** Asks the text AI (Claude/OpenAI/OpenRouter) to write characters from a story; they are added when done. */
  fromText(text: string, promptId: number): Job {
    if (!text.trim()) throw new Error('Nhập đoạn văn mô tả nhân vật');
    const template = this.library.get(promptId);
    if (template?.kind !== 'prompt') throw new Error('Chưa chọn mẫu prompt tạo nhân vật (Thư viện prompt)');
    const settings = this.settings();
    const llm = textLlmOrDefault(settings.textProvider);
    return this.engine.enqueue({
      spec: {
        kind: 'text',
        input: {
          providerId: llm.info.id,
          model: settings.textModel.trim() || llm.defaultModel,
          prompt: renderTemplate(template.content, { TEXT: text.trim() }),
          format: 'characters',
          outputPath: join(settings.outputDir, 'characters', 'ai', `${Date.now()}.json`),
        },
      },
      target: { type: 'characters-ai' },
    });
  }

  /** Attaches a finished image, or adds AI-written characters. Returns true if something changed. */
  onJobFinished(job: Job): boolean {
    if (job.status !== 'done' || !job.outputs[0]) return false;
    if (job.target?.type === 'characters-ai') return this.addFromReply(job.outputs[0]) > 0;
    if (job.target?.type !== 'character') return false;
    const character = this.repo.get(job.target.id);
    if (character?.jobId !== job.id) return false; // a newer job replaced this one
    this.repo.setImage(character.id, job.outputs[0]);
    return true;
  }

  /** Characters already in the list are kept as they are. Returns how many were added. */
  private addFromReply(path: string): number {
    let drafts: ReturnType<typeof extractCharacters>;
    try {
      drafts = extractCharacters(parseJsonReply(readFileSync(path, 'utf8')));
    } catch {
      return 0;
    }
    const existing = new Set(this.repo.getByHandles(drafts.map((d) => d.handle)).map((c) => c.handle));
    let added = 0;
    for (const d of drafts) {
      if (existing.has(d.handle)) continue;
      try {
        this.repo.create({ handle: d.handle, description: d.description, voice: d.voice });
        added++;
      } catch {
        // skip names the handle rules reject
      }
    }
    return added;
  }
}
