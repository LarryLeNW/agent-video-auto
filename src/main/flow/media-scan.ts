import type { MediaKind } from '../../shared/types';
import type { ErrorCode } from '../errors';
import { isObject } from '../util/json';

/**
 * Reads the JSON the Flow page receives from its backend (generation results, status polls, errors) without
 * knowing the exact schema: Flow changes it often. Generated files show up as `fifeUrl` (signed URL) or
 * `encodedImage` (base64); video jobs as operations with a MEDIA_GENERATION_STATUS_* status.
 */

export interface FlowMedia {
  kind: MediaKind;
  url?: string;
  /** Base64 file content. */
  data?: string;
  mime?: string;
  /** Dedupe key: the media id when there is one, else the URL. */
  key: string;
  /** Operation (generation) the media belongs to, when the response says so. */
  owner?: string;
}

export type OperationState = 'pending' | 'done' | 'failed';

export interface FlowOperation {
  name: string;
  state: OperationState;
  /** Why it failed, when the response says. */
  problem?: FlowProblem;
}

export interface FlowProblem {
  code: ErrorCode | 'captcha';
  message: string;
}

export interface FlowScan {
  media: FlowMedia[];
  operations: FlowOperation[];
  problems: FlowProblem[];
}

/** Body text → JSON, tolerating Google's `)]}'` anti-hijacking prefix. Undefined when it is not JSON. */
export function parseFlowBody(text: string): unknown {
  return parseFlowStream(text)[0];
}

/** Parses JSON payloads from batchexecute and WebChannel responses, which can contain several frames per body. */
export function parseFlowStream(text: string): unknown[] {
  let body = text.replace(/^\uFEFF/, '').replace(/^\)\]\}'/, '');
  const payloads: unknown[] = [];
  for (let frame = 0; frame < 128; frame++) {
    body = body.trimStart();
    if (!body) break;
    while (/^(?:event|id|retry):|^:\s*/.test(body)) {
      const newline = body.indexOf('\n');
      if (newline < 0) return payloads;
      body = body.slice(newline + 1).trimStart();
    }
    if (body.startsWith('data:')) body = body.slice(5).trimStart();

    // Google batchexecute and WebChannel prefix each payload with its byte length on a separate line.
    const newline = body.indexOf('\n');
    if (newline >= 0 && /^\d+\r?$/.test(body.slice(0, newline).trim())) {
      body = body.slice(newline + 1);
      continue;
    }

    const parsed = readJsonPayload(body);
    if (!parsed) break;
    payloads.push(parsed.value);
    body = body.slice(parsed.end);
  }
  return payloads;
}

