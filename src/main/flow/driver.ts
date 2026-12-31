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
  /** True after the browser starts the result download initiated from a Flow card. */
  downloadStarted?(): boolean;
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

/** Clears a visible text input and types into it using browser input events. */
export async function typeIntoBox(cdp: Cdp, box: Box, text: string): Promise<void> {
  await clickBox(cdp, box);
  await key(cdp, { key: 'a', code: 'KeyA', vk: 65, modifiers: 2, commands: ['selectAll'] });
  await cdp.send('Input.insertText', { text });
}

async function key(cdp: Cdp, k: { key: string; code: string; vk: number; modifiers?: number; commands?: string[] }): Promise<void> {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers: k.modifiers ?? 0 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, ...(k.commands && { commands: k.commands }) });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Clicks into the box, clears it and types the text the way a paste would (real input events, so the page's
 * own state updates). */
async function typeInto(cdp: Cdp, text: string, target: Box, signal: AbortSignal): Promise<void> {
  const box = await waitFor(
    () => evaluate(cdp, selectPromptText, target),
    10_000,
    signal,
    () => new AppError('unknown', 'Ô prompt Flow vẫn đang bị hộp ảnh hoặc lớp phủ che; chưa thể nhập prompt'),
  );
  await clickBox(cdp, box);
  await key(cdp, { key: 'a', code: 'KeyA', vk: 65, modifiers: 2, commands: ['selectAll'] });
  await cdp.send('Input.insertText', { text });
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const normalizePageText = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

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
  await typeInto(tab.cdp, prompt, state.prompt, hooks.signal);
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
  tab.watch.arm(pageMediaBefore.map((item) => item.key));
  try {
    hooks.report('Bấm tạo');
    hooks.progress(0.3, 'Đã gửi yêu cầu tạo');
    // Send a trusted input event after scrolling the control into the visible window viewport.
    await clickBox(tab.cdp, button);
    tab.reveal();
    return await waitForResult(tab, req.media, req.prompt, hooks, new Set(pageMediaBefore.map((item) => item.key)));
  } finally {
    tab.watch.disarm();
  }
}

function asError(problem: FlowProblem): AppError {
  // Flow's reCAPTCHA check failed without a challenge to solve: a later attempt may pass.
  return new AppError(problem.code === 'captcha' ? 'server' : problem.code, problem.message);
}

