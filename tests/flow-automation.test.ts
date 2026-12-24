import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FLOW_ACCOUNT_PROVIDER, type Job } from '../src/shared/types';
import { AccountPool } from '../src/main/accounts/pool';
import { openDatabase } from '../src/main/db/database';
import { AccountsRepo } from '../src/main/db/repositories';
import { classifyFlowError, mediaExt, parseFlowBody, scanFlowJson } from '../src/main/flow/media-scan';
import { isFlowApiUrl, NetworkWatch, type Cdp } from '../src/main/flow/network-watch';
import { JobEngine } from '../src/main/jobs/engine';
import { JobStore } from '../src/main/jobs/store';
import { createGenerateTask } from '../src/main/jobs/tasks/generate';
import { createFlowProvider, type FlowRunner } from '../src/main/providers/flow';
import { ProviderRegistry } from '../src/main/providers/registry';
import { plainSecretBox } from '../src/main/secrets';

const gcs = (path: string) => `https://storage.googleapis.com/ai-sandbox/${path}?GoogleAccessId=x&Signature=y`;

describe('Flow responses', () => {
  it('strips the anti-hijacking prefix and ignores non-JSON', () => {
    expect(parseFlowBody(`)]}'\n{"a":1}`)).toEqual({ a: 1 });
    expect(parseFlowBody('<html>')).toBeUndefined();
    expect(parseFlowBody('{broken')).toBeUndefined();
  });

  it('finds generated images with their media id', () => {
    const scan = scanFlowJson({
      media: [
        { name: 'm1', image: { generatedImage: { fifeUrl: gcs('image/1'), mediaGenerationId: 'CAM1' } } },
        { name: 'm2', image: { generatedImage: { encodedImage: 'A'.repeat(400), mimeType: 'image/jpeg' } } },
      ],
    });
    expect(scan.media).toEqual([
      { kind: 'image', url: gcs('image/1'), key: 'CAM1', owner: undefined },
      { kind: 'image', data: 'A'.repeat(400), mime: 'image/jpeg', key: `inline:${'A'.repeat(64)}`, owner: undefined },
    ]);
  });

  it('follows video operations from submit to done, skipping thumbnails', () => {
    const submitted = scanFlowJson({
      operations: [{ operation: { name: 'op1' }, sceneId: 's1', status: 'MEDIA_GENERATION_STATUS_PENDING' }],
      remainingCredits: 80,
    });
    expect(submitted.operations).toEqual([{ name: 'op1', state: 'pending' }]);
    expect(submitted.media).toEqual([]);

    const done = scanFlowJson({
      operations: [
        {
          operation: {
            name: 'op1',
            metadata: { video: { fifeUrl: gcs('video/1'), mediaGenerationId: 'V1', thumbnail: { fifeUrl: gcs('image/t') } } },
          },
          status: 'MEDIA_GENERATION_STATUS_SUCCESSFUL',
        },
      ],
    });
    expect(done.operations).toEqual([{ name: 'op1', state: 'done' }]);
    expect(done.media).toEqual([{ kind: 'video', url: gcs('video/1'), key: 'V1', owner: 'op1' }]);
  });

  it('reads why an operation failed', () => {
    const scan = scanFlowJson({
      operations: [
        {
          operation: { name: 'op2', error: { code: 3, message: 'Generation blocked', details: [{ reason: 'PUBLIC_ERROR_UNSAFE_GENERATION' }] } },
          status: 'MEDIA_GENERATION_STATUS_FAILED',
        },
      ],
    });
    expect(scan.operations[0].state).toBe('failed');
    expect(scan.operations[0].problem?.code).toBe('content_policy');
    expect(scan.operations[0].problem?.message).toContain('PUBLIC_ERROR_UNSAFE_GENERATION');
  });

  it('classifies API errors into retry / cooldown decisions', () => {
    expect(scanFlowJson({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Too many' } }).problems[0].code).toBe('rate_limited');
    expect(classifyFlowError({ code: 429, message: 'Not enough credits' }).code).toBe('quota');
    expect(classifyFlowError({ code: 403, message: 'reCAPTCHA evaluation failed' }).code).toBe('captcha');
    expect(classifyFlowError({ code: 401, status: 'UNAUTHENTICATED', message: 'x' }).code).toBe('auth');
    expect(classifyFlowError({ code: 400, status: 'INVALID_ARGUMENT', message: 'x' }).code).toBe('bad_request');
    expect(classifyFlowError({ code: 500, message: 'x' }).code).toBe('server');
  });

  it('names files by their content', () => {
    expect(mediaExt(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), 'image')).toBe('png');
    expect(mediaExt(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), 'image')).toBe('jpg');
    expect(mediaExt(Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), 'video')).toBe('mp4');
    expect(mediaExt(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'video')).toBe('mp4');
    expect(mediaExt(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'image', 'image/webp')).toBe('webp');
  });

  it('only watches the Flow API', () => {
    expect(isFlowApiUrl('https://aisandbox-pa.googleapis.com/v1/video:batchCheckAsyncVideoGenerationStatus')).toBe(true);
    expect(isFlowApiUrl('https://flow.google.com/api/trpc/project.list')).toBe(true);
    expect(isFlowApiUrl('https://fonts.googleapis.com/css2?family=x')).toBe(true);
    expect(isFlowApiUrl('https://flow.google.com/main.js')).toBe(false);
    expect(isFlowApiUrl('https://www.google-analytics.com/collect')).toBe(false);
    expect(isFlowApiUrl('https://googleapis.com.evil.example/x')).toBe(false);
  });
});

