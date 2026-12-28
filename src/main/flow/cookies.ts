import { GOOGLE_SIGNIN_COOKIES } from './session';

/**
 * Loads a Google sign-in a user already did in a normal browser into an account's Flow session, by importing the
 * cookies they exported (a "cookie.json" from an export extension). Nothing here is a password: these are session
 * cookies for the user's own account, moved from their browser into this app's per-account session so the app
 * does not have to log in again. Only Google-owned cookies are kept; everything else in the file is dropped.
 */

export type SameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict';

export interface FlowCookie {
  name: string;
  value: string;
  /** As exported, e.g. ".google.com" or "flow.google.com". */
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: SameSite;
  /** The cookie is pinned to exactly `domain` (no leading dot), not its subdomains. */
  hostOnly: boolean;
  /** Seconds since the epoch; absent for a session cookie. */
  expirationDate?: number;
}

/** Electron's `Cookies.set` shape (kept DOM/Electron-free so this module is testable under plain Node). */
export interface CookieSetDetails {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: SameSite;
  expirationDate?: number;
}

/** Google-owned cookie domains. Cookies for anything else are ignored, so a stray file can't plant cookies elsewhere. */
export function isGoogleCookieDomain(domain: string): boolean {
  const host = domain.replace(/^\./, '').toLowerCase();
  return /(^|\.)(google\.com|labs\.google|youtube\.com|gstatic\.com|googleusercontent\.com|googleapis\.com)$/.test(host);
}

function toSameSite(value: unknown): SameSite {
  switch (String(value).toLowerCase()) {
    case 'no_restriction':
    case 'none':
      return 'no_restriction';
    case 'lax':
      return 'lax';
    case 'strict':
      return 'strict';
    default:
      return 'unspecified';
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

/**
 * Reads an exported cookie file: either a bare array of cookies, or `{ cookies: [...] }` (and tolerates the common
 * `{ url, cookies }` wrapper). Keeps only well-formed Google cookies. Throws only when the text is not that shape.
 */
export function parseCookieExport(raw: string): FlowCookie[] {
  return parseCookieExportForDomains(raw, isGoogleCookieDomain, 'Google');
}

/** Reads the common browser-export formats while allowing the caller to restrict which site cookies are imported. */
export function parseCookieExportForDomains(
  raw: string,
  isAllowedDomain: (domain: string) => boolean,
  serviceLabel: string,
): FlowCookie[] {
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('File cookie không phải JSON hợp lệ');
  }
  const list = Array.isArray(data)
    ? data
    : typeof data === 'object' && data !== null && Array.isArray((data as { cookies?: unknown }).cookies)
      ? (data as { cookies: unknown[] }).cookies
      : null;
  if (!list) throw new Error('File cookie không đúng dạng (cần một mảng cookie hoặc {"cookies": [...]})');

  const cookies: FlowCookie[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const name = str(e.name);
    const domain = str(e.domain);
    if (!name || typeof e.value !== 'string' || !domain || !isAllowedDomain(domain)) continue;
    const expiration = typeof e.expirationDate === 'number' && Number.isFinite(e.expirationDate) ? e.expirationDate : undefined;
    cookies.push({
      name,
      value: e.value,
      domain,
      path: str(e.path) ?? '/',
      secure: e.secure === true,
      httpOnly: e.httpOnly === true,
      sameSite: toSameSite(e.sameSite),
      hostOnly: e.hostOnly === true || !domain.startsWith('.'),
      ...(e.session !== true && expiration !== undefined && { expirationDate: expiration }),
    });
  }
  if (cookies.length === 0) throw new Error(`Không thấy cookie ${serviceLabel} nào trong file`);
  return cookies;
}

/** A parsed cookie as arguments for Electron's `Cookies.set`. */
export function cookieSetDetails(cookie: FlowCookie): CookieSetDetails {
  const host = cookie.domain.replace(/^\./, '');
  // Chromium rejects a SameSite=None cookie that is not Secure: make it Secure (these are already HTTPS cookies).
  const secure = cookie.secure || cookie.sameSite === 'no_restriction';
  return {
    url: `https://${host}${cookie.path.startsWith('/') ? cookie.path : `/${cookie.path}`}`,
    name: cookie.name,
    value: cookie.value,
    ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
    path: cookie.path,
    secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    ...(cookie.expirationDate !== undefined && { expirationDate: cookie.expirationDate }),
  };
}

/** True once the import brought in the cookies that mark a signed-in Google account. */
export function hasSignInCookies(cookies: FlowCookie[]): boolean {
  return cookies.some((c) => GOOGLE_SIGNIN_COOKIES.has(c.name) && isGoogleCookieDomain(c.domain));
}
