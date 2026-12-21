// Electron main-process test fixture. Never included in the app. The smoke
// build opens packaged UI and preload bytes without opening a real account.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, screen } from 'electron';
import { Core as InstalledCore } from '../../src/workspace/core.ts';

export { app, BrowserWindow, ipcMain, protocol, session } from 'electron';
assert(!app.isPackaged);
assert.equal(homedir(), SMOKE_HOME);
assert(!existsSync(join(SMOKE_HOME, '.gaterook-workspace-local')));
export const dialog = { showErrorBox: () => app.exit(1) };
export const installBrowser = () => ({ revoke: async () => {} });
let secret;
const handle = randomBytes(32);
export const safeStorage = {
  async isAsyncEncryptionAvailable() {
    return true;
  },
  async encryptStringAsync(text) {
    assert.equal(secret, undefined);
    secret = text;
    return handle;
  },
  async decryptStringAsync(token) {
    assert(token.equals(handle));
    const result = secret;
    secret = undefined;
    return { result };
  },
};

export class Core extends InstalledCore {
  start(_dir, home, key, profile) {
    assert.equal(home, join(SMOKE_HOME, '.gaterook-workspace-local'));
    return super.start(join(INSTALLED_RESOURCES, 'workspace'), home, key, profile);
  }
  async call(method, input) {
    if (method === 'agent.list') return [];
    if (method === 'workspace.snapshot' || method === 'integration.status') return super.call(method, input);
    throw new Error('DENIED');
  }
}

async function inspect(win) {
  for (let n = 0; n < 100; n++) {
    await delay(100);
    if (!win.isVisible() || !win.isMaximized() || win.webContents.getURL() !== 'app://gw/#welcome') continue;
    const heading = await win.webContents.executeJavaScript(
      "document.querySelector('.studio-welcome h1')?.textContent",
    );
    if (heading?.trim() !== 'Welcome to GateRook') continue;
    const bounds = win.getBounds();
    const workArea = screen.getDisplayMatching(bounds).workArea;
    assert.ok(Math.abs(bounds.width - workArea.width) <= 2 && Math.abs(bounds.height - workArea.height) <= 2);
    assert.equal(win.getContentBounds().height, bounds.height);
    assert.ok(await win.webContents.executeJavaScript(`(() => {
      const area = navigator.windowControlsOverlay.getTitlebarAreaRect();
      const bar = document.querySelector('.gw-titlebar');
      const logo = bar.querySelector('.gw-titlebar__drag > .gw-logo');
      const button = bar.querySelector('[data-action=appearance]');
      return area.left > 0 && logo.getBoundingClientRect().left >= area.left &&
        bar.offsetHeight === area.height && document.querySelector('main').getBoundingClientRect().top === area.bottom &&
        getComputedStyle(bar).webkitAppRegion === 'drag' && getComputedStyle(button).webkitAppRegion === 'no-drag';
    })()`), 'Welcome must share the window titlebar without covering the native controls');
    console.log('Installed UI and preload with isolated Go profile:', heading, {
      maximized: win.isMaximized(),
      bounds,
      workArea,
    });
    writeFileSync(join(SMOKE_HOME, 'welcome.png'), (await win.webContents.capturePage()).toPNG(), {
      flag: 'wx',
    });
    win.close();
    return;
  }
  throw new Error('Expected a maximized welcome window at first launch');
}
app.once('browser-window-created', (_event, win) => {
  win.webContents.setAudioMuted(true);
  win.webContents.session.webRequest.onBeforeRequest((request, done) =>
    done({ cancel: !request.url.startsWith('app://gw/') }),
  );
  void inspect(win).catch((error) => {
    console.error(error);
    app.exit(1);
  });
});
