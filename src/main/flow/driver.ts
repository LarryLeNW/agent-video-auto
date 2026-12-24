import type { MediaKind } from '../../shared/types';
import { AppError } from '../errors';
import type { GenerateRequest } from '../providers/types';
import type { FlowMedia, FlowProblem } from './media-scan';
import type { Cdp, NetworkWatch } from './network-watch';
import { findButton, readPage, type Box, type PageState } from './page-scripts';
import { FLOW_HOST, FLOW_URL } from './session';

/** One account's Flow window as the driver sees it. */
export interface FlowTab {
  readonly cdp: Cdp;
  readonly watch: NetworkWatch;
  url(): string;
  load(url: string): Promise<void>;
  /** Brings the window to the front: the user has to do something in it (captcha). */
  reveal(): void;
}

export interface FlowRunHooks {
  signal: AbortSignal;
  report(message: string): void;
  /** Flow project the account's jobs go into; null = make one (then saveProjectUrl). */
  projectUrl: string | null;
  saveProjectUrl(url: string): void;
  /** Mode, aspect ratio, reference images: the page-specific steps before typing the prompt. */
  prepare?(tab: FlowTab, req: GenerateRequest): Promise<void>;
}

const RESULT_TIMEOUT: Record<MediaKind, number> = { image: 5 * 60_000, video: 20 * 60_000 };
/** A visible captcha waits this long for the user before the job fails. */
const CAPTCHA_WAIT_MS = 10 * 60_000;
/** After the button is pressed, the page must call its API within this time. */
const START_TIMEOUT_MS = 40_000;
/** All operations done but files not in a response yet: they may come in a follow-up request. */
const MEDIA_GRACE_MS = 90_000;

// ---------- CDP helpers ----------

