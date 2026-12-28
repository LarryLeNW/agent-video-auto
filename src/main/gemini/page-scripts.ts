interface GeminiNode {
  querySelectorAll(selector: string): Iterable<GeminiNode>;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  getAttribute(name: string): string | null;
  closest(selector: string): GeminiNode | null;
  textContent: string | null;
  innerText?: string;
  value?: string;
  disabled?: boolean;
  src?: string;
  currentSrc?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  tagName?: string;
  focus(): void;
  scrollIntoView(options?: { block?: string; inline?: string }): void;
  setSelectionRange?(start: number, end: number): void;
}

declare const document: {
  body?: GeminiNode;
  querySelectorAll(selector: string): Iterable<GeminiNode>;
  createRange(): { selectNodeContents(node: GeminiNode): void };
  getSelection(): { removeAllRanges(): void; addRange(range: unknown): void } | null;
};
declare const location: { href: string; hostname: string; pathname: string };
declare const innerHeight: number;
declare function getComputedStyle(el: GeminiNode): { visibility: string; display: string };

export interface GeminiImageRef {
  src: string;
  width: number;
  height: number;
  alt: string;
}

export interface GeminiNewChatTarget {
  kind: 'new-chat';
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}

/** Finds Gemini's new-conversation action by its accessible label. */
export function findGeminiNewChatTarget(): GeminiNewChatTarget | null {
  const isVisible = (el: GeminiNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const controls = [...document.querySelectorAll('a, button, [role="link"], [role="button"]')]
    .filter((el) => isVisible(el) && !el.closest('[aria-hidden="true"]'))
    .map((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-test-id'), el.innerText, el.textContent]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      return {
        kind: /new chat|new conversation|start (?:a )?new|cuộc trò chuyện mới|cuộc hội thoại mới|đoạn chat mới|chat mới/i.test(label) ? 'new-chat' as const : null,
        x: r.left,
        y: r.top,
        w: r.width,
        h: r.height,
        label,
      };
    })
    .filter((target): target is GeminiNewChatTarget => target.kind !== null);
  controls.sort((a, b) => a.y - b.y || a.x - b.x);
  return controls[0] ?? null;
}

export interface GeminiPageState {
  href: string;
  signedOut: boolean;
  prompt: { x: number; y: number; w: number; h: number; text: string; descriptor: string } | null;
  images: GeminiImageRef[];
  /** All current image URLs, including hidden/offscreen lazy-loaded samples, for stale-image exclusion. */
  imageSources: string[];
}

