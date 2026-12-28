import type { Session } from 'electron';
import { AppError } from '../errors';
import { findGeminiNewChatTarget, findGeminiSendButton, readGeminiImageDataUrl, readGeminiPage, readGeminiQuotaNotice, readGeminiTextOnlyFailure, selectGeminiPromptText, type GeminiImageRef } from '../gemini/page-scripts';
import { mediaExt } from '../flow/media-scan';
import type { Cdp } from '../flow/network-watch';
import { clickBox } from '../flow/driver';
import type { GenerateRequest, RemoteAsset } from '../providers/types';
import type { GeminiAccountHandle, GeminiRunner } from '../providers/gemini';
import type { AttachedGeminiTab, GeminiWindows } from './gemini-window';
import { GEMINI_URL } from '../gemini/session';

const IMAGE_TIMEOUT_MS = 10 * 60_000;

/** Runs image requests serially per Google profile and downloads Gemini's generated image response. */
export class GeminiAutomation implements GeminiRunner {
  private readonly queues = new Map<number, Promise<void>>();

  constructor(private readonly windows: GeminiWindows) {}

  generate(
    account: GeminiAccountHandle,
    req: GenerateRequest,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]> {
    return this.exclusive(account.id, ctx, async () => {
      ctx.progress(0.1, 'Đang mở Gemini');
      const tab = await this.windows.tab(account);
      ctx.report('Mở cuộc trò chuyện Gemini mới');
      await this.startNewConversation(tab, ctx.signal);
      await this.waitForComposer(tab, ctx.signal);
      ctx.progress(0.2, 'Gemini đã sẵn sàng');
      const files = [...new Set([...(req.referenceImages ?? []), ...(req.startFrameImage ? [req.startFrameImage] : [])])];
      if (files.length) {
        ctx.report(`Tải ${files.length} ảnh tham chiếu lên Gemini`);
        await attachImages(tab.cdp, files);
        await delay(1_500, ctx.signal);
        ctx.progress(0.24, 'Đã tải ảnh tham chiếu lên Gemini');
      }

      const before = await evaluate(tab.cdp, readGeminiPage);
      // Exclude all page images, not just currently visible ones: Gemini lazy-loads its intro/examples as the
      // composer is focused, and those must never be mistaken for this job's output.
      const existing = new Set(before.imageSources);
      const description = req.prompt.trim();
      const imageRequest = /^\s*(?:create|generate|make|draw)\s+(?:an?\s+)?(?:image|picture|illustration|photo)\b/i.test(description)
        ? description
        : `Create an image: ${description}`;
      const shape = req.aspectRatio === '16:9' ? 'wide landscape' : req.aspectRatio === '9:16' ? 'tall portrait' : 'square';
      const prompt = `${imageRequest}\n\nUse a ${req.aspectRatio} ${shape} aspect ratio.`;
      ctx.report('Nhập prompt vào Gemini');
      const selected = await evaluate(tab.cdp, selectGeminiPromptText);
      if (!selected) throw new AppError('unknown', 'Không tìm thấy ô nhập prompt trên Gemini; mở cửa sổ Gemini để kiểm tra');
      await tab.cdp.send('Input.insertText', { text: prompt });
      await delay(300, ctx.signal);
      const typed = await evaluate(tab.cdp, readGeminiPage);
      if (!typed.prompt || !typed.prompt.text.replace(/\s+/g, ' ').includes(prompt.replace(/\s+/g, ' '))) {
        throw new AppError('unknown', `Prompt chưa được nhập đúng vào Gemini (${typed.prompt?.descriptor ?? 'không thấy ô nhập'})`);
      }
      ctx.progress(0.3, 'Đã nhập prompt vào Gemini');
      const near = { x: typed.prompt.x + typed.prompt.w, y: typed.prompt.y + typed.prompt.h / 2 };
      const send = await waitFor(
        () => evaluate(tab.cdp, findGeminiSendButton, near),
        10_000,
        ctx.signal,
        () => new AppError('unknown', 'Không tìm thấy nút gửi prompt trên Gemini'),
      );
      ctx.report('Gửi yêu cầu tạo ảnh trên Gemini');
      await clickBox(tab.cdp, send);
      ctx.progress(0.3, 'Gemini đã nhận yêu cầu');
      tab.reveal();
      return this.waitForImages(tab, existing, prompt, ctx);
    });
  }

  private async startNewConversation(tab: AttachedGeminiTab, signal: AbortSignal): Promise<void> {
    // Always begin from Gemini's normal app surface, then invoke its own new-chat action. The root surface
    // is also the fallback when the current account rollout has no accessible new-chat button.
    await tab.load(GEMINI_URL);
    await delay(700, signal);
    let page = await evaluate(tab.cdp, readGeminiPage).catch(() => null);
    if (page?.signedOut) throw new AppError('auth', 'Tài khoản Google chưa đăng nhập Gemini (tab Tài khoản → Đăng nhập Gemini)');
    const newChat = await evaluate(tab.cdp, findGeminiNewChatTarget).catch(() => null);
    if (newChat) {
      await clickBox(tab.cdp, newChat);
      await delay(700, signal);
    }

  }

  private async waitForComposer(tab: AttachedGeminiTab, signal: AbortSignal): Promise<void> {
    if (!tab.url().startsWith('https://gemini.google.com/')) await tab.load(GEMINI_URL);
    const deadline = Date.now() + 90_000;
    for (;;) {
      signal.throwIfAborted();
      const state = await evaluate(tab.cdp, readGeminiPage).catch(() => null);
      if (state?.signedOut) throw new AppError('auth', 'Tài khoản Google chưa đăng nhập Gemini (tab Tài khoản → Đăng nhập Gemini)');
      if (state?.prompt) return;
      if (Date.now() > deadline) {
        tab.reveal();
        throw new AppError('timeout', 'Gemini chưa mở ô nhập prompt; đăng nhập hoặc kiểm tra cửa sổ Gemini');
      }
      await delay(500, signal);
    }
  }

