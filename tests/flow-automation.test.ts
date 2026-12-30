import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { DownloadItem, Session } from 'electron';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FLOW_ACCOUNT_PROVIDER, type Job } from '../src/shared/types';
import { AccountPool } from '../src/main/accounts/pool';
import { openDatabase } from '../src/main/db/database';
import { AccountsRepo } from '../src/main/db/repositories';
import { isProjectUrl, openProject, runFlowJob, type FlowTab } from '../src/main/flow/driver';
import { findButton, findCreditConfirmation, findMenuTrigger, findProjectLink, materializePageMedia, readPageMediaCandidates, readPageSummary } from '../src/main/flow/page-scripts';
import { classifyFlowError, mediaExt, parseFlowBody, parseFlowStream, scanFlowJson } from '../src/main/flow/media-scan';
import { isFlowApiUrl, isFlowMediaAssetUrl, NetworkWatch, type Cdp } from '../src/main/flow/network-watch';
import { JobEngine } from '../src/main/jobs/engine';
import { JobStore } from '../src/main/jobs/store';
import { createGenerateTask } from '../src/main/jobs/tasks/generate';
import { prepareFlowPage } from '../src/main/flow/recipe';
import { captureFlowDownload } from '../src/main/electron/flow-download';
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

  it('unwraps a length-framed batchexecute response and scans nested JSON strings', () => {
    const inner = JSON.stringify({ generatedMedia: { fifeUrl: gcs('image/batched'), mediaGenerationId: 'CAM-BATCH' } });
    const payload = JSON.stringify([['wrb.fr', 'rpcid', inner, null, null, null, 'generic']]);
    const parsed = parseFlowBody(`)]}'\n${Buffer.byteLength(payload)}\n${payload}`);

    expect(scanFlowJson(parsed).media).toEqual([
      { kind: 'image', url: gcs('image/batched'), key: 'CAM-BATCH', owner: undefined },
    ]);
  });

  it('reads all length-framed JSON payloads from a streaming response', () => {
    const pending = JSON.stringify({ operations: [{ operation: { name: 'stream-op' }, status: 'MEDIA_GENERATION_STATUS_PENDING' }] });
    const done = JSON.stringify({ operations: [{ operation: { name: 'stream-op' }, status: 'MEDIA_GENERATION_STATUS_SUCCESSFUL' }] });
    const body = `)]}'\n${Buffer.byteLength(pending)}\n${pending}\n${Buffer.byteLength(done)}\n${done}`;

    expect(parseFlowStream(body)).toEqual([JSON.parse(pending), JSON.parse(done)]);
    expect(parseFlowBody(body)).toEqual(JSON.parse(pending));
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

  it('does not classify a generate-credit confirmation as a quota error', () => {
    const confirmation = 'This will generate 1 video, costing 18 credits. Do you want to proceed?';
    expect(scanFlowJson(confirmation).problems).toEqual([]);
    expect(scanFlowJson({ error: { message: confirmation } }).problems).toEqual([]);
    expect(scanFlowJson({
      operation: { name: 'confirm-op', error: { message: confirmation } },
      status: 'MEDIA_GENERATION_STATUS_FAILED',
    }).problems).toEqual([]);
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
    expect(isFlowApiUrl('https://aisandbox-pa-webchannel.clients6.google.com/v1/flowCreationAgent/streamCreationAgentChat/channel')).toBe(true);
    expect(isFlowApiUrl('https://flow.google.com/api/trpc/project.list')).toBe(true);
    expect(isFlowApiUrl('https://fonts.googleapis.com/css2?family=x')).toBe(true);
    expect(isFlowApiUrl('https://flow.google.com/main.js')).toBe(false);
    expect(isFlowApiUrl('https://www.google-analytics.com/collect')).toBe(false);
    expect(isFlowApiUrl('https://googleapis.com.evil.example/x')).toBe(false);
    expect(isFlowApiUrl('https://clients6.google.com.evil.example/x')).toBe(false);
    expect(isFlowApiUrl('https://clients6.google.com/other-rpc')).toBe(false);
  });

  it('recognizes video assets delivered outside Flow API responses', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const videoUrl = 'https://rr.googlevideo.com/videoplayback?id=flow-result';
    expect(isFlowMediaAssetUrl(videoUrl)).toBe(true);

    watch.arm();
    respond('GET', videoUrl, 200, undefined, 'video/mp4');
    await watch.settle();

    expect(watch.media()).toEqual([{ kind: 'video', url: videoUrl, key: 'https://rr.googlevideo.com/videoplayback', mime: 'video/mp4' }]);

    watch.disarm();
    watch.arm([videoUrl]);
    respond('GET', videoUrl, 200, undefined, 'video/mp4');
    await watch.settle();
    expect(watch.media()).toEqual([]);
    watch.dispose();
  });
});