/** Replays network events the way Chrome sends them; bodies are served by Network.getResponseBody. */
function fakeCdp() {
  const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  const bodies = new Map<string, string>();
  let next = 0;
  const cdp: Cdp = {
    async send<T>(method: string, params?: Record<string, unknown>) {
      if (method !== 'Network.getResponseBody') throw new Error(method);
      const body = bodies.get(String(params?.requestId));
      if (body === undefined) throw new Error('No resource with given identifier found');
      return { body, base64Encoded: false } as T;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (method: string, params: Record<string, unknown>) => listeners.forEach((l) => l(method, params));
  const respond = (method: string, url: string, status: number, body?: unknown) => {
    const requestId = String(++next);
    emit('Network.requestWillBeSent', { requestId, request: { url, method } });
    emit('Network.responseReceived', { requestId, response: { status, mimeType: body === undefined ? 'text/html' : 'application/json' } });
    if (body !== undefined) bodies.set(requestId, JSON.stringify(body));
    emit('Network.loadingFinished', { requestId });
  };
  return { cdp, respond, listeners };
}

const API = 'https://aisandbox-pa.googleapis.com/v1';

describe('NetworkWatch', () => {
  it('keeps what the project already had out of the results', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    respond('GET', `${API}/projects/p/media`, 200, { media: [{ image: { generatedImage: { fifeUrl: gcs('image/old'), mediaGenerationId: 'OLD' } } }] });
    await watch.settle();

    watch.arm();
    respond('POST', `${API}/projects/p/flowMedia:batchGenerateImages`, 200, {
      media: [
        { image: { generatedImage: { fifeUrl: gcs('image/old'), mediaGenerationId: 'OLD' } } },
        { image: { generatedImage: { fifeUrl: gcs('image/new'), mediaGenerationId: 'NEW' } } },
      ],
    });
    respond('GET', 'https://lh3.googleusercontent.com/a/avatar', 200, { photo: { fifeUrl: gcs('image/me') } });
    await watch.settle();
    expect(watch.posts).toBe(1);
    expect(watch.media().map((m) => m.key)).toEqual(['NEW']);

    // the next generation does not pick up this one's result again
    watch.disarm();
    watch.arm();
    respond('GET', `${API}/projects/p/media`, 200, { media: [{ image: { generatedImage: { fifeUrl: gcs('image/new'), mediaGenerationId: 'NEW' } } }] });
    await watch.settle();
    expect(watch.media()).toEqual([]);
  });

  it('tracks only operations started after arm, and failed calls without a body', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    respond('POST', `${API}/video:batchCheckAsyncVideoGenerationStatus`, 200, {
      operations: [{ operation: { name: 'manual' }, status: 'MEDIA_GENERATION_STATUS_PENDING' }],
    });
    await watch.settle();

    watch.arm();
    respond('POST', `${API}/video:batchAsyncGenerateVideoText`, 200, {
      operations: [{ operation: { name: 'ours' }, status: 'MEDIA_GENERATION_STATUS_PENDING' }],
    });
    respond('POST', `${API}/video:batchCheckAsyncVideoGenerationStatus`, 200, {
      operations: [
        { operation: { name: 'manual', metadata: { video: { fifeUrl: gcs('video/m') } } }, status: 'MEDIA_GENERATION_STATUS_SUCCESSFUL' },
        { operation: { name: 'ours', metadata: { video: { fifeUrl: gcs('video/o') } } }, status: 'MEDIA_GENERATION_STATUS_SUCCESSFUL' },
      ],
    });
    respond('POST', `${API}/credits`, 503);
    await watch.settle();

    expect(watch.operations()).toEqual([{ name: 'ours', state: 'done' }]);
    expect(watch.media().map((m) => m.url)).toEqual([gcs('video/o')]);
    expect(watch.problems()).toEqual([{ code: 'server', message: expect.stringContaining('HTTP 503') }]);
  });

  it('stops listening when disposed', () => {
    const { cdp, listeners } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    expect(listeners.size).toBe(1);
    watch.dispose();
    expect(listeners.size).toBe(0);
  });
});

