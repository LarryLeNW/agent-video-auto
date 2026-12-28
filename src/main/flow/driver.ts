import type { MediaKind } from '../../shared/types';
import { AppError } from '../errors';
import type { GenerateRequest } from '../providers/types';
import { classifyFlowMessage, type FlowMedia, type FlowProblem } from './media-scan';
import type { Cdp, NetworkWatch } from './network-watch';
import { findButton, findCreditConfirmation, findPageVideoAction, findProjectLink, materializePageMedia, readFlowQuotaNotice, readNearbyControls, readPage, readPageMediaCandidates, readPageSummary, scrollButtonIntoView, selectPromptText, type Box, type PageMediaCandidate, type PageState } from './page-scripts';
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
  progress(value: number, message?: string): void;
  /** Flow project the account's jobs go into; null = make one (then saveProjectUrl). */
  projectUrl: string | null;
  saveProjectUrl(url: string): void;
  /** Mode, aspect ratio, reference images: the page-specific steps before typing the prompt. */
  prepare?(tab: FlowTab, req: GenerateRequest, signal: AbortSignal): Promise<void>;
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
async function typeInto(cdp: Cdp, text: string): Promise<void> {
  const selected = await evaluate(cdp, selectPromptText);
  if (!selected) throw pageChanged();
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

async function pageChangedWithDiagnostics(tab: FlowTab, prefix: string): Promise<AppError> {
  try {
    const summary = await evaluate(tab.cdp, readPageSummary);
    const list = summary.controls.length ? summary.controls.join(' | ') : '(none)';
    return new AppError('unknown', `${prefix}; url=${summary.href}; prompt=${summary.prompt ?? 'none'}; controls=${list}`);
  } catch (err) {
    return new AppError('unknown', `${prefix}; url=${tab.url()}; diagError=${(err as Error).message}`);
  }
}

// ---------- the job ----------

/** Opens the account's Flow project (creates one through the Projects page the first time). */
export async function openProject(tab: FlowTab, hooks: FlowRunHooks, req?: GenerateRequest): Promise<PageState> {
  const onFlow = () => {
    try {
      const u = new URL(tab.url());
      return u.hostname === FLOW_HOST || (u.hostname === 'labs.google' && u.pathname.includes('/tools/flow'));
    } catch {
      return false;
    }
  };
  // Older runs may have saved Flow's home URL as a project URL. Treat the root as no project.
  const savedProjectUrl = hooks.projectUrl && isProjectUrl(hooks.projectUrl) ? hooks.projectUrl : null;
  const target = savedProjectUrl ?? FLOW_URL;
  if (!onFlow() || (savedProjectUrl && !tab.url().startsWith(savedProjectUrl))) {
    hooks.report('Mở Google Flow');
    await tab.load(target);
  }
  // Signed out → /about. The new Flow home page also has a prompt box, so do not mistake it for a project.
  const initDeadline = Date.now() + 45_000;
  let state: PageState | null = null;
  for (;;) {
    const s = await evaluate(tab.cdp, readPage);
    if (s.signedOut || (savedProjectUrl && s.prompt)) {
      state = s;
      break;
    }
    if (!savedProjectUrl && isProjectUrl(s.href) && s.prompt) {
      state = s;
      break;
    }
    if (await evaluate(tab.cdp, findButton, NEW_PROJECT, '', null)) {
      state = s;
      break;
    }
    if (!savedProjectUrl && (await evaluate(tab.cdp, findButton, PROJECTS_TAB, '', null))) {
      state = s;
      break;
    }
    if (!savedProjectUrl) {
      const skipWelcome = await evaluate(tab.cdp, findButton, WELCOME_SKIP, '', null);
      if (skipWelcome) {
        hooks.report('Đóng hướng dẫn chào mừng trên Flow');
        await clickBox(tab.cdp, skipWelcome);
        await sleep(300, hooks.signal);
        continue;
      }
    }
    if (!savedProjectUrl && (await evaluate(tab.cdp, findProjectLink, null))) {
      state = s;
      break;
    }
    if (Date.now() > initDeadline) {
      tab.reveal();
      throw await pageChangedWithDiagnostics(
        tab,
        'Không tìm thấy ô nhập prompt hoặc nút Dự án/Tạo dự án trên Flow (giao diện Flow có thể đã đổi, xem cửa sổ Flow)',
      );
    }
    await sleep(500, hooks.signal);
  }
  if (state.signedOut) throw notSignedIn();
  if (!savedProjectUrl && isProjectUrl(state.href) && state.prompt) return state;
  if (!savedProjectUrl && req?.media === 'image') {
    const editor = await evaluate(tab.cdp, findButton, String.raw`meet the new image editor|chỉnh sửa hình ảnh|edit image`, '', null);
    if (editor) {
      const beforeHref = state.href;
      hooks.report('Mở trình chỉnh sửa hình ảnh Flow');
      await clickBox(tab.cdp, editor);
      const redirected = await waitFor(
        async () => {
          const s = await evaluate(tab.cdp, readPage);
          if (s.signedOut) return s;
          return s.href !== beforeHref && isProjectUrl(s.href) && s.prompt ? s : null;
        },
        5_000,
        hooks.signal,
        () => new Error('editor did not redirect'),
      ).catch(() => null);
      if (redirected?.signedOut) throw notSignedIn();
      if (redirected) return redirected;
      state = await evaluate(tab.cdp, readPage);
      if (state.signedOut) throw notSignedIn();
    }
  }
  let createdProject = false;
  if (!savedProjectUrl) {
    let button = await evaluate(tab.cdp, findButton, NEW_PROJECT, '', null);
    if (!button) {
      const projects = await evaluate(tab.cdp, findButton, PROJECTS_TAB, '', null);
      if (projects) {
        hooks.report('Mở danh sách dự án Flow');
        await clickBox(tab.cdp, projects);
        button = await waitFor(
          () => evaluate(tab.cdp, findButton, NEW_PROJECT, '', null),
          20_000,
          hooks.signal,
          () => new AppError('unknown', 'Không tìm thấy nút tạo dự án mới trong tab Dự án của Flow'),
        ).catch(async (err) => {
          throw await pageChangedWithDiagnostics(tab, (err as Error).message);
        });
      } else {
        const existingProject = await evaluate(tab.cdp, findProjectLink, null);
        if (!existingProject || !isProjectUrl(existingProject.href)) {
          tab.reveal();
          throw await pageChangedWithDiagnostics(tab, 'Không tìm thấy tab Dự án hoặc project có sẵn trên Google Flow');
        }
        hooks.report('Mở project có sẵn trên Flow');
        await tab.load(existingProject.href);
        state = await waitFor(async () => {
          const s = await evaluate(tab.cdp, readPage);
          if (s.signedOut) return s;
          return isProjectUrl(s.href) && s.prompt ? s : null;
        }, 30_000, hooks.signal, pageChanged);
        if (state.signedOut) throw notSignedIn();
        hooks.saveProjectUrl(state.href);
        return state;
      }
    }
    hooks.report('Tạo dự án mới trên Flow');
    await clickBox(tab.cdp, button);
    createdProject = true;
    // Wait for either the SPA redirect into the new project URL or a project card link to appear.
    const entered = await waitFor(
      async () => {
        const s = await evaluate(tab.cdp, readPage);
        if (s.signedOut) return { type: 'signedOut' as const, state: s };
        if (isProjectUrl(s.href)) return { type: 'redirected' as const, state: s };
        const near = s.prompt ? { x: s.prompt.x + s.prompt.w / 2, y: s.prompt.y + s.prompt.h / 2 } : null;
        const project = await evaluate(tab.cdp, findProjectLink, near);
        if (project && isProjectUrl(project.href)) return { type: 'link' as const, href: project.href };
        return null;
      },
      20_000,
      hooks.signal,
      () => new AppError('unknown', 'Flow created a project but did not redirect or show its project card'),
    ).catch(async (err) => {
      throw await pageChangedWithDiagnostics(tab, (err as Error).message);
    });
    if (entered.type === 'signedOut') throw notSignedIn();
    if (entered.type === 'link') {
      hooks.report('Mở project mới trên Flow');
      await tab.load(entered.href);
    }
    state = await waitFor(async () => {
      const s = await evaluate(tab.cdp, readPage);
      if (s.signedOut) return s;
      return isProjectUrl(s.href) && s.prompt ? s : null;
    }, 30_000, hooks.signal, pageChanged);
    if (state.signedOut) throw notSignedIn();
  }
  if (createdProject && isProjectUrl(state.href)) hooks.saveProjectUrl(state.href);
  return state;
}

export function isProjectUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (url.hostname === 'labs.google') return /\/tools\/flow\/project(?:s)?\/[^/?#]+/i.test(path);
    if (url.hostname !== FLOW_HOST) return false;
    return path !== '/' && path !== '/home' && path !== '/projects' && path !== '/about' && !path.startsWith('/about/');
  } catch {
    return false;
  }
}