export function readGeminiPage(): GeminiPageState {
  const isVisible = (el: GeminiNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const fields = [...document.querySelectorAll('rich-textarea [contenteditable="true"], [contenteditable="true"], textarea, [role="textbox"], rich-textarea')]
    .filter((el) => isVisible(el) && !el.closest('[aria-hidden="true"]'));
  fields.sort((a, b) => {
    const rank = (el: GeminiNode) => {
      const tag = el.tagName?.toLowerCase();
      if (el.getAttribute('contenteditable') === 'true' || tag === 'textarea') return 3;
      if (el.getAttribute('role') === 'textbox') return 2;
      if (tag === 'rich-textarea' || el.getAttribute('data-placeholder')) return 1;
      return 0;
    };
    return rank(b) - rank(a) || b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height;
  });
  const field = fields[0];
  let prompt: GeminiPageState['prompt'] = null;
  if (field) {
    const r = field.getBoundingClientRect();
    prompt = {
      x: r.left,
      y: r.top,
      w: r.width,
      h: r.height,
      text: field.value ?? field.innerText ?? field.textContent ?? '',
      descriptor: [field.tagName, field.getAttribute('role'), field.getAttribute('data-placeholder'), field.getAttribute('aria-label')].filter(Boolean).join('|'),
    };
  }
  const images = [...document.querySelectorAll('img')]
    .filter((img) => isVisible(img) && (img.naturalWidth ?? 0) >= 256 && (img.naturalHeight ?? 0) >= 256)
    .map((img) => ({ src: img.currentSrc ?? img.src ?? '', width: img.naturalWidth ?? 0, height: img.naturalHeight ?? 0, alt: img.getAttribute('alt') ?? '' }))
    .filter((img) => img.src.length > 0);
  const imageSources = [...new Set([
    ...[...document.querySelectorAll('img')].flatMap((img) => [
      img.currentSrc ?? '',
      img.src ?? '',
      img.getAttribute('src') ?? '',
      img.getAttribute('data-src') ?? '',
      img.getAttribute('data-original') ?? '',
      ...(img.getAttribute('srcset') ?? '').split(',').map((entry) => entry.trim().split(/\s+/)[0] ?? ''),
      ...(img.getAttribute('data-srcset') ?? '').split(',').map((entry) => entry.trim().split(/\s+/)[0] ?? ''),
    ]),
    ...[...document.querySelectorAll('source')].flatMap((source) => [
      ...(source.getAttribute('srcset') ?? '').split(',').map((entry) => entry.trim().split(/\s+/)[0] ?? ''),
    ]),
  ].filter((src) => src.length > 0))];
  return {
    href: location.href,
    signedOut: /(^|\.)accounts\.google\.com$/.test(location.hostname) || /\/signin/i.test(location.pathname),
    prompt,
    images,
    imageSources,
  };
}

export function selectGeminiPromptText(): boolean {
  const isVisible = (el: GeminiNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const fields = [...document.querySelectorAll('rich-textarea [contenteditable="true"], [contenteditable="true"], textarea, [role="textbox"], rich-textarea')]
    .filter((el) => isVisible(el) && !el.closest('[aria-hidden="true"]'));
  fields.sort((a, b) => {
    const rank = (el: GeminiNode) => {
      const tag = el.tagName?.toLowerCase();
      if (el.getAttribute('contenteditable') === 'true' || tag === 'textarea') return 3;
      if (el.getAttribute('role') === 'textbox') return 2;
      if (tag === 'rich-textarea' || el.getAttribute('data-placeholder')) return 1;
      return 0;
    };
    return rank(b) - rank(a) || b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height;
  });
  const field = fields[0];
  if (!field) return false;
  field.scrollIntoView({ block: 'center', inline: 'center' });
  field.focus();
  if (field.setSelectionRange) {
    field.setSelectionRange(0, (field.value ?? '').length);
    return true;
  }
  const range = document.createRange();
  range.selectNodeContents(field);
  const selection = document.getSelection();
  if (!selection) return false;
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

export function findGeminiSendButton(near: { x: number; y: number }): { x: number; y: number; w: number; h: number } | null {
  const isVisible = (el: GeminiNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const buttons = [...document.querySelectorAll('button, [role="button"]')]
    .filter((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-test-id'), el.textContent].filter(Boolean).join(' ');
      return el.disabled !== true && el.getAttribute('aria-disabled') !== 'true' && isVisible(el) &&
        /send|submit|arrow_upward|gửi/i.test(label) && !/stop|cancel|mic|voice|dictat/i.test(label);
    })
    .map((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-test-id')].filter(Boolean).join(' ');
      return { x: r.left, y: r.top, w: r.width, h: r.height, label, distance: Math.hypot(r.left + r.width / 2 - near.x, r.top + r.height / 2 - near.y) };
    });
  buttons.sort((a, b) => Number(/send/i.test(b.label)) - Number(/send/i.test(a.label)) || a.distance - b.distance);
  const best = buttons[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

export async function readGeminiImageDataUrl(src: string): Promise<string | null> {
  try {
    if (src.startsWith('data:image/')) return src;
    const response = await fetch(src, { credentials: 'include' });
    if (!response.ok) return null;
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return `data:${blob.type};base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

export function readGeminiQuotaNotice(prompt: string): string | null {
  const text = (document.body?.innerText ?? '').replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
  const promptStart = prompt.replace(/\s+/g, ' ').slice(0, 120);
  const promptIndex = text.lastIndexOf(promptStart);
  const relevant = promptIndex >= 0 ? text.slice(promptIndex + promptStart.length) : text.slice(-700);
  const match = /(?:you(?:'|’)ve reached|you have reached|usage limit|image generation limit|too many requests|hạn mức[^.!?]*(?:hết|đã đạt)|quota)/i.exec(relevant);
  return match ? relevant.slice(Math.max(0, match.index - 100), Math.min(relevant.length, match.index + 320)).trim() : null;
}

/** Detects Gemini's text-only refusal so the queue can fail with the actual page message instead of timing out. */
export function readGeminiTextOnlyFailure(): string | null {
  const text = (document.body?.innerText ?? '').replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
  const match = /(?:i (?:cannot|can't|can not) generate images? directly[^.!?]*(?:unavailable|not available)|image generation (?:tool|feature|is) (?:is )?(?:unavailable|not available)[^.!?]*|i (?:cannot|can't|can not) create images? (?:in this environment|right now|at the moment))/i.exec(text);
  if (!match) return null;
  return text.slice(Math.max(0, match.index - 80), Math.min(text.length, match.index + 420)).trim();
}
