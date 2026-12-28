import type { BrowserWindow } from 'electron';
import type { BrowserPageMode } from '../../shared/types';

/** Keeps automated provider pages visible for debugging or hidden while production jobs run. */
export function prepareBrowserPage(win: BrowserWindow, mode: BrowserPageMode): void {
  if (win.isDestroyed()) return;
  if (mode === 'production') {
    win.hide();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.showInactive();
}

export function revealBrowserPage(win: BrowserWindow, mode: BrowserPageMode): void {
  if (win.isDestroyed()) return;
  if (mode === 'production') {
    win.hide();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.flashFrame(true);
}
