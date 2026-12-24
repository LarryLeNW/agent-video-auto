import { afterEach, describe, expect, it } from 'vitest';
import type { GenerateInput, Job } from '../src/shared/types';
import { openDatabase } from '../src/main/db/database';
import { AppError, DeferError } from '../src/main/errors';
import { JobEngine, type EngineOptions, type TaskHandlers } from '../src/main/jobs/engine';
import { JobStore } from '../src/main/jobs/store';

const input: GenerateInput = {
  providerId: 'test',
  media: 'image',
  prompt: 'p',
  aspectRatio: '16:9',
  outputDir: '.',
  fileStem: 'x',
};
const upscaleInput = {
  sourcePath: 'a.mp4',
  outputPath: 'b.mp4',
  mode: 'ffmpeg' as const,
  model: '',
  targetHeight: 1080,
  encoder: 'libx264',
  casStrength: 0,
  crf: 19,
};

const engines: JobEngine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.shutdown()));
});

function setup(handlers: Partial<TaskHandlers>, opts: Partial<EngineOptions> = {}, store = new JobStore(openDatabase(':memory:'))) {
  const engine = new JobEngine(
    store,
    { generate: async () => ({ outputs: [] }), upscale: async () => ({ outputs: [] }), text: async () => ({ outputs: [] }), ...handlers },
    { tickMs: 10, backoffMs: () => 5, ...opts },
  );
  engines.push(engine);
  return { store, engine };
}

function finished(engine: JobEngine, count: number): Promise<Job[]> {
  return new Promise((resolve) => {
    const jobs: Job[] = [];
    engine.on('finished', (job) => {
      jobs.push(job);
      if (jobs.length === count) resolve(jobs);
    });
  });
}

function statusReached(engine: JobEngine, status: Job['status']): Promise<Job> {
  return new Promise((resolve) => engine.on('job', (job) => job.status === status && resolve(job)));
}

describe('JobEngine', () => {
  it('never runs more jobs than the concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const { engine } = setup(
      {
        generate: async (_job, ctx) => {
          peak = Math.max(peak, ++active);
          await ctx.sleep(20);
          active--;
          return { outputs: ['ok'] };
        },
      },
      { concurrency: 2 },
    );
    const done = finished(engine, 6);
    for (let i = 0; i < 6; i++) engine.enqueue({ spec: { kind: 'generate', input } });
    engine.start();
    const jobs = await done;
    expect(peak).toBe(2);
    expect(jobs.every((j) => j.status === 'done' && j.outputs[0] === 'ok')).toBe(true);
  });

  it('caps a job kind with kindLimits', async () => {
    let active = 0;
    let peak = 0;
    const { engine } = setup(
      {
        upscale: async (_job, ctx) => {
          peak = Math.max(peak, ++active);
          await ctx.sleep(20);
          active--;
          return { outputs: [] };
        },
      },
      { concurrency: 5, kindLimits: { upscale: 1 } },
    );
    const done = finished(engine, 3);
    for (let i = 0; i < 3; i++) engine.enqueue({ spec: { kind: 'upscale', input: upscaleInput } });
    engine.start();
    await done;
    expect(peak).toBe(1);
  });

  it('retries retryable errors, then succeeds', async () => {
    let calls = 0;
    const { engine } = setup({
      generate: async () => {
        if (++calls < 3) throw new AppError('server', 'boom');
        return { outputs: ['ok'] };
      },
    });
    const done = finished(engine, 1);
    engine.enqueue({ spec: { kind: 'generate', input }, maxAttempts: 3 });
    engine.start();
    const [job] = await done;
    expect(job.status).toBe('done');
    expect(job.attempts).toBe(2);
    expect(calls).toBe(3);
  });

  it('fails at once on a non-retryable error', async () => {
    let calls = 0;
    const { engine } = setup({
      generate: async () => {
        calls++;
        throw new AppError('content_policy', 'blocked');
      },
    });
    const done = finished(engine, 1);
    engine.enqueue({ spec: { kind: 'generate', input }, maxAttempts: 3 });
    engine.start();
    const [job] = await done;
    expect(job.status).toBe('failed');
    expect(job.error).toBe('blocked');
    expect(calls).toBe(1);
  });

  it('gives up after maxAttempts', async () => {
    let calls = 0;
    const { engine } = setup({
      generate: async () => {
        calls++;
        throw new AppError('network', 'down');
      },
    });
    const done = finished(engine, 1);
    engine.enqueue({ spec: { kind: 'generate', input }, maxAttempts: 2 });
    engine.start();
    const [job] = await done;
    expect(job.status).toBe('failed');
    expect(calls).toBe(2);
  });

  it('does not count a deferral as a failed attempt', async () => {
    let calls = 0;
    const { engine } = setup({
      generate: async () => {
        if (++calls === 1) throw new DeferError(5, 'waiting');
        return { outputs: [] };
      },
    });
    const done = finished(engine, 1);
    engine.enqueue({ spec: { kind: 'generate', input } });
    engine.start();
    const [job] = await done;
    expect(job.status).toBe('done');
    expect(job.attempts).toBe(0);
  });

  it('cancels a running job', async () => {
    const { engine } = setup({
      generate: async (_job, ctx) => {
        await ctx.sleep(10_000);
        return { outputs: [] };
      },
    });
    const done = finished(engine, 1);
    const job = engine.enqueue({ spec: { kind: 'generate', input } });
    const running = statusReached(engine, 'running');
    engine.start();
    await running;
    engine.cancel([job.id]);
    const [result] = await done;
    expect(result.status).toBe('cancelled');
  });

  it('leaves running jobs resumable on shutdown and resumes them with their checkpoint', async () => {
    const db = openDatabase(':memory:');
    const store = new JobStore(db);
    const first = setup(
      {
        generate: async (_job, ctx) => {
          ctx.checkpoint({ remoteId: 'r-1' });
          ctx.setStatus('polling');
          await ctx.sleep(10_000);
          return { outputs: [] };
        },
      },
      {},
      store,
    );
    const job = first.engine.enqueue({ spec: { kind: 'generate', input } });
    const polling = statusReached(first.engine, 'polling');
    first.engine.start();
    await polling;
    await first.engine.shutdown();
    expect(store.get(job.id)?.status).toBe('polling');

    let resumedFrom: unknown;
    const second = setup(
      {
        generate: async (j) => {
          resumedFrom = j.checkpoint?.remoteId;
          return { outputs: ['resumed'] };
        },
      },
      {},
      store,
    );
    const done = finished(second.engine, 1);
    second.engine.start();
    const [result] = await done;
    expect(resumedFrom).toBe('r-1');
    expect(result.outputs).toEqual(['resumed']);
  });
});
