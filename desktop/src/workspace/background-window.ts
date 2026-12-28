// The icon in the menu bar and the closed window for Assist. The rules are in background.ts.
import { Menu, Tray, app, nativeImage, powerMonitor, powerSaveBlocker, type BrowserWindow } from 'electron';
import { join } from 'node:path';
import { decided } from './assist.ts';
import { Background, type MenuRow } from './background.ts';
import type { Core } from './core.ts';

/** Lets GateRook go on without its window while Assist is on. */
export function installBackground(win: BrowserWindow, core: Pick<Core, 'call'>, folder: string) {
  let tray: Tray | undefined;
  let blocker: number | undefined;
  let quitting = false;
  const open = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  const off = async () => {
    const settings = decided((await core.call('assist.get', {})) as Record<string, unknown>);
    background.settle(await core.call('assist.save', { ...settings, on: false }));
    // Nothing is left to do in the background, so the window comes back instead of a hidden app.
    open();
  };
  const acts: Readonly<Record<NonNullable<MenuRow['act']>, () => void>> = {
    open,
    off: () => void off().catch(open),
    quit: () => app.quit(),
  };
  const background: Background = new Background({
    menu: (rows, words) => {
      if (!rows) {
        tray?.destroy();
        tray = undefined;
        return;
      }
      if (!tray) {
        const mark = nativeImage.createFromPath(join(folder, 'menu-bar.png'));
        const image = nativeImage.createEmpty();
        for (const scaleFactor of [1, 2]) image.addRepresentation({ scaleFactor, buffer: mark.resize({ height: 18 * scaleFactor }).toPNG() });
        // macOS draws it in the color of the menu bar.
        image.setTemplateImage(true);
        tray = new Tray(image);
      }
      tray.setToolTip(words);
      tray.setContextMenu(
        Menu.buildFromTemplate(
          rows.map(({ label, act, line }) => (line ? { type: 'separator' } : { label, enabled: !!act, ...(act ? { click: acts[act] } : {}) })),
        ),
      );
    },
    awake: (on) => {
      if (on) blocker = powerSaveBlocker.start('prevent-app-suspension');
      else if (blocker !== undefined) powerSaveBlocker.stop(blocker);
      if (!on) blocker = undefined;
    },
    battery: () => powerMonitor.isOnBatteryPower(),
  });
  app.on('before-quit', () => (quitting = true));
  win.on('close', (event) => {
    if (quitting || !background.stays) return;
    event.preventDefault();
    win.hide();
  });
  win.on('hide', () => background.hide(true));
  win.on('show', () => background.hide(false));
  app.on('activate', () => {
    if (!win.isDestroyed() && !win.isVisible()) open();
  });
  // Somebody has started GateRook again, for example because they do not see its window.
  app.on('second-instance', open);
  win.once('closed', () => background.settle(undefined));
  return background;
}
