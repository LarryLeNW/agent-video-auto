/*
 * Functions that run inside the Flow page (sent as source text through Runtime.evaluate): they may use browser
 * globals only, never anything imported or defined outside the function. Main code has no DOM types, so the few
 * browser globals used are declared here, loosely, for this file only.
 */

interface PageNode {
  getBoundingClientRect(): { left: number; top: number; width: number; height: number; bottom: number };
  getAttribute(name: string): string | null;
  closest(selector: string): PageNode | null;
  textContent: string | null;
  innerText?: string;
  value?: string;
  disabled?: boolean;
  src?: string;
}
declare const document: { querySelectorAll(selector: string): Iterable<PageNode> };
declare const location: { href: string; hostname: string; pathname: string };
declare const innerHeight: number;
declare function getComputedStyle(el: PageNode): { visibility: string; display: string };

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageState {
  href: string;
  signedOut: boolean;
  /** The prompt box: the largest visible text field. */
  prompt: (Box & { text: string }) | null;
  /** A reCAPTCHA challenge is on screen (normally its frame is hidden off-screen). */
  captcha: boolean;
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
  ].filter((el) => visible(el) && !el.closest('[aria-hidden="true"]'));
  fields.sort((a, b) => area(b) - area(a));
  const field = fields[0];
  const captcha = [...document.querySelectorAll('iframe')].some(
    (f) => /recaptcha\/(api2|enterprise)\/bframe/.test(f.src ?? '') && visible(f) && f.getBoundingClientRect().top >= 0,
  );
  const signedOut = location.hostname === 'accounts.google.com' || location.pathname.startsWith('/about');
  let prompt: PageState['prompt'] = null;
  if (field) {
    const r = field.getBoundingClientRect();
    prompt = { x: r.left, y: r.top, w: r.width, h: r.height, text: field.value ?? field.innerText ?? '' };
  }
  return { href: location.href, signedOut, prompt, captcha };
}

/**
 * Best visible, enabled control whose label (aria-label, title, text, Material icon names included) matches
 * `want` and not `avoid`; with `near`, the one closest to that point.
 */
export function findButton(want: string, avoid: string, near: { x: number; y: number } | null): Box | null {
  const wantRe = new RegExp(want, 'i');
  const avoidRe = avoid ? new RegExp(avoid, 'i') : null;
  const candidates = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="tab"], a[href]')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
      return !disabled && r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden' && r.bottom > 0 && r.top < innerHeight;
    })
    .map((el) => {
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const r = el.getBoundingClientRect();
      return { label, x: r.left, y: r.top, w: r.width, h: r.height };
    })
    .filter((c) => wantRe.test(c.label) && !avoidRe?.test(c.label));
  if (near) {
    const dist = (c: Box) => Math.hypot(c.x + c.w / 2 - near.x, c.y + c.h / 2 - near.y);
    candidates.sort((a, b) => dist(a) - dist(b));
  }
  const best = candidates[0];
  return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : null;
}
