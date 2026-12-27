// The channel between the page and the apps that agents use. The page names a run and a decision. What a decision is
// about, which window is in use and what macOS allows is known here.
import { app, BrowserWindow, dialog, ipcMain, nativeImage } from 'electron';
import { join } from 'node:path';
import { isAppPage } from '../main/app-protocol.ts';
import { ComputerHelper } from '../main/computer-helper.ts';
import { MacPermissions } from '../main/mac-permissions.ts';
import { ComputerDesk, type AppNews, type Copy } from './computer.ts';
import type { Core } from './core.ts';
import { runOnPage } from './run-route.ts';
import { nameOf } from './runner.ts';

const channel = 'workspace:computer';
type Input = Record<string, unknown>;
/** How large the page gets the icon of an app. It shows it at 24 pixels, and a screen can have two or three for each. */
const ICON = 64;
const within = (value: unknown, least: number, most: number) => Math.min(most, Math.max(least, Number(value) || 0));
const ofRun = new Set(['state', 'question', 'answer', 'watch', 'front', 'stop']);

export function installComputer(
  win: BrowserWindow,
  core: Pick<Core, 'call'>,
  hasRun: (id: string) => boolean,
  /** `off` is for a copy that agents use. Agents of its own would reach the GateRook that has started it. */
  { off, copy }: { off: boolean; copy?: Copy },
): void {
  const page = win.webContents;
  const mac = process.platform === 'darwin' && !off;
  const path = join(app.isPackaged ? process.resourcesPath : join(__dirname, '..'), 'native', 'gaterook-window');
  const permissions = mac ? new MacPermissions(path) : undefined;
  const owner = (id: unknown): id is string =>
    typeof id === 'string' && !win.isDestroyed() && isAppPage(page.getURL()) && runOnPage(page.getURL()) === id && hasRun(id);
  const tell = (news: AppNews) => {
    if (owner(news.run)) page.send('workspace:computer:news', news);
  };
  const iconOf = async (place: string) => {
    const icon = await nativeImage.createThumbnailFromPath(place, { width: ICON, height: ICON });
    return icon.isEmpty() ? '' : icon.resize({ width: ICON, height: ICON, quality: 'best' }).toDataURL();
  };
  // The helper starts with the first use of an app. Without one, the desk only takes answers.
  const helper = new ComputerHelper(path, (event) => desk.hear(event));
  const desk: ComputerDesk = new ComputerDesk({ core, helper, nameOf, tell, iconOf, copy });
  if (mac) void desk.listen();
  /** The run whose window the page shows live. */
  let shown = '';

  async function ask(message: string, detail: string, action: string): Promise<void> {
    const answer = await dialog.showMessageBox(win, { message, detail, buttons: ['Cancel', action], defaultId: 0, cancelId: 0 });
    if (answer.response !== 1) throw new Error('CANCELLED');
  }

  async function perform(action: string, data: Input): Promise<unknown> {
    const run = data['runId'];
    if (ofRun.has(action) && !owner(run)) throw new Error('DENIED');
    const asked = String(data['question']);
    // The question can be about the page of GateRook itself, which needs no helper and nothing of macOS.
    if (action === 'question') {
      desk.show(String(run), asked);
      return permissions ? permissions.state() : null;
    }
    if (action === 'answer') {
      // Preload binds a trusted click to this question. A window in the background gets none.
      if (!win.isFocused()) throw new Error('DENIED');
      return desk.answer(String(run), asked, String(data['choice']));
    }
    if (!permissions) {
      if (action === 'settings') return null;
      throw new Error('UNAVAILABLE');
    }
    const settings = async (change?: object) => ({
      ...((await core.call(change ? 'private.computer.save' : 'private.computer.settings', change ?? {})) as object),
      permissions: await permissions.state(),
    });
    switch (action) {
      case 'settings':
        return settings();
      case 'toggle': {
        // A page alone must not bring back what the person turned off.
        const on = data['on'] === true;
        if (on) await ask('Let agents use apps?', 'They ask before they use an app. The apps that you always allow work at once again.', 'Turn on');
        else await ask('Turn off the use of apps?', 'Agents lose every app that they use now. The apps that you always allow stay in the list.', 'Turn off');
        return settings({ on });
      }
      case 'forget':
        return settings({ forget: String(data['id']) });
      case 'permissions':
        return permissions.open();
    }
    if (!owner(run)) throw new Error('DENIED');
    switch (action) {
      case 'state':
        return { app: desk.inUse(run), permissions: await permissions.state() };
      case 'watch': {
        const side = Number(data['side']);
        shown = side > 0 ? run : '';
        return desk.watch(shown || undefined, Math.round(within(side, 320, 1600)), within(data['fps'], 0.5, 4));
      }
      case 'front':
        return desk.front(run);
      case 'stop':
        return desk.stop(run);
    }
    throw new Error('DENIED');
  }

  ipcMain.handle(channel, async (event, action: unknown, raw: unknown) => {
    const valid = () =>
      !win.isDestroyed() && event.sender === page && event.senderFrame === page.mainFrame && isAppPage(page.getURL());
    if (!valid() || typeof action !== 'string' || !raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'DENIED' };
    try {
      const value = await perform(action, raw as Input);
      return valid() ? { value } : { error: 'DENIED' };
    } catch (e) {
      return { error: e instanceof Error && /^[A-Z_]{3,32}$/.test(e.message) ? e.message : 'UNAVAILABLE' };
    }
  });
  // Another page shows no window, and a page that is gone hears nothing.
  const leave = () => {
    shown = '';
    desk.watch(undefined);
  };
  page.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) leave();
  });
  page.on('did-navigate-in-page', () => {
    if (shown && !owner(shown)) leave();
  });
  page.on('render-process-gone', leave);
  win.on('closed', () => {
    ipcMain.removeHandler(channel);
    permissions?.cancel();
    desk.close();
  });
}
