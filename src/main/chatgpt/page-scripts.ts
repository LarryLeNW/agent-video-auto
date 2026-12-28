interface ChatGPTNode {
  querySelectorAll(selector: string): Iterable<ChatGPTNode>;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  getAttribute(name: string): string | null;
  closest(selector: string): ChatGPTNode | null;
  textContent: string | null;
  innerText?: string;
  value?: string;
  disabled?: boolean;
  src?: string;
  currentSrc?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  complete?: boolean;
  tagName?: string;
  accept?: string;
  focus(): void;
  scrollIntoView(options?: { block?: string; inline?: string }): void;
  setSelectionRange?(start: number, end: number): void;
}

declare const document: {
  body?: ChatGPTNode;
  querySelectorAll(selector: string): Iterable<ChatGPTNode>;
  createRange(): { selectNodeContents(node: ChatGPTNode): void };
  getSelection(): { removeAllRanges(): void; addRange(range: unknown): void } | null;
};
declare const location: { href: string; hostname: string; pathname: string };
declare const innerHeight: number;
declare function getComputedStyle(el: ChatGPTNode): { visibility: string; display: string };

export interface ChatGPTImageRef {
  src: string;
  width: number;
  height: number;
  alt: string;
}

export interface ChatGPTPageState {
  href: string;
  signedOut: boolean;
  prompt: { x: number; y: number; w: number; h: number; text: string; descriptor: string } | null;
  images: ChatGPTImageRef[];
}

export function readChatGPTPage(): ChatGPTPageState {
  const isVisible = (el: ChatGPTNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const fields = [...document.querySelectorAll('#prompt-textarea, [data-testid="prompt-textarea"], textarea, [contenteditable="true"], [role="textbox"]')]
    .filter((el) => isVisible(el) && !el.closest('[aria-hidden="true"]'));
  fields.sort((a, b) => {
    const selectorRank = (el: ChatGPTNode) => el.getAttribute('data-testid') === 'prompt-textarea' || el.getAttribute('id') === 'prompt-textarea' ? 1 : 0;
    return selectorRank(b) - selectorRank(a) || b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height;
  });
  const field = fields[0];
  let prompt: ChatGPTPageState['prompt'] = null;
  if (field) {
    const r = field.getBoundingClientRect();
    prompt = {
      x: r.left,
      y: r.top,
      w: r.width,
      h: r.height,
      text: field.value ?? field.innerText ?? field.textContent ?? '',
      descriptor: [field.tagName, field.getAttribute('role'), field.getAttribute('data-testid'), field.getAttribute('placeholder'), field.getAttribute('aria-label')].filter(Boolean).join('|'),
    };
  }
  const turns = [...document.querySelectorAll('[data-message-author-role="assistant"]')];
  const lastTurn = turns[turns.length - 1];
  const imageNodes = lastTurn ? [...lastTurn.querySelectorAll('img')] : [...document.querySelectorAll('img')];
  const images = imageNodes
    .filter((img) => isVisible(img) && (img.naturalWidth ?? 0) >= 256 && (img.naturalHeight ?? 0) >= 256)
    .map((img) => ({ src: img.currentSrc ?? img.src ?? '', width: img.naturalWidth ?? 0, height: img.naturalHeight ?? 0, alt: img.getAttribute('alt') ?? '' }))
    .filter((img) => img.src.length > 0);
  return {
    href: location.href,
    signedOut: location.hostname === 'auth.openai.com' || /\/auth\/(login|signup)/i.test(location.pathname),
    prompt,
    images,
  };
}

export function selectChatGPTPromptText(): boolean {
  const isVisible = (el: ChatGPTNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const fields = [...document.querySelectorAll('#prompt-textarea, [data-testid="prompt-textarea"], textarea, [contenteditable="true"], [role="textbox"]')]
    .filter((el) => isVisible(el) && !el.closest('[aria-hidden="true"]'));
  fields.sort((a, b) => {
    const rank = (el: ChatGPTNode) => el.getAttribute('data-testid') === 'prompt-textarea' || el.getAttribute('id') === 'prompt-textarea' ? 1 : 0;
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

/** Finds ChatGPT's enabled send button near the composer. */
export function findChatGPTSendButton(near: { x: number; y: number }): { x: number; y: number; w: number; h: number } | null {
  const isVisible = (el: ChatGPTNode) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const buttons = [...document.querySelectorAll('button, [role="button"]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid'), el.textContent].filter(Boolean).join(' ');
      return el.disabled !== true && el.getAttribute('aria-disabled') !== 'true' && isVisible(el) &&
        /send|submit prompt|gửi/i.test(label) && !/stop|cancel|voice|dictat/i.test(label);
    })
    .map((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-testid')].filter(Boolean).join(' ');
      return { x: r.left, y: r.top, w: r.width, h: r.height, label, distance: Math.hypot(r.left + r.width / 2 - near.x, r.top + r.height / 2 - near.y) };
    });
  buttons.sort((a, b) => Number(/send-button/i.test(b.label)) - Number(/send-button/i.test(a.label)) || a.distance - b.distance);
  const best = buttons[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Returns a completed image's bytes from the browser context, including blob URLs. */
export async function readChatGPTImageDataUrl(src: string): Promise<string | null> {
  try {
    if (src.startsWith('data:image/')) return src;
    const response = await fetch(src, { credentials: 'include' });
    if (!response.ok) return null;
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return `data:${blob.type};base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

/** A short quota excerpt shown by ChatGPT after an image request fails. */
export function readChatGPTQuotaNotice(prompt: string): string | null {
  const text = (document.body?.innerText ?? '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const normalized = text.replace(/\s+/g, ' ');
  const promptStart = prompt.replace(/\s+/g, ' ').slice(0, 120);
  const promptIndex = normalized.lastIndexOf(promptStart);
  const relevant = promptIndex >= 0 ? normalized.slice(promptIndex + promptStart.length) : normalized.slice(-700);
  const pattern = /(?:you(?:'|’)re out of images?|you(?:'|’)ve reached|you have reached|usage limit|image generation limit|too many image generations|out of image generations|hạn mức[^.!?\n]*(?:hết|đã đạt))/i;
  const match = pattern.exec(relevant);
  if (!match) return null;
  return relevant.slice(Math.max(0, match.index - 100), Math.min(relevant.length, match.index + 320)).trim();
}
