import type { MediaKind } from '../../shared/types';

/*
 * Functions that run inside the Flow page (sent as source text through Runtime.evaluate): they may use browser
 * globals only, never anything imported or defined outside the function. Main code has no DOM types, so the few
 * browser globals used are declared here, loosely, for this file only.
 */

interface PageNode {
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  getAttribute(name: string): string | null;
  contains?(node: PageNode): boolean;
  closest(selector: string): PageNode | null;
  querySelectorAll?(selector: string): Iterable<PageNode>;
  textContent: string | null;
  innerText?: string;
  value?: string;
  disabled?: boolean;
  src?: string;
  currentSrc?: string;
  parentElement?: PageNode | null;
  shadowRoot?: PageRoot | null;
  tagName?: string;
  multiple?: boolean;
  accept?: string;
  href?: string;
  setSelectionRange?(start: number, end: number): void;
  focus(): void;
  click(): void;
  scrollIntoView(options?: { block?: string; inline?: string }): void;
}
interface PageRoot {
  querySelectorAll(selector: string): Iterable<PageNode>;
  innerText?: string;
  textContent?: string | null;
}
declare const document: {
  body?: PageNode;
  querySelectorAll(selector: string): Iterable<PageNode>;
  createRange(): { selectNodeContents(node: PageNode): void };
  getSelection(): { removeAllRanges(): void; addRange(range: unknown): void } | null;
  elementFromPoint(x: number, y: number): PageNode | null;
};
declare const location: { href: string; hostname: string; pathname: string };
declare const innerHeight: number;
declare const innerWidth: number;
declare function getComputedStyle(el: PageNode): { visibility: string; display: string };

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LabeledBox extends Box {
  label: string;
  popup: boolean;
}

export interface FileInputInfo {
  index: number;
  accept: string;
  multiple: boolean;
  context: string;
}

export interface PageState {
  href: string;
  signedOut: boolean;
  /** The prompt box: the largest visible text field. */
  prompt: (Box & { text: string; descriptor: string }) | null;
  /** A reCAPTCHA challenge is on screen (normally its frame is hidden off-screen). */
  captcha: boolean;
  /** Flow still reports a generation or visible progress percentage in the result area. */
  generationInProgress?: boolean;
}

export interface PageMediaCandidate {
  key: string;
  url: string;
  mime?: string;
  context?: string;
  tag?: string;
}

/** Lists media sources newly rendered by Flow. Video results may only exist in the page as blob URLs. */
export function readPageMediaCandidates(kind: MediaKind): PageMediaCandidate[] {
  const roots: PageRoot[] = [document as unknown as PageRoot];
  const results = new Map<string, PageMediaCandidate>();
  for (let index = 0; index < roots.length && index < 64; index++) {
    const root = roots[index];
    for (const el of root.querySelectorAll(kind === 'video' ? 'video, source, img, a[href]' : 'img, a[href]')) {
      const tag = (el.tagName ?? '').toLowerCase();
      let raw = tag === 'a' ? (el.href ?? el.getAttribute('href') ?? '') : (el.currentSrc ?? el.src ?? el.getAttribute('src') ?? '');
      if (!raw) continue;
      if (tag === 'a' && !/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(raw)) continue;
      try {
        if (!/^(?:blob:|data:)/i.test(raw)) raw = new URL(raw, location.href).href;
      } catch {
        continue;
      }
      if (!/^(?:https:|blob:|data:)/i.test(raw)) continue;
      if (el.closest('[aria-hidden="true"]')) continue;
      const mime = el.getAttribute('type') ?? (tag === 'video' ? 'video/mp4' : undefined);
      const context: string[] = [];
      let ancestor: PageNode | null = el;
      for (let depth = 0; ancestor && depth < 12; depth++, ancestor = ancestor.parentElement ?? null) {
        const text = [ancestor.innerText ?? ancestor.textContent ?? '', ancestor.getAttribute('aria-label'), ancestor.getAttribute('title'), ancestor.getAttribute('alt')]
          .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
        if (text.length > 2500) {
          if (kind === 'video') context.push(text.slice(0, 1200));
          break;
        }
        if (text && !context.includes(text)) context.push(text.slice(0, 1200));
      }
      results.set(raw, { key: raw, url: raw, ...(mime && { mime }), ...(context.length > 0 && { context: context.join(' ') }), tag });
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) roots.push(host.shadowRoot);
    }
  }
  return [...results.values()];
}

