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
  const body = text.replace(/^\)\]\}'[^\n]*\n?/, '').trim();
  if (!body.startsWith('{') && !body.startsWith('[')) return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** Keys whose files are previews, avatars...: never a generation result. */
const NOT_RESULT = /thumbnail|poster|preview|avatar|profile|photo|icon|logo|watermark/i;
const STATUS_PREFIX = 'MEDIA_GENERATION_STATUS_';

export function scanFlowJson(body: unknown): FlowScan {
  const scan: FlowScan = { media: [], operations: [], problems: [] };
  const seenOps = new Map<string, FlowOperation>();

  const walk = (node: unknown, path: string[], owner: string | undefined, depth: number): void => {
    if (depth > 40) return;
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

    if (path.length === 0 && isObject(node.error)) scan.problems.push(classifyFlowError(node.error));

    for (const [key, child] of Object.entries(node)) {
      if (key === 'error' && path.length === 0) continue;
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
  const problem = state === 'failed' ? classifyFlowError(isObject(errorNode) ? errorNode : { message: status }) : undefined;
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
