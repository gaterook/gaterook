// The hidden transport renderer (docs/teams.md §10): a window nobody sees, sandboxed, in a session of its own that
// keeps nothing on disk. It runs the WebRTC connections of team sessions and can do nothing else: its session serves
// one page with one script and refuses every other request, permission and download; it never navigates; its only
// way out are the two IPC channels of its preload. What it carries is sealed by the core.
//
// Unlike the app's window (window.ts), this one may open peer connections: that is its purpose. It uses the default
// route's interface only, so an address of another network (a VPN, say) is never offered to the other side.
import { BrowserWindow, ipcMain, session, type Session, type WebContents } from 'electron';
import { readFile } from 'node:fs/promises';
import type { Logger } from './log.ts';
import type { OpenTransportPage, TransportPageEvents } from './peer-transport.ts';
import { isTransportSender, serveTransport, TRANSPORT_URL } from './transport-page.ts';
import { TRANSPORT_COMMAND, TRANSPORT_REPORT } from '../transport/protocol.ts';

export interface TransportWindowOptions {
  /** The built preload of the transport page (dist/transport-preload.cjs). */
  readonly preload: string;
  /** The built script of the transport page (dist/transport.js). */
  readonly script: string;
  readonly dev: boolean;
  readonly log: Logger;
}

/** In memory: no `persist:` prefix, so nothing of this session reaches the profile folder. */
const PARTITION = 'gw-transport';

/** Makes transport pages on demand. Call once, after the app is ready. */
export function transportPages(o: TransportWindowOptions): OpenTransportPage {
  const pages = new Map<number, TransportPageEvents>();
  let prepared: Session | null = null;
  let script: Promise<string> | null = null;

  const transportSession = (): Session => {
    if (prepared) return prepared;
    const s = session.fromPartition(PARTITION);
    s.protocol.handle('app', (request) => serveTransport(request.url, request.method, () => {
      // Read once; a read that failed is tried again by the next page.
      script ??= readFile(o.script, 'utf8').catch((e: unknown) => {
        script = null;
        throw e;
      });
      return script;
    }));
    s.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    s.setPermissionCheckHandler(() => false);
    s.setDevicePermissionHandler(() => false);
    s.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    s.on('will-download', (event) => event.preventDefault());
    // The page asks for nothing but itself; whatever else it might ask for goes nowhere.
    s.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'file://*/*', 'ftp://*/*'] },
      (details, callback) => {
        o.log(`transport page: refused a ${details.resourceType} request`);
        callback({ cancel: true });
      });
    prepared = s;
    return s;
  };

  ipcMain.on(TRANSPORT_REPORT, (event, report: unknown) => {
    const events = pages.get(event.sender.id);
    const frame = event.senderFrame;
    if (!events || !isTransportSender({ frameUrl: frame?.url, isMainFrame: !!frame && frame.parent === null,
      isTransportPage: events !== undefined })) {
      return;
    }
    if (typeof report === 'object' && report !== null && (report as { t?: unknown }).t === 'ready') events.ready();
    else events.report(report);
  });

  return (events) => {
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 200,
      title: 'GateRook transport',
      skipTaskbar: true,
      focusable: false,
      paintWhenInitiallyHidden: false,
      webPreferences: {
        preload: o.preload,
        session: transportSession(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        navigateOnDragDrop: false,
        enableWebSQL: false,
        experimentalFeatures: false,
        images: false,
        // No alert, confirm or prompt of its own: nobody is there to answer one.
        disableDialogs: true,
        // Hidden for good: its timers and connections must not slow down for that.
        backgroundThrottling: false,
        devTools: o.dev,
      },
    });
    const contents: WebContents = win.webContents;
    const id = contents.id;
    let gone = false;
    const end = (reason: string): void => {
      if (gone) return;
      gone = true;
      pages.delete(id);
      events.gone(reason);
      if (!win.isDestroyed()) win.destroy();
    };
    pages.set(id, events);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const stay = (event: { preventDefault(): void }, url: string): void => {
      if (url !== TRANSPORT_URL) event.preventDefault();
    };
    contents.on('will-navigate', stay);
    contents.on('will-redirect', stay);
    contents.on('will-frame-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');
    contents.on('render-process-gone', (_event, details) => end(`renderer ${details.reason}`));
    contents.on('did-fail-load', (_event, code, description) => end(`the page didn't load (${code} ${description})`));
    win.on('unresponsive', () => end('unresponsive'));
    win.on('closed', () => end('closed'));
    void win.loadURL(TRANSPORT_URL).catch((e: Error) => end(`the page didn't load (${e.message})`));
    return {
      send: (command) => {
        if (!gone && !contents.isDestroyed()) contents.send(TRANSPORT_COMMAND, command);
      },
      destroy: () => {
        if (gone) return;
        gone = true;
        pages.delete(id);
        if (!win.isDestroyed()) win.destroy();
      },
    };
  };
}