/** Finds a matching Flow result card's Download control, or its preview if Flow has not exposed the control yet. */
export function findPageVideoAction(prompt: string, candidateUrl?: string): { box: Box; action: 'download' | 'open' } | null {
  const normalize = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const needle = normalize(prompt).slice(0, 100);
  let preview: Box | null = null;
  if (!needle && !candidateUrl) return null;
  const roots: PageRoot[] = [document as unknown as PageRoot];
  for (let index = 0; index < roots.length && index < 64; index++) {
    const root = roots[index];
    const media = [...root.querySelectorAll('video, source, img')];
    for (const el of media) {
      const raw = el.currentSrc ?? el.src ?? el.getAttribute('src') ?? '';
      let matchesCandidate = Boolean(candidateUrl && raw === candidateUrl);
      if (!matchesCandidate && candidateUrl && raw) {
        try {
          matchesCandidate = new URL(raw, location.href).href === candidateUrl;
        } catch {
          matchesCandidate = false;
        }
      }
      if (candidateUrl && !matchesCandidate) continue;
      let ancestor: PageNode | null = el;
      for (let depth = 0; ancestor && depth < 12; depth++, ancestor = ancestor.parentElement ?? null) {
        const text = normalize(ancestor.innerText ?? ancestor.textContent ?? '');
        if ((!needle || !text.includes(needle)) && !matchesCandidate) continue;
        if ([...(ancestor.querySelectorAll?.('video, img') ?? [])].length > 1) break;
        const controls = ancestor.querySelectorAll?.('button, [role="button"], a[href]') ?? [];
        for (const control of controls) {
          const label = [control.getAttribute('aria-label'), control.getAttribute('title'), control.textContent]
            .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
          if (!/\b(?:download|save|export|tải xuống|lưu)\b/i.test(label)) continue;
          const rect = control.getBoundingClientRect();
          if (rect.width > 4 && rect.height > 4 && !control.disabled && control.getAttribute('aria-disabled') !== 'true') {
            return { box: { x: rect.left, y: rect.top, w: rect.width, h: rect.height }, action: 'download' };
          }
        }
        if ((el.tagName ?? '').toLowerCase() === 'img') {
          const rect = el.getBoundingClientRect();
          if (rect.width > 32 && rect.height > 32) {
            preview ??= { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
          }
        }
      }
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) roots.push(host.shadowRoot);
    }
  }
  return preview ? { box: preview, action: 'open' } : null;
}

/** Copies a page-owned blob into a serializable result so Electron can save it without a browser blob URL. */
export async function materializePageMedia(candidate: PageMediaCandidate, kind: MediaKind): Promise<{
  kind: MediaKind;
  key: string;
  url?: string;
  data?: string;
  mime?: string;
} | null> {
  if (!candidate.url.startsWith('blob:')) {
    return { kind, key: candidate.key, url: candidate.url, ...(candidate.mime && { mime: candidate.mime }) };
  }
  try {
    const response = await fetch(candidate.url);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) return null;
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return {
      kind,
      key: candidate.key,
      data: btoa(binary),
      mime: response.headers.get('content-type') ?? candidate.mime ?? (kind === 'video' ? 'video/mp4' : 'image/png'),
    };
  } catch {
    return null;
  }
}

