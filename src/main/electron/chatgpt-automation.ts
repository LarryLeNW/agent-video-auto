import type { Session } from 'electron';
import { AppError } from '../errors';
import { findChatGPTSendButton, readChatGPTImageDataUrl, readChatGPTPage, readChatGPTQuotaNotice, selectChatGPTPromptText, type ChatGPTImageRef } from '../chatgpt/page-scripts';
import { mediaExt } from '../flow/media-scan';
import type { Cdp } from '../flow/network-watch';
import { clickBox } from '../flow/driver';
import type { ChatGPTAccountHandle, ChatGPTRunner } from '../providers/chatgpt';
import type { GenerateRequest, RemoteAsset } from '../providers/types';
import type { AttachedChatGPTTab, ChatGPTWindows } from './chatgpt-window';

const IMAGE_TIMEOUT_MS = 10 * 60_000;

/** Runs image requests serially per ChatGPT profile, downloads the generated image, and returns queue assets. */
export class ChatGPTAutomation implements ChatGPTRunner {
  private readonly queues = new Map<number, Promise<void>>();

  constructor(private readonly windows: ChatGPTWindows) {}

  generate(
    account: ChatGPTAccountHandle,
    req: GenerateRequest,
    ctx: { signal: AbortSignal; report(message: string): void; progress(value: number, message?: string): void },
  ): Promise<RemoteAsset[]> {
    return this.exclusive(account.id, ctx, async () => {
      ctx.progress(0.1, 'Đang mở ChatGPT');
      const tab = await this.windows.tab(account);
      await this.waitForComposer(tab, ctx.signal);
      ctx.progress(0.2, 'ChatGPT đã sẵn sàng');
      if (req.referenceImages?.length || req.startFrameImage) {
        const files = [...new Set([...(req.referenceImages ?? []), ...(req.startFrameImage ? [req.startFrameImage] : [])])];
        ctx.report(`Tải ${files.length} ảnh tham chiếu lên ChatGPT`);
        await attachImages(tab.cdp, files);
        await delay(1_000, ctx.signal);
        ctx.progress(0.24, 'Đã tải ảnh tham chiếu lên ChatGPT');
      }

      const before = await evaluate(tab.cdp, readChatGPTPage);
      const existing = new Set(before.images.map((image) => image.src));
      const ratio = req.aspectRatio === '16:9' ? 'wide landscape' : req.aspectRatio === '9:16' ? 'tall portrait' : 'square';
      const description = req.prompt.trim();
      const imageRequest = /^\s*(?:create|generate|make)\s+(?:an?\s+)?(?:image|picture|illustration|photo)\b/i.test(description)
        ? description
        : `Create an image: ${description}`;
      const prompt = `${imageRequest}\n\nUse a ${req.aspectRatio} ${ratio} aspect ratio.`;
      ctx.report('Nhập prompt vào ChatGPT');
      const selected = await evaluate(tab.cdp, selectChatGPTPromptText);
      if (!selected) throw new AppError('unknown', 'Không tìm thấy ô nhập prompt trên ChatGPT; mở cửa sổ ChatGPT để kiểm tra giao diện');
      await tab.cdp.send('Input.insertText', { text: prompt });
      await delay(300, ctx.signal);
      const typed = await evaluate(tab.cdp, readChatGPTPage);
      if (!typed.prompt || !typed.prompt.text.replace(/\s+/g, ' ').includes(prompt.replace(/\s+/g, ' '))) {
        throw new AppError('unknown', `Prompt chưa được nhập đúng vào ChatGPT (${typed.prompt?.descriptor ?? 'không thấy ô nhập'})`);
      }
      ctx.progress(0.3, 'Đã nhập prompt vào ChatGPT');
      const near = { x: typed.prompt.x + typed.prompt.w, y: typed.prompt.y + typed.prompt.h / 2 };
      const send = await waitFor(
        () => evaluate(tab.cdp, findChatGPTSendButton, near),
        10_000,
        ctx.signal,
        () => new AppError('unknown', 'Không tìm thấy nút gửi prompt trên ChatGPT'),
      );
      ctx.report('Gửi yêu cầu tạo ảnh trên ChatGPT');
      await clickBox(tab.cdp, send);
      ctx.progress(0.3, 'ChatGPT đã nhận yêu cầu');
      tab.reveal();
      return this.waitForImages(tab, existing, prompt, ctx);
    });
  }