const WELCOME_SKIP = String.raw`^\s*(?:skip|bỏ qua|got it|đã hiểu|dismiss|đóng)\s*$`;
const NEW_PROJECT = String.raw`new\s+project|create\s+project|dự\s+án\s+mới|tạo\s+dự\s+án|\badd\b.*project|thêm\s+dự\s+án|\+\s*(?:project|dự\s+án)`;
const PROJECTS_TAB = String.raw`^\s*(?:(?:grid_view|view_module|view_comfy|folder(?:_open)?|workspaces?|dashboard|apps)\s+)?(?:projects?|dự\s+án|all\s+projects?|tất\s+cả\s+dự\s+án)\s*$`;
const SUBMIT = String.raw`arrow_forward|arrow_upward|send|generate|create|tạo|gửi`;
const NOT_SUBMIT = String.raw`project|dự án|settings|cài đặt|upload|tải lên|add_photo|\badd\b|thêm|more_vert|menu|scene|cảnh`;

/** Types the prompt, presses generate, waits for the files. Returns only media of the requested kind. */
export async function runFlowJob(tab: FlowTab, req: GenerateRequest, hooks: FlowRunHooks): Promise<FlowMedia[]> {
  hooks.progress(0.1, 'Đang mở Flow');
  await openProject(tab, hooks, req);
  if (req.recoverExisting) {
    const recovery = await recoverExistingPageMedia(tab, req, hooks.signal);
    if (recovery.media.length > 0) {
      hooks.report('Flow found the video already rendered in this project');
      hooks.progress(0.95, 'Retrieving existing Flow video');
      return recovery.media;
    }
    throw new AppError('server', `Flow retry did not find a video matching this prompt; ${recovery.diagnostics}`);
  }
  if (hooks.prepare) await hooks.prepare(tab, req, hooks.signal);
  hooks.progress(0.2, 'Đã chuẩn bị Flow');

  const state = await evaluate(tab.cdp, readPage);
  if (!state.prompt) throw pageChanged();
  hooks.report('Gõ prompt');
  hooks.progress(0.3, 'Đang nhập prompt');
  const prompt =
    req.media === 'image' && !/^\s*(?:create|generate|tạo)\s+(?:an?\s+)?(?:image|ảnh|hình)/i.test(req.prompt)
      ? `Create an image: ${req.prompt}`
      : req.media === 'video' && !/^\s*(?:create|generate|tạo)\s+(?:a\s+)?video\b/i.test(req.prompt)
        ? `Create a video${req.durationSec ? ` (${req.durationSec}s, ${req.aspectRatio})` : ` (${req.aspectRatio})`}: ${req.prompt}`
        : req.prompt;
  await typeInto(tab.cdp, prompt);
  await sleep(500, hooks.signal);
  const typed = await evaluate(tab.cdp, readPage);
  if (!typed.prompt || !squash(typed.prompt.text).startsWith(squash(prompt))) {
    throw new AppError('unknown', `Flow prompt mismatch; field=${typed.prompt?.descriptor ?? 'none'}; box=${JSON.stringify(typed.prompt ? { x: typed.prompt.x, y: typed.prompt.y, w: typed.prompt.w, h: typed.prompt.h } : null)}; actual=${JSON.stringify(typed.prompt?.text.slice(0, 160) ?? null)}; expected=${JSON.stringify(prompt.slice(0, 160))}`);
  }
  hooks.progress(0.3, 'Đã nhập prompt');

  const near = { x: typed.prompt.x + typed.prompt.w, y: typed.prompt.y + typed.prompt.h };
  const button = await waitFor(
    () => evaluate(tab.cdp, scrollButtonIntoView, SUBMIT, NOT_SUBMIT, near),
    10_000,
    hooks.signal,
    () => new AppError('unknown', 'Không thấy nút Tạo trên Flow (nút bị khoá hoặc giao diện đã đổi)'),
  );
  const pageMediaBefore = await evaluate(tab.cdp, readPageMediaCandidates, req.media).catch(() => [] as PageMediaCandidate[]);
  tab.watch.arm();
  try {
    hooks.report('Bấm tạo');
    hooks.progress(0.3, 'Đã gửi yêu cầu tạo');
    // Send a trusted input event after scrolling the control into the visible window viewport.
    await clickBox(tab.cdp, button);
    tab.reveal();
    return await waitForResult(tab, req.media, hooks, new Set(pageMediaBefore.map((item) => item.key)));
  } finally {
    tab.watch.disarm();
  }
}