export function readPage(): PageState {
  const visible = (el: PageNode) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.top < innerHeight;
  };
  const area = (el: PageNode) => el.getBoundingClientRect().width * el.getBoundingClientRect().height;
  const fields = [
    ...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]'),
  ].filter((el) => {
    const label = [el.getAttribute('type'), el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title')]
      .filter(Boolean).join(' ');
    return visible(el) && !el.closest('[aria-hidden="true"]') && !/search|asset|filter/i.test(label);
  });
  fields.sort((a, b) => area(b) - area(a));
  const field = fields[0];
  const captcha = [...document.querySelectorAll('iframe')].some(
    (f) => /recaptcha\/(api2|enterprise)\/bframe/.test(f.src ?? '') && visible(f) && f.getBoundingClientRect().top >= 0,
  );
  const signedOut = location.hostname === 'accounts.google.com' || location.pathname.startsWith('/about');
  const generationInProgress = /\b(?:generating|rendering|processing|queued|loading)\b/i.test(document.body?.innerText ?? '');
  let prompt: PageState['prompt'] = null;
  if (field) {
    const r = field.getBoundingClientRect();
    const descriptor = [field.tagName, field.getAttribute('role'), field.getAttribute('placeholder'), field.getAttribute('aria-label'), field.getAttribute('contenteditable')]
      .filter(Boolean).join('|');
    prompt = { x: r.left, y: r.top, w: r.width, h: r.height, text: field.value ?? field.innerText ?? '', descriptor };
  }
  return { href: location.href, signedOut, prompt, captcha, generationInProgress };
}

/** Reads the quota notice Flow renders in the page so the queue can show its actual user-facing explanation. */
export function readFlowQuotaNotice(): string | null {
  const text = (document.body?.innerText ?? '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const quota = /(?:hạn mức sử dụng[^.!?\n]*(?:hết|không còn)|đã hết[^.!?\n]*hạn mức|quota[^.!?\n]*(?:exhausted|exceeded|reached)|usage limit[^.!?\n]*(?:exceeded|reached))/i.exec(text);
  if (!quota) return null;

  const failureIndex = text.toLowerCase().lastIndexOf('không thành công', quota.index);
  const start = failureIndex >= 0 && quota.index - failureIndex < 180 ? failureIndex : quota.index;
  const tail = text.slice(quota.index);
  const noCharge = /(?:bạn chưa bị tính phí[^.!?\n]*(?:[.!?]|$)|(?:you have not been charged|you haven't been charged|not charged)[^.!?\n]*(?:[.!?]|$))/i.exec(tail);
  const end = noCharge ? quota.index + noCharge.index + noCharge[0].length : Math.min(text.length, quota.index + 260);
  const leading = failureIndex >= start ? text.slice(start, quota.index).trim() : '';
  const quotaText = text.slice(quota.index, end).trim();
  return [leading, quotaText].filter(Boolean).join('\n') || null;
}

/** Finds Flow's explicit confirmation dialog for a generation that will spend credits. */
export function findCreditConfirmation(): Box | null {
  const roots: PageRoot[] = [document as unknown as PageRoot];
  const controls: PageNode[] = [];
  const shadowText: string[] = [];
  for (let index = 0; index < roots.length && index < 64; index++) {
    const root = roots[index];
    if (index > 0) shadowText.push(root.innerText ?? root.textContent ?? '');
    controls.push(...root.querySelectorAll('button, [role="button"], [aria-label], [title]'));
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) roots.push(host.shadowRoot);
    }
  }
  const pageText = [document.body?.innerText ?? document.body?.textContent ?? '', ...shadowText].join(' ').replace(/\s+/g, ' ').trim();
  const confirmationText = (text: string) =>
    /\b(?:generate|create)\s+\d+\s+(?:videos?|images?)\b/i.test(text) &&
    /\b\d+\s+credits?\b/i.test(text) &&
    /\b(?:cost|costs|costing|charge|charges|spend|use|using)\b/i.test(text);
  if (!confirmationText(pageText)) return null;

  let best: { box: Box; score: number } | null = null;
  for (const el of controls) {
    const target = el.closest('button, [role="button"]') ?? el;
    const rect = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    if (rect.width <= 4 || rect.height <= 4 || style.visibility === 'hidden' || style.display === 'none' ||
        rect.bottom <= 0 || rect.top >= innerHeight || target.disabled === true || target.getAttribute('aria-disabled') === 'true' ||
        target.closest('[aria-hidden="true"]')) continue;

    const dialog = target.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
    if (dialog && !confirmationText(dialog.innerText ?? dialog.textContent ?? '')) continue;
    const label = [target.getAttribute('aria-label'), target.getAttribute('title'), target.textContent,
      el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (/\b(?:cancel|close|back|later|not now|hủy|đóng|quay lại)\b/i.test(label)) continue;

    const score = /\bapprove\b/i.test(label) ? 5
      : /\b(?:generate|create)\b/i.test(label) ? 4
        : /\b(?:confirm|continue|proceed|yes|xác nhận|tiếp tục)\b/i.test(label) ? 3
          : /\b(?:check|done|task_alt|check_circle|verified|tick)\b/i.test(label) ? 2
            : dialog ? 1 : 0;
    if (score === 0) continue;
    const candidate = { box: { x: rect.left, y: rect.top, w: rect.width, h: rect.height }, score: score + (dialog ? 10 : 0) };
    if (!best || candidate.score >= best.score) best = candidate;
  }
  return best?.box ?? null;
}
/** Focuses the largest visible prompt directly, so typing does not depend on its screen coordinates. */
export function focusPrompt(): boolean {
  const fields = [...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' &&
        r.bottom > 0 && r.top < innerHeight && !el.closest('[aria-hidden="true"]');
    });
  fields.sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height);
  const field = fields[0];
  if (!field) return false;
  field.scrollIntoView({ block: 'center', inline: 'center' });
  field.focus();
  return true;
}

