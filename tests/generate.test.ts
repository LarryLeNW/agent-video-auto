import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GenerateInput, Job } from '../src/shared/types';
import { AccountPool } from '../src/main/accounts/pool';
import { openDatabase } from '../src/main/db/database';
import { AccountsRepo } from '../src/main/db/repositories';
import { httpError } from '../src/main/errors';
import { JobEngine } from '../src/main/jobs/engine';
import { JobStore } from '../src/main/jobs/store';
import { createGenerateTask } from '../src/main/jobs/tasks/generate';
import { createMockProvider } from '../src/main/providers/mock';
import { ProviderRegistry } from '../src/main/providers/registry';
import type { GenerationProvider } from '../src/main/providers/types';
import { plainSecretBox } from '../src/main/secrets';

let dir: string;
let engine: JobEngine | null = null;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'video-ai-test-'));
});
afterEach(async () => {
  await engine?.shutdown();
  engine = null;
  await rm(dir, { recursive: true, force: true });
});

function setup(providers: ProviderRegistry) {
  const db = openDatabase(':memory:');
  const accounts = new AccountsRepo(db, plainSecretBox);
  const pool = new AccountPool(accounts);
  engine = new JobEngine(new JobStore(db), {
    generate: createGenerateTask({ providers, pool }),
    upscale: async () => ({ outputs: [] }),
    text: async () => ({ outputs: [] }),
  }, { tickMs: 10, backoffMs: () => 5 });
  return { accounts, engine };
}

const run = (e: JobEngine, input: GenerateInput) =>
  new Promise<Job>((resolve) => {
    e.on('finished', resolve);
    e.enqueue({ spec: { kind: 'generate', input } });
    e.start();
  });

const baseInput = (providerId: string): GenerateInput => ({
  providerId,
  media: 'image',
  prompt: 'an old man in a hat',
  aspectRatio: '16:9',
  outputDir: dir,
  fileStem: 'scene',
});

describe('generate task', () => {
  it('submits, polls and saves the mock image', async () => {
    const { engine } = setup(new ProviderRegistry().register(createMockProvider('image', { durationMs: 30, pollIntervalMs: 10 })));
    const job = await run(engine, baseInput('mock-image'));
    expect(job.status).toBe('done');
    expect(job.outputs).toHaveLength(1);
    expect(job.outputs[0]).toMatch(/scene_\d+\.svg$/);
    expect(await readFile(job.outputs[0], 'utf8')).toContain('an old man in a hat');
  });

  it('cools down a rate-limited account and finishes on the next one', async () => {
    const keysUsed: string[] = [];
    const provider: GenerationProvider = {
      info: { id: 'keyed', label: 'Keyed', media: 'image', requiresAccount: true, implemented: true, aspectRatios: ['16:9'] },
      async submit(_req, ctx) {
        keysUsed.push(ctx.secret!);
        if (ctx.secret === 'key-1') throw httpError(429, 'slow down', '30');
        return { type: 'done', assets: [{ data: Buffer.from('png'), ext: 'png' }] };
      },
    };
    const { accounts, engine } = setup(new ProviderRegistry().register(provider));
    const first = accounts.create({ providerId: 'keyed', label: 'A', secret: 'key-1' });
    accounts.create({ providerId: 'keyed', label: 'B', secret: 'key-2' });

    const job = await run(engine, baseInput('keyed'));
    expect(job.status).toBe('done');
    expect(keysUsed).toEqual(['key-1', 'key-2']);
    const cooled = accounts.view(first.id);
    expect(cooled.status).toBe('cooldown');
    expect(cooled.cooldownUntil).toBeGreaterThan(Date.now() + 20_000);
  });

  it('fails with a clear message when no account is configured', async () => {
    const provider: GenerationProvider = {
      info: { id: 'keyed', label: 'Keyed', media: 'image', requiresAccount: true, implemented: true, aspectRatios: ['16:9'] },
      submit: async () => ({ type: 'done', assets: [] }),
    };
    const { engine } = setup(new ProviderRegistry().register(provider));
    const job = await run(engine, baseInput('keyed'));
    expect(job.status).toBe('failed');
    expect(job.error).toContain('Chưa có tài khoản');
  });
});
