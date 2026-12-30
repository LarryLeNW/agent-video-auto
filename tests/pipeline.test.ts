import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GenerateInput, Job, Settings, TextInput, VideoOptions } from '../src/shared/types';
import { AccountPool } from '../src/main/accounts/pool';
import { openDatabase } from '../src/main/db/database';
import { AccountsRepo, CharactersRepo, FlowRepo, LibraryRepo } from '../src/main/db/repositories';
import { AppError } from '../src/main/errors';
import { JobEngine } from '../src/main/jobs/engine';
import { JobStore } from '../src/main/jobs/store';
import { createTextTask } from '../src/main/jobs/tasks/text';
import { checkTextFormat } from '../src/main/scripts/format';
import { plainSecretBox } from '../src/main/secrets';
import { createAppServices, type AppServices } from '../src/main/services/container';
import { FlowService, parseSceneIndex } from '../src/main/services/flow';

let dir: string;
const cleanup: (() => Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'video-ai-pipeline-'));
});
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  await rm(dir, { recursive: true, force: true });
});

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const settings = (): Settings => ({
  outputDir: dir,
  concurrency: 5,
  startDelayMs: 0,
  upscaleConcurrency: 1,
  ffmpegPath: 'ffmpeg',
  ffprobePath: '',
  realesrganPath: 'realesrgan-ncnn-vulkan',
  textProvider: 'claude-text',
  textModel: 'test-model',
  browserPageMode: 'debug',
});

// ---------- text jobs with a fake model ----------

type Reply = (input: TextInput, job: Job) => string;

function startApp(reply: Reply): { app: AppServices; prompts: TextInput[] } {
  const prompts: TextInput[] = [];
  const app = createAppServices({
    dbFile: ':memory:',
    defaults: settings(),
    secrets: plainSecretBox,
    textTask: async (job) => {
      prompts.push(job.input);
      const text = checkTextFormat(job.input.format, reply(job.input, job));
      await mkdir(dirname(job.input.outputPath), { recursive: true });
      await writeFile(job.input.outputPath, text);
      return { outputs: [job.input.outputPath] };
    },
  });
  app.engine.start();
  cleanup.push(() => app.close());
  return { app, prompts };
}

describe('characters from text', () => {
  it('adds characters written by AI, keeping existing ones', async () => {
    const { app } = startApp(() =>
      JSON.stringify({ characters: [{ name: 'Oren', description: 'new text' }, { name: 'Pinki', description: 'shy girl', voice: 'soft' }] }),
    );
    app.repos.characters.create({ handle: '@OREN', description: 'original' });
    const prompt = app.repos.library.list('prompt').find((p) => p.category === 'character')!;
    app.characters.fromText('Oren and Pinki', prompt.id);
    await waitFor(() => app.repos.characters.list().length === 2);
    const byHandle = Object.fromEntries(app.repos.characters.list().map((c) => [c.handle, c]));
    expect(byHandle['@OREN'].description).toBe('original');
    expect(byHandle['@PINKI']).toMatchObject({ description: 'shy girl', voice: 'soft' });
  });
});

// ---------- sequential flow runs ----------

function flowSetup(fail: (input: GenerateInput) => boolean = () => false) {
  const db = openDatabase(':memory:');
  const calls: GenerateInput[] = [];
  const engine = new JobEngine(
    new JobStore(db),
    {
      generate: async (job) => {
        calls.push(job.input);
        if (fail(job.input)) throw new AppError('bad_request', 'nope');
        return { outputs: [join(dir, `${job.input.media}_${job.input.fileStem}.out`)] };
      },
      upscale: async () => ({ outputs: [] }),
      text: async () => ({ outputs: [] }),
    },
    { tickMs: 10, backoffMs: () => 5 },
  );
  const flow = new FlowRepo(db);
  const characters = new CharactersRepo(db);
  const service = new FlowService(flow, new LibraryRepo(db), characters, engine, settings);
  engine.on('finished', (job) => service.onJobFinished(job));
  engine.start();
  cleanup.push(() => engine.shutdown());
  flow.insertMany('P', [1, 2, 3].map((n) => ({ imagePrompt: `img ${n}`, videoPrompt: `vid ${n} @A`, durationSec: 8, characters: ['@A'] })));
  return { service, calls, flow, characters, ids: flow.list('P').map((i) => i.id) };
}

const videoOpts = (patch: Partial<VideoOptions> = {}): VideoOptions => ({
  providerId: 'x',
  aspectRatio: '16:9',
  imageToVideo: false,
  upscale: null,
  sequential: true,
  withVoices: false,
  ...patch,
});