/** Selects the complete prompt contents before CDP inserts replacement text. */
export function selectPromptText(target?: Box): Box | null {
  const fields = [...document.querySelectorAll('textarea, input, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const label = [el.getAttribute('type'), el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title')]
        .filter(Boolean).join(' ');
      return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none' &&
        r.bottom > 0 && r.top < innerHeight && !el.closest('[aria-hidden="true"]') && !/search|asset|filter/i.test(label);
    });
  fields.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    if (target) {
      const distance = (r: typeof ra) => Math.hypot(r.left + r.width / 2 - target.x - target.w / 2, r.top + r.height / 2 - target.y - target.h / 2);
      return distance(ra) - distance(rb);
    }
    return rb.width * rb.height - ra.width * ra.height;
  });
  const field = fields[0];
  if (!field) return null;
  field.scrollIntoView({ block: 'center', inline: 'center' });
  const rect = field.getBoundingClientRect();
  const x = rect.left + Math.min(rect.width - 1, Math.max(1, rect.width * 0.5));
  const y = rect.top + Math.min(rect.height - 1, Math.max(1, rect.height * 0.5));
  const hit = document.elementFromPoint(x, y);
  if (!hit || (hit !== field && !field.contains?.(hit))) return null;
  field.focus();
  if (field.setSelectionRange) {
    field.setSelectionRange(0, (field.value ?? '').length);
  } else {
    const range = document.createRange();
    range.selectNodeContents(field);
    const selection = document.getSelection();
    if (!selection) return null;
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
}

/**
 * Best visible, enabled control whose label (aria-label, title, text, Material icon names included) matches
 * `want` and not `avoid`; with `near`, the one closest to that point.
 * Each label source is tested individually as well as combined so identical aria-label + textContent
 * (e.g. "Dự án Dự án") still matches anchored regexes like ^dự án$.
 */
