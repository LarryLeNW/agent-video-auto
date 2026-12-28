import { app, BrowserWindow, shell } from 'electron';
import { join } from 'node:path';
import type { Settings } from '../shared/types';
import { FlowAutomation } from './electron/flow-automation';
import { FlowWindows } from './electron/flow-window';
import { ChatGPTAutomation } from './electron/chatgpt-automation';
import { ChatGPTWindows } from './electron/chatgpt-window';
import { GeminiAutomation } from './electron/gemini-automation';
import { GeminiWindows } from './electron/gemini-window';
import { prepareFlowPage } from './flow/recipe';
import type { FlowIdentity } from './flow/session';
import type { FlowRunner } from './providers/flow';
import type { ChatGPTRunner } from './providers/chatgpt';
import type { GeminiRunner } from './providers/gemini';
import { createDefaultRegistry } from './providers/registry';
import { bridgeEvents, registerIpc } from './electron/ipc';
import { handleMediaProtocol, registerMediaScheme } from './electron/protocol';
import { electronSecretBox } from './electron/secret-box';
import { CLAUDE_TEXT } from './llm/anthropic';
import { createAppServices, type AppServices } from './services/container';

// Separate profile (database, settings) for tests or a second workspace.
if (process.env.VIDEO_AI_USER_DATA) app.setPath('userData', process.env.VIDEO_AI_USER_DATA);

// Two instances would run two job engines on one database.
if (!app.requestSingleInstanceLock()) app.quit();

registerMediaScheme();

let services: AppServices | null = null;
let mainWindow: BrowserWindow | null = null;

function defaultSettings(): Settings {
  return {
    outputDir: join(app.getPath('documents'), 'VideoAI'),
    concurrency: 5,
    startDelayMs: 0,
    upscaleConcurrency: 1,
    ffmpegPath: 'ffmpeg',
    ffprobePath: '',
    realesrganPath: 'realesrgan-ncnn-vulkan',
    textProvider: CLAUDE_TEXT.id,
    textModel: '',
    browserPageMode: 'debug',
  };
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 600,
    show: false,
    backgroundColor: '#15181d',
    autoHideMenuBar: true,
    title: 'Video AI Agent',
    // Packaged builds take the icon from the .exe; in dev the exe is electron.exe, so set it here.
    ...(!app.isPackaged && { icon: join(app.getAppPath(), 'build/icon.png') }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
  return win;
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

void app.whenReady().then(() => {
  handleMediaProtocol();
  // Flow jobs run in the account windows, which need the services (database) first: bound just below.
  let automation: FlowAutomation | null = null;
  let chatgptAutomation: ChatGPTAutomation | null = null;
  let geminiAutomation: GeminiAutomation | null = null;
  const flowRunner: FlowRunner = {
    generate: (account, req, ctx) => {
      if (!automation) throw new Error('Google Flow chưa sẵn sàng');
      return automation.generate(account, req, ctx);
    },
  };
  const chatgptRunner: ChatGPTRunner = {
    generate: (account, req, ctx) => {
      if (!chatgptAutomation) throw new Error('ChatGPT chưa sẵn sàng');
      return chatgptAutomation.generate(account, req, ctx);
    },
  };
  const geminiRunner: GeminiRunner = {
    generate: (account, req, ctx) => {
      if (!geminiAutomation) throw new Error('Gemini chưa sẵn sàng');
      return geminiAutomation.generate(account, req, ctx);
    },
  };
  services = createAppServices({
    dbFile: join(app.getPath('userData'), 'video-ai.db'),
    defaults: defaultSettings(),
    secrets: electronSecretBox,
    providers: createDefaultRegistry(flowRunner, chatgptRunner, geminiRunner),
  });
  const meta = services.repos.meta;
  const identityKey = (id: number) => `flow.identity.${id}`;
  const flowWindows = new FlowWindows({
    browserPageMode: () => services?.settings.get().browserPageMode ?? 'debug',
    onChange: () => services?.changed('accounts'),
    loadIdentity: (id) => {
      const raw = meta.get(identityKey(id));
      return raw ? (JSON.parse(raw) as FlowIdentity) : null;
    },
    saveIdentity: (id, identity) => (identity ? meta.set(identityKey(id), JSON.stringify(identity)) : meta.delete(identityKey(id))),
  });
  const chatgptWindows = new ChatGPTWindows({
    browserPageMode: () => services?.settings.get().browserPageMode ?? 'debug',
    onChange: () => services?.changed('accounts'),
  });
  const geminiWindows = new GeminiWindows({
    browserPageMode: () => services?.settings.get().browserPageMode ?? 'debug',
    onChange: () => services?.changed('accounts'),
  });
  automation = new FlowAutomation({ windows: flowWindows, store: meta, prepare: prepareFlowPage });
  chatgptAutomation = new ChatGPTAutomation(chatgptWindows);
  geminiAutomation = new GeminiAutomation(geminiWindows);
  mainWindow = createWindow();
  mainWindow.on('closed', () => {
    mainWindow = null;
    flowWindows.closeAll(); // closing the app window quits the app, Flow windows included
    chatgptWindows.closeAll();
    geminiWindows.closeAll();
  });
  registerIpc(services, () => mainWindow, flowWindows, chatgptWindows, geminiWindows);
  bridgeEvents(services, () => mainWindow);
  services.engine.start();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Let running jobs stop cleanly so they resume on next launch.
let closing = false;
app.on('before-quit', (event) => {
  if (!services || closing) return;
  event.preventDefault();
  closing = true;
  void services.close().finally(() => app.quit());
});