  private async waitForComposer(tab: AttachedChatGPTTab, signal: AbortSignal): Promise<void> {
    if (!tab.url().startsWith('https://chatgpt.com/')) await tab.load('https://chatgpt.com/');
    const deadline = Date.now() + 90_000;
    for (;;) {
      signal.throwIfAborted();
      const state = await evaluate(tab.cdp, readChatGPTPage).catch(() => null);
      if (state?.signedOut) throw new AppError('auth', 'Tài khoản ChatGPT chưa đăng nhập (tab Tài khoản → Đăng nhập ChatGPT)');
      if (state?.prompt) return;
      if (Date.now() > deadline) {
        tab.reveal();
        throw new AppError('timeout', 'ChatGPT chưa mở ô nhập prompt; đăng nhập hoặc kiểm tra cửa sổ ChatGPT');
      }
      await delay(500, signal);
    }
  }

  private async waitForImages(
    tab: AttachedChatGPTTab,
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
      const state = await evaluate(tab.cdp, readChatGPTPage).catch(() => null);
      if (state?.signedOut) throw new AppError('auth', 'Phiên ChatGPT đã hết hạn; đăng nhập lại trong cửa sổ ChatGPT');

      const quota = await evaluate(tab.cdp, readChatGPTQuotaNotice, prompt).catch(() => null);
      if (quota) {
        const outOfImages = /you(?:'|’)re out of images?/i.test(quota);
        throw new AppError('quota', outOfImages ? 'Tài khoản hết lượt tạo ảnh ở ChatGPT' : quota);
      }

      const images = (state?.images ?? []).filter((image) => !existing.has(image.src));
      if (images.length) {
        ctx.report(`Đã thấy ${images.length} ảnh, đang tải về`);
        ctx.progress(1, `Đã tạo ${images.length} ảnh, đang tải về`);
        return Promise.all(images.map(async (image) => {
          return downloadImage(tab.session, tab.cdp, image, ctx.signal);
        }));
      }
      const estimate = Math.min(0.99, 0.3 + 0.69 * (1 - Math.exp(-(Date.now() - generationStartedAt) / 75_000)));
      if (estimate - lastProgress >= 0.015 && Date.now() - lastProgressAt >= 3_000) {
        lastProgress = estimate;
        lastProgressAt = Date.now();
        ctx.progress(estimate, 'ChatGPT đang tạo ảnh (ước tính)');
      }
      if (Date.now() - lastReport > 15_000) {
        lastReport = Date.now();
        ctx.report('ChatGPT đang tạo ảnh');
      }
      if (Date.now() > deadline) {
        tab.reveal();
        throw new AppError('timeout', 'Quá thời gian chờ ChatGPT tạo ảnh; xem cửa sổ ChatGPT để kiểm tra');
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
        ctx.report('Chờ job khác của tài khoản ChatGPT xong');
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
    throw new AppError('unknown', `Lỗi script trên trang ChatGPT: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  }
  return result.result.value as Awaited<T>;
}

async function attachImages(cdp: Cdp, files: string[]): Promise<void> {
  await cdp.send('DOM.enable');
  const root = await cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 1 });
  const found = await cdp.send<{ nodeIds: number[] }>('DOM.querySelectorAll', { nodeId: root.root.nodeId, selector: 'input[type="file"]' });
  if (!found.nodeIds.length) throw new AppError('bad_request', 'Không tìm thấy nút tải ảnh tham chiếu lên ChatGPT');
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

async function downloadImage(session: Session, cdp: Cdp, image: ChatGPTImageRef, signal: AbortSignal): Promise<RemoteAsset> {
  if (/^https:\/\//i.test(image.src)) {
    try {
      const response = await session.fetch(image.src, { signal });
      if (response.ok) {
        const mime = response.headers.get('content-type')?.split(';')[0] ?? 'image/png';
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length) return { data: bytes, ext: mediaExt(bytes, 'image', mime) };
      }
    } catch {
      // A generated image may be held behind browser-only CORS or a blob URL; use the page as a fallback.
    }
  }
  const dataUrl = await evaluate(cdp, readChatGPTImageDataUrl, image.src);
  const match = dataUrl?.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (!match) throw new AppError('server', `Không tải được ảnh ChatGPT (${image.width}×${image.height})`);
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length) throw new AppError('server', 'Ảnh ChatGPT tải về bị rỗng');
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