export async function evaluate<T>(cdp: Cdp, fn: (...args: never[]) => T, ...args: unknown[]): Promise<Awaited<T>> {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const res = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
  );
  if (res.exceptionDetails) {
    throw new AppError('unknown', `Lỗi script trên trang Flow: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
  }
  return res.result.value as Awaited<T>;
}

export async function clickBox(cdp: Cdp, box: Box): Promise<void> {
  const x = box.x + box.w / 2;
  const y = box.y + box.h / 2;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function key(cdp: Cdp, k: { key: string; code: string; vk: number; modifiers?: number; commands?: string[] }): Promise<void> {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers: k.modifiers ?? 0 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, ...(k.commands && { commands: k.commands }) });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Clicks into the box, clears it and types the text the way a paste would (real input events, so the page's
 * own state updates). */
async function typeInto(cdp: Cdp, box: Box, text: string): Promise<void> {
  await clickBox(cdp, box);
  await key(cdp, { key: 'a', code: 'KeyA', vk: 65, modifiers: 2, commands: ['selectAll'] });
  await key(cdp, { key: 'Backspace', code: 'Backspace', vk: 8 });
  await cdp.send('Input.insertText', { text });
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      clearTimeout(t);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Polls `check` until it returns something, or fails with `onTimeout`. */
async function waitFor<T>(check: () => Promise<T | null | undefined>, ms: number, signal: AbortSignal, onTimeout: () => Error): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw onTimeout();
    await sleep(500, signal);
  }
}

const pageChanged = () =>
  new AppError('unknown', 'Không tìm thấy ô nhập prompt trên Flow (giao diện Flow có thể đã đổi, xem cửa sổ Flow)');
const notSignedIn = () => new AppError('auth', 'Tài khoản chưa đăng nhập Google Flow (tab Tài khoản → Đăng nhập)');

// ---------- the job ----------

/** Opens the account's Flow project (makes one the first time) and waits for the prompt box. */
export async function openProject(tab: FlowTab, hooks: FlowRunHooks): Promise<PageState> {
  const onFlow = () => {
    try {
      return new URL(tab.url()).hostname === FLOW_HOST;
    } catch {
      return false;
    }
  };
  const target = hooks.projectUrl ?? FLOW_URL;
  if (!onFlow() || (hooks.projectUrl && !tab.url().startsWith(hooks.projectUrl))) {
    hooks.report('Mở Google Flow');
    await tab.load(target);
  }
  // Signed out → /about. Home page → a "New project" button. Project page → the prompt box.
  let state = await waitFor(
    async () => {
      const s = await evaluate(tab.cdp, readPage);
      if (s.signedOut || s.prompt) return s;
      return (await evaluate(tab.cdp, findButton, NEW_PROJECT, '', null)) ? s : null;
    },
    45_000,
    hooks.signal,
    pageChanged,
  );
  if (state.signedOut) throw notSignedIn();
  if (!state.prompt) {
    hooks.report('Tạo dự án mới trên Flow');
    const button = await evaluate(tab.cdp, findButton, NEW_PROJECT, '', null);
    if (!button) throw pageChanged();
    await clickBox(tab.cdp, button);
    state = await waitFor(async () => {
      const s = await evaluate(tab.cdp, readPage);
      return s.prompt ? s : null;
    }, 30_000, hooks.signal, pageChanged);
  }
  if (new URL(state.href).pathname.length > 1 && state.href !== hooks.projectUrl) hooks.saveProjectUrl(state.href);
  return state;
}

const NEW_PROJECT = String.raw`new project|dự án mới|tạo dự án|create project|\badd\b.*project`;
const SUBMIT = String.raw`arrow_forward|arrow_upward|send|generate|create|tạo|gửi`;
const NOT_SUBMIT = String.raw`project|dự án|settings|cài đặt|upload|tải lên|add_photo|\badd\b|thêm|more_vert|menu|scene|cảnh`;

/** Types the prompt, presses generate, waits for the files. Returns only media of the requested kind. */
export async function runFlowJob(tab: FlowTab, req: GenerateRequest, hooks: FlowRunHooks): Promise<FlowMedia[]> {
  await openProject(tab, hooks);
  if (hooks.prepare) await hooks.prepare(tab, req);

  const state = await evaluate(tab.cdp, readPage);
  if (!state.prompt) throw pageChanged();
  hooks.report('Gõ prompt');
  await typeInto(tab.cdp, state.prompt, req.prompt);
  const typed = await evaluate(tab.cdp, readPage);
  if (!typed.prompt || squash(typed.prompt.text) !== squash(req.prompt)) {
    throw new AppError('unknown', 'Gõ prompt vào Flow không khớp (ô nhập có thể đã đổi)');
  }

  const near = { x: typed.prompt.x + typed.prompt.w, y: typed.prompt.y + typed.prompt.h };
  const button = await waitFor(
    () => evaluate(tab.cdp, findButton, SUBMIT, NOT_SUBMIT, near),
    10_000,
    hooks.signal,
    () => new AppError('unknown', 'Không thấy nút Tạo trên Flow (nút bị khoá hoặc giao diện đã đổi)'),
  );
  tab.watch.arm();
  try {
    hooks.report('Bấm tạo');
    await clickBox(tab.cdp, button);
    return await waitForResult(tab, req.media, hooks);
  } finally {
    tab.watch.disarm();
  }
}

function asError(problem: FlowProblem): AppError {
  // Flow's reCAPTCHA check failed without a challenge to solve: a later attempt may pass.
  return new AppError(problem.code === 'captcha' ? 'server' : problem.code, problem.message);
}

async function waitForResult(tab: FlowTab, media: MediaKind, hooks: FlowRunHooks): Promise<FlowMedia[]> {
  const started = Date.now();
  let deadline = started + RESULT_TIMEOUT[media];
  let allDoneAt = 0;
  let captchaShown = false;
  const wanted = () => tab.watch.media().filter((m) => m.kind === media);

  for (;;) {
    await sleep(1_000, hooks.signal);
    const page = await evaluate(tab.cdp, readPage).catch(() => null);
    if (page?.signedOut) throw notSignedIn();

    if (page?.captcha) {
      if (!captchaShown) {
        captchaShown = true;
        tab.reveal();
        deadline = Math.max(deadline, Date.now() + CAPTCHA_WAIT_MS);
      }
      hooks.report('Flow cần xác minh: giải captcha trong cửa sổ Flow');
      continue;
    }

    if (tab.watch.posts === 0 && Date.now() - started > START_TIMEOUT_MS && !captchaShown) {
      throw new AppError('unknown', 'Đã bấm Tạo nhưng Flow không gửi yêu cầu (xem cửa sổ Flow)');
    }

    const [problem] = tab.watch.problems();
    if (problem) {
      await tab.watch.settle();
      if (wanted().length === 0) throw asError(problem);
    }

    const ops = tab.watch.operations();
    const found = wanted();
    if (ops.length > 0) {
      const finished = ops.filter((o) => o.state !== 'pending');
      if (finished.length < ops.length) {
        hooks.report(`Flow đang tạo ${media === 'video' ? 'video' : 'ảnh'} (${finished.length}/${ops.length} xong)`);
      } else {
        await tab.watch.settle();
        const ready = wanted();
        if (ready.length > 0) return ready;
        const failed = ops.find((o) => o.state === 'failed');
        if (finished.every((o) => o.state === 'failed')) throw asError(failed?.problem ?? { code: 'server', message: 'Flow tạo thất bại' });
        allDoneAt ||= Date.now();
        if (Date.now() - allDoneAt > MEDIA_GRACE_MS) throw new AppError('server', 'Flow báo xong nhưng không thấy file kết quả');
        hooks.report('Flow đã tạo xong, đang lấy file');
      }
    } else if (found.length > 0) {
      // Images come back in the generate response itself: give the rest of the batch a moment.
      await sleep(2_000, hooks.signal);
      await tab.watch.settle();
      return wanted();
    } else if (tab.watch.posts > 0) {
      hooks.report(`Flow đang tạo ${media === 'video' ? 'video' : 'ảnh'}`);
    }

    if (Date.now() > deadline) throw new AppError('timeout', 'Quá thời gian chờ Flow tạo xong');
  }
}
