import { BrowserWindow, session, shell, type Session } from 'electron';
import type { BrowserPageMode, FlowImportResult, FlowLoginStatus } from '../../shared/types';
import { AppError } from '../errors';
import { prepareBrowserPage, revealBrowserPage } from './browser-page-visibility';
import { cookieSetDetails, hasSignInCookies, parseCookieExport } from '../flow/cookies';
import type { Cdp } from '../flow/network-watch';
import type { GeminiAccountHandle } from '../providers/gemini';
import { GEMINI_HOST, GEMINI_URL, geminiPartition } from '../gemini/session';
import { isGoogleUrl } from '../flow/session';

export interface AttachedGeminiTab {
  cdp: Cdp;
  session: Session;
  url(): string;
  load(url: string): Promise<void>;
  reveal(): void;
}

export interface GeminiWindowsDeps {
  browserPageMode(): BrowserPageMode;
  onChange(): void;
}

const CDP_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppError('timeout', `Trang Gemini không phản hồi (${what})`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function load(win: BrowserWindow, url: string): Promise<void> {
  if (win.isDestroyed()) throw new AppError('network', 'Cửa sổ Gemini đã bị đóng');
  try {
    await win.loadURL(url);
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_ABORTED') return;
    throw new AppError('network', `Không mở được Gemini: ${(err as Error).message}`);
  }
}

/** One isolated persistent Google profile per Gemini account, controlled through Electron's DevTools protocol. */
export class GeminiWindows {
  private readonly windows = new Map<number, BrowserWindow>();
  private readonly tabs = new Map<number, AttachedGeminiTab>();

  constructor(private readonly deps: GeminiWindowsDeps) {}

  open(account: GeminiAccountHandle): void {
    const existing = this.windows.get(account.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    const win = this.create(account);
    win.show();
    void load(win, GEMINI_URL);
  }

  async tab(account: GeminiAccountHandle): Promise<AttachedGeminiTab> {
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
      await load(win, 'about:blank');
    } else prepareBrowserPage(win, this.deps.browserPageMode());
    const target = win;
    const wc = target.webContents;
    const dbg = wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
    } catch (err) {
      throw new AppError('unknown', `Không điều khiển được cửa sổ Gemini: ${(err as Error).message}`);
    }
    const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
    const onMessage = (_event: unknown, method: string, params: Record<string, unknown>) => {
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
    const attached: AttachedGeminiTab = {
      cdp,
      session: wc.session,
      url: () => wc.getURL(),
      load: (url) => load(target, url),
      reveal: () => revealBrowserPage(target, this.deps.browserPageMode()),
    };
    const forget = () => {
      if (this.tabs.get(account.id) !== attached) return;
      this.tabs.delete(account.id);
      dbg.removeListener('message', onMessage);
    };
    dbg.once('detach', forget);
    target.once('closed', forget);
    this.tabs.set(account.id, attached);
    if (fresh) await load(target, GEMINI_URL);
    else if (!wc.getURL() || wc.getURL() === 'about:blank') await load(target, GEMINI_URL);
    return attached;
  }

  isOpen(accountId: number): boolean {
    const win = this.windows.get(accountId);
    return !!win && !win.isDestroyed();
  }

  async status(account: GeminiAccountHandle): Promise<FlowLoginStatus> {
    const windowOpen = this.isOpen(account.id);
    try {
      const cookies = await this.session(geminiPartition(account.secret)).cookies.get({ domain: 'google.com' });
      const loggedIn = cookies.some((cookie) => ['SID', '__Secure-1PSID', '__Secure-3PSID'].includes(cookie.name));
      return { loggedIn, name: null, email: null, error: null, windowOpen };
    } catch (err) {
      return { loggedIn: false, name: null, email: null, error: (err as Error).message, windowOpen };
    }
  }

  async importCookies(account: GeminiAccountHandle, raw: string): Promise<FlowImportResult> {
    const cookies = parseCookieExport(raw);
    const ses = this.session(geminiPartition(account.secret));
    let imported = 0;
    for (const cookie of cookies) {
      try {
        await ses.cookies.set(cookieSetDetails(cookie));
        imported++;
      } catch {
        // One malformed cookie must not abort the rest of the Google sign-in cookies.
      }
    }
    if (imported === 0) throw new AppError('bad_request', 'Không nạp được cookie Google nào (file có thể đã cũ hoặc sai dạng)');
    const win = this.windows.get(account.id);
    if (win && !win.isDestroyed()) await load(win, GEMINI_URL).catch(() => {});
    this.deps.onChange();
    return { status: await this.status(account), imported, signedIn: hasSignInCookies(cookies) };
  }

  async signOut(account: GeminiAccountHandle): Promise<void> {
    this.windows.get(account.id)?.destroy();
    this.windows.delete(account.id);
    this.tabs.delete(account.id);
    const ses = this.session(geminiPartition(account.secret));
    await ses.clearStorageData();
    await ses.clearCache();
    this.deps.onChange();
  }

  closeAll(): void {
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.destroy();
    this.windows.clear();
    this.tabs.clear();
  }

  private create(account: GeminiAccountHandle): BrowserWindow {
    const partition = geminiPartition(account.secret);
    this.session(partition);
    const win = new BrowserWindow({
      width: 1320,
      height: 880,
      show: false,
      title: `Gemini · ${account.label}`,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    this.guard(win, partition);
    win.on('page-title-updated', (event) => event.preventDefault());
    win.webContents.on('did-finish-load', () => {
      try {
        if (new URL(win.webContents.getURL()).hostname === GEMINI_HOST) this.deps.onChange();
      } catch {
        // about:blank or a non-URL internal page
      }
    });
    win.on('closed', () => {
      this.windows.delete(account.id);
      this.deps.onChange();
    });
    this.windows.set(account.id, win);
    this.deps.onChange();
    return win;
  }

  private session(partition: string): Session {
    return session.fromPartition(partition);
  }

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
            webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
          },
        };
      }
      openOutside(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (isGoogleUrl(url)) return;
      event.preventDefault();
      openOutside(url);
    });
    win.webContents.on('did-create-window', (child) => this.guard(child, partition));
  }
}