describe('Flow provider', () => {
  let dir: string;
  let engine: JobEngine | null = null;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'video-ai-flow-'));
  });
  afterEach(async () => {
    await engine?.shutdown();
    engine = null;
    await rm(dir, { recursive: true, force: true });
  });

  it('leases a signed-in Flow account and saves what the window produced', async () => {
    const calls: { account: string; prompt: string; media: string }[] = [];
    const runner: FlowRunner = {
      async generate(account, req, ctx) {
        ctx.report('Gõ prompt');
        calls.push({ account: account.label, prompt: req.prompt, media: req.media });
        return [{ data: Buffer.from('mp4 bytes'), ext: 'mp4' }];
      },
    };
    const db = openDatabase(':memory:');
    const accounts = new AccountsRepo(db, plainSecretBox);
    accounts.create({ providerId: FLOW_ACCOUNT_PROVIDER, label: 'Flow chính', secret: '{"partition":"persist:flow-a"}' });
    accounts.create({ providerId: 'gemini-text', label: 'Gemini', secret: 'key' });
    const providers = new ProviderRegistry().register(createFlowProvider('video', runner));
    engine = new JobEngine(
      new JobStore(db),
      {
        generate: createGenerateTask({ providers, pool: new AccountPool(accounts) }),
        upscale: async () => ({ outputs: [] }),
        text: async () => ({ outputs: [] }),
      },
      { tickMs: 10, backoffMs: () => 5 },
    );
    const job = await new Promise<Job>((resolve) => {
      engine!.on('finished', resolve);
      engine!.enqueue({
        spec: {
          kind: 'generate',
          input: { providerId: 'flow-video', media: 'video', prompt: 'a cat', aspectRatio: '16:9', outputDir: dir, fileStem: '001' },
        },
      });
      engine!.start();
    });
    expect(job.status).toBe('done');
    expect(calls).toEqual([{ account: 'Flow chính', prompt: 'a cat', media: 'video' }]);
    expect(job.outputs[0]).toMatch(/001_\d+\.mp4$/);
    expect(await readFile(job.outputs[0], 'utf8')).toBe('mp4 bytes');
  });

  it('fails clearly outside the app and when no Flow account exists', async () => {
    const offline = createFlowProvider('image', null);
    expect(offline.info).toMatchObject({ implemented: false, requiresAccount: true, accountProvider: FLOW_ACCOUNT_PROVIDER });
    const ctx = { secret: null, account: null, signal: new AbortController().signal, fetch, report: () => {} };
    const req = { media: 'image' as const, prompt: 'x', aspectRatio: '16:9' as const };
    await expect(offline.submit(req, ctx)).rejects.toMatchObject({ code: 'not_implemented' });
    const online = createFlowProvider('image', { generate: async () => [] });
    await expect(online.submit(req, ctx)).rejects.toMatchObject({ code: 'no_account' });
  });
});