describe('sequential flow', () => {
  it('starts each video from the previous clip', async () => {
    const { service, calls, ids } = flowSetup();
    expect(service.generateVideos(ids, videoOpts())).toHaveLength(1);
    await waitFor(() => calls.length === 3);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.map((c) => c.startFrameFromVideo ?? null)).toEqual([
      null,
      join(dir, 'video_001.out'),
      join(dir, 'video_002.out'),
    ]);
  });

  it('stops a video run at the first failure', async () => {
    const { service, calls, ids, flow } = flowSetup((input) => input.fileStem === '002');
    service.generateVideos(ids, videoOpts());
    await waitFor(() => calls.length === 2);
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toHaveLength(2);
    expect(flow.list('P')[2].videoJobId).toBeNull();
  });

  it('keeps an image run going past a failure, using the last good image as reference', async () => {
    const { service, calls, ids } = flowSetup((input) => input.fileStem === '002');
    service.generateImages(ids, { providerId: 'x', aspectRatio: '16:9', sequential: true });
    await waitFor(() => calls.length === 3);
    expect(calls[1].referenceImages).toEqual([join(dir, 'image_001.out')]);
    expect(calls[2].referenceImages).toEqual([]); // row 2 failed: no image to pass on
  });

  it('adds character voices to the video prompt', async () => {
    const { service, calls, ids, characters } = flowSetup();
    characters.create({ handle: '@A', description: 'x', voice: 'deep calm voice' });
    service.generateVideos(ids.slice(0, 1), videoOpts({ sequential: false, withVoices: true }));
    await waitFor(() => calls.length === 1);
    expect(calls[0].prompt).toBe('vid 1 @A\n\nVoices: @A: deep calm voice');
  });

  it('uploads the saved image for character handles found only in the prompt and avoids Flow chat mentions', async () => {
    const { service, calls, ids, characters, flow } = flowSetup();
    const character = characters.create({ handle: '@CONGCHUA', description: 'A princess' });
    const imagePath = join(dir, 'characters', 'congchua.png');
    await mkdir(dirname(imagePath), { recursive: true });
    await writeFile(imagePath, 'character image');
    characters.setImage(character.id, imagePath);
    flow.update(ids[0], { videoPrompt: 'A wide garden scene with @congchua walking forward', characters: [] });

    service.generateVideos(ids.slice(0, 1), videoOpts({ providerId: 'flow-video', sequential: false }));
    await waitFor(() => calls.length === 1);

    expect(calls[0].referenceImages).toEqual([imagePath]);
    expect(calls[0].prompt).toBe('A wide garden scene with congchua walking forward');
  });

  it('routes sequential video scenes by Action and keeps each route configuration', async () => {
    const { service, calls, ids, flow } = flowSetup();
    flow.update(ids[0], { action: 'Veo' });
    flow.update(ids[1], { action: ' Seedance ' });
    flow.update(ids[2], { action: 'Veo' });
    service.generateVideos(ids, videoOpts({
      sequential: true,
      actionRoutes: {
        veo: { providerId: 'veo-provider', model: 'veo-model', quality: '1080p' },
        seedance: { providerId: 'seedance-provider', model: 'seedance-model', quality: '720p' },
      },
    }));
    await waitFor(() => calls.length === 3);
    expect(calls.map((call) => [call.providerId, call.model, call.quality])).toEqual([
      ['veo-provider', 'veo-model', '1080p'],
      ['seedance-provider', 'seedance-model', '720p'],
      ['veo-provider', 'veo-model', '1080p'],
    ]);
  });

  it('renames projects, saves action tags, and loads numbered images/videos from a folder', async () => {
    const { service, flow, ids } = flowSetup();
    flow.update(ids[0], { action: 'Veo' });
    expect(service.renameProject('P', 'Renamed Project')).toEqual({ project: 'Renamed Project', count: 3 });
    expect(flow.projects()).toEqual(['Renamed Project']);
    expect(flow.list('Renamed Project')[0].action).toBe('Veo');

    const imgDir = join(dir, 'media', 'images');
    const vidDir = join(dir, 'media', 'videos');
    const upDir = join(dir, 'media', 'Upscale');
    await mkdir(imgDir, { recursive: true });
    await mkdir(vidDir, { recursive: true });
    await mkdir(upDir, { recursive: true });
    await writeFile(join(imgDir, '001_12.png'), 'img1');
    await writeFile(join(vidDir, 'scene_002.mp4'), 'vid2');
    await writeFile(join(upDir, '003_1080p.mp4'), 'skip-upscale');

    expect(parseSceneIndex('001_12.png')).toBe(1);
    expect(parseSceneIndex('scene_002.mp4')).toBe(2);
    expect(parseSceneIndex('step-03.webp')).toBe(3);
    expect(parseSceneIndex('no-number.mp4')).toBeNull();

    const loaded = await service.loadMediaFromDir('Renamed Project', join(dir, 'media'));
    expect(loaded).toEqual({ matchedImages: 1, matchedVideos: 1 });
    const rows = flow.list('Renamed Project');
    expect(rows[0].imagePath).toBe(join(imgDir, '001_12.png'));
    expect(rows[1].videoPath).toBe(join(vidDir, 'scene_002.mp4'));
    expect(rows[2].videoPath).toBeNull();
  });
});

// ---------- text task over the job engine ----------

describe('text task', () => {
  it('leases a key from the pool, calls the provider and saves the checked reply', async () => {
    const db = openDatabase(':memory:');
    const accounts = new AccountsRepo(db, plainSecretBox);
    accounts.create({ providerId: 'claude-text', label: 'key 1', secret: 'secret-key' });
    const seen: { url: string; key: string | null }[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), key: new Headers(init?.headers).get('x-api-key') });
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: '```json\n{"scenes":[{"videoPrompt":"v"}]}\n```' }], stop_reason: 'end_turn' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    const engine = new JobEngine(
      new JobStore(db),
      {
        generate: async () => ({ outputs: [] }),
        upscale: async () => ({ outputs: [] }),
        text: createTextTask({ pool: new AccountPool(accounts), fetch: fakeFetch }),
      },
      { tickMs: 10 },
    );
    cleanup.push(() => engine.shutdown());
    const outputPath = join(dir, 'out', 'part.json');
    const finished = new Promise<Job>((resolve) => engine.on('finished', resolve));
    engine.enqueue({ spec: { kind: 'text', input: { providerId: 'claude-text', model: 'claude-x', prompt: 'p', format: 'scenes', outputPath } } });
    engine.start();
    const job = await finished;
    expect(job.status).toBe('done');
    expect(seen).toEqual([{ url: 'https://api.anthropic.com/v1/messages', key: 'secret-key' }]);
    expect(JSON.parse(await readFile(outputPath, 'utf8'))).toEqual({ scenes: [{ videoPrompt: 'v' }] });
  });
});