describe('Flow browser downloads', () => {
  it('captures a video file from Flow download events', async () => {
    const sessionEvents = new EventEmitter();
    const itemEvents = new EventEmitter();
    const session = sessionEvents as unknown as Pick<Session, 'on' | 'removeListener'>;
    const controller = new AbortController();
    let savePath = '';
    let state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' = 'progressing';
    const item = {
      getInitiatorOrigin: () => 'https://flow.google.com',
      getMimeType: () => 'video/mp4',
      getFilename: () => 'generated-video.mp4',
      setSavePath: (value: string) => { savePath = value; },
      getState: () => state,
      cancel: () => { state = 'cancelled'; },
      once: itemEvents.once.bind(itemEvents),
    } as unknown as DownloadItem;

    const capture = captureFlowDownload(session, 'video', controller.signal);
    sessionEvents.emit('will-download', {}, item, {}, null);
    expect(savePath).toMatch(/flow-download-[\w-]+\.mp4$/);
    const bytes = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    await writeFile(savePath, bytes);
    state = 'completed';
    itemEvents.emit('done', {}, 'completed');

    await expect(capture.promise).resolves.toEqual({ localPath: savePath, ext: 'mp4' });
    capture.dispose();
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
  const respond = (method: string, url: string, status: number, body?: unknown, mimeType?: string) => {
    const requestId = String(++next);
    emit('Network.requestWillBeSent', { requestId, request: { url, method } });
    emit('Network.responseReceived', { requestId, response: { status, mimeType: mimeType ?? (body === undefined ? 'text/html' : 'application/json') } });
    if (body !== undefined) bodies.set(requestId, typeof body === 'string' ? body : JSON.stringify(body));
    emit('Network.loadingFinished', { requestId });
  };
  const failWithBody = (method: string, url: string, status: number, body: string, mimeType: string, errorText = 'net::ERR_ABORTED') => {
    const requestId = String(++next);
    emit('Network.requestWillBeSent', { requestId, request: { url, method } });
    emit('Network.responseReceived', { requestId, response: { status, mimeType } });
    bodies.set(requestId, body);
    emit('Network.loadingFailed', { requestId, errorText });
  };
  return { cdp, respond, failWithBody, listeners };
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

  it('captures new Flow WebP assets while ignoring image assets already in the project', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const oldImage = 'https://flow.google.com/asb/old=s1600-rw';
    const newImage = 'https://flow.google.com/asb/new=s1600-rw';
    respond('GET', oldImage, 200, undefined, 'image/webp');
    await watch.settle();

    watch.arm();
    respond('GET', oldImage, 200, undefined, 'image/webp');
    respond('GET', newImage, 200, undefined, 'image/webp');
    await watch.settle();

    expect(watch.media()).toEqual([{ kind: 'image', url: newImage, key: newImage }]);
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

  it('captures video results from completed frames in an aborted Flow WebChannel poll', async () => {
    const { cdp, failWithBody } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const pending = JSON.stringify({ operations: [{ operation: { name: 'stream-op' }, status: 'MEDIA_GENERATION_STATUS_PENDING' }] });
    const done = JSON.stringify({ operations: [{ operation: { name: 'stream-op', metadata: { video: { fifeUrl: gcs('video/stream-result'), mediaGenerationId: 'STREAM-VIDEO' } } }, status: 'MEDIA_GENERATION_STATUS_SUCCESSFUL' }] });
    const body = `)]}'\n${Buffer.byteLength(pending)}\n${pending}\n${Buffer.byteLength(done)}\n${done}`;

    watch.arm();
    failWithBody(
      'GET',
      'https://aisandbox-pa-webchannel.clients6.google.com/v1/flowCreationAgent/streamCreationAgentChat/channel',
      200,
      body,
      'text/plain',
    );
    await watch.settle();

    expect(watch.operations()).toEqual([{ name: 'stream-op', state: 'done' }]);
    expect(watch.media().map((media) => media.key)).toEqual(['STREAM-VIDEO']);
  });

  it('stops listening when disposed', () => {
    const { cdp, listeners } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    expect(listeners.size).toBe(1);
    watch.dispose();
    expect(listeners.size).toBe(0);
  });
});

describe('Flow page media retrieval', () => {
  it('finds a newly rendered video blob and copies its bytes for Electron to save', async () => {
    const globals = globalThis as Record<string, unknown>;
    const originalDocument = globals.document;
    const originalLocation = globals.location;
    const originalFetch = globalThis.fetch;
    const blobUrl = 'blob:https://flow.google.com/generated-1';
    const video = {
      tagName: 'VIDEO',
      currentSrc: blobUrl,
      src: '',
      getAttribute: () => null,
      closest: () => null,
      shadowRoot: null,
    };
    try {
      globals.location = { href: 'https://flow.google.com/project/test-123' };
      globals.document = {
        querySelectorAll: (selector: string) => selector === 'video, source, img, a[href]' ? [video] : [],
      };
      const [candidate] = readPageMediaCandidates('video');
      expect(candidate).toEqual({ key: blobUrl, url: blobUrl, mime: 'video/mp4', tag: 'video' });

      globalThis.fetch = (async () => ({
        ok: true,
        arrayBuffer: async () => new Uint8Array([0, 1, 2, 3]).buffer,
        headers: { get: () => 'video/mp4' },
      })) as unknown as typeof fetch;
      expect(await materializePageMedia(candidate, 'video')).toEqual({
        kind: 'video',
        key: blobUrl,
        data: 'AAECAw==',
        mime: 'video/mp4',
      });
    } finally {
      globals.document = originalDocument;
      globals.location = originalLocation;
      globalThis.fetch = originalFetch;
    }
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
    const ctx = { secret: null, account: null, signal: new AbortController().signal, fetch, report: () => {}, progress: () => {} };
    const req = { media: 'image' as const, prompt: 'x', aspectRatio: '16:9' as const };
    await expect(offline.submit(req, ctx)).rejects.toMatchObject({ code: 'not_implemented' });
    const online = createFlowProvider('image', { generate: async () => [] });
    await expect(online.submit(req, ctx)).rejects.toMatchObject({ code: 'no_account' });
  });
});

describe('Flow openProject navigation', () => {
  it('accepts real project URLs and rejects home, list, and about pages', () => {
    expect(isProjectUrl('https://flow.google.com/')).toBe(false);
    expect(isProjectUrl('https://flow.google.com/home')).toBe(false);
    expect(isProjectUrl('https://flow.google.com/projects')).toBe(false);
    expect(isProjectUrl('https://flow.google.com/projects/')).toBe(false);
    expect(isProjectUrl('https://flow.google.com/about')).toBe(false);
    expect(isProjectUrl('https://flow.google.com/about/features')).toBe(false);
    expect(isProjectUrl('https://other.example/project/123')).toBe(false);
    expect(isProjectUrl('https://flow.google.com/project/abc-123')).toBe(true);
    expect(isProjectUrl('https://flow.google.com/projects/abc-123')).toBe(true);
  });

  function fakeFlowTab(opts: {
    startUrl: string;
    onEvaluate: (expression: string) => unknown;
    onClick?: (x: number, y: number) => void;
    onLoad?: (url: string) => void;
    watch?: NetworkWatch;
  }) {
    let url = opts.startUrl;
    const loaded: string[] = [];
    const clicks: { x: number; y: number }[] = [];
    const tab: FlowTab = {
      url: () => url,
      load: async (next) => {
        url = next;
        loaded.push(next);
        opts.onLoad?.(next);
      },
      reveal: () => {},
      watch: opts.watch ?? new NetworkWatch({ send: async () => ({} as never), onEvent: () => () => {} }),
      cdp: {
        onEvent: () => () => {},
        send: async <T>(method: string, params?: Record<string, unknown>) => {
          if (method === 'Runtime.evaluate') {
            return { result: { value: opts.onEvaluate(String(params?.expression ?? '')) } } as T;
          }
          if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
            const x = Number(params.x);
            const y = Number(params.y);
            clicks.push({ x, y });
            opts.onClick?.(x, y);
          }
          return {} as T;
        },
      },
    };
    return { tab, loaded, clicks, setUrl: (next: string) => { url = next; } };
  }

  it('ignores an already rendered video and waits for the current prompt result', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const promptText = 'Scene 1 - a squirrel hops onto her palm in a sunlit garden.';
    const prompt = { x: 300, y: 700, w: 500, h: 70, text: `Create a video (16:9): ${promptText}`, descriptor: 'TEXTAREA' };
    const generate = { x: 500, y: 700, w: 100, h: 40 };
    const oldVideo = {
      key: 'blob:https://flow.google.com/old-video',
      url: 'blob:https://flow.google.com/old-video',
      mime: 'video/mp4',
      tag: 'video',
      context: promptText,
    };
    let generated = false;
    const { tab } = fakeFlowTab({
      startUrl: 'https://flow.google.com/project/test-123',
      watch,
      onEvaluate: (expr) => {
        if (expr.includes('function readPageMediaCandidates')) return [oldVideo];
        if (expr.includes('function readPage')) return { href: 'https://flow.google.com/project/test-123', signedOut: false, prompt, captcha: false };
        if (expr.includes('function scrollButtonIntoView')) return generate;
        if (expr.includes('function findCreditConfirmation')) return null;
        if (expr.includes('function readFlowQuotaNotice')) return null;
        if (expr.includes('function selectPromptText')) return true;
        return null;
      },
      onClick: (x, y) => {
        if (x === generate.x + generate.w / 2 && y === generate.y + generate.h / 2) {
          generated = true;
          respond('GET', 'https://rr.googlevideo.com/videoplayback?id=current-video', 200, undefined, 'video/mp4');
        }
      },
    });

    const videos = await runFlowJob(tab, { media: 'video', prompt: promptText, aspectRatio: '16:9' }, {
      signal: new AbortController().signal,
      report: () => {},
      progress: () => {},
      projectUrl: 'https://flow.google.com/project/test-123',
      saveProjectUrl: () => {},
    });

    expect(generated).toBe(true);
    expect(videos.map((video) => video.url)).toEqual(['https://rr.googlevideo.com/videoplayback?id=current-video']);
    watch.dispose();
  }, 15_000);

  it('clicks Download on the new matching Flow card and captures its video request', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const promptText = 'Scene 1 - 6s. A squirrel hops onto her palm in a sunlit garden.';
    const prompt = { x: 300, y: 700, w: 500, h: 70, text: `Create a video (16:9): ${promptText}`, descriptor: 'TEXTAREA' };
    const download = { x: 600, y: 420, w: 48, h: 48 };
    const preview = {
      key: 'https://flow.google.com/asb/preview=s800-rw',
      url: 'https://flow.google.com/asb/preview=s800-rw',
      tag: 'img',
      context: `Create a video (16:9): ${promptText}`,
    };
    const generate = { x: 500, y: 700, w: 100, h: 40 };
    let generated = false;
    const { tab, clicks } = fakeFlowTab({
      startUrl: 'https://flow.google.com/project/test-123',
      watch,
      onEvaluate: (expr) => {
        if (expr.includes('function readPageMediaCandidates')) return generated ? [preview] : [];
        if (expr.includes('function findPageVideoAction')) return generated ? { box: download, action: 'download' } : null;
        if (expr.includes('function readPage')) return { href: 'https://flow.google.com/project/test-123', signedOut: false, prompt, captcha: false };
        if (expr.includes('function scrollButtonIntoView')) return generate;
        if (expr.includes('function findCreditConfirmation')) return null;
        if (expr.includes('function readFlowQuotaNotice')) return null;
        if (expr.includes('function selectPromptText')) return true;
        return null;
      },
      onClick: (x, y) => {
        if (x === generate.x + generate.w / 2 && y === generate.y + generate.h / 2) generated = true;
        else if (x === download.x + download.w / 2 && y === download.y + download.h / 2) {
          respond('GET', 'https://rr.googlevideo.com/videoplayback?id=existing', 200, undefined, 'video/mp4');
        }
      },
    });

    const videos = await runFlowJob(tab, {
      media: 'video',
      prompt: promptText,
      aspectRatio: '16:9',
    }, {
      signal: new AbortController().signal,
      report: () => {},
      progress: () => {},
      projectUrl: 'https://flow.google.com/project/test-123',
      saveProjectUrl: () => {},
    });

    expect(videos).toEqual([{
      kind: 'video',
      url: 'https://rr.googlevideo.com/videoplayback?id=existing',
      key: 'https://rr.googlevideo.com/videoplayback',
      mime: 'video/mp4',
    }]);
    expect(clicks.slice(1)).toEqual([{ x: download.x + download.w / 2, y: download.y + download.h / 2 }]);
    watch.dispose();
  }, 15_000);

  it('auto-approves the Flow credit confirmation and then captures the generated video', async () => {
    const { cdp, respond } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const prompt = { x: 300, y: 700, w: 500, h: 70, text: 'Create a video (16:9): a scene', descriptor: 'TEXTAREA' };
    const generate = { x: 500, y: 700, w: 100, h: 40 };
    const approve = { x: 600, y: 400, w: 140, h: 48 };
    let confirmationOpen = false;
    let approvals = 0;
    const { tab } = fakeFlowTab({
      startUrl: 'https://flow.google.com/project/test-123',
      watch,
      onEvaluate: (expr) => {
        if (expr.includes('function readPageMediaCandidates')) return [];
        if (expr.includes('function readPage')) return { href: 'https://flow.google.com/project/test-123', signedOut: false, prompt, captcha: false };
        if (expr.includes('function scrollButtonIntoView')) return generate;
        if (expr.includes('function findCreditConfirmation')) return confirmationOpen ? approve : null;
        if (expr.includes('function readFlowQuotaNotice')) return null;
        if (expr.includes('function selectPromptText')) return true;
        return null;
      },
      onClick: (x, y) => {
        if (x === generate.x + generate.w / 2 && y === generate.y + generate.h / 2) {
          confirmationOpen = true;
        } else if (x === approve.x + approve.w / 2 && y === approve.y + approve.h / 2 && confirmationOpen) {
          confirmationOpen = false;
          approvals++;
          respond('POST', `${API}/video:batchCheckAsyncVideoGenerationStatus`, 200, {
            operations: [{
              operation: { name: 'approved-op', metadata: { video: { fifeUrl: gcs('video/approved'), mediaGenerationId: 'APPROVED-VIDEO' } } },
              status: 'MEDIA_GENERATION_STATUS_SUCCESSFUL',
            }],
          });
        }
      },
    });

    const videos = await runFlowJob(tab, { media: 'video', prompt: 'a scene', aspectRatio: '16:9' }, {
      signal: new AbortController().signal,
      report: () => {},
      progress: () => {},
      projectUrl: 'https://flow.google.com/project/test-123',
      saveProjectUrl: () => {},
    });

    expect(approvals).toBe(1);
    expect(videos.map((video) => video.key)).toEqual(['APPROVED-VIDEO']);
    watch.dispose();
  }, 15_000);

  it('retrieves a completed video blob rendered in Flow when no API media URL is exposed', async () => {
    const { cdp } = fakeCdp();
    const watch = new NetworkWatch(cdp);
    const prompt = { x: 300, y: 700, w: 500, h: 70, text: 'Create a video (16:9): a scene', descriptor: 'TEXTAREA' };
    const generate = { x: 500, y: 700, w: 100, h: 40 };
    const candidate = {
      key: 'blob:https://flow.google.com/generated-1',
      url: 'blob:https://flow.google.com/generated-1',
      mime: 'video/mp4',
      tag: 'video',
      context: 'Create a video (16:9): a scene',
    };
    let generated = false;
    const { tab } = fakeFlowTab({
      startUrl: 'https://flow.google.com/project/test-123',
      watch,
      onEvaluate: (expr) => {
        if (expr.includes('function readPageMediaCandidates')) return generated ? [candidate] : [];
        if (expr.includes('function materializePageMedia')) {
          return { kind: 'video', key: candidate.key, data: 'AAAA', mime: 'video/mp4' };
        }
        if (expr.includes('function readPage')) return { href: 'https://flow.google.com/project/test-123', signedOut: false, prompt, captcha: false };
        if (expr.includes('function scrollButtonIntoView')) return generate;
        if (expr.includes('function findCreditConfirmation')) return null;
        if (expr.includes('function readFlowQuotaNotice')) return null;
        if (expr.includes('function selectPromptText')) return true;
        return null;
      },
      onClick: (x, y) => {
        if (x === generate.x + generate.w / 2 && y === generate.y + generate.h / 2) generated = true;
      },
    });

    const videos = await runFlowJob(tab, { media: 'video', prompt: 'a scene', aspectRatio: '16:9' }, {
      signal: new AbortController().signal,
      report: () => {},
      progress: () => {},
      projectUrl: 'https://flow.google.com/project/test-123',
      saveProjectUrl: () => {},
    });

    expect(videos).toEqual([{ kind: 'video', key: candidate.key, data: 'AAAA', mime: 'video/mp4' }]);
    watch.dispose();
  }, 15_000);

  it('selects Flow video mode before focusing the prompt field', async () => {
    const prompt = { x: 300, y: 700, w: 500, h: 70, text: '', descriptor: 'TEXTAREA' };
    const modeTrigger = { x: 20, y: 650, w: 50, h: 40, label: 'Generation mode' };
    const videoOption = { x: 80, y: 650, w: 100, h: 40 };
    const aspectOption = { x: 200, y: 650, w: 100, h: 40 };
    let modeMenuOpen = false;
    let videoModeSelected = false;
    const clickOrder: string[] = [];
    const { tab } = fakeFlowTab({
      startUrl: 'https://flow.google.com/project/test-123',
      onEvaluate: (expr) => {
        if (expr.includes('function readPage')) {
          return { href: 'https://flow.google.com/project/test-123', signedOut: false, prompt, captcha: false };
        }
        if (expr.includes('function findMenuOption')) {
          if (!videoModeSelected) return modeMenuOpen ? videoOption : null;
          return aspectOption;
        }
        if (expr.includes('function findMenuTrigger')) return videoModeSelected ? null : modeTrigger;
        if (expr.includes('function selectPromptText')) return true;
        if (expr.includes('function readNearbyControls')) return [];
        return null;
      },
      onClick: (x, y) => {
        if (y === modeTrigger.y + modeTrigger.h / 2 && x === modeTrigger.x + modeTrigger.w / 2) {
          clickOrder.push('mode-trigger');
          modeMenuOpen = true;
        } else if (y === videoOption.y + videoOption.h / 2 && x === videoOption.x + videoOption.w / 2) {
          clickOrder.push('video-option');
          modeMenuOpen = false;
          videoModeSelected = true;
        } else if (y === prompt.y + prompt.h / 2 && x === prompt.x + prompt.w / 2) {
          clickOrder.push('prompt');
        }
      },
    });

    await prepareFlowPage(tab, { media: 'video', prompt: 'a scene', aspectRatio: '16:9' }, new AbortController().signal);

    expect(clickOrder.slice(0, 3)).toEqual(['mode-trigger', 'video-option', 'prompt']);
  }, 15_000);

  it('clicks the Videos media icon before focusing the prompt field', async () => {
    const prompt = { x: 300, y: 700, w: 500, h: 70, text: '', descriptor: 'TEXTAREA' };
    const videoIcon = { x: 20, y: 650, w: 50, h: 40, label: 'Video', popup: false };
    const aspectOption = { x: 200, y: 650, w: 100, h: 40 };
    let videoModeSelected = false;
    const clickOrder: string[] = [];
    const { tab } = fakeFlowTab({
      startUrl: 'https://flow.google.com/project/test-123',
      onEvaluate: (expr) => {
        if (expr.includes('function readPage')) {
          return { href: 'https://flow.google.com/project/test-123', signedOut: false, prompt, captcha: false };
        }
        if (expr.includes('function findButton') && expr.includes('videos?')) return videoIcon;
        if (expr.includes('function findMenuOption')) return videoModeSelected ? aspectOption : null;
        if (expr.includes('function selectPromptText')) return true;
        if (expr.includes('function readNearbyControls')) return [];
        return null;
      },
      onClick: (x, y) => {
        if (x === videoIcon.x + videoIcon.w / 2 && y === videoIcon.y + videoIcon.h / 2) {
          clickOrder.push('video-icon');
          videoModeSelected = true;
        } else if (x === prompt.x + prompt.w / 2 && y === prompt.y + prompt.h / 2) {
          clickOrder.push('prompt');
        }
      },
    });

    await prepareFlowPage(tab, { media: 'video', prompt: 'a scene', aspectRatio: '16:9' }, new AbortController().signal);

    expect(clickOrder.slice(0, 2)).toEqual(['video-icon', 'prompt']);
  }, 15_000);

  it('does not stay on home when clicking edit image fails to redirect, and waits for project SPA redirect', async () => {
    let href = 'https://flow.google.com/';
    let readCount = 0;
    const saved: string[] = [];
    const homePrompt = { x: 100, y: 100, w: 400, h: 80, text: '', descriptor: 'TEXTAREA' };
    const editorBtn = { x: 10, y: 10, w: 120, h: 40 };
    const newProjectBtn = { x: 200, y: 10, w: 120, h: 40 };

    const { tab } = fakeFlowTab({
      startUrl: href,
      onEvaluate: (expr) => {
        if (expr.includes('function readPage')) {
          readCount++;
          // After clicking New Project, simulate delayed SPA navigation on a subsequent poll.
          if (href === 'https://flow.google.com/#creating' && readCount > 3) {
            href = 'https://flow.google.com/project/new-123';
          }
          return { href, signedOut: false, prompt: homePrompt, captcha: false };
        }
        if (expr.includes('edit image')) return editorBtn;
        if (expr.includes('new\\\\s+project')) return newProjectBtn;
        return null;
      },
      onClick: (x, y) => {
        if (x === 70 && y === 30) {
          // Clicking edit image does NOT change href (stays on home page).
          return;
        }
        if (x === 260 && y === 30) {
          href = 'https://flow.google.com/#creating';
          readCount = 0;
        }
      },
    });

    const state = await openProject(
      tab,
      {
        signal: new AbortController().signal,
        report: () => {},
        progress: () => {},
        projectUrl: null,
        saveProjectUrl: (url) => saved.push(url),
      },
      { media: 'image', prompt: 'a cat', aspectRatio: '16:9' },
    );

    expect(state.href).toBe('https://flow.google.com/project/new-123');
    expect(saved).toEqual(['https://flow.google.com/project/new-123']);
  }, 15_000);

  it('matches Flow buttons even when aria-label repeats textContent (e.g. "Dự án Dự án") and accepts Vietnamese/path project links', () => {
    const mkEl = (opts: { aria?: string; title?: string; text?: string; href?: string; display?: string }) => ({
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 110, bottom: 50, width: 100, height: 40 }),
      getAttribute: (name: string) => (name === 'aria-label' ? opts.aria ?? null : name === 'title' ? opts.title ?? null : null),
      closest: () => null,
      textContent: opts.text ?? '',
      disabled: false,
      href: opts.href,
      display: opts.display ?? 'block',
    });

    const origDoc = (globalThis as Record<string, unknown>).document;
    const origGcs = (globalThis as Record<string, unknown>).getComputedStyle;
    const origH = (globalThis as Record<string, unknown>).innerHeight;
    try {
      const btn = mkEl({ aria: 'Dự án', text: 'Dự án' });
      const card = mkEl({ aria: 'Mở dự án: Demo', text: 'Demo', href: 'https://flow.google.com/project/demo-1' });
      (globalThis as Record<string, unknown>).innerHeight = 900;
      (globalThis as Record<string, unknown>).getComputedStyle = (el: { display?: string }) => ({
        visibility: 'visible',
        display: el.display ?? 'block',
      });
      (globalThis as Record<string, unknown>).document = {
        querySelectorAll: (selector: string) => (selector === 'a[href]' ? [card] : [btn, card]),
      };

      const foundTab = findButton(String.raw`^\s*(?:(?:grid_view|folder)\s+)?(?:projects?|dự\s+án)\s*$`, '', null);
      expect(foundTab).toEqual({ x: 10, y: 10, w: 100, h: 40 });

      const foundCard = findProjectLink(null);
      expect(foundCard?.href).toBe('https://flow.google.com/project/demo-1');
    } finally {
      (globalThis as Record<string, unknown>).document = origDoc;
      (globalThis as Record<string, unknown>).getComputedStyle = origGcs;
      (globalThis as Record<string, unknown>).innerHeight = origH;
    }
  });

  it('serializes readPageSummary cleanly without external helper references', () => {
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origGcs = (globalThis as Record<string, unknown>).getComputedStyle;
    const origLoc = (globalThis as Record<string, unknown>).location;
    try {
      (globalThis as Record<string, unknown>).location = { href: 'https://flow.google.com/' };
      (globalThis as Record<string, unknown>).getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
      (globalThis as Record<string, unknown>).document = {
        querySelectorAll: (sel: string) =>
          sel.includes('textarea')
            ? []
            : [
                {
                  getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }),
                  getAttribute: (n: string) => (n === 'aria-label' ? 'Dự án mới' : null),
                  closest: () => null,
                  textContent: 'Dự án mới',
                  tagName: 'BUTTON',
                },
              ],
      };
      const fn = new Function(`return (${readPageSummary.toString()})()`) as () => {
        href: string;
        prompt: string | null;
        controls: string[];
      };
      const summary = fn();
      expect(summary.href).toBe('https://flow.google.com/');
      expect(summary.controls).toEqual(['BUTTON: Dự án mới']);
    } finally {
      (globalThis as Record<string, unknown>).document = origDoc;
      (globalThis as Record<string, unknown>).getComputedStyle = origGcs;
      (globalThis as Record<string, unknown>).location = origLoc;
    }
  });

  it('ignores Media filters buttons and role="img" icons in findMenuTrigger', () => {
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origGcs = (globalThis as Record<string, unknown>).getComputedStyle;
    const origH = (globalThis as Record<string, unknown>).innerHeight;
    const origW = (globalThis as Record<string, unknown>).innerWidth;
    try {
      const filterBtn = {
        getBoundingClientRect: () => ({ left: 10, top: 10, right: 90, bottom: 40, width: 80, height: 30 }),
        getAttribute: (n: string) => (n === 'aria-label' ? 'Images' : n === 'aria-haspopup' ? null : null),
        closest: (sel: string) => (sel.includes('Media filter') ? {} : null),
        textContent: 'Images image',
        disabled: false,
      };
      const realTrigger = {
        getBoundingClientRect: () => ({ left: 400, top: 700, right: 520, bottom: 736, width: 120, height: 36 }),
        getAttribute: (n: string) => (n === 'aria-haspopup' ? 'listbox' : n === 'aria-label' ? 'Generation mode' : null),
        closest: () => null,
        textContent: 'Video',
        disabled: false,
      };
      (globalThis as Record<string, unknown>).innerWidth = 1280;
      (globalThis as Record<string, unknown>).innerHeight = 800;
      (globalThis as Record<string, unknown>).getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
      (globalThis as Record<string, unknown>).document = {
        querySelectorAll: (sel: string) => {
          expect(sel).not.toContain('[role="img"]');
          return [filterBtn, realTrigger];
        },
      };
      const found = findMenuTrigger(String.raw`generation mode|^\s*(?:image|video)\b`, '', { x: 500, y: 720 });
      expect(found?.label).toBe('Generation mode Video');
    } finally {
      (globalThis as Record<string, unknown>).document = origDoc;
      (globalThis as Record<string, unknown>).getComputedStyle = origGcs;
      (globalThis as Record<string, unknown>).innerHeight = origH;
      (globalThis as Record<string, unknown>).innerWidth = origW;
    }
  });

  it('finds the approval button only inside a dialog that explains a credit cost', () => {
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origGcs = (globalThis as Record<string, unknown>).getComputedStyle;
    const origH = (globalThis as Record<string, unknown>).innerHeight;
    try {
      const dialog = { innerText: 'Generate 1 video, costing 18 credits?', textContent: 'Generate 1 video, costing 18 credits?' };
      const approve = {
        getBoundingClientRect: () => ({ left: 20, top: 30, right: 180, bottom: 70, width: 160, height: 40 }),
        getAttribute: (name: string) => (name === 'aria-label' ? 'Generate' : null),
        closest: (selector: string) => selector.includes('[role="dialog"]') ? dialog : null,
        textContent: 'Generate',
        disabled: false,
      };
      const unrelated = { ...approve, closest: () => null };
      (globalThis as Record<string, unknown>).innerHeight = 900;
      (globalThis as Record<string, unknown>).getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
      (globalThis as Record<string, unknown>).document = { body: { innerText: 'Generate 1 video, costing 18 credits?' }, querySelectorAll: () => [approve] };
      expect(findCreditConfirmation()).toEqual({ x: 20, y: 30, w: 160, h: 40 });
      (globalThis as Record<string, unknown>).document = { body: { innerText: 'A video is ready.' }, querySelectorAll: () => [unrelated] };
      expect(findCreditConfirmation()).toBeNull();

      const approveIcon = {
        ...approve,
        getAttribute: (name: string) => name === 'aria-label' ? 'Approve' : name === 'title' ? 'Approve' : null,
        closest: () => null,
        textContent: 'check',
      };
      (globalThis as Record<string, unknown>).document = { body: { innerText: 'Generate 1 video, costing 18 credits?' }, querySelectorAll: () => [approveIcon] };
      expect(findCreditConfirmation()).toEqual({ x: 20, y: 30, w: 160, h: 40 });

      const shadowDialog = { innerText: 'Generate 1 video, costing 18 credits?', textContent: 'Generate 1 video, costing 18 credits?' };
      const shadowApprove = {
        ...approve,
        getAttribute: () => null,
        closest: (selector: string) => selector.includes('[role="dialog"]') ? shadowDialog : null,
        textContent: 'check',
      };
      const shadowRoot = {
        textContent: 'Generate 1 video, costing 18 credits?',
        querySelectorAll: () => [shadowApprove],
      };
      const host = { shadowRoot };
      (globalThis as Record<string, unknown>).document = {
        body: { innerText: '' },
        querySelectorAll: (selector: string) => selector === '*' ? [host] : [],
      };
      expect(findCreditConfirmation()).toEqual({ x: 20, y: 30, w: 160, h: 40 });
    } finally {
      (globalThis as Record<string, unknown>).document = origDoc;
      (globalThis as Record<string, unknown>).getComputedStyle = origGcs;
      (globalThis as Record<string, unknown>).innerHeight = origH;
    }
  });
});
