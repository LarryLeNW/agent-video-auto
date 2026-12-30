import { BrowserWindow, session, shell, type Session } from 'electron';
import type { BrowserPageMode, FlowLoginStatus } from '../../shared/types';
import { AppError } from '../errors';
import { prepareBrowserPage, revealBrowserPage } from './browser-page-visibility';
import { cookieSetDetails, hasSignInCookies, parseCookieExport } from '../flow/cookies';
import type { FlowTab } from '../flow/driver';
import { isFlowMediaAssetUrl, NetworkWatch, type Cdp } from '../flow/network-watch';
import {
  FLOW_HOST,
  FLOW_URL,
  GOOGLE_SIGNIN_COOKIES,
  flowPartition,
  isAllowedFlowNavigation,
  isGoogleUrl,
  parseAccountLabel,
  type FlowIdentity,
} from '../flow/session';

/** What a Flow page may use. Camera, microphone, location, notifications... are refused. */
const ALLOWED_PERMISSIONS = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'persistent-storage',
  'storage-access',
  'top-level-storage-access',
]);

export interface FlowAccountRef {
  id: number;
  label: string;
  secret: string | null;
}

const webPreferences = (partition: string) => ({
  partition,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  // Jobs run while the window sits behind the app: keep its timers and rendering at full speed.
  backgroundThrottling: false,
});

/** An account window under automation: the driver's view of it plus its session (cookies) for downloads. */
export interface AttachedFlowTab {
  tab: FlowTab;
  session: Session;
}

export interface FlowWindowsDeps {
  browserPageMode(): BrowserPageMode;
  /** A window opened, loaded a Flow page or closed: sign-in state may have changed. */
  onChange(): void;
  /** Last Google account seen in the account's window (kept so it shows without opening Flow). */
  loadIdentity(accountId: number): FlowIdentity | null;
  saveIdentity(accountId: number, identity: FlowIdentity | null): void;
}

