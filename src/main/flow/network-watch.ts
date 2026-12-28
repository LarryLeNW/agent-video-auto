import { classifyFlowError, parseFlowBody, parseFlowStream, scanFlowJson, type FlowMedia, type FlowOperation, type FlowProblem } from './media-scan';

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
const API_HOST = /(^|\.)(googleapis\.com|flow\.google\.com|labs\.google|clients6\.google\.com)$/;
const TEXT_MIME = /json|text|protobuf|javascript/;

export function isFlowApiUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const flowChannel = !/(^|\.)clients6\.google\.com$/.test(u.hostname) || u.pathname.startsWith('/v1/flowCreationAgent/');
    return u.protocol === 'https:' && API_HOST.test(u.hostname) && flowChannel && !/\.(js|css|woff2?|png|jpe?g|webp|svg|mp4)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

/** Flow can serve completed videos as media resources outside its JSON API endpoints. */
export function isFlowMediaAssetUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' &&
      (/(^|\.)(googleusercontent\.com|googlevideo\.com)$/.test(u.hostname) ||
        (u.hostname === 'storage.googleapis.com' && /\.(mp4|webm|mov|m4v)$/i.test(u.pathname)));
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
  private readonly observed = new Map<string, string>();
  private readonly recent: string[] = [];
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
    this.observed.clear();
    this.recent.length = 0;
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

  diagnostics(): string[] {
    return this.recent.slice(-20);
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
        const req = params.request as { url: string; method: string; postData?: string } | undefined;
        if (!req) return;
        if (this.armed) {
          try {
            const url = new URL(req.url);
            const label = `${req.method} ${url.host}${url.pathname}`;
            this.observed.set(id, label);
            this.note(req.method === 'POST' ? `${label} ${requestShape(req.postData)}` : label);
          } catch {
            // Ignore malformed DevTools URLs in diagnostics.
          }
        }
        if (!isFlowApiUrl(req.url) && !(req.method === 'GET' && isFlowMediaAssetUrl(req.url))) return;
        this.requests.set(id, { url: req.url, method: req.method, armed: this.armed });
        if (this.armed && req.method === 'POST') this.posts++;
        return;
      }
      case 'Network.responseReceived': {
        const observed = this.observed.get(id);
        const res = params.response as { status?: number; mimeType?: string } | undefined;
        if (observed) this.note(`HTTP ${String(res?.status ?? '?')} mime=${res?.mimeType ?? '?'} ${observed}`);
        const tracked = this.requests.get(id);
        if (tracked && res) Object.assign(tracked, { status: res.status, mime: res.mimeType });
        return;
      }
      case 'Network.loadingFinished': {
        this.observed.delete(id);
        const tracked = this.requests.get(id);
        this.requests.delete(id);
        if (!tracked) return;
        const read = this.read(id, tracked).finally(() => this.reads.delete(read));
        this.reads.add(read);
        return;
      }
      case 'Network.loadingFailed': {
        const observed = this.observed.get(id);
        const errorText = (params.errorText as string | undefined) ?? 'failed';
        if (observed) this.note(`FAILED ${errorText} ${observed}`);
        this.observed.delete(id);
        const tracked = this.requests.get(id);
        this.requests.delete(id);
        // Flow's WebChannel can abort a long poll after delivering useful frames. Try the partial response body.
        if (tracked) {
          const read = this.read(id, tracked).finally(() => this.reads.delete(read));
          this.reads.add(read);
        }
        return;
      }
    }
  }

  private async read(id: string, r: Tracked): Promise<void> {
    const imageAsset = r.method === 'GET' && r.mime?.startsWith('image/') && isFlowImageAssetUrl(r.url);
    const videoAsset = r.method === 'GET' && (r.mime?.startsWith('video/') || isFlowVideoFileUrl(r.url));
    if (imageAsset) {
      const key = r.url.split('?')[0];
      if (!r.armed) this.oldMedia.add(key);
      else if (!this.oldMedia.has(key) && !this.mediaByKey.has(key)) {
        this.mediaByKey.set(key, { kind: 'image', url: r.url, key });
      }
    }
    if (videoAsset) {
      const key = r.url.split('?')[0];
      if (!r.armed) this.oldMedia.add(key);
      else if (!this.oldMedia.has(key) && !this.mediaByKey.has(key)) {
        this.mediaByKey.set(key, { kind: 'video', url: r.url, key, mime: r.mime });
      }
    }
    const failedPost = r.armed && r.method === 'POST' && (r.status ?? 0) >= 400;
    let payloads: unknown[] = [];
    let bodyBytes = 0;
    let textBody: string | undefined;
    if (TEXT_MIME.test(r.mime ?? '')) {
      try {
        const { body, base64Encoded } = await this.cdp.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', {
          requestId: id,
        });
        bodyBytes = base64Encoded ? Buffer.byteLength(body, 'base64') : Buffer.byteLength(body);
        textBody = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
        payloads = parseFlowStream(textBody);
      } catch {
        // body already evicted, or the page navigated away
      }
    }
    const scans = payloads.map(scanFlowJson);
    const json = payloads[0];
    if (r.armed) {
      const keys = json && typeof json === 'object' && !Array.isArray(json) ? Object.keys(json).slice(0, 12).join(',') : Array.isArray(json) ? 'array' : '(unparsed)';
      const shape = textBody ? bodyShape(textBody) : '(no-text-body)';
      this.note(`BODY ${new URL(r.url).pathname} status=${r.status ?? '?'} mime=${r.mime ?? '?'} bytes=${bodyBytes} frames=${payloads.length} media=${scans.reduce((n, scan) => n + scan.media.length, 0)} operations=${scans.reduce((n, scan) => n + scan.operations.length, 0)} problems=${scans.reduce((n, scan) => n + scan.problems.length, 0)} keys=${keys} shape=${shape} data=${jsonShape(json)}`);
    }

    if (!r.armed) {
      for (const scan of scans) {
        for (const m of scan.media) this.oldMedia.add(m.key);
        for (const op of scan.operations) this.oldOps.add(op.name);
      }
      return;
    }
    for (const scan of scans) {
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
    if (failedPost && !scans.some((scan) => scan.problems.length > 0)) {
      // Classified on the status alone (the path could say "credits"), then told where it came from.
      const problem = classifyFlowError({ code: r.status, message: `HTTP ${r.status}` });
      this.found.push({ ...problem, message: `${problem.message} (${new URL(r.url).pathname})` });
    }
  }

  private note(value: string): void {
    this.recent.push(value);
    if (this.recent.length > 40) this.recent.shift();
  }
}

function isFlowImageAssetUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'flow.google.com' && url.pathname.startsWith('/asb/');
  } catch {
    return false;
  }
}

function isFlowVideoFileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /\.(mp4|webm|mov|m4v)$/i.test(url.pathname) &&
      (/(^|\.)(googleapis\.com|googleusercontent\.com|googlevideo\.com)$/.test(url.hostname) || url.hostname === 'flow.google.com');
  } catch {
    return false;
  }
}

function bodyShape(text: string): string {
  const xssi = text.startsWith(")]}'");
  const body = text.replace(/^\uFEFF/, '').replace(/^\)\]\}'/, '').trimStart();
  const newline = body.indexOf('\n');
  const firstLine = newline < 0 ? body : body.slice(0, newline).trim();
  const start = Math.min(...[body.indexOf('{'), body.indexOf('[')].filter((index) => index >= 0));
  return `xssi=${xssi}; lengthLine=${/^\d+\r?$/.test(firstLine)}; jsonOffset=${Number.isFinite(start) ? start : 'none'}`;
}

function jsonShape(value: unknown, depth = 0): string {
  if (depth > 5) return '…';
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const items = value.slice(0, 5).map((item) => jsonShape(item, depth + 1));
    return `array[${items.join(',')}${value.length > items.length ? ',…' : ''}]`;
  }
  if (typeof value === 'string') {
    const nested = parseFlowBody(value);
    return nested === undefined ? `string(${value.length})` : `jsonString(${jsonShape(nested, depth + 1)})`;
  }
  if (typeof value === 'object') return `object{${Object.keys(value).slice(0, 16).join(',')}}`;
  return typeof value;
}

function requestShape(postData: string | undefined): string {
  if (!postData) return 'request-body=unavailable';
  const params = new URLSearchParams(postData);
  const framed = params.get('f.req');
  const candidate = framed ?? postData;
  let parsed = parseFlowBody(candidate);
  if (parsed === undefined) {
    try {
      parsed = JSON.parse(candidate) as unknown;
    } catch {
      return `request-bytes=${postData.length}; fields=${[...params.keys()].join(',') || '(none)'}; fReq=unparsed`;
    }
  }
  const ids = rpcIds(parsed);
  return `request-bytes=${postData.length}; fields=${[...params.keys()].join(',') || '(none)'}; rpcIds=${ids.join(',') || '(none)'}; fReq=${jsonShape(parsed)}`;
}

function rpcIds(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 8 || out.length >= 8) return out;
  if (Array.isArray(value)) {
    const first = value[0];
    if (typeof first === 'string' && /^[A-Za-z0-9_.-]{4,32}$/.test(first) && !/^(?:wrb\.fr|generic|batchexecute)$/i.test(first)) {
      out.push(first);
    }
    for (const child of value) rpcIds(child, out, depth + 1);
  } else if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) rpcIds(child, out, depth + 1);
  } else if (typeof value === 'string') {
    const nested = parseFlowBody(value);
    if (nested !== undefined) rpcIds(nested, out, depth + 1);
  }
  return [...new Set(out)];
}