export function findButton(want: string, avoid: string, near: { x: number; y: number } | null): Box | null {
  const wantRe = new RegExp(want, 'i');
  const avoidRe = avoid ? new RegExp(avoid, 'i') : null;
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], a[href]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
      return !disabled && r.width > 4 && r.height > 4 &&
        getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none' &&
        !el.closest('[aria-hidden="true"]') && r.bottom > 0 && r.top < innerHeight;
    })
    .map((el) => {
      const parts = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter((s): s is string => Boolean(s))
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const combined = parts.join(' ');
      const r = el.getBoundingClientRect();
      return { parts, combined, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => {
      const all = [...c.parts, c.combined];
      return all.some((s) => wantRe.test(s)) && !avoidRe?.test(c.combined);
    });
  if (near) {
    const dist = (c: Box) => Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y);
    candidates.sort((a, b) => dist(a) - dist(b));
  }
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Finds the search input in Flow's asset picker, avoiding the prompt editor. */
export function findAssetSearchBox(near: { x: number; y: number } | null): Box | null {
  const candidates = [...document.querySelectorAll('input:not([type="file"]), [role="searchbox"]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title')]
        .filter(Boolean).join(' ');
      return r.width > 50 && r.height > 14 && getComputedStyle(el).visibility !== 'hidden' &&
        getComputedStyle(el).display !== 'none' && !el.closest('[aria-hidden="true"]') &&
        /search|asset|tìm|kiếm/i.test(label) && !/prompt/i.test(label) && r.bottom > 0 && r.top < innerHeight;
    })
    .map((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title')]
        .filter(Boolean).join(' ');
      return { x: r.left, y: r.top, w: r.width, h: r.height, priority: /asset/i.test(label) ? 0 : 1 };
    });
  candidates.sort((a, b) => a.priority - b.priority || (near
    ? Math.hypot(a.x + a.w / 2 - near.x, a.y + a.h / 2 - near.y) - Math.hypot(b.x + b.w / 2 - near.x, b.y + b.h / 2 - near.y)
    : 0));
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Finds an asset card after the picker has filtered its contents by this name. */
export function findAssetByLabel(label: string): Box | null {
  const normalize = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const needle = normalize(label);
  if (!needle) return null;
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="option"], [role="checkbox"], img, [aria-label], [title]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || getComputedStyle(el).visibility === 'hidden' ||
          getComputedStyle(el).display === 'none' || el.closest('[aria-hidden="true"]') || r.bottom <= 0 || r.top >= innerHeight) return false;
      const text = [el.textContent, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('alt')]
        .filter(Boolean).join(' ');
      return normalize(text).includes(needle);
    })
    .map((el) => {
      const target = el.closest('button, [role="button"], [role="option"], [role="checkbox"]') ?? el;
      const r = target.getBoundingClientRect();
      const text = [target.textContent, target.getAttribute('aria-label'), target.getAttribute('title'), target.getAttribute('alt')]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      return { x: r.left, y: r.top, w: r.width, h: r.height, score: text.length };
    })
    .filter((c) => c.w > 12 && c.h > 12 && c.score < 220);
  candidates.sort((a, b) => a.score - b.score);
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Scrolls a matching control into view, then returns its fresh bounds for a trusted CDP click. */
export function scrollButtonIntoView(want: string, avoid: string, near: { x: number; y: number } | null): Box | null {
  const wantRe = new RegExp(want, 'i');
  const avoidRe = avoid ? new RegExp(avoid, 'i') : null;
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], a[href]')]
    .filter((el) => el.disabled !== true && el.getAttribute('aria-disabled') !== 'true' &&
      el.getBoundingClientRect().width > 4 && el.getBoundingClientRect().height > 4 &&
      getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none')
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      return { el, label, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => c.label && wantRe.test(c.label) && !avoidRe?.test(c.label));
  if (near) {
    const distance = (c: Box) => Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y);
    candidates.sort((a, b) => distance(a) - distance(b));
  }
  const best = candidates[0];
  if (!best) return null;
  best.el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = best.el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** Clicks a labeled control through the DOM, including controls that Flow renders outside the viewport. */
export function clickButtonByLabel(want: string, avoid: string, near: { x: number; y: number } | null): string | null {
  const wantRe = new RegExp(want, 'i');
  const avoidRe = avoid ? new RegExp(avoid, 'i') : null;
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], a[href]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return el.disabled !== true && el.getAttribute('aria-disabled') !== 'true' && r.width > 4 && r.height > 4 &&
        getComputedStyle(el).visibility !== 'hidden' && r.bottom > 0 && r.top < innerHeight;
    })
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      return { el, label, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => c.label && wantRe.test(c.label) && !avoidRe?.test(c.label));
  if (near) {
    const distance = (c: Box) => Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y);
    candidates.sort((a, b) => distance(a) - distance(b));
  }
  const best = candidates[0];
  if (!best) return null;
  best.el.click();
  return best.label;
}

