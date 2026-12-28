import { BrowserWindow, session, shell, type Session } from 'electron';
import type { BrowserPageMode, ChatGPTImportResult, ChatGPTLoginStatus } from '../../shared/types';
import { AppError } from '../errors';
import { prepareBrowserPage, revealBrowserPage } from './browser-page-visibility';
import { cookieSetDetails, parseCookieExportForDomains, type FlowCookie } from '../flow/cookies';
import type { ChatGPTAccountHandle } from '../providers/chatgpt';
import type { Cdp } from '../flow/network-watch';
import { CHATGPT_URL, chatGPTPartition, isChatGPTCookieDomain, isChatGPTUrl } from '../chatgpt/session';

export interface AttachedChatGPTTab {
  cdp: Cdp;
  session: Session;
  url(): string;
  load(url: string): Promise<void>;
  reveal(): void;
}

export interface ChatGPTWindowsDeps {
  browserPageMode(): BrowserPageMode;
  onChange(): void;
}

const CDP_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppError('timeout', `Trang ChatGPT không phản hồi (${what})`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function load(win: BrowserWindow, url: string): Promise<void> {
  if (win.isDestroyed()) throw new AppError('network', 'Cửa sổ ChatGPT đã bị đóng');
  try {
    await win.loadURL(url);
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_ABORTED') return;
    throw new AppError('network', `Không mở được ChatGPT: ${(err as Error).message}`);
  }
}

const LOGIN_PROBE = `(() => {
  const loginLink = [...document.querySelectorAll('a[href],button')].some((el) => {
    const text = [el.textContent, el.getAttribute('aria-label')].filter(Boolean).join(' ').trim();
    return /^(log in|sign up|đăng nhập|đăng ký)$/i.test(text) || /\/auth\/(login|signup)/i.test(el.getAttribute('href') || '');
  });
  const profile = document.querySelector('[data-testid="profile-button"],button[aria-label*="profile" i],button[aria-label*="account" i]');
  return location.hostname === 'chatgpt.com' && !loginLink && !!profile;
})()`;

/** One isolated persistent ChatGPT profile per account, controlled through Electron's DevTools protocol. */
export class ChatGPTWindows {
  private readonly windows = new Map<number, BrowserWindow>();
  private readonly tabs = new Map<number, AttachedChatGPTTab>();

  constructor(private readonly deps: ChatGPTWindowsDeps) {}

  open(account: ChatGPTAccountHandle): void {
    const existing = this.windows.get(account.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    const win = this.create(account);
    win.show();
    void load(win, CHATGPT_URL);
  }

  async tab(account: ChatGPTAccountHandle): Promise<AttachedChatGPTTab> {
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
      throw new AppError('unknown', `Không điều khiển được cửa sổ ChatGPT: ${(err as Error).message}`);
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
    const attached: AttachedChatGPTTab = {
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

    if (fresh) await load(target, CHATGPT_URL);
    else if (!wc.getURL() || wc.getURL() === 'about:blank') await load(target, CHATGPT_URL);
    return attached;
  }

  isOpen(accountId: number): boolean {
    const win = this.windows.get(accountId);
    return !!win && !win.isDestroyed();
  }

  async status(account: ChatGPTAccountHandle): Promise<ChatGPTLoginStatus> {
    const win = this.windows.get(account.id);
    const windowOpen = !!win && !win.isDestroyed();
    try {
      const ses = this.session(chatGPTPartition(account.secret));
      const cookies = [
        ...(await ses.cookies.get({ domain: 'chatgpt.com' })),
        ...(await ses.cookies.get({ domain: 'openai.com' })),
      ];
      const hasSessionCookie = cookies.some((c) =>
        /^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(c.name) || /^oai-client-auth-session/i.test(c.name),
      );
      let loggedIn = hasSessionCookie;
      if (windowOpen && win!.webContents.getURL().startsWith(`https://${'chatgpt.com'}/`)) {
        try {
          loggedIn ||= (await win!.webContents.executeJavaScript(LOGIN_PROBE)) === true;
        } catch {
          // A navigation in progress leaves the cookie-based result intact.
        }
      }
      return { loggedIn, name: null, email: null, error: null, windowOpen };
    } catch (err) {
      return { loggedIn: false, name: null, email: null, error: (err as Error).message, windowOpen };
    }
  }

  /** Imports only ChatGPT/OpenAI cookies from a browser-exported JSON file into this profile. */
  async importCookies(account: ChatGPTAccountHandle, raw: string): Promise<ChatGPTImportResult> {
    const cookies = parseCookieExportForDomains(raw, isChatGPTCookieDomain, 'ChatGPT/OpenAI');
    const ses = this.session(chatGPTPartition(account.secret));
    let imported = 0;
    for (const cookie of cookies) {
      try {
        await ses.cookies.set(cookieSetDetails(cookie));
        imported++;
      } catch {
        // A malformed or expired cookie should not prevent the other exported session cookies from loading.
      }
    }
    if (imported === 0) throw new AppError('bad_request', 'Không nạp được cookie ChatGPT/OpenAI nào (file có thể đã cũ hoặc sai dạng)');
    const signedIn = cookies.some(isChatGPTSignInCookie);
    const win = this.windows.get(account.id);
    if (win && !win.isDestroyed()) await load(win, CHATGPT_URL).catch(() => {});
    this.deps.onChange();
    return { status: await this.status(account), imported, signedIn };
  }

  async signOut(account: ChatGPTAccountHandle): Promise<void> {
    this.windows.get(account.id)?.destroy();
    this.windows.delete(account.id);
    this.tabs.delete(account.id);
    const ses = this.session(chatGPTPartition(account.secret));
    await ses.clearStorageData();
    await ses.clearCache();
    this.deps.onChange();
  }

  closeAll(): void {
    for (const win of this.windows.values()) if (!win.isDestroyed()) win.destroy();
    this.windows.clear();
    this.tabs.clear();
  }

  private create(account: ChatGPTAccountHandle): BrowserWindow {
    const partition = chatGPTPartition(account.secret);
    const win = new BrowserWindow({
      width: 1320,
      height: 880,
      show: false,
      title: `ChatGPT · ${account.label}`,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.guard(win, partition);
    win.on('page-title-updated', (event) => event.preventDefault());
    win.webContents.on('did-finish-load', () => this.deps.onChange());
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
      if (isChatGPTUrl(url)) {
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
      if (isChatGPTUrl(url)) return;
      event.preventDefault();
      openOutside(url);
    });
    win.webContents.on('did-create-window', (child) => this.guard(child, partition));
  }
}

function isChatGPTSignInCookie(cookie: FlowCookie): boolean {
  return isChatGPTCookieDomain(cookie.domain) &&
    (/^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(cookie.name) || /^oai-client-auth-session/i.test(cookie.name));
}