/** A page that stops answering (hung, crashed) fails the job instead of blocking it forever. */
const CDP_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppError('timeout', `Trang Flow không phản hồi (${what})`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Loads a page; a redirect cutting the load short (signed out → /about) is not an error. */
async function load(win: BrowserWindow, url: string): Promise<void> {
  if (win.isDestroyed()) throw new AppError('network', 'Cửa sổ Flow đã bị đóng');
  try {
    await win.loadURL(url);
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_ABORTED') return;
    throw new AppError('network', `Không mở được Google Flow: ${(err as Error).message}`);
  }
}

/** Labels of elements that mention an e-mail address: Google's account button is one of them. */
const READ_ACCOUNT_LABELS = `[...document.querySelectorAll('[aria-label]')]
  .map((e) => e.getAttribute('aria-label') || '')
  .filter((l) => l.includes('@'))
  .slice(0, 10)`;

/**
 * One browser window per Flow account, each in its own persistent session partition, so every account keeps
 * its own Google sign-in. The user signs in by hand; the app never sees the password.
 */
export class FlowWindows {
  private readonly windows = new Map<number, BrowserWindow>();
  private readonly tabs = new Map<number, AttachedFlowTab>();
  private readonly prepared = new Set<string>();

  constructor(private readonly deps: FlowWindowsDeps) {}

  /** Shows the account's window (sign-in, or to watch a job run). */
  open(account: FlowAccountRef): void {
    const existing = this.windows.get(account.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    const win = this.create(account);
    win.show();
    void win.loadURL(FLOW_URL);
  }

  /**
   * The account's window ready for a job: opened behind the app if needed (it does not take the focus), with the
   * DevTools protocol attached so the driver can type, click and read the page's API responses.
   */
  async tab(account: FlowAccountRef): Promise<AttachedFlowTab> {
    const known = this.tabs.get(account.id);
    const current = this.windows.get(account.id);
    if (known && current && !current.isDestroyed()) {
      prepareBrowserPage(current, this.deps.browserPageMode());
      return known;
    }

    let win = current && !current.isDestroyed() ? current : null;
    const fresh = !win;
    if (!win) {
      win = this.create(account);
      prepareBrowserPage(win, this.deps.browserPageMode());
      // A window that never loaded a page has no renderer yet, and DevTools commands to it never answer.
      await load(win, 'about:blank');
    } else prepareBrowserPage(win, this.deps.browserPageMode());
    const wc = win.webContents;
    const dbg = wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch (err) {
      throw new AppError('unknown', `Không điều khiển được cửa sổ Flow: ${(err as Error).message}`);
    }
    const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
    const onMessage = (_e: unknown, method: string, params: Record<string, unknown>) => {
      for (const listener of listeners) listener(method, params);
    };
    dbg.on('message', onMessage);
    const cdp: Cdp = {
      send: (method, params) => withTimeout(dbg.sendCommand(method, params) as Promise<never>, CDP_TIMEOUT_MS, method),
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    await cdp.send('Network.enable', { maxResourceBufferSize: 16 * 2 ** 20, maxTotalBufferSize: 64 * 2 ** 20 });
    const watch = new NetworkWatch(cdp);
    const target = win;
    const attached: AttachedFlowTab = {
      session: wc.session,
      tab: {
        cdp,
        watch,
        url: () => wc.getURL(),
        load: (url) => load(target, url),
        reveal: () => revealBrowserPage(target, this.deps.browserPageMode()),
      },
    };
    const forget = () => {
      if (this.tabs.get(account.id) !== attached) return;
      this.tabs.delete(account.id);
      watch.dispose();
      dbg.removeListener('message', onMessage);
    };
    dbg.once('detach', forget);
    win.once('closed', forget);
    this.tabs.set(account.id, attached);

    // A page loaded before the watch started: reload it so the watch learns which media the project already has.
    if (fresh) await load(win, FLOW_URL);
    else if (wc.getURL()) await load(win, wc.getURL());
    return attached;
  }

  private create(account: FlowAccountRef): BrowserWindow {
    const partition = flowPartition(account.secret);
    this.session(partition);
    const win = new BrowserWindow({
      width: 1320,
      height: 880,
      show: false,
      title: `Google Flow · ${account.label}`,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: webPreferences(partition),
    });
    this.guard(win, partition);
    win.on('page-title-updated', (event) => event.preventDefault()); // keep the account name in the title
    win.webContents.on('did-finish-load', () => {
      if (new URL(win.webContents.getURL()).hostname !== FLOW_HOST) return;
      this.deps.onChange();
      // Flow draws its header after load: look for the account button a little later.
      setTimeout(() => void this.captureIdentity(account.id, win), 2_500);
    });
    win.on('closed', () => {
      this.windows.delete(account.id);
      this.deps.onChange();
    });
    this.windows.set(account.id, win);
    this.deps.onChange();
    return win;
  }

  isOpen(accountId: number): boolean {
    const win = this.windows.get(accountId);
    return !!win && !win.isDestroyed();
  }

  /**
   * Signed in = the profile holds Google's sign-in cookies (only their names are looked at). Flow itself checks
   * the session for real when it is used. Never throws.
   */
  async status(account: FlowAccountRef): Promise<FlowLoginStatus> {
    const windowOpen = this.isOpen(account.id);
    try {
      const cookies = await this.session(flowPartition(account.secret)).cookies.get({ domain: 'google.com' });
      const loggedIn = cookies.some((c) => GOOGLE_SIGNIN_COOKIES.has(c.name));
      const identity = loggedIn ? this.deps.loadIdentity(account.id) : null;
      return { loggedIn, name: identity?.name ?? null, email: identity?.email ?? null, error: null, windowOpen };
    } catch (err) {
      return { loggedIn: false, name: null, email: null, error: (err as Error).message, windowOpen };
    }
  }

  /**
   * Loads a sign-in the user exported from another browser into the account's session (its cookie.json), so the
   * app need not log in again. Returns how many cookies were set and the resulting status. Never stores the file.
   */
  async importCookies(account: FlowAccountRef, raw: string): Promise<{ status: FlowLoginStatus; imported: number; signedIn: boolean }> {
    const cookies = parseCookieExport(raw);
    const ses = this.session(flowPartition(account.secret));
    let imported = 0;
    for (const cookie of cookies) {
      try {
        await ses.cookies.set(cookieSetDetails(cookie));
        imported++;
      } catch {
        // one malformed cookie (e.g. a host rule Chromium refuses) must not abort the whole import
      }
    }
    if (imported === 0) throw new AppError('bad_request', 'Không nạp được cookie nào (file có thể đã cũ hoặc sai dạng)');
    this.deps.saveIdentity(account.id, null); // the e-mail is read from the Flow page the next time it opens
    // A window already open (e.g. showing /about) should pick up the new session.
    const win = this.windows.get(account.id);
    if (win && !win.isDestroyed()) await load(win, FLOW_URL).catch(() => {});
    this.deps.onChange();
    return { status: await this.status(account), imported, signedIn: hasSignInCookies(cookies) };
  }

  /** Closes the account's window and deletes its cookies, cache and storage. */
  async signOut(account: FlowAccountRef): Promise<void> {
    this.windows.get(account.id)?.destroy();
    this.windows.delete(account.id);
    this.tabs.delete(account.id);
    const ses = this.session(flowPartition(account.secret));
    await ses.clearStorageData();
    await ses.clearCache();
    this.deps.saveIdentity(account.id, null);
    this.deps.onChange();
  }

  private async captureIdentity(accountId: number, win: BrowserWindow): Promise<void> {
    if (win.isDestroyed()) return;
    try {
      const labels = (await win.webContents.executeJavaScript(READ_ACCOUNT_LABELS)) as unknown;
      const identity = Array.isArray(labels)
        ? labels.map((l) => parseAccountLabel(String(l))).find((i): i is FlowIdentity => i !== null)
        : undefined;
      if (!identity) return;
      const known = this.deps.loadIdentity(accountId);
      if (known?.email === identity.email && known.name === identity.name) return;
      this.deps.saveIdentity(accountId, identity);
      this.deps.onChange();
    } catch {
      // page navigated away or Flow changed its header: the label just stays as it was
    }
  }

  closeAll(): void {
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.destroy();
    this.windows.clear();
    this.tabs.clear();
  }

  private session(partition: string): Session {
    const ses = session.fromPartition(partition);
    if (!this.prepared.has(partition)) {
      this.prepared.add(partition);
      ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
      ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
    }
    return ses;
  }

  /** Google pages stay in the window (sign-in pop-ups included); other links open in the system browser. */
  private guard(win: BrowserWindow, partition: string): void {
    const openOutside = (url: string) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    };
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isGoogleUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            show: !isFlowMediaAssetUrl(url),
            webPreferences: webPreferences(partition),
          },
        };
      }
      openOutside(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (isAllowedFlowNavigation(url)) return;
      event.preventDefault();
      openOutside(url);
    });
    win.webContents.on('did-create-window', (child) => this.guard(child, partition));
  }
}