async function waitForResult(tab: FlowTab, media: MediaKind, prompt: string, hooks: FlowRunHooks, oldPageMedia: Set<string>): Promise<FlowMedia[]> {
  const started = Date.now();
  let deadline = started + RESULT_TIMEOUT[media];
  let allDoneAt = 0;
  let captchaShown = false;
  let approvedCreditConfirmation = false;
  let creditConfirmationPending = false;
  let previewNeedsDownload = false;
  let previewOpened = false;
  let previewDownloadClicked = false;
  let previewCandidateUrl: string | undefined;
  const previewDownloadBaseline = new Set<string>();
  let lastPageReadAt = 0;
  let pageSnapshot: PageState | null = null;
  let lastQuotaCheckAt = 0;
  let lastCandidateScanAt = 0;
  let lastPreviewActionAt = 0;
  let pageCandidates: PageMediaCandidate[] = [];
  let generationQuietSince = 0;
  let generationLoadingSeen = false;
  const pageMediaSeen = new Set(oldPageMedia);
  const pageCandidateFirstSeen = new Map<string, number>();
  const wanted = () => tab.watch.media().filter((m) => m.kind === media);
  const mediaKeys = (item: FlowMedia) => [item.key, item.url?.split('?')[0]].filter((key): key is string => !!key);
  const selectedNetworkMedia = (): FlowMedia[] => {
    const items = wanted();
    if (media !== 'video') return items;
    const ops = tab.watch.operations();
    const linked = items.filter(item => item.owner && ops.some(op => op.name === item.owner && op.state === 'done'));
    if (linked.length) return linked;
    if (previewDownloadClicked) return items.filter(item => mediaKeys(item).every(key => !previewDownloadBaseline.has(key)));
    if (items.length === 1 && !items[0].owner && ops.some(op => op.state === 'done') &&
        ops.every(op => op.state !== 'pending')) return items;
    return [];
  };
  const normalizedPrompt = normalizePageText(prompt).slice(0, media === 'video' ? 100 : undefined);

  for (;;) {
    await sleep(1_000, hooks.signal);
    const now = Date.now();
    // A credit dialog appears immediately after Generate. Once the early window has passed,
    // avoid traversing the full page on every video progress poll.
    if (!approvedCreditConfirmation && (now - started < 10_000 || creditConfirmationPending)) {
      const confirmation = await evaluate(tab.cdp, findCreditConfirmation).catch(() => null);
      if (confirmation) {
        creditConfirmationPending = true;
        await clickBox(tab.cdp, confirmation);
        await sleep(350, hooks.signal);
        const stillOpen = await evaluate(tab.cdp, findCreditConfirmation).catch(() => confirmation);
        if (!stillOpen) {
          approvedCreditConfirmation = true;
          creditConfirmationPending = false;
          hooks.report(`Đã xác nhận Flow tạo ${media === 'video' ? 'video' : 'ảnh'} và tính credits`);
        }
      } else if (creditConfirmationPending) {
        approvedCreditConfirmation = true;
        creditConfirmationPending = false;
        hooks.report(`Đã xác nhận Flow tạo ${media === 'video' ? 'video' : 'ảnh'} và tính credits`);
      }
    }
    if (!lastPageReadAt || now - lastPageReadAt >= 2_000) {
      lastPageReadAt = now;
      pageSnapshot = await evaluate(tab.cdp, readPage).catch(() => null);
    }
    const page = pageSnapshot;
    if (page?.signedOut) throw notSignedIn();
    if (media === 'video' && page?.generationInProgress) generationLoadingSeen = true;

    if (!lastQuotaCheckAt || now - lastQuotaCheckAt >= 3_000) {
      lastQuotaCheckAt = now;
      const quotaNotice = await evaluate(tab.cdp, readFlowQuotaNotice).catch(() => null);
      const quotaProblem = quotaNotice ? classifyFlowMessage(quotaNotice) : null;
      if (quotaProblem) throw asError(quotaProblem);
    }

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
    if (media === 'video' && ops.some(op => op.state === 'pending')) generationLoadingSeen = true;
    if (hooks.downloadStarted?.() && now < deadline) continue;
    if (!lastCandidateScanAt || now - lastCandidateScanAt >= 2_500) {
      lastCandidateScanAt = now;
      pageCandidates = await evaluate(tab.cdp, readPageMediaCandidates, media).catch(() => [] as PageMediaCandidate[]);
    }
    if (media === 'video' && pageCandidates.some((candidate) =>
      !oldPageMedia.has(candidate.key) && candidate.context &&
      normalizePageText(candidate.context).includes(normalizedPrompt) &&
      /\b\d{1,3}\s*%|\b(?:generating|rendering|processing|loading)\b/i.test(candidate.context))) {
      generationLoadingSeen = true;
    }
    const generationBusy = media === 'video' && (page?.generationInProgress || ops.some((operation) => operation.state === 'pending'));
    if (media === 'video') {
      if (generationBusy) generationQuietSince = 0;
      else if (generationLoadingSeen && !generationQuietSince) generationQuietSince = now;
    }
    const generationSettled = media !== 'video' || (!generationBusy &&
      (!generationLoadingSeen || (generationQuietSince > 0 && now - generationQuietSince >= 3_000)));
    const completedTrackedGeneration = media === 'video' && ops.some(op => op.state === 'done') &&
      ops.every((operation) => operation.state !== 'pending');
    const newVideos = pageCandidates.filter(c => !oldPageMedia.has(c.key) && ['video', 'source', 'a'].includes(c.tag ?? ''));
    const pageResults: FlowMedia[] = [];
    for (const candidate of pageCandidates) {
      if (pageMediaSeen.has(candidate.key)) continue;
      const promptMatches = !!candidate.context && normalizePageText(candidate.context).includes(normalizedPrompt);
      const uniqueVideo = newVideos.length === 1 && newVideos[0] === candidate;
      if (!promptMatches && !(uniqueVideo && (completedTrackedGeneration || generationLoadingSeen || previewOpened))) continue;
      const downloadAction = media === 'video' && candidate.tag !== 'a'
        ? await evaluate(tab.cdp, findPageVideoAction, prompt, candidate.url).catch(() => null)
        : null;
      const explicitDownloadReady = downloadAction?.action === 'download';
      const firstSeen = pageCandidateFirstSeen.get(candidate.key) ?? now;
      pageCandidateFirstSeen.set(candidate.key, firstSeen);
      if (media === 'video' && !explicitDownloadReady && ((!generationSettled && !completedTrackedGeneration) || now - firstSeen < 2_500)) continue;
      if (media === 'video' && candidate.tag === 'img') {
        previewNeedsDownload = true;
        previewCandidateUrl = candidate.url;
        continue;
      }
      const fetched = await evaluate(tab.cdp, materializePageMedia, candidate, media).catch(() => null);
      if (fetched?.kind === media && (fetched.data || fetched.url)) {
        pageMediaSeen.add(candidate.key);
        pageResults.push(fetched);
      } else if (explicitDownloadReady) {
        previewNeedsDownload = true;
        previewCandidateUrl = candidate.url;
      }
    }
    const downloadCanRetry = previewDownloadClicked && hooks.downloadStarted && !hooks.downloadStarted();
    if (!pageResults.length && previewNeedsDownload && (!previewDownloadClicked || downloadCanRetry) && (!lastPreviewActionAt || now - lastPreviewActionAt >= 4_000)) {
      lastPreviewActionAt = now;
      const action = await evaluate(tab.cdp, findPageVideoAction, prompt, previewCandidateUrl).catch(() => null);
      if (action && (action.action === 'download' || !previewOpened)) {
        if (action.action === 'download') {
          for (const item of wanted()) for (const key of mediaKeys(item)) previewDownloadBaseline.add(key);
        }
        await clickBox(tab.cdp, action.box);
        if (action.action === 'open') previewOpened = true;
        else previewDownloadClicked = true;
      }
    }
    const networkResults = selectedNetworkMedia();
    if (media === 'video' && networkResults.length) return networkResults;
    const found = [...networkResults, ...pageResults];
    if (pageResults.length > 0) {
      await tab.watch.settle();
      const unique = [...new Map([...selectedNetworkMedia(), ...pageResults].map((item) => [item.key, item])).values()];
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
        const ready = selectedNetworkMedia();
        if (ready.length > 0 && generationSettled) {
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
      return selectedNetworkMedia();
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