/** Diagnostic snapshot of the current Flow page (URL, prompt presence, visible buttons/links) for timeout errors. */
export function readPageSummary(): { href: string; prompt: string | null; controls: string[] } {
  const visible = (el: PageNode) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const fields = [
    ...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]'),
  ].filter((el) => visible(el) && !el.closest('[aria-hidden="true"]'));
  fields.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return rb.width * rb.height - ra.width * ra.height;
  });
  const field = fields[0];
  const prompt = field
    ? [field.tagName, field.getAttribute('role'), field.getAttribute('placeholder'), field.getAttribute('aria-label'), field.getAttribute('contenteditable')]
        .filter(Boolean).join('|')
    : null;
  const controls = [...document.querySelectorAll('button, [role="button"], [role="tab"], [role="menuitem"], a[href]')]
    .filter((el) => visible(el) && !el.closest('[aria-hidden="true"]'))
    .map((el) => {
      const label = [...new Set([el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter((s): s is string => Boolean(s))
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean))].join(' ').slice(0, 80);
      const href = el.href ? ` href=${el.href.replace(/^https:\/\/[^/]+/, '')}` : '';
      const role = el.getAttribute('role') ?? el.tagName ?? 'el';
      return `${role}: ${label}${href}`;
    })
    .filter((s) => s.length > 0)
    .slice(0, 40);
  return { href: location.href, prompt, controls };
}

/** Finds a link pointing to the Flow projects list or an individual project card. */
export function findProjectLink(near: { x: number; y: number } | null): (Box & { href: string }) | null {
  const candidates = [...document.querySelectorAll('a[href]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].filter(Boolean).join(' ');
      const href = el.href ?? '';
      const isProject = /(?:open project:|mở dự án:)/i.test(label) || /\/projects?\/[^/?#]+/i.test(href);
      return isProject && r.width > 4 && r.height > 4 &&
        getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none' &&
        !el.closest('[aria-hidden="true"]') && r.bottom > 0 && r.top < innerHeight && !!href;
    })
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { href: el.href!, x: r.left, y: r.top, w: r.width, h: r.height };
    });
  if (near) {
    const distance = (c: Box) => Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y);
    candidates.sort((a, b) => distance(a) - distance(b));
  }
  const best = candidates[0];
  return best ?? null;
}

/** Finds a visible menu/combobox trigger by its accessible label, preferring controls that advertise a popup. */
export function findMenuTrigger(want: string, avoid: string, near: { x: number; y: number } | null): LabeledBox | null {
  const wantRe = new RegExp(want, 'i');
  const avoidRe = avoid ? new RegExp(avoid, 'i') : null;
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="combobox"], [aria-haspopup], select')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4 &&
        getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none' &&
        !el.closest('[aria-hidden="true"]') &&
        !el.closest('[aria-label*="Media filter" i], [aria-label*="Bộ lọc phương tiện" i]') &&
        r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight &&
        el.disabled !== true && el.getAttribute('aria-disabled') !== 'true';
    })
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      const role = el.getAttribute('role') ?? '';
      const popup = !!el.getAttribute('aria-haspopup') || role === 'combobox';
      return { label, x: r.left, y: r.top, w: r.width, h: r.height, popup };
    })
    .filter((c) => c.label && wantRe.test(c.label) && !avoidRe?.test(c.label));
  if (near) {
    const dist = (c: LabeledBox) => Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y);
    candidates.sort((a, b) => Number(b.popup) - Number(a.popup) || dist(a) - dist(b));
  } else candidates.sort((a, b) => Number(b.popup) - Number(a.popup));
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h, label: best.label, popup: best.popup } : null;
}