/** Parses the first balanced JSON value, allowing a batch prefix and trailing frames around it. */
function readJsonPayload(text: string): { value: unknown; end: number } | undefined {
  const start = Math.min(...[text.indexOf('{'), text.indexOf('[')].filter((index) => index >= 0));
  if (!Number.isFinite(start)) return undefined;
  const stack: string[] = [];
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') stack.push('}');
    else if (char === '[') stack.push(']');
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return undefined;
      if (stack.length === 0) {
        try {
          return { value: JSON.parse(text.slice(start, index + 1)) as unknown, end: index + 1 };
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** Keys whose files are previews, avatars...: never a generation result. */
const NOT_RESULT = /thumbnail|poster|preview|avatar|profile|photo|icon|logo|watermark/i;
const STATUS_PREFIX = 'MEDIA_GENERATION_STATUS_';

export function scanFlowJson(body: unknown): FlowScan {
  const scan: FlowScan = { media: [], operations: [], problems: [] };
  const seenOps = new Map<string, FlowOperation>();
  const seenProblems = new Set<string>();
  const addProblem = (problem: FlowProblem) => {
    const key = `${problem.code}\n${problem.message}`;
    if (seenProblems.has(key)) return;
    seenProblems.add(key);
    scan.problems.push(problem);
  };

  const walk = (node: unknown, path: string[], owner: string | undefined, depth: number): void => {
    if (depth > 40) return;
    if (typeof node === 'string') {
      const nested = parseFlowBody(node);
      if (nested !== undefined) walk(nested, path, owner, depth + 1);
      else {
        const problem = classifyFlowMessage(node);
        if (problem) addProblem(problem);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child, path, owner, depth + 1);
      return;
    }
    if (!isObject(node)) return;

    const op = readOperation(node);
    if (op) {
      const known = seenOps.get(op.name);
      if (!known) {
        seenOps.set(op.name, op);
        scan.operations.push(op);
      } else if (rank(op.state) > rank(known.state)) Object.assign(known, op);
      owner = op.name;
    }

    const pathText = path.join('.');
    const mediaId = str(node.mediaGenerationId) ?? str(node.mediaId) ?? (isObject(node.mediaGenerationId) ? str(node.mediaGenerationId.mediaGenerationId) : undefined);
    const fifeUrl = str(node.fifeUrl);
    if (fifeUrl && /^https:\/\//.test(fifeUrl) && !NOT_RESULT.test(pathText)) {
      scan.media.push({ kind: kindOf(pathText, fifeUrl, str(node.mimeType)), url: fifeUrl, key: mediaId ?? stripQuery(fifeUrl), owner });
    }
    const encoded = str(node.encodedImage) ?? str(node.encodedVideo);
    if (encoded && encoded.length > 200 && !NOT_RESULT.test(pathText)) {
      const kind: MediaKind = node.encodedVideo ? 'video' : 'image';
      scan.media.push({ kind, data: encoded, mime: str(node.mimeType), key: mediaId ?? `inline:${encoded.slice(0, 64)}`, owner });
    }

    if (isObject(node.error) && !isCreditConfirmation(str(node.error.message) ?? '')) addProblem(classifyFlowError(node.error));

    for (const [key, child] of Object.entries(node)) {
      if (key === 'error' && isObject(child)) continue;
      walk(child, [...path, key], owner, depth + 1);
    }
  };

  walk(body, [], undefined, 0);
  return scan;
}

function readOperation(node: Record<string, unknown>): FlowOperation | null {
  const status = str(node.status);
  if (!status?.startsWith(STATUS_PREFIX)) return null;
  const name = (isObject(node.operation) ? str(node.operation.name) : undefined) ?? str(node.name) ?? str(node.sceneId);
  if (!name) return null;
  const state = stateOf(status.slice(STATUS_PREFIX.length));
  const errorNode = isObject(node.operation) && isObject(node.operation.error) ? node.operation.error : node.error;
  const errorMessage = isObject(errorNode) ? str(errorNode.message) ?? '' : '';
  if (state === 'failed' && isCreditConfirmation(errorMessage)) return null;
  const problem = state === 'failed'
    ? classifyFlowError(isObject(errorNode) ? errorNode : { message: status })
    : undefined;
  return { name, state, ...(problem && { problem }) };
}

function stateOf(status: string): OperationState {
  if (/^(SUCCESSFUL|SUCCEEDED|COMPLETE|COMPLETED|DONE)$/.test(status)) return 'done';
  if (/FAIL|ERROR|CANCEL|FILTERED|BLOCKED|REJECT/.test(status)) return 'failed';
  return 'pending';
}

const rank = (s: OperationState) => (s === 'pending' ? 0 : 1);

function kindOf(path: string, url: string, mime: string | undefined): MediaKind {
  if (mime?.startsWith('video/') || /video/i.test(path) || /\.mp4(\?|$)|\/video\//i.test(url)) return 'video';
  return 'image';
}

/**
 * A Google API error ({code, message, status, details: [{reason}]}) as an app error code: decides whether the job
 * is retried and whether the account sits out a cooldown.
 */
export function classifyFlowError(error: Record<string, unknown>): FlowProblem {
  const code = typeof error.code === 'number' ? error.code : Number(error.code) || 0;
  const status = str(error.status) ?? '';
  const reasons = Array.isArray(error.details)
    ? error.details.flatMap((d) => (isObject(d) ? [str(d.reason), str(d.message)].filter((x): x is string => !!x) : []))
    : [];
  const message = str(error.message) ?? (status || `Lỗi ${code}`);
  const text = [status, message, ...reasons].join(' ');
  const detail = reasons.find((r) => /^[A-Z_]{6,}$/.test(r));
  const say = (m: string) => `${m}: ${message}${detail && !message.includes(detail) ? ` (${detail})` : ''}`;

  const quotaMessage = classifyFlowMessage(message);
  if (quotaMessage) return quotaMessage;
  if (/recaptcha|captcha/i.test(text)) return { code: 'captcha', message: say('Flow từ chối xác minh reCAPTCHA') };
  if (/UNSAFE|SAFETY|PROMINENT|MINOR|CHILD|SEXUAL|VIOLEN|POLICY|AUDIO_FILTERED|FILTERED/i.test(text)) {
    return { code: 'content_policy', message: say('Flow chặn nội dung prompt') };
  }
  if (/credit|quota_exceeded|insufficient|paygate|out of/i.test(text)) return { code: 'quota', message: say('Hết credit Flow') };
  if (code === 429 || status === 'RESOURCE_EXHAUSTED') return { code: 'rate_limited', message: say('Flow giới hạn tốc độ') };
  if (code === 401 || code === 403 || status === 'UNAUTHENTICATED' || status === 'PERMISSION_DENIED') {
    return { code: 'auth', message: say('Phiên Flow hết hạn, cần đăng nhập lại') };
  }
  if (code === 400 || status === 'INVALID_ARGUMENT' || status === 'FAILED_PRECONDITION') {
    return { code: 'bad_request', message: say('Flow không nhận yêu cầu') };
  }
  return { code: 'server', message: say('Flow tạo thất bại') };
}

/** Returns Flow's user-facing quota text, preserving the no-charge notice for the queue log. */
export function classifyFlowMessage(value: string): FlowProblem | null {
  const message = value.replace(/\r/g, '').trim();
  if (isCreditConfirmation(message)) return null;
  const quotaPattern = /(?:hạn mức.*(?:hết|không còn)|đã hết.*hạn mức|quota|credits?|insufficient.*(?:credit|quota)|usage limit.*(?:exceed|reach))/i;
  if (!quotaPattern.test(message) || (!message.includes(' ') && !message.includes('\n'))) return null;

  const failure = /không thành công/i.exec(message);
  const quota = /(?:hạn mức|quota|credit|usage limit)/i.exec(message);
  const noCharge = /(?:bạn chưa bị tính phí|not charged|haven't been charged|have not been charged)/i.exec(message);
  if (failure && quota && noCharge && failure.index < quota.index && quota.index < noCharge.index) {
    const first = message.slice(failure.index, quota.index).trim();
    const middle = message.slice(quota.index, noCharge.index).trim();
    const last = message.slice(noCharge.index).trim();
    return { code: 'quota', message: [first, middle, last].filter(Boolean).join('\n') };
  }
  return { code: 'quota', message };
}

function isCreditConfirmation(message: string): boolean {
  return /\b(?:this will )?(?:generate|create)\s+\d+\s+(?:videos?|images?)\b/i.test(message) &&
    /\bcost(?:ing|s)?\s+\d+\s+credits?\b/i.test(message) &&
    /\b(?:proceed|continue|confirm)\b/i.test(message);
}

/** File extension from the first bytes (Flow URLs carry none), else from the MIME type, else by kind. */
export function mediaExt(bytes: Uint8Array, kind: MediaKind, mime?: string): string {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp') return 'mp4';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  const fromMime = mime?.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
  return fromMime || (kind === 'video' ? 'mp4' : 'png');
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stripQuery(url: string): string {
  const q = url.indexOf('?');
  return q < 0 ? url : url.slice(0, q);
}
