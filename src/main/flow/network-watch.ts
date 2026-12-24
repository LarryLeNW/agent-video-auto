import { classifyFlowError, parseFlowBody, scanFlowJson, type FlowMedia, type FlowOperation, type FlowProblem } from './media-scan';

/** The few Chrome DevTools Protocol calls the Flow driver needs (Electron's webContents.debugger, or a WebSocket). */
export interface Cdp {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
}

interface Tracked {
  url: string;
  method: string;
  /** Sent after arm(): may belong to our generation. */
  armed: boolean;
  status?: number;
  mime?: string;
}

/** Hosts the Flow page talks to for generation: everything else (fonts, analytics, avatars) is ignored. */
const API_HOST = /(^|\.)(googleapis\.com|flow\.google\.com|labs\.google)$/;
const TEXT_MIME = /json|text|protobuf|javascript/;

export function isFlowApiUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && API_HOST.test(u.hostname) && !/\.(js|css|woff2?|png|jpe?g|webp|svg|mp4)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Listens to the Flow page's own API traffic. Before arm() it only remembers which media and operations already
 * exist (the project's earlier generations); after arm() it collects what is new: files, operation states, errors.
 */
export class NetworkWatch {
  private readonly requests = new Map<string, Tracked>();
  private readonly oldMedia = new Set<string>();
  private readonly oldOps = new Set<string>();
  private readonly mediaByKey = new Map<string, FlowMedia>();
  private readonly ops = new Map<string, FlowOperation>();
  private readonly found: FlowProblem[] = [];
  private readonly reads = new Set<Promise<void>>();
  private armedAt = 0;
  private off: () => void;
  /** POST requests to the Flow API since arm(): the generate button did something. */
  posts = 0;

  constructor(private readonly cdp: Cdp) {
    this.off = cdp.onEvent((method, params) => this.onEvent(method, params));
  }

  /** From now on, what arrives is a candidate result. Results of the previous generation count as old. */
  arm(): void {
    this.retire();
    this.armedAt = Date.now();
  }

  /** The generation is over: anything that arrives until the next arm() is old. */
  disarm(): void {
    this.retire();
    this.armedAt = 0;
  }

  private retire(): void {
    for (const key of this.mediaByKey.keys()) this.oldMedia.add(key);
    for (const name of this.ops.keys()) this.oldOps.add(name);
    this.mediaByKey.clear();
    this.ops.clear();
    this.found.length = 0;
    this.posts = 0;
  }

  get armed(): boolean {
    return this.armedAt > 0;
  }

  media(): FlowMedia[] {
    return [...this.mediaByKey.values()];
  }

  operations(): FlowOperation[] {
    return [...this.ops.values()];
  }

  problems(): FlowProblem[] {
    return [...this.found];
  }

  /** Waits for response bodies still being read. */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.reads]);
  }

  dispose(): void {
    this.off();
    this.requests.clear();
  }

  private onEvent(method: string, params: Record<string, unknown>): void {
    const id = String(params.requestId ?? '');
    switch (method) {
      case 'Network.requestWillBeSent': {
        const req = params.request as { url: string; method: string } | undefined;
        if (!req || !isFlowApiUrl(req.url)) return;
        this.requests.set(id, { url: req.url, method: req.method, armed: this.armed });
        if (this.armed && req.method === 'POST') this.posts++;
        return;
      }
      case 'Network.responseReceived': {
        const tracked = this.requests.get(id);
        const res = params.response as { status: number; mimeType: string } | undefined;
        if (tracked && res) Object.assign(tracked, { status: res.status, mime: res.mimeType });
        return;
      }
      case 'Network.loadingFinished': {
        const tracked = this.requests.get(id);
        this.requests.delete(id);
        if (!tracked) return;
        const read = this.read(id, tracked).finally(() => this.reads.delete(read));
        this.reads.add(read);
        return;
      }
      case 'Network.loadingFailed':
        this.requests.delete(id);
        return;
    }
  }

  private async read(id: string, r: Tracked): Promise<void> {
    const failedPost = r.armed && r.method === 'POST' && (r.status ?? 0) >= 400;
    let json: unknown;
    if (TEXT_MIME.test(r.mime ?? '')) {
      try {
        const { body, base64Encoded } = await this.cdp.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', {
          requestId: id,
        });
        json = parseFlowBody(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
      } catch {
        // body already evicted, or the page navigated away
      }
    }
    const scan = json === undefined ? null : scanFlowJson(json);

    if (!r.armed) {
      for (const m of scan?.media ?? []) this.oldMedia.add(m.key);
      for (const op of scan?.operations ?? []) this.oldOps.add(op.name);
      return;
    }
    if (scan) {
      for (const op of scan.operations) {
        if (this.oldOps.has(op.name)) continue;
        const known = this.ops.get(op.name);
        if (!known || known.state === 'pending') this.ops.set(op.name, op);
      }
      for (const m of scan.media) {
        if (this.oldMedia.has(m.key) || this.mediaByKey.has(m.key)) continue;
        if (m.owner && this.oldOps.has(m.owner)) continue;
        this.mediaByKey.set(m.key, m);
      }
      this.found.push(...scan.problems);
    }
    if (failedPost && !scan?.problems.length) {
      // Classified on the status alone (the path could say "credits"), then told where it came from.
      const problem = classifyFlowError({ code: r.status, message: `HTTP ${r.status}` });
      this.found.push({ ...problem, message: `${problem.message} (${new URL(r.url).pathname})` });
    }
  }
}
