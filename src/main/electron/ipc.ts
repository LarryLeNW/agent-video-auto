import { dialog, ipcMain, type BrowserWindow, type OpenDialogOptions } from 'electron';
import { readFile } from 'node:fs/promises';
import { EVENT_CHANNEL, type ApiHandlers, type AppEvent, type Channel, type Entity } from '../../shared/ipc';
import { CHATGPT_ACCOUNT_PROVIDER, FLOW_ACCOUNT_PROVIDER, GEMINI_ACCOUNT_PROVIDER, type Job, type LibraryInput, type LibraryKind } from '../../shared/types';
import { newChatGPTSecret } from '../chatgpt/session';
import { newGeminiSecret } from '../gemini/session';
import { newFlowSecret } from '../flow/session';
import { parseImport } from '../library/import';
import type { AppServices } from '../services/container';
import type { ChatGPTWindows } from './chatgpt-window';
import type { FlowWindows } from './flow-window';
import type { GeminiWindows } from './gemini-window';

type HandlerMap = {
  [C in Channel]: (
    ...args: Parameters<ApiHandlers[C]>
  ) => ReturnType<ApiHandlers[C]> | Promise<ReturnType<ApiHandlers[C]>>;
};

export function registerIpc(
  app: AppServices,
  getWindow: () => BrowserWindow | null,
  flowWindows: FlowWindows,
  chatgptWindows: ChatGPTWindows,
  geminiWindows: GeminiWindows,
): void {
  const { repos } = app;
  const flowAccount = (id: number) => {
    const account = repos.accounts.get(id);
    if (account?.providerId !== FLOW_ACCOUNT_PROVIDER) throw new Error('Không phải tài khoản Google Flow');
    return account;
  };
  const chatgptAccount = (id: number) => {
    const account = repos.accounts.get(id);
    if (account?.providerId !== CHATGPT_ACCOUNT_PROVIDER) throw new Error('Không phải tài khoản ChatGPT');
    return account;
  };
  const geminiAccount = (id: number) => {
    const account = repos.accounts.get(id);
    if (account?.providerId !== GEMINI_ACCOUNT_PROVIDER) throw new Error('Không phải tài khoản Gemini');
    return account;
  };
  const mutate = <T>(entity: Entity, result: T): T => {
    app.changed(entity);
    return result;
  };
  const showOpen = async (options: OpenDialogOptions) => {
    const win = getWindow();
    return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
  };

  const importLibrary = async (kind: LibraryKind) => {
    const picked = await showOpen({
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'JSON / Text', extensions: ['json', 'txt', 'md'] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return null;
    const items: LibraryInput[] = [];
    for (const file of picked.filePaths) items.push(...parseImport(kind, file, await readFile(file, 'utf8')));
    if (items.length === 0) throw new Error('Không tìm thấy mục nào trong file (cần mảng { "Name", "Content" / "Prompt" })');
    return mutate('library', { count: repos.library.saveMany(items) });
  };

  const handlers: HandlerMap = {
    'settings:get': () => app.settings.get(),
    'settings:update': (patch) => app.updateSettings(patch),
    'providers:list': () => app.providerInfos(),

    'characters:list': () => repos.characters.list(),
    'characters:create': (input) => mutate('characters', repos.characters.create(input)),
    'characters:update': (id, patch) => mutate('characters', repos.characters.update(id, patch)),
    'characters:setApproved': (id, approved) => mutate('characters', repos.characters.setApproved(id, approved)),
    'characters:importImage': async (id) => {
      const picked = await showOpen({
        title: 'Chọn ảnh nhân vật',
        properties: ['openFile'],
        filters: [{ name: 'Ảnh', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      return mutate('characters', await app.characters.importImage(id, picked.filePaths[0]));
    },
    'characters:remove': (ids) => mutate('characters', repos.characters.remove(ids)),
    'characters:generate': (ids, opts) => mutate('characters', app.characters.generate(ids, opts)),
    'characters:fromText': (text, promptId) => app.characters.fromText(text, promptId),

    'library:list': (kind) => repos.library.list(kind),
    'library:save': (item) => mutate('library', repos.library.save(item)),
    'library:remove': (ids) => mutate('library', repos.library.remove(ids)),
    'library:import': (kind) => importLibrary(kind),

    'llm:models': (providerId) => app.textModels(providerId),

    'flow:projects': () => repos.flow.projects(),
    'flow:list': (project) => repos.flow.list(project),
    'flow:importScript': (scriptId, project) => mutate('flow', app.flow.importScript(scriptId, project)),
    'flow:renameProject': (oldName, newName) => mutate('flow', app.flow.renameProject(oldName, newName)),
    'flow:loadMediaFromDir': async (project, dir) => {
      let folder = dir;
      if (!folder) {
        const picked = await showOpen({
          title: 'Chọn thư mục chứa ảnh / video đã tạo',
          properties: ['openDirectory'],
        });
        if (picked.canceled || !picked.filePaths[0]) return null;
        folder = picked.filePaths[0];
      }
      return mutate('flow', await app.flow.loadMediaFromDir(project, folder));
    },
    'flow:update': (id, patch) => mutate('flow', repos.flow.update(id, patch)),
    'flow:remove': (ids) => mutate('flow', repos.flow.remove(ids)),
    'flow:generateImages': (ids, opts) => mutate('flow', app.flow.generateImages(ids, opts)),
    'flow:generateVideos': (ids, opts) => mutate('flow', app.flow.generateVideos(ids, opts)),

    'accounts:list': () => repos.accounts.list(),
    'accounts:create': (input) => mutate('accounts', repos.accounts.create(input)),
    'accounts:setStatus': (id, status) => {
      repos.accounts.setStatus(id, status, { lastError: null });
      return mutate('accounts', repos.accounts.view(id));
    },
    'accounts:remove': async (ids) => {
      // Removing a browser account also deletes that profile's local sign-in session.
      for (const id of ids) {
        const account = repos.accounts.get(id);
        if (account?.providerId === FLOW_ACCOUNT_PROVIDER) await flowWindows.signOut(account).catch(() => {});
        if (account?.providerId === CHATGPT_ACCOUNT_PROVIDER) await chatgptWindows.signOut(account).catch(() => {});
        if (account?.providerId === GEMINI_ACCOUNT_PROVIDER) await geminiWindows.signOut(account).catch(() => {});
      }
      return mutate('accounts', repos.accounts.remove(ids));
    },

    'flowAuth:add': (label) =>
      mutate('accounts', repos.accounts.create({ providerId: FLOW_ACCOUNT_PROVIDER, label, secret: newFlowSecret() })),
    'flowAuth:open': (id) => flowWindows.open(flowAccount(id)),
    'flowAuth:importCookies': async (id) => {
      const account = flowAccount(id);
      const picked = await showOpen({
        title: 'Chọn file cookie đã xuất từ trình duyệt',
        properties: ['openFile'],
        filters: [{ name: 'Cookie JSON', extensions: ['json', 'txt'] }],
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const result = await flowWindows.importCookies(account, await readFile(picked.filePaths[0], 'utf8'));
      if (result.signedIn && account.status === 'dead') repos.accounts.setStatus(id, 'active', { lastError: null });
      app.changed('accounts');
      return result;
    },
    'flowAuth:status': async (id) => {
      const account = flowAccount(id);
      const status = await flowWindows.status(account);
      // Retired after a "session expired" error: signing in again brings it back.
      if (status.loggedIn && account.status === 'dead') mutate('accounts', repos.accounts.setStatus(id, 'active', { lastError: null }));
      return status;
    },
    'flowAuth:signOut': (id) => flowWindows.signOut(flowAccount(id)),

    'chatgptAuth:add': (label) =>
      mutate('accounts', repos.accounts.create({ providerId: CHATGPT_ACCOUNT_PROVIDER, label, secret: newChatGPTSecret() })),
    'chatgptAuth:open': (id) => chatgptWindows.open(chatgptAccount(id)),
    'chatgptAuth:status': async (id) => chatgptWindows.status(chatgptAccount(id)),
    'chatgptAuth:importCookies': async (id) => {
      const account = chatgptAccount(id);
      const picked = await showOpen({
        title: 'Chọn file cookie ChatGPT đã xuất từ trình duyệt',
        properties: ['openFile'],
        filters: [{ name: 'Cookie JSON', extensions: ['json', 'txt'] }],
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const result = await chatgptWindows.importCookies(account, await readFile(picked.filePaths[0], 'utf8'));
      if (result.signedIn && account.status === 'dead') repos.accounts.setStatus(id, 'active', { lastError: null });
      app.changed('accounts');
      return result;
    },
    'chatgptAuth:signOut': (id) => chatgptWindows.signOut(chatgptAccount(id)),

    'geminiAuth:add': (label) =>
      mutate('accounts', repos.accounts.create({ providerId: GEMINI_ACCOUNT_PROVIDER, label, secret: newGeminiSecret() })),
    'geminiAuth:open': (id) => geminiWindows.open(geminiAccount(id)),
    'geminiAuth:status': async (id) => geminiWindows.status(geminiAccount(id)),
    'geminiAuth:importCookies': async (id) => {
      const account = geminiAccount(id);
      const picked = await showOpen({
        title: 'Chọn file cookie Google đã xuất từ trình duyệt',
        properties: ['openFile'],
        filters: [{ name: 'Cookie JSON', extensions: ['json', 'txt'] }],
      });
      if (picked.canceled || !picked.filePaths[0]) return null;
      const result = await geminiWindows.importCookies(account, await readFile(picked.filePaths[0], 'utf8'));
      if (result.signedIn && account.status === 'dead') repos.accounts.setStatus(id, 'active', { lastError: null });
      app.changed('accounts');
      return result;
    },
    'geminiAuth:signOut': (id) => geminiWindows.signOut(geminiAccount(id)),

    'jobs:list': () => app.jobs.list(),
    'jobs:cancel': (ids) => app.engine.cancel(ids),
    'jobs:retry': (ids) => app.engine.retry(ids),
    'jobs:clearFinished': () => mutate('jobs', app.jobs.deleteFinished()),

    'upscale:scan': (opts) => app.scanVideos(opts),
    'upscale:enqueue': (files, opts) => app.enqueueUpscale(files, opts),
    'upscale:checkTools': () => app.media.check(),

    'dialog:pickFolder': async () => {
      const result = await showOpen({ properties: ['openDirectory'] });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (event.sender !== getWindow()?.webContents) throw new Error('IPC từ nguồn không tin cậy');
      return (handler as (...a: unknown[]) => unknown)(...args);
    });
  }
}

/** Pushes job updates (batched every 150 ms) and "entity changed" notices to the renderer. */
export function bridgeEvents(app: AppServices, getWindow: () => BrowserWindow | null): void {
  const send = (event: AppEvent) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(EVENT_CHANNEL, event);
  };

  const pending = new Map<number, Job>();
  let timer: NodeJS.Timeout | null = null;
  app.engine.on('job', (job) => {
    pending.set(job.id, job);
    timer ??= setTimeout(() => {
      timer = null;
      send({ type: 'jobs', jobs: [...pending.values()] });
      pending.clear();
    }, 150);
  });

  app.events.on('changed', (entity) => send({ type: 'changed', entity }));
}
