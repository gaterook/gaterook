import {
  app,
  ipcMain,
  powerMonitor,
  session,
  WebContentsView,
  type BrowserWindow,
  type Rectangle,
  type Session,
} from 'electron';
import { randomInt, randomUUID } from 'node:crypto';
import { APP_URL } from '../main/app-protocol.ts';
import type { Core } from './core.ts';
import {
  graiBounds,
  graiPage,
  graiPlace,
  graiRequest,
  graiRoute,
  graiSession,
} from './grai-policy.ts';

const channel = 'workspace:grai';
const page = APP_URL + '#grai';

interface ConsoleView {
  bounds?: Rectangle;
  session?: Session;
  view?: WebContentsView;
  attached?: boolean;
  loading?: Promise<void>;
  abort?: () => void;
  // Opens another page of GRAI with the same sign-in.
  visit?: (path: string) => Promise<void>;
  // What the window asks for, and what the view shows: all of GRAI, or one request.
  wanted: string;
  shown?: string;
}

export function installGrai(win: BrowserWindow, core: Pick<Core, 'call'>) {
  const owner = win.webContents;
  let current: ConsoleView | undefined;
  const here = () => !win.isDestroyed() && !owner.isDestroyed() && graiRoute(page, owner.getURL());
  function detach(item: ConsoleView) {
    if (item.attached && item.view && !win.isDestroyed()) {
      const { webContents } = item.view;
      const typing = !webContents.isDestroyed() && webContents.isFocused();
      win.contentView.removeChildView(item.view);
      // The keyboard goes on in the window once GRAI leaves it.
      if (typing && !owner.isDestroyed()) owner.focus();
    }
    item.attached = false;
  }
  function hide(item: ConsoleView) {
    item.bounds = undefined;
    detach(item);
  }
  function close() {
    const item = current;
    current = undefined;
    if (!item) return;
    item.abort?.();
    hide(item);
    const jar = item.session;
    if (!jar) return;
    jar.webRequest.onBeforeRequest((_request, reply) => reply({ cancel: true }));
    jar.webRequest.onBeforeSendHeaders(null);
    jar.webRequest.onCompleted(null);
    const wc = item.view?.webContents;
    if (wc && !wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });
    void jar.closeAllConnections().catch(() => {});
    void jar.clearStorageData().catch(() => {});
  }
  function failed(item: ConsoleView) {
    if (item !== current) return;
    close();
    if (here() && !item.loading) owner.send(channel + ':Failure', 'UNAVAILABLE');
  }
  function show(item: ConsoleView) {
    if (current !== item || !here() || !item.view || !item.bounds || item.loading) return;
    item.view.setBounds(item.bounds);
    if (!item.attached) win.contentView.addChildView(item.view);
    item.attached = true;
  }

  async function open(item: ConsoleView) {
    // Only a development runtime needs a human to match the two local windows.
    // The sign-in ticket travels on the private core channel and never enters a URL in Chromium.
    const pairing = app.isPackaged ? '' : String(randomInt(100000, 1000000));
    if (pairing) owner.send(channel + ':Pairing', pairing);
    const controller = new AbortController();
    item.abort = () => controller.abort();
    const grant = graiSession(await core.call('private.services.console', { pairing }, controller.signal));
    item.abort = undefined;
    if (current !== item || !here()) throw new Error('CANCELLED');
    if (!grant) throw new Error('DENIED');
    if (pairing) owner.send(channel + ':Pairing', '');

    const { origin, pid } = grant;
    const jar = (item.session = session.fromPartition('grai-' + randomUUID(), { cache: false }));
    await jar.setProxy({ mode: 'direct' });
    if (current !== item || !here()) throw new Error('CANCELLED');
    jar.setPermissionRequestHandler((_wc, _p, answer) => answer(false));
    jar.setPermissionCheckHandler(() => false);
    jar.setDevicePermissionHandler(() => false);
    jar.setDisplayMediaRequestHandler((_req, cb) => cb({}));
    jar.on('will-download', (event) => event.preventDefault());
    const view = (item.view = new WebContentsView({
      webPreferences: {
        session: jar,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        devTools: false,
        spellcheck: false,
        navigateOnDragDrop: false,
        allowRunningInsecureContent: false,
        disableDialogs: true,
      },
    }));
    const wc = view.webContents;
    const signin = origin + '/desktop-signin';
    const valid = () => item === current && here() && !wc.isDestroyed();
    jar.webRequest.onBeforeRequest((request, reply) => {
      if (
        !valid() ||
        request.webContents !== wc ||
        !graiRequest(origin, request.url, request.resourceType, request.method, !!grant.ticket)
      )
        return reply({ cancel: true });
      // Stop using this loopback port when the verified daemon exits.
      try {
        process.kill(pid, 0);
      } catch {
        reply({ cancel: true });
        failed(item);
        return;
      }
      reply({});
    });
    jar.webRequest.onBeforeSendHeaders((request, reply) => {
      const headers = request.requestHeaders;
      if (!valid() || request.webContents !== wc) return reply({ cancel: true });
      if (request.url === signin) {
        if (!grant.ticket || request.resourceType !== 'mainFrame') return reply({ cancel: true });
        headers['X-GRAI-Desktop-Ticket'] = grant.ticket;
        grant.ticket = '';
      }
      reply({ requestHeaders: headers });
    });
    jar.webRequest.onCompleted((request) => {
      if (request.resourceType === 'xhr' && request.statusCode === 401) failed(item);
    });
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.on('will-frame-navigate', (e) => {
      if (!e.isMainFrame || !graiPage(origin, e.url)) e.preventDefault();
    });
    wc.on('will-redirect', (e) => {
      if (!e.isMainFrame || !graiPage(origin, e.url)) e.preventDefault();
    });
    wc.on('login', (e, _details, _info, reply) => {
      e.preventDefault();
      reply();
    });
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.shift && input.key === 'Escape' && valid()) {
        event.preventDefault();
        owner.focus();
        owner.send(channel + ':Blur');
      }
    });
    wc.once('destroyed', () => failed(item));
    wc.on('render-process-gone', () => failed(item));
    wc.on('did-fail-load', (_event, code, _reason, _url, main) => {
      if (main && code !== -3) failed(item);
    });
    wc.on('did-navigate', (_event, url, status) => {
      if (status !== 200 || (url !== signin && !graiPage(origin, url))) failed(item);
    });
    const load = (address: string, arrival: string) =>
      new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => failed(item), 20000);
        const loaded = () => {
          if (!valid() || wc.getURL() !== arrival) return;
          clearTimeout(timeout);
          wc.off('did-finish-load', loaded);
          item.abort = undefined;
          resolve();
        };
        item.abort = () => {
          clearTimeout(timeout);
          reject(new Error('UNAVAILABLE'));
        };
        wc.on('did-finish-load', loaded);
        void wc.loadURL(address).catch(() => {
          // location.replace can abort the first navigation.
          if (valid() && wc.getURL() !== signin && !graiPage(origin, wc.getURL())) failed(item);
        });
      });
    // GRAI stores its own CSRF token and replaces the sign-in document. Wait for
    // the authenticated console before exposing the view, including on slow starts.
    await load(signin, origin + '/console');
    item.shown = '';
    item.visit = (path) => load(origin + path, origin + path);
  }

  // The window can ask for something else while a page still loads.
  async function arrive(item: ConsoleView) {
    if (!item.view) await open(item);
    while (current === item && item.shown !== item.wanted) {
      const { wanted } = item;
      detach(item);
      const path = await graiPlace(wanted, (method, params) => core.call(method, params));
      if (current !== item || !here()) throw new Error('CANCELLED');
      if (item.wanted !== wanted) continue;
      await item.visit?.(path);
      item.shown = wanted;
    }
  }

  ipcMain.handle(channel, async (event, action: unknown, bounds: unknown, target: unknown) => {
    if (!here() || event.sender !== owner || event.senderFrame !== owner.mainFrame)
      return { error: 'DENIED' };
    if (action === 'close') close();
    else if (action === 'hide') {
      if (current) hide(current);
    } else if (action === 'focus') {
      if (current?.attached) current.view?.webContents.focus();
    } else if (action === 'show' || action === 'reload') {
      const [width = 0, height = 0] = win.getContentSize();
      const rect = graiBounds(bounds, width, height, owner.getZoomFactor());
      if (!rect) return { error: 'DENIED' };
      const item = (current ??= { wanted: '' });
      item.bounds = rect;
      item.wanted = typeof target === 'string' ? target : '';
      try {
        if (!item.loading && item.shown !== item.wanted) item.loading = arrive(item);
        // Refresh the current tab without starting another development confirmation.
        else if (action === 'reload' && !item.loading) item.view?.webContents.reload();
        if (item.loading) await item.loading;
        if (current !== item || !here()) return { error: 'CANCELLED' };
        item.loading = undefined;
        show(item);
      } catch (error) {
        if (current === item) close();
        return {
          error:
            error instanceof Error && ['DENIED', 'CANCELLED', 'INCOMPATIBLE'].includes(error.message)
              ? error.message
              : 'UNAVAILABLE',
        };
      }
    } else return { error: 'DENIED' };
    return { value: true };
  });
  const lock = () => {
    if (current) failed(current);
  };
  powerMonitor.on('lock-screen', lock);
  powerMonitor.on('suspend', lock);
  owner.on('did-start-navigation', (e) => {
    if (e.isMainFrame && (!e.isSameDocument || !graiRoute(page, e.url))) close();
  });
  owner.on('did-navigate-in-page', () => {
    if (!here()) close();
  });
  owner.on('render-process-gone', close);
  win.on('closed', () => {
    powerMonitor.off('lock-screen', lock);
    powerMonitor.off('suspend', lock);
    ipcMain.removeHandler(channel);
    close();
  });
}
