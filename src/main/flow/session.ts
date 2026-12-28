import { randomUUID } from 'node:crypto';

// A Flow account's "secret" is not a credential: it only names the Electron session partition that holds the
// cookies of the Google sign-in the user did in the app's Flow window. A random name per account means a new
// account never inherits an old one's session, even if SQLite reuses the row id.

/** Signed out it redirects to /about; signed in it opens the Flow app. */
export const FLOW_URL = 'https://flow.google.com/';
export const FLOW_HOST = 'flow.google.com';

/** Google sets these on .google.com once an account is signed in. Only their names are read, never their values. */
export const GOOGLE_SIGNIN_COOKIES = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID']);

export function newFlowSecret(): string {
  return JSON.stringify({ partition: `persist:flow-${randomUUID()}` });
}

export function flowPartition(secret: string | null): string {
  try {
    const partition = (JSON.parse(secret ?? '') as { partition?: unknown }).partition;
    if (typeof partition === 'string' && /^persist:flow-[\w-]+$/.test(partition)) return partition;
  } catch {
    // fall through
  }
  throw new Error('Tài khoản Flow hỏng (thiếu phân vùng trình duyệt): xoá và thêm lại');
}

export interface FlowIdentity {
  name: string | null;
  email: string;
}

/**
 * The account from the label of Google's account button, e.g.
 * "Google Account: An Nguyen\n(an@example.com)" or "Tài khoản Google: An Nguyen (an@example.com)".
 */
export function parseAccountLabel(label: string): FlowIdentity | null {
  const email = label.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0];
  if (!email) return null;
  const before = label.slice(0, label.indexOf(email)).replace(/[(\s]+$/, '');
  const name = before.includes(':') ? before.slice(before.lastIndexOf(':') + 1).trim() : '';
  return { name: name || null, email };
}

/** Pages the Flow window may show inside the app: Google sign-in and Flow itself. Anything else opens in the system browser. */
export function isGoogleUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:') return false;
    return (
      /(^|\.)(google\.com|labs\.google|gstatic\.com|googleusercontent\.com|googleapis\.com|youtube\.com)$/.test(hostname) ||
      // Country sign-in domains: google.com.vn, google.co.jp, google.de
      /^(www\.|accounts\.)?google\.(com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2})$/.test(hostname)
    );
  } catch {
    return false;
  }
}

/** The automation window starts on about:blank before attaching CDP and loading Google Flow. */
export function isAllowedFlowNavigation(url: string): boolean {
  return url === 'about:blank' || isGoogleUrl(url);
}