  private async waitForImages(
    tab: AttachedGeminiTab,
    existing: Set<string>,
    prompt: string,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]> {
    const deadline = Date.now() + IMAGE_TIMEOUT_MS;
    const generationStartedAt = Date.now();
    let lastReport = 0;
    let lastProgress = 0.3;
    let lastProgressAt = generationStartedAt;
    for (;;) {
      await delay(1_000, ctx.signal);
      const state = await evaluate(tab.cdp, readGeminiPage).catch(() => null);
      if (state?.signedOut) throw new AppError('auth', 'Phiên Google/Gemini đã hết hạn; đăng nhập lại trong cửa sổ Gemini');
      const quota = await evaluate(tab.cdp, readGeminiQuotaNotice, prompt).catch(() => null);
      if (quota) throw new AppError('quota', quota);
      const textOnlyFailure = await evaluate(tab.cdp, readGeminiTextOnlyFailure).catch(() => null);
      if (textOnlyFailure) throw new AppError('bad_request', `Gemini trả lời bằng văn bản thay vì ảnh: ${textOnlyFailure}`);

      const images = (state?.images ?? []).filter((image) => !existing.has(image.src));
      if (images.length) {
        ctx.report(`Đã thấy ${images.length} ảnh, đang tải về từ Gemini`);
        ctx.progress(1, `Đã tạo ${images.length} ảnh, đang tải về từ Gemini`);
        return Promise.all(images.map(async (image) => {
          return downloadImage(tab.session, tab.cdp, image, ctx.signal);
        }));
      }
      const estimate = Math.min(0.99, 0.3 + 0.69 * (1 - Math.exp(-(Date.now() - generationStartedAt) / 75_000)));
      if (estimate - lastProgress >= 0.015 && Date.now() - lastProgressAt >= 3_000) {
        lastProgress = estimate;
        lastProgressAt = Date.now();
        ctx.progress(estimate, 'Gemini đang tạo ảnh (ước tính)');
      }
      if (Date.now() - lastReport > 15_000) {
        lastReport = Date.now();
        ctx.report('Gemini đang tạo ảnh');
      }
      if (Date.now() > deadline) {
        tab.reveal();
        throw new AppError('timeout', 'Quá thời gian chờ Gemini tạo ảnh; xem cửa sổ Gemini để kiểm tra');
      }
    }
  }

  private async exclusive<T>(id: number, ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void }, run: () => Promise<T>): Promise<T> {
    const before = this.queues.get(id);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = (before ?? Promise.resolve()).then(() => mine);
    this.queues.set(id, tail);
    try {
      if (before) {
        ctx.report('Chờ job khác của tài khoản Gemini xong');
        await before;
      }
      ctx.signal.throwIfAborted();
      return await run();
    } finally {
      release();
      if (this.queues.get(id) === tail) this.queues.delete(id);
    }
  }
}

async function evaluate<T>(cdp: Cdp, fn: (...args: never[]) => T, ...args: unknown[]): Promise<Awaited<T>> {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const result = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
  );
  if (result.exceptionDetails) {
    throw new AppError('unknown', `Lỗi script trên trang Gemini: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  }
  return result.result.value as Awaited<T>;
}

async function attachImages(cdp: Cdp, files: string[]): Promise<void> {
  await cdp.send('DOM.enable');
  const root = await cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 1 });
  const found = await cdp.send<{ nodeIds: number[] }>('DOM.querySelectorAll', { nodeId: root.root.nodeId, selector: 'input[type="file"]' });
  if (!found.nodeIds.length) throw new AppError('bad_request', 'Không tìm thấy nút tải ảnh tham chiếu lên Gemini');
  let nodeId = found.nodeIds[0];
  for (const candidate of found.nodeIds) {
    const described = await cdp.send<{ node: { attributes?: string[] } }>('DOM.describeNode', { nodeId: candidate, depth: 0 });
    const attrs = described.node.attributes ?? [];
    const accept = attrs[attrs.indexOf('accept') + 1] ?? '';
    if (!accept || /image/i.test(accept)) {
      nodeId = candidate;
      break;
    }
  }
  await cdp.send('DOM.setFileInputFiles', { nodeId, files });
}

async function downloadImage(session: Session, cdp: Cdp, image: GeminiImageRef, signal: AbortSignal): Promise<RemoteAsset> {
  if (/^https:\/\//i.test(image.src)) {
    try {
      const response = await session.fetch(image.src, { signal });
      if (response.ok) {
        const mime = response.headers.get('content-type')?.split(';')[0] ?? 'image/png';
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length) return { data: bytes, ext: mediaExt(bytes, 'image', mime) };
      }
    } catch {
      // Some Gemini images are browser-only resources; try reading them from the page context.
    }
  }
  const dataUrl = await evaluate(cdp, readGeminiImageDataUrl, image.src);
  const match = dataUrl?.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (!match) throw new AppError('server', `Không tải được ảnh Gemini (${image.width}×${image.height})`);
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length) throw new AppError('server', 'Ảnh Gemini tải về bị rỗng');
  return { data: bytes, ext: mediaExt(new Uint8Array(bytes), 'image', match[1]) };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function waitFor<T>(check: () => Promise<T | null>, ms: number, signal: AbortSignal, timeout: () => Error): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw timeout();
    await delay(300, signal);
  }
}