/** After an interrupted/retried Flow job, reuse its matching rendered result before touching the prompt again. */
async function recoverExistingPageMedia(
  tab: FlowTab,
  req: GenerateRequest,
  signal: AbortSignal,
): Promise<{ media: FlowMedia[]; diagnostics: string }> {
  const normalize = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const expected = normalize(req.prompt);
  if (!expected) return { media: [], diagnostics: 'empty prompt' };
  const deadline = Date.now() + 8_000;
  let lastCandidates: PageMediaCandidate[] = [];
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const candidates = await evaluate(tab.cdp, readPageMediaCandidates, req.media).catch(() => [] as PageMediaCandidate[]);
    lastCandidates = candidates;
    const matching = candidates.find((candidate) => candidate.tag !== 'img' && candidate.context && normalize(candidate.context).includes(expected));
    if (matching) {
      const media = await evaluate(tab.cdp, materializePageMedia, matching, req.media).catch(() => null);
      if (media?.kind === req.media && (media.data || media.url)) return { media: [media], diagnostics: 'matched rendered video' };
    }
    const preview = candidates.find((candidate) => candidate.tag === 'img' && candidate.context && normalize(candidate.context).includes(expected));
    if (preview) {
      tab.watch.arm();
      try {
        let opened = false;
        const actionDeadline = Date.now() + 15_000;
        while (Date.now() < actionDeadline) {
          signal.throwIfAborted();
          const fromNetwork = tab.watch.media().filter((item) => item.kind === req.media);
          if (fromNetwork.length > 0) return { media: fromNetwork, diagnostics: 'captured Flow download request' };
          const refreshed = await evaluate(tab.cdp, readPageMediaCandidates, req.media).catch(() => [] as PageMediaCandidate[]);
          lastCandidates = refreshed;
          const direct = refreshed.find((candidate) => candidate.tag !== 'img' && candidate.context && normalize(candidate.context).includes(expected));
          if (direct) {
            const media = await evaluate(tab.cdp, materializePageMedia, direct, req.media).catch(() => null);
            if (media?.kind === req.media && (media.data || media.url)) return { media: [media], diagnostics: 'matched opened video' };
          }
          const action = await evaluate(tab.cdp, findPageVideoAction, req.prompt).catch(() => null);
          if (action && (action.action === 'download' || !opened)) {
            await clickBox(tab.cdp, action.box);
            if (action.action === 'open') opened = true;
          }
          await sleep(500, signal);
        }
      } finally {
        tab.watch.disarm();
      }
    }
    await sleep(500, signal);
  }
  const details = lastCandidates.slice(0, 8).map((candidate) => {
    let source = candidate.url;
    try {
      const url = new URL(candidate.url);
      source = `${url.host}${url.pathname}`;
    } catch {
      source = candidate.url.slice(0, 80);
    }
    const context = candidate.context?.slice(0, 100).replace(/\s+/g, ' ') ?? '(no card text)';
    return `${candidate.tag ?? '?'} ${source} context=${context}`;
  });
  return {
    media: [],
    diagnostics: `${lastCandidates.length} page media element(s): ${details.join(' | ') || '(none)'}`,
  };
}