/** Small diagnostic snapshot of controls near the prompt, excluding prompt text and large cards. */
export function readNearbyControls(near: { x: number; y: number }): string[] {
  const controls = [...document.querySelectorAll('button, [role], [aria-label], [title], [tabindex="0"], select')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden' &&
        r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
    })
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      const role = el.getAttribute('role') ?? el.tagName ?? 'control';
      const state = [el.getAttribute('aria-haspopup') && 'popup', el.getAttribute('aria-expanded') && `expanded=${el.getAttribute('aria-expanded')}`]
        .filter(Boolean).join(',');
      return { label, role, state, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => c.label.length <= 100 && Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y) < 1800)
    .sort((a, b) => Math.hypot(a.x + a.w / 2 - near.x, a.y + a.h / 2 - near.y) - Math.hypot(b.x + b.w / 2 - near.x, b.y + b.h / 2 - near.y));
  return controls.slice(0, 40).map((c) => `${c.role}${c.state ? `(${c.state})` : ''}: ${c.label}`);
}

/** Finds an option only when it belongs to an open menu/listbox or exposes an option-like ARIA role. */
export function findMenuOption(want: string): Box | null {
  const wantRe = new RegExp(want, 'i');
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="tab"]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const role = el.getAttribute('role') ?? '';
      const inMenu = !!el.closest('[role="menu"], [role="listbox"], [role="dialog"], [data-radix-menu-content], [data-state="open"]');
      return (inMenu || /^(menuitem|option|radio|tab)$/.test(role)) && r.width > 4 && r.height > 4 &&
        getComputedStyle(el).visibility !== 'hidden' && r.bottom > 0 && r.top < innerHeight &&
        el.disabled !== true && el.getAttribute('aria-disabled') !== 'true';
    })
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      return { label, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => wantRe.test(c.label));
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Flow sometimes renders popup choices as ordinary buttons without menu ARIA roles. */
export function findVisibleChoice(want: string, near: { x: number; y: number }, exclude: Box): Box | null {
  const wantRe = new RegExp(want, 'i');
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="tab"], [tabindex="0"]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const same = Math.abs(r.left - exclude.x) < 2 && Math.abs(r.top - exclude.y) < 2 && Math.abs(r.width - exclude.w) < 2 && Math.abs(r.height - exclude.h) < 2;
      return !same && r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden' &&
        r.bottom > 0 && r.top < innerHeight && el.disabled !== true && el.getAttribute('aria-disabled') !== 'true';
    })
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      return { label, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => wantRe.test(c.label));
  candidates.sort((a, b) => Math.hypot(a.x + a.w / 2 - near.x, a.y + a.h / 2 - near.y) - Math.hypot(b.x + b.w / 2 - near.x, b.y + b.h / 2 - near.y));
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Last-resort hit target for Flow popovers whose clickable text is a plain div/span. */
export function findTextChoice(want: string, near: { x: number; y: number }, exclude: Box): Box | null {
  const wantRe = new RegExp(want, 'i');
  const candidates = [...document.querySelectorAll('*')]
    .map((el) => {
      const label = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      const same = Math.abs(r.left - exclude.x) < 2 && Math.abs(r.top - exclude.y) < 2 && Math.abs(r.width - exclude.w) < 2 && Math.abs(r.height - exclude.h) < 2;
      return { label, x: r.left, y: r.top, w: r.width, h: r.height, same, area: r.width * r.height, visible: getComputedStyle(el).visibility !== 'hidden' };
    })
    .filter((c) => c.visible && c.label.length > 0 && c.label.length <= 120 && wantRe.test(c.label) && !c.same && c.w > 4 && c.h > 4 && c.y + c.h > 0 && c.y < innerHeight &&
      Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y) < 700);
  candidates.sort((a, b) => a.area - b.area || Math.hypot(a.x + a.w / 2 - near.x, a.y + a.h / 2 - near.y) - Math.hypot(b.x + b.w / 2 - near.x, b.y + b.h / 2 - near.y));
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}

/** Metadata for the page's upload inputs, used to map file paths to the right CDP node. */
export function readFileInputs(): FileInputInfo[] {
  return [...document.querySelectorAll('input[type="file"]')].map((el, index) => {
    let parent = el.parentElement;
    const bits: string[] = [];
    for (let depth = 0; parent && depth < 4; depth++, parent = parent.parentElement) {
      const text = (parent.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (text) bits.push(text.slice(0, 160));
    }
    return { index, accept: el.accept ?? '', multiple: el.multiple === true, context: bits.join(' ') };
  });
}
