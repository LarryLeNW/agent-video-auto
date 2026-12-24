import { contextBridge, ipcRenderer } from 'electron';
import { CHANNELS, EVENT_CHANNEL, type AppEvent, type Bridge } from '../shared/ipc';

const bridge: Bridge = {
  invoke: ((channel: string, ...args: unknown[]) => {
    if (!CHANNELS.has(channel)) return Promise.reject(new Error(`Kênh IPC không hợp lệ: ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  }) as Bridge['invoke'],

  onEvent(cb) {
    const listener = (_e: Electron.IpcRendererEvent, event: AppEvent) => cb(event);
    ipcRenderer.on(EVENT_CHANNEL, listener);
    return () => ipcRenderer.removeListener(EVENT_CHANNEL, listener);
  },
};

contextBridge.exposeInMainWorld('bridge', bridge);