function asError(problem: FlowProblem): AppError {
  // Flow's reCAPTCHA check failed without a challenge to solve: a later attempt may pass.
  return new AppError(problem.code === 'captcha' ? 'server' : problem.code, problem.message);
}

async function waitForResult(tab: FlowTab, media: MediaKind, hooks: FlowRunHooks, oldPageMedia: Set<string>): Promise<FlowMedia[]> {
  const started = Date.now();
  let deadline = started + RESULT_TIMEOUT[media];
  let allDoneAt = 0;
  let captchaShown = false;
  let approvedCreditConfirmation = false;
  const pageMediaSeen = new Set(oldPageMedia);
  const wanted = () => tab.watch.media().filter((m) => m.kind === media);

  for (;;) {
    await sleep(1_000, hooks.signal);
    if (!approvedCreditConfirmation) {
      const confirmation = await evaluate(tab.cdp, findCreditConfirmation).catch(() => null);
      if (confirmation) {
        await clickBox(tab.cdp, confirmation);
        await sleep(350, hooks.signal);
        const stillOpen = await evaluate(tab.cdp, findCreditConfirmation).catch(() => confirmation);
        if (!stillOpen) {
          approvedCreditConfirmation = true;
          hooks.report(`Đã xác nhận Flow tạo ${media === 'video' ? 'video' : 'ảnh'} và tính credits`);
        }
      }
    }
    const page = await evaluate(tab.cdp, readPage).catch(() => null);
    if (page?.signedOut) throw notSignedIn();

    const quotaNotice = await evaluate(tab.cdp, readFlowQuotaNotice).catch(() => null);
    const quotaProblem = quotaNotice ? classifyFlowMessage(quotaNotice) : null;
    if (quotaProblem) throw asError(quotaProblem);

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
      tab.reveal();
      const near = page?.prompt ? { x: page.prompt.x + page.prompt.w / 2, y: page.prompt.y + page.prompt.h / 2 } : null;
      const controls = near ? await evaluate(tab.cdp, readNearbyControls, near).catch(() => []) : [];
      const network = tab.watch.diagnostics().join(' | ');
      throw new AppError('unknown', `Đã bấm Tạo nhưng Flow không gửi yêu cầu; url=${tab.url()}; prompt=${page?.prompt?.descriptor ?? 'none'}; controls=${controls.join(' | ')}; requests=${network || '(none)'}`);
    }

    const [problem] = tab.watch.problems();
    if (problem) {
      await tab.watch.settle();
      if (wanted().length === 0) throw asError(problem);
    }

    const ops = tab.watch.operations();
    const pageCandidates = await evaluate(tab.cdp, readPageMediaCandidates, media).catch(() => [] as PageMediaCandidate[]);
    const pageResults: FlowMedia[] = [];
    for (const candidate of pageCandidates) {
      if (pageMediaSeen.has(candidate.key)) continue;
      pageMediaSeen.add(candidate.key);
      const fetched = await evaluate(tab.cdp, materializePageMedia, candidate, media).catch(() => null);
      if (fetched?.kind === media && (fetched.data || fetched.url)) pageResults.push(fetched);
    }
    const found = [...wanted(), ...pageResults];
    if (pageResults.length > 0) {
      await tab.watch.settle();
      const unique = [...new Map([...wanted(), ...pageResults].map((item) => [item.key, item])).values()];
      hooks.progress(1, `Flow Ä‘Ã£ táº¡o ${unique.length} file`);
      hooks.report(`ÄÃ£ láº¥y ${unique.length} video/áº£nh tá»« káº¿t quáº£ hiá»ƒn thá»‹ trÃªn Flow`);
      return unique;
    }
    if (ops.length > 0) {
      const finished = ops.filter((o) => o.state !== 'pending');
      if (finished.length < ops.length) {
        const estimated = Math.min(0.99, 0.3 + 0.69 * (1 - Math.exp(-(Date.now() - started) / 45_000)));
        const observed = 0.3 + 0.69 * (finished.length / ops.length);
        hooks.report(`Flow đang tạo ${media === 'video' ? 'video' : 'ảnh'} (${finished.length}/${ops.length} xong)`);
        hooks.progress(Math.max(estimated, observed), `Flow đang tạo ${media === 'video' ? 'video' : 'ảnh'} (${finished.length}/${ops.length} xong)`);
      } else {
        await tab.watch.settle();
        const ready = wanted();
        if (ready.length > 0) {
          hooks.progress(1, `Flow đã tạo ${ready.length} file`);
          return ready;
        }
        const failed = ops.find((o) => o.state === 'failed');
        if (finished.every((o) => o.state === 'failed')) throw asError(failed?.problem ?? { code: 'server', message: 'Flow tạo thất bại' });
        allDoneAt ||= Date.now();
        if (Date.now() - allDoneAt > MEDIA_GRACE_MS) throw new AppError('server', 'Flow báo xong nhưng không thấy file kết quả');
        hooks.report('Flow đã tạo xong, đang lấy file');
      }
    } else if (found.length > 0) {
      // Images come back in the generate response itself: give the rest of the batch a moment.
      hooks.progress(1, `Flow đã có ${found.length} file`);
      await sleep(2_000, hooks.signal);
      await tab.watch.settle();
      return wanted();
    } else if (tab.watch.posts > 0) {
      hooks.report(`Flow đang tạo ${media === 'video' ? 'video' : 'ảnh'}`);
      const estimated = Math.min(0.99, 0.3 + 0.69 * (1 - Math.exp(-(Date.now() - started) / 45_000)));
      hooks.progress(estimated, `Flow đang tạo ${media === 'video' ? 'video' : 'ảnh'} (ước tính)`);
    }

    if (Date.now() > deadline) {
      const network = tab.watch.diagnostics().join(' | ') || '(none)';
      throw new AppError('timeout', `Quá thời gian chờ Flow tạo xong; posts=${tab.watch.posts}; operations=${ops.length}; media=${found.length}; url=${tab.url()}; requests=${network}`);
    }
  }
}
