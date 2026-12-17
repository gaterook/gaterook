// The browsers of task runs in Electron main (docs/coding-agents.md §6.8). The core runs the run server
// `gaterook_browser`, decides what a call may do and sends main one command per call over a stream of its own
// (`GET /internal/development/browser/commands`); main answers each (`POST /internal/development/browser/answers`).
//
// - A run's browser is a session of its own in memory (`gw-run-<run id>`): it starts with the sign-ins the person
//   imported from their own browsers (browser-sign-ins.ts) and nothing else, can receive the shared site's theme and
//   language with the person's consent, and is cleared when the run's browser closes. An imported site's cookies go
//   only to the sites the run may use.
// - A tab is a WebContentsView in a hidden window, so it keeps painting. Run details gets a thumbnail of the
//   current tab. The drawer asks for the live view (`showRunBrowser`), scaled to fit. Main takes it back when the
//   drawer closes, another screen comes or the window shows a decision. During resizing or while a menu, a dialog
//   or a toast lies over the pane, the view waits beside the window (parked).
// - Where the agent presses, a dot shows for a moment over the pane; it is a view of its own, never in a picture.
// - Every request of a run's pages passes the rules of run-browser-policy.ts. Permissions, downloads, client
//   certificates and external programs are refused. A page's new window becomes a tab of the run in the window's own
//   contents, so that it keeps its opener (a sign-in popup reports back to its page).
// - The agent uses a tab through its debugger only, and the person's mouse and keys don't reach the agent's tabs. A tab
//   the person takes over or opens is theirs until they give it back: a command on it answers `person_in_control`,
//   the agent goes on in tabs of its own and never waits for the person, and the person's tab may go to any site. The
//   agent uses no page on a site it may not open: it asks for the site first.
import {
  app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, powerMonitor, session, shell, View, WebContentsView,
  type BrowserWindowConstructorOptions, type IpcMainEvent, type Session, type WebContents, type WebPreferences,
  type WindowOpenHandlerResponse,
} from 'electron';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { copyTabPreferences, UserTabShare, type Preferences } from './run-user-tab.ts';
import { manageRunWindow, validateWindowAction } from './run-window.ts';
import type { ComputerUse } from './computer-use.ts';
import { signRequest } from '@gaterook/broker';
import { IPC, type PaneRect, type RunBrowserPick, type RunBrowserState } from '../shared/contract.ts';
import type { RefreshImportedSites } from './browser-sign-ins.ts';
import type { StorageChange } from './browser-storage.ts';
import { callCore } from './core-client.ts';
import { developmentRunId } from './development-runs.ts';
import type { CoreEndpoint } from './proxy.ts';
import { CdpTab, ToolError, type Picture } from './run-browser-cdp.ts';
import { RunBrowserLoad } from './run-browser-load.ts';
import { runBrowserPreviews } from './run-browser-preview.ts';
import {
  judge, localAddress, localName, NO_SITES, needsAddress, policyOf, seedOrigin, siteOf, storageAllowed, typedAddress, usable,
  type BrowserPolicy,
} from './run-browser-policy.ts';
import { SseParser } from './sse.ts';

export interface RunBrowserOptions {
  readonly log: (line: string) => void;
  readonly computerUse?: ComputerUse;
  /** The app window, where the pane is. */
  readonly window: () => BrowserWindow | null;
  /** The window shows an approval, an import review or a sign-in consent: no page sits over it then. */
  readonly decisionScreen: () => boolean;
  /** A run's browser changed: the task page shows it. */
  readonly push: (state: RunBrowserState) => void;
  /** The person picked an element with Select element: the task page puts it in their message. */
  readonly picked: (pick: RunBrowserPick) => void;
  /** Asks the person about a page's alert, confirm or prompt while they use the page; true for OK. */
  readonly askDialog: (type: string, message: string) => Promise<boolean>;
  /** The sign-ins the person imported from their own browsers (browser-sign-ins.ts), or none. */
  readonly signIns?: RunSignIns;
  /** The preload that gives a page the Local Storage imported for its origin (dist/run-storage-preload.cjs). */
  readonly storagePreload?: string;
}

/** What a run's browser needs of the imported sign-ins. */
export interface RunSignIns {
  /** The session starts with them and refreshes affected tabs after subsequent imports. */
  attach(session: Session, refresh: RefreshImportedSites): Promise<void>;
  /** The run's session closes: nothing of its clearing reaches them. */
  detach(session: Session): void;
  /** Whether a request to `host` carries the cookies of an imported site. */
  covers(host: string): boolean;
  /** The Local Storage a page of `origin` starts with, once per session; null for none. */
  storageFor(session: Session, origin: string): [string, string][] | null;
  /** A page of the session changed the Local Storage of `origin`. */
  storageChange(session: Session, origin: string, change: StorageChange): void;
}

const COMMANDS = '/internal/development/browser/commands';
const ANSWERS = '/internal/development/browser/answers';
/** Per run only: runs never take tabs from each other. */
const MAX_RUN_TABS = 8;
/** A tab's preferences; a page's new window gets them too (its session is its opener's). */
const TAB_PREFERENCES: WebPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false,
  nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true, allowRunningInsecureContent: false,
  webviewTag: false, spellcheck: false, navigateOnDragDrop: false, enableWebSQL: false, backgroundThrottling: false,
  devTools: false, safeDialogs: true, focusOnNavigation: false };
/** A run's tabs close after this long without a call or a look by the person; its sign-ins stay. */
const IDLE_MS = 30 * 60_000;
const NAVIGATION_MS = 20_000;
const ADDRESS_MS = 60_000;
/** The pointer dot: its size in the window's pixels, and how long it shows. */
const DOT = 20;
const DOT_MS = 700;
/** The commands that use the page's mouse or keys: refused while the person picks an element of the page. */
const INPUT_OPS = new Set(['click', 'hover', 'type', 'fill_form', 'press_key', 'drag', 'scroll', 'handle_dialog', 'file_upload']);

interface Tab {
  readonly id: string;
  readonly contentsId: number;
  readonly view: WebContentsView;
  /** Its contents are `cdp.contents`: the view lets go of them once a page closes itself. */
  readonly cdp: CdpTab;
  readonly load: RunBrowserLoad;
  crashed: boolean;
  /** The person took the tab over or opened it: the agent neither reads nor uses it until they give it back. */
  person: boolean;
  /** The tab whose page opened this one: it comes back when this one closes. */
  opener: string | null;
  /** What the page tried and the rules refused, for the agent's next act: a window on a site it may not open. */
  readonly notes: string[];
}

interface Run {
  readonly id: string;
  readonly session: Session;
  /** The imported sign-ins are in its session: no page loads before. */
  readonly ready: Promise<void>;
  policy: BrowserPolicy;
  readonly tabs: Map<string, Tab>;
  /** The tab the pane shows. */
  current: string | null;
  /** The tab of the agent's calls that name none: it opened or selected it last. */
  agentTab: string | null;
  lastUse: number;
  nextTab: number;
  /** What host names resolved to: whether any address is this computer or a private network. */
  readonly addresses: Map<string, { local: string | undefined; until: number }>;
}

type Answer = { text?: string; image?: string; mime?: string; page?: { tabId: string; url: string; title: string } } & Record<string, unknown>;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The agent's picture: a JPEG, its longer edge 1280 pixels at most times `scale`, 1 MiB at most. */
function picture(bytes: Buffer, scale: number): Picture {
  let image = nativeImage.createFromBuffer(bytes);
  const { width, height } = image.getSize();
  const fit = Math.min(1, 1280 / Math.max(width, height, 1));
  const full = { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)) };
  const k = fit * scale;
  if (k < 1) {
    image = image.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: 'good' });
  }
  let quality = 80;
  let jpeg = image.toJPEG(quality);
  while (jpeg.length > 1024 * 1024 && quality > 20) {
    quality -= 20;
    jpeg = image.toJPEG(quality);
  }
  const size = image.getSize();
  return { data: jpeg.toString('base64'), width: size.width, height: size.height, full };
}

/** The dot that shows where the agent pressed. */
function dotView(): View {
  const dot = new View();
  dot.setBackgroundColor('#992563EB');
  dot.setBorderRadius(DOT / 2);
  return dot;
}

function rectOf(raw: unknown): PaneRect | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 20_000 ? v : null);
  const x = n(r['x']);
  const y = n(r['y']);
  const width = n(r['width']);
  const height = n(r['height']);
  return x === null || y === null || width === null || height === null || width < 40 || height < 40 ? null : { x, y, width, height };
}

/** An address the person opens: from the address bar, or the page of View in browser whose tab has closed. */
function personAddress(value: unknown): string {
  const url = typeof value === 'string' ? typedAddress(value) : null;
  if (!url) throw new Error('Enter a web address, such as example.com or localhost:5173.');
  return url;
}

export class RunBrowserHost {
  private readonly options: RunBrowserOptions;
  private readonly runs = new Map<string, Run>();
  /** Tab by its contents' id: the app-wide handlers decide by it. */
  private readonly byContents = new Map<number, { run: string; tab: string }>();
  private readonly sharedTabs = new Map<string, { lease: string; share: UserTabShare }>();
  private readonly windowRequests = new Map<string, { lease: string; abort: AbortController }>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly prepared = new WeakSet<Session>();
  private host: BrowserWindow | null = null;
  /** The pane: the run it shows, its rectangle in the app window, the tab placed there, and whether it waits aside. */
  private pane: { run: string; rect: PaneRect; tab: Tab | null; win: BrowserWindow | null; parked: boolean } | null = null;
  private paneWatch: NodeJS.Timeout | null = null;
  private dot: View | null = null;
  private dotTimer: NodeJS.Timeout | null = null;
  private readonly dirty = new Set<string>();
  private pushTimer: NodeJS.Timeout | null = null;
  private core: CoreEndpoint | null = null;
  private request: ClientRequest | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private failures = 0;
  private readonly idle: NodeJS.Timeout;

  constructor(options: RunBrowserOptions) {
    this.options = options;
    powerMonitor.on('lock-screen', this.stopPersonalControl);
    powerMonitor.on('suspend', this.stopPersonalControl);
    this.idle = setInterval(() => this.closeIdle(), 60_000);
    this.idle.unref();
    // Every page of a run's browser asks before its own scripts run (dist/run-storage-preload.cjs): always an answer,
    // or the page waits.
    ipcMain.on(IPC.runStorageSeed, (event) => {
      try {
        event.returnValue = this.storageSeed(event);
      } catch (e) {
        this.options.log(`run browser: Local Storage for a page: ${(e as Error).message}`);
        event.returnValue = null;
      }
    });
    app.on('select-client-certificate', (event, contents, _url, _list, callback) => {
      if (!this.owns(contents)) return;
      event.preventDefault();
      callback();
    });
    app.on('certificate-error', (event, contents, url, _error, _certificate, callback) => {
      // A self-signed certificate passes only on an allowed site of this computer: a dev server's own.
      const run = this.runOf(contents);
      const site = siteOf(url);
      if (!run || !site || !localName(new URL(url).hostname) || !(run.policy.any || run.policy.sites.includes(site))) return;
      event.preventDefault();
      callback(true);
    });
  }

  // ── The core's stream ───────────────────────────────────────────────────────────────────────────────────────

  /** Follows the command stream of this core launch. The same launch again changes nothing. */
  start(core: CoreEndpoint): void {
    if (this.core && this.core.instanceNonce === core.instanceNonce && this.core.port === core.port) return;
    this.disconnect();
    this.core = core;
    this.failures = 0;
    this.connect(++this.generation);
  }

  /** The core went away. The runs' pages stay; the next commands bring their sites again. */
  disconnect(): void {
    this.stopPersonalControl();
    this.options.computerUse?.clear();
    this.generation++;
    this.core = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.request?.destroy();
    this.request = null;
  }

  /** GateRook quits or resets: every run's browser closes. */
  stop(): void {
    this.disconnect();
    this.closeAll();
    clearInterval(this.idle);
    powerMonitor.off('lock-screen', this.stopPersonalControl);
    powerMonitor.off('suspend', this.stopPersonalControl);
    if (this.host && !this.host.isDestroyed()) this.host.destroy();
    this.host = null;
  }

  private connect(generation: number): void {
    const core = this.core;
    if (!core || generation !== this.generation) return;
    let ended = false;
    const end = (why: string): void => {
      if (ended || generation !== this.generation) return;
      ended = true;
      // A retry ends every task's requests, but the person can finish their own setup in Settings.
      this.cancelTaskRequests();
      if (this.failures === 0) this.options.log(`run browser: ${why}`);
      this.request?.destroy();
      this.request = null;
      this.failures++;
      const next = ++this.generation;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect(next);
      }, Math.min(30_000, 1000 * 2 ** Math.min(this.failures - 1, 5)));
      this.retryTimer.unref();
    };
    const req = httpRequest({ host: '127.0.0.1', port: core.port, path: COMMANDS, method: 'GET', agent: false, timeout: 45_000,
      headers: {
        host: `127.0.0.1:${core.port}`,
        accept: 'text/event-stream',
        'x-gateway-auth': signRequest(core.launchSecret, 'GET', COMMANDS, Date.now(), randomBytes(16).toString('base64url')),
      } }, (res) => {
      if (generation !== this.generation) {
        res.destroy();
        return;
      }
      if (res.statusCode !== 200 || res.headers['x-gateway-instance'] !== core.instanceNonce) {
        res.destroy();
        end(`HTTP ${res.statusCode ?? 0}${res.headers['x-gateway-instance'] === core.instanceNonce ? '' : ', not our core'}`);
        return;
      }
      this.failures = 0;
      const parser = new SseParser((m) => {
        if (generation === this.generation) this.command(m.data);
      });
      res.setEncoding('utf8');
      res.socket.setTimeout(45_000, () => res.destroy(new Error('no heartbeat')));
      res.on('data', (chunk: string) => parser.push(chunk));
      res.on('close', () => end('the command stream ended'));
      res.on('error', () => undefined);
    });
    req.on('timeout', () => req.destroy(new Error('no answer')));
    req.on('error', (e) => end(e.message));
    req.end();
    this.request = req;
  }

  /** One command: those of a run one after another, each answered when it has an id. */
  private command(raw: string): void {
    let c: Record<string, unknown>;
    try {
      c = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof c !== 'object' || c === null) return;
    const id = typeof c['id'] === 'string' && c['id'].length <= 64 ? c['id'] : null;
    const key = typeof c['runId'] === 'string' ? c['runId'] : '*';
    const generation = this.generation;
    const runId = developmentRunId(c['runId']);
    const op = c['op'];
    if (op === 'close-all') this.stopPersonalControl();
    if (runId && (op === 'close' || op === 'policy')) this.cancelPersonalControl(runId);
    if (op === 'cancel-personal-control') {
      if (runId && typeof c['lease'] === 'string') this.cancelPersonalControl(runId, c['lease']);
      return;
    }
    const work = async (): Promise<void> => {
      if (generation !== this.generation) return;
      let answer: Record<string, unknown>;
      try {
        answer = { ok: true, ...(await this.handle(c)) };
      } catch (e) {
        if (!(e instanceof ToolError)) this.options.log(`run browser: ${String(c['op'])} failed: ${(e as Error).message}`);
        answer = e instanceof ToolError ? { ok: false, code: e.code, message: e.message }
          : { ok: false, code: 'unavailable', message: 'The browser couldn\'t do that.' };
      }
      const core = this.core;
      if (id && core && generation === this.generation) {
        await callCore(core, 'POST', ANSWERS, { id, ...answer }, 15_000)
          .catch((e: Error) => this.options.log(`run browser: an answer didn't reach the core: ${e.message}`));
      }
    };
    // A grant or chooser starts on receipt so that a later cancellation can always reach it.
    if (op === 'user_tab' || op === 'desktop_window') {
      void work();
      return;
    }
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work);
    this.queues.set(key, next);
    void next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
  }

  private async handle(c: Record<string, unknown>): Promise<Answer> {
    const op = c['op'];
    if (op === 'close-all') {
      this.closeAll();
      return {};
    }
    const runId = developmentRunId(c['runId']);
    if (!runId) throw new ToolError('unavailable', 'Unknown run.');
    if (op === 'close') {
      this.closeRun(runId);
      return {};
    }
    const known = this.runs.get(runId);
    if (op === 'policy' || op === 'control') {
      if (known && op === 'policy') this.apply(known, c['policy']);
      if (known && op === 'control') this.giveBack(known);
      return {};
    }
    const a = (typeof c['args'] === 'object' && c['args'] !== null ? c['args'] : {}) as Record<string, unknown>;
    if (op === 'user_tab' || op === 'desktop_window') {
      return this.personalControl(runId, op, c, a);
    }
    const run = known ?? this.newRun(runId);
    this.apply(run, c['policy']);
    run.lastUse = Date.now();
    await run.ready;
    if (op === 'tabs') return this.tabs(run, a);
    if (op === 'navigate') return this.navigate(run, a);
    // describe tells the person what an act in Ask me would do: the same tab and the same check as the act.
    const tab = this.tab(run, a['tabId']);
    const shown = tab.cdp.url();
    if (siteOf(shown) !== null && !judge(run.policy, shown, true).allow) {
      throw new ToolError('not_granted', `The tab shows ${new URL(shown).host}, which this run may not use. Ask for it `
        + 'with browser_request_access, or open an allowed page with browser_navigate.');
    }
    if (c['localOnly'] === true && !this.local(tab)) {
      throw new ToolError('not_local', 'The page is on another computer.');
    }
    const cdp = tab.cdp;
    if (cdp.selecting && INPUT_OPS.has(String(op))) {
      throw new ToolError('person_in_control', 'The person is picking an element of this page. Try again in a moment.');
    }
    switch (op) {
      case 'describe': return cdp.describe(a['refs']);
      case 'snapshot': return { text: await cdp.snapshot(a) };
      case 'find': return { text: await cdp.find(a) };
      case 'get_text': return { text: await cdp.getText(a) };
      case 'take_screenshot': {
        const shot = await cdp.screenshot(a);
        return { text: shot.text, image: shot.picture.data, mime: 'image/jpeg' };
      }
      case 'click': return this.act(run, tab, a, () => cdp.click(a));
      case 'hover': return this.act(run, tab, a, () => cdp.hover(a));
      case 'type': return this.act(run, tab, a, () => cdp.type(a));
      case 'fill_form': return this.act(run, tab, a, () => cdp.fillForm(a));
      case 'press_key': return this.act(run, tab, a, () => cdp.pressKey(a));
      case 'drag': return this.act(run, tab, a, () => cdp.drag(a));
      case 'scroll': return { text: await cdp.scroll(a) };
      case 'wait_for': return { text: await cdp.waitFor(a) };
      case 'handle_dialog': return this.act(run, tab, a, () => cdp.handleDialog(a));
      case 'file_upload': return this.act(run, tab, a, () => cdp.fileUpload(a));
      case 'evaluate': return { text: await cdp.run(a) };
      case 'console_messages': return { text: cdp.consoleMessages(a) };
      case 'network_requests': return { text: await cdp.networkRequests(a) };
      case 'resize': {
        const text = await cdp.resize(a);
        this.placePane();
        return { text };
      }
      default:
        throw new ToolError('unavailable', 'This version of GateRook\'s browser doesn\'t know that tool.');
    }
  }

  private readonly stopPersonalControl = (): void => {
    this.options.computerUse?.cancel();
    this.cancelTaskRequests();
  };

  private cancelTaskRequests(): void {
    for (const id of [...this.sharedTabs.keys(), ...this.windowRequests.keys()]) this.cancelPersonalControl(id);
  }

  private cancelPersonalControl(id: string, lease?: string): void {
    const tab = this.sharedTabs.get(id);
    if (tab && (!lease || tab.lease === lease)) {
      this.sharedTabs.delete(id);
      tab.share.close();
    }
    const window = this.windowRequests.get(id);
    if (window && (!lease || window.lease === lease)) {
      this.windowRequests.delete(id);
      window.abort.abort();
    }
  }

  private async personalControl(runId: string, op: string, command: Record<string, unknown>, args: Record<string, unknown>): Promise<Answer> {
    const lease = command['lease'];
    if (typeof lease !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(lease)) {
      throw new ToolError('not_granted', 'A current task grant is required.');
    }
    const action = args['action'];
    const grant = this.sharedTabs.get(runId);
    if (op === 'user_tab' && action === 'release') {
      this.cancelPersonalControl(runId, lease);
      return { text: 'Tab sharing ended.' };
    }
    if (!this.options.window() || this.options.decisionScreen() || powerMonitor.getSystemIdleState(1) === 'locked') {
      this.cancelPersonalControl(runId);
      throw new ToolError('unavailable', 'Return to the task in the unlocked GateRook window and try again.');
    }
    const expiresAt = command['expiresAt'];
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
      this.cancelPersonalControl(runId, lease);
      throw new ToolError('not_granted', 'The authorization for this task has expired.');
    }
    const policy = policyOf(command['policy'], NO_SITES);
    if (!policy) throw new ToolError('not_granted', 'The current task policy is missing.');
    const rawLabel = command['taskLabel'];
    const label = typeof rawLabel === 'string' ? rawLabel.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100) : '';
    if (op === 'desktop_window') {
      if (this.windowRequests.has(runId)) throw new ToolError('busy', 'Finish the previous window request first.');
      const abort = new AbortController();
      this.windowRequests.set(runId, { lease, abort });
      const base = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'dist');
      const remaining = Math.max(1, Math.min(115_000, expiresAt - Date.now()));
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(remaining)]);
      try {
        const use = this.options.computerUse;
        if (!use) throw new ToolError('unavailable', 'Computer Use requires macOS.');
        if (action !== 'screenshot') validateWindowAction(action, args['button']);
        if (Object.keys(args).length !== (action === 'press_button' ? 2 : 1)) {
          throw new ToolError('invalid_request', 'Only the person can select a display or window.');
        }
        await use.prepare(runId, action === 'screenshot' ? 'screen' : 'control', signal);
        if (signal.aborted || !this.options.window() || this.options.decisionScreen()
            || powerMonitor.getSystemIdleState(1) === 'locked') throw new ToolError('cancelled', 'The task request ended.');
        if (action === 'screenshot') {
          const shot = await use.capture(runId, signal, label, expiresAt);
          if (signal.aborted || !this.options.window() || this.options.decisionScreen()
              || powerMonitor.getSystemIdleState(1) === 'locked') throw new ToolError('cancelled', 'Screen sharing ended.');
          return shot;
        }
        return { text: await manageRunWindow(join(base, 'native', 'gaterook-window'), runId, action, signal, label, args['button'], expiresAt) };
      }
      finally { if (this.windowRequests.get(runId)?.lease === lease) this.windowRequests.delete(runId); }
    }
    if (action === 'connect') {
      if (!policy.any && !policy.sites.some(s => s.startsWith('https://'))) {
        throw new ToolError('not_granted', 'Ask for the HTTPS site with browser_request_access before connecting a tab.');
      }
      if (grant) this.cancelPersonalControl(runId, grant.lease);
      const share = new UserTabShare(origin => judge(policy, origin, true).allow,
        (origin, values, _signal, authorized) => this.importPreferences(runId, origin, values, authorized), expiresAt);
      this.sharedTabs.set(runId, { lease, share });
      share.stopped.signal.addEventListener('abort', () => {
        if (this.sharedTabs.get(runId)?.share === share) this.sharedTabs.delete(runId);
      }, { once: true });
      let copied: string | null = null;
      try {
        await share.pair(async (link, signal) => {
          await this.promptForTab(runId, label, link, signal);
          copied = link;
        });
      } finally {
        if (copied && clipboard.readText() === copied) clipboard.clear();
      }
      return { text: 'The person connected a browser tab for this task.' };
    }
    if (!grant || grant.lease !== lease || !grant.share.origin || !judge(policy, grant.share.origin, true).allow) {
      this.cancelPersonalControl(runId, lease);
      throw new ToolError('not_granted', 'Ask the person to connect the tab again.');
    }
    return { text: await grant.share.act(action, args['ref']) };
  }

  private async promptForTab(id: string, label: string, link: string, signal: AbortSignal): Promise<void> {
    const win = this.options.window();
    if (!win) throw new ToolError('unavailable', 'Open the GateRook task window first.');
    while (!signal.aborted && !win.isDestroyed()) {
      const answer = await dialog.showMessageBox(win, {
        type: 'question', title: 'GateRook', message: 'Share a browser tab with this task?',
        detail: (label && label !== id ? label + ' (' + id + ')' : id) + '\n\nCopy the one-time pairing link, then open GateRook Task Browser '
          + 'on the HTTPS tab you want to share. The task can scroll and read visible same-site link labels. '
          + 'Opening a link needs your approval in the extension. Closing its popup ends sharing.\n\n'
          + 'For first-time setup, load the bundled extension from the extension folder in your browser.',
        buttons: ['Cancel', 'Copy pairing link', 'Show extension folder'], defaultId: 0, cancelId: 0, signal,
      });
      if (signal.aborted || answer.response === 0) break;
      if (answer.response === 1) {
        clipboard.writeText(link);
        return;
      }
      const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
      const error = await shell.openPath(join(root, 'browser-extension'));
      if (error) throw new ToolError('unavailable', 'The bundled browser extension folder could not be opened.');
    }
    throw new ToolError('declined', 'Tab sharing was cancelled.');
  }

  private async importPreferences(id: string, origin: string, values: Preferences, authorized: () => boolean): Promise<void> {
    const run = this.runs.get(id);
    const tab = run && [...run.tabs.values()].find(t => !t.person && !t.crashed && siteOf(t.cdp.url()) === origin);
    if (!run || !tab) throw new Error('Open the same site in the task browser first.');
    const permitted = (): boolean => authorized() && this.runs.get(id) === run && run.tabs.get(tab.id) === tab
      && !tab.person && !tab.crashed && judge(run.policy, origin, true).allow && siteOf(tab.cdp.url()) === origin;
    if (await copyTabPreferences(tab.cdp.contents, origin, values, permitted) && permitted()) {
      this.refreshImported(run, (url, person) => !person && url.origin === origin && authorized());
    }
  }

  private refreshImported(run: Run, matches: (url: URL, person: boolean) => boolean): void {
    for (const tab of run.tabs.values()) {
      tab.load.refreshAfterImport(url => run.tabs.get(tab.id) === tab && !tab.crashed && matches(url, tab.person)
        && judge(run.policy, url.href, true, undefined, tab.person).allow);
    }
  }

  /**
   * The sites of a command: a tab on a site the run no longer may open closes. A page the person went to on a site the
   * run never had stays: the agent can't use it anyway.
   */
  private apply(run: Run, raw: unknown): void {
    const policy = policyOf(raw, run.policy);
    if (!policy) return;
    const before = run.policy;
    run.policy = policy;
    for (const tab of [...run.tabs.values()]) {
      const url = tab.cdp.url();
      if (siteOf(url) !== null && judge(before, url, true).allow && !judge(policy, url, true).allow) this.closeTab(run, tab.id);
    }
  }

  private local(tab: Tab): boolean {
    try {
      return localName(new URL(tab.cdp.url()).hostname);
    } catch {
      return false;
    }
  }

  // ── Runs and tabs ───────────────────────────────────────────────────────────────────────────────────────────

  private newRun(id: string): Run {
    const s = session.fromPartition(`gw-run-${id}`);
    const signIns = this.options.signIns;
    const ready = signIns ? signIns.attach(s, matches => {
      const current = this.runs.get(id);
      if (current) this.refreshImported(current, url => matches(url.hostname));
    }).catch((e: Error) => this.options.log(`run browser: sign-ins for ${id}: ${e.message}`)) : Promise.resolve();
    const run: Run = { id, session: s, ready, policy: NO_SITES, tabs: new Map(), current: null, agentTab: null, lastUse: Date.now(),
      nextTab: 1, addresses: new Map() };
    if (!this.prepared.has(s)) {
      this.prepared.add(s);
      s.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      s.setPermissionCheckHandler(() => false);
      s.setDevicePermissionHandler(() => false);
      s.setDisplayMediaRequestHandler((_request, callback) => callback({}));
      s.setSpellCheckerEnabled(false);
      s.on('will-download', (event) => event.preventDefault());
      // Chromium's own user agent: the pages needn't know the app.
      s.setUserAgent(s.getUserAgent().replace(/\s(?:Electron|GateRook[^/]*)\/\S+/g, ''));
      // A page's main frame asks for the Local Storage imported for its origin before its own scripts run.
      if (signIns && this.options.storagePreload) {
        s.registerPreloadScript({ type: 'frame', id: 'gaterook-run-storage', filePath: this.options.storagePreload });
      }
    }
    // Set again for each new run of the same id: the handlers read this run.
    s.webRequest.onBeforeRequest((details, callback) => {
      const current = this.runs.get(id);
      const tab = details.resourceType === 'mainFrame';
      const finish = (address?: string): void => {
        const t = current ? this.tabOf(current, details.webContentsId) : undefined;
        const verdict = judge(current?.policy ?? NO_SITES, details.url, tab, address, t?.person === true);
        if (!verdict.allow && tab && t) t.cdp.refusedHost = verdict.host;
        callback({ cancel: !verdict.allow });
      };
      if (!current || !needsAddress(current.policy, details.url, tab)) {
        finish();
        return;
      }
      void this.address(current, new URL(details.url).hostname).then(finish, () => finish());
    });
    // The cookies of a site the person imported go only to the sites the run may use, and with the person's own pages:
    // a page on an allowed site can't make the agent's tab send them to another site (an embedded frame, an image).
    s.webRequest.onBeforeSendHeaders((details, callback) => {
      const current = this.runs.get(id);
      const name = Object.keys(details.requestHeaders).find((k) => k.toLowerCase() === 'cookie');
      if (!current || !signIns || !name || this.mayCarry(current, details.url, details.webContentsId, signIns)) {
        callback({});
        return;
      }
      const headers = { ...details.requestHeaders };
      delete headers[name];
      callback({ requestHeaders: headers });
    });
    // Electron reports the server's address only for redirects; a tab's responses report theirs over CDP (newTab).
    s.webRequest.onBeforeRedirect((details) => void this.rebound(id, details.url, details.ip, details.webContentsId));
    this.runs.set(id, run);
    return run;
  }

  /** Whether a request may carry its cookies: not one of an imported site, a site the run may use, or the person's page. */
  private mayCarry(run: Run, url: string, contentsId: number | undefined, signIns: RunSignIns): boolean {
    let host: string;
    try {
      host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    } catch {
      return false;
    }
    if (!signIns.covers(host)) return true;
    const site = siteOf(url);
    if (run.policy.any || (site !== null && run.policy.sites.includes(site))) return true;
    return this.tabOf(run, contentsId)?.person === true;
  }

  /**
   * What the run storage preload of a page gets: the Local Storage imported for the page's origin, for a run tab's own
   * main frame on a site it may have it (seedOrigin); null for anything else, a page of another session included.
   */
  private storageSeed(event: IpcMainEvent): [string, string][] | null {
    const signIns = this.options.signIns;
    const at = this.byContents.get(event.sender.id);
    const run = at ? this.runs.get(at.run) : undefined;
    const tab = run && at ? run.tabs.get(at.tab) : undefined;
    const frame = event.senderFrame;
    if (!signIns || !run || !tab || !frame) return null;
    const origin = seedOrigin({ url: frame.url, origin: frame.origin, main: frame.parent === null && frame === event.sender.mainFrame },
      run.policy, tab.person, (host) => signIns.covers(host));
    return origin ? signIns.storageFor(run.session, origin) : null;
  }

  /** A page of a tab changed an origin's Local Storage: kept for an imported site the tab may have it of. */
  private storageChanged(run: Run, tab: Tab, origin: string, change: StorageChange): void {
    const signIns = this.options.signIns;
    if (!signIns || this.runs.get(run.id) !== run || !storageAllowed(run.policy, origin, tab.person, (host) => signIns.covers(host))) return;
    signIns.storageChange(run.session, origin, change);
  }

  /** Whether a host name resolves to this computer or a private network: that address, or undefined. */
  private async address(run: Run, host: string): Promise<string | undefined> {
    const known = run.addresses.get(host);
    if (known && known.until > Date.now()) return known.local;
    const { endpoints } = await run.session.resolveHost(host);
    const local = endpoints.map((e) => e.address).find((a) => localAddress(a));
    run.addresses.set(host, { local, until: Date.now() + ADDRESS_MS });
    if (run.addresses.size > 500) run.addresses.delete(run.addresses.keys().next().value as string);
    return local;
  }

  /**
   * A public name answered from this computer or a private network (DNS rebinding): the tab closes. Not behind a
   * proxy, whose own address is what the response reports.
   */
  private async rebound(id: string, url: string, ip: string | undefined, contentsId: number | undefined): Promise<void> {
    const run = this.runs.get(id);
    const site = siteOf(url);
    if (!run || !ip || !site || run.policy.any || run.policy.sites.includes(site) || !localAddress(ip)) return;
    if (localName(new URL(url).hostname) || (await run.session.resolveProxy(url)) !== 'DIRECT') return;
    const tab = this.tabOf(run, contentsId);
    if (!tab) return;
    this.options.log(`run browser: ${new URL(url).hostname} answered from a local address; the tab closed`);
    this.closeTab(run, tab.id);
  }

  private tabOf(run: Run, contentsId: number | undefined): Tab | undefined {
    const at = contentsId === undefined ? undefined : this.byContents.get(contentsId);
    return at && at.run === run.id ? run.tabs.get(at.tab) : undefined;
  }

  private runOf(contents: WebContents | null | undefined): Run | undefined {
    const at = contents ? this.byContents.get(contents.id) : undefined;
    return at ? this.runs.get(at.run) : undefined;
  }

  /** Whether a web contents is a tab of a run's browser. */
  owns(contents: WebContents | null | undefined): boolean {
    return !!contents && this.byContents.has(contents.id);
  }

  private hostWindow(): BrowserWindow {
    if (this.host && !this.host.isDestroyed()) return this.host;
    this.host = new BrowserWindow({ show: false, width: 1280, height: 800, title: 'GateRook browser', skipTaskbar: true,
      focusable: false, paintWhenInitiallyHidden: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false } });
    return this.host;
  }

  /** Why the run can't have another tab, or null. */
  private full(run: Run): string | null {
    return run.tabs.size >= MAX_RUN_TABS ? `This run has ${MAX_RUN_TABS} tabs, the most it may have. Close one with browser_tabs.` : null;
  }

  /**
   * A new tab: the person's, which the pane shows, or the agent's own, its tab from now on, which the pane shows unless
   * the person uses the page there.
   */
  private async newTab(run: Run, person = false): Promise<Tab> {
    const full = this.full(run);
    if (full) throw new ToolError('too_many_tabs', full);
    const tab = this.makeTab(run, person);
    try {
      await tab.cdp.contents.loadURL('about:blank');
      await tab.cdp.attach();
    } catch (e) {
      this.closeTab(run, tab.id);
      throw new ToolError('unavailable', `The tab couldn't be made: ${(e as Error).message}`);
    }
    if (!person) run.agentTab = tab.id;
    if (person || !this.personShown(run)) this.select(run, tab.id);
    this.changed(run.id);
    return tab;
  }

  private select(run: Run, id: string): void {
    run.current = id;
    if (this.pane?.run === run.id) this.placePane();
  }

  /** Whether the pane shows a page the person uses: the agent's tabs then stay out of their way. */
  private personShown(run: Run): boolean {
    return run.current !== null && run.tabs.get(run.current)?.person === true;
  }

  /**
   * A page opens a window. On an address its tab may go to, the window becomes a tab of the run in the contents
   * Chromium made for it, so it keeps its opener; a window of the person's tab is theirs and comes to the front.
   * Otherwise the agent hears of it after its act.
   */
  private openWindow(run: Run, opener: Tab, url: string, disposition: string): WindowOpenHandlerResponse {
    const person = opener.person;
    const verdict = judge(run.policy, url, true, undefined, person);
    const full = this.full(run);
    if (!verdict.allow || full !== null || this.runs.get(run.id) !== run) {
      opener.notes.push(!verdict.allow ? `The page tried to open a window on ${verdict.host || url.slice(0, 200)}, which `
        + 'this run may not open. Ask for it with browser_request_access.' : `The page's new window didn't open: ${full ?? 'the browser closed.'}`);
      return { action: 'deny' };
    }
    return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: TAB_PREFERENCES },
      createWindow: (options) => this.adopt(run, opener, options, url, person && disposition !== 'background-tab') };
  }

  private adopt(run: Run, opener: Tab, options: BrowserWindowConstructorOptions, url: string, select: boolean): WebContents {
    // shortcut: without the contents Chromium made (a window without its opener), the page loads in contents of our own.
    const guest = (options as { webContents?: WebContents }).webContents;
    const tab = this.makeTab(run, opener.person, guest);
    tab.opener = opener.id;
    const contents = tab.cdp.contents;
    void (async () => {
      if (!guest) await contents.loadURL('about:blank');
      await tab.cdp.attach();
    })().then(() => {
      if (!guest) void tab.load.open(url).catch(() => undefined);
    }, () => this.closeTab(run, tab.id));
    if (select) this.select(run, tab.id);
    this.changed(run.id);
    return contents;
  }

  /** A tab in new contents of the run's session, or in `guest`: the contents Chromium made for a page's new window. */
  private makeTab(run: Run, person: boolean, guest?: WebContents): Tab {
    const view = guest ? new WebContentsView({ webContents: guest })
      : new WebContentsView({ webPreferences: { ...TAB_PREFERENCES, session: run.session } });
    const contents = view.webContents;
    const id = `t${run.nextTab++}`;
    const cdp = new CdpTab(contents, { picture, changed: () => this.dialogChanged(run.id, id),
      responded: (url, ip) => void this.rebound(run.id, url, ip, contents.id),
      mayUse: (url) => usable(run.policy, url),
      person: () => tab.person,
      pointed: (x, y) => this.pointAt(tab, x, y),
      picked: (pick) => this.options.picked({ runId: run.id, tabId: id, ...pick }),
      ...(this.options.signIns ? { storage: (origin: string, change: StorageChange) => this.storageChanged(run, tab, origin, change) } : {}) });
    const tab: Tab = { id, contentsId: contents.id, view, cdp, load: new RunBrowserLoad(contents),
      crashed: false, person, opener: null, notes: [] };
    run.tabs.set(id, tab);
    this.byContents.set(contents.id, { run: run.id, tab: id });
    contents.setAudioMuted(true);
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    contents.setWindowOpenHandler(({ url, disposition }) => this.openWindow(run, tab, url, disposition));
    // A popup that closes itself (a sign-in that finished) leaves the run.
    contents.once('destroyed', () => this.closeTab(run, id));
    // A page's dialog waits for the debugger (the agent) or the person; Electron's own message box never shows.
    const emitter = contents as unknown as NodeJS.EventEmitter;
    emitter.removeAllListeners('-run-dialog');
    emitter.on('-run-dialog', () => undefined);
    contents.on('will-prevent-unload', (event) => event.preventDefault());
    // While the agent has the tab, the person's mouse and keys don't reach it; their pointer does while they pick an
    // element (the page's inspect overlay takes the click), and Escape stops picking.
    const agentHas = (): boolean => !tab.person && cdp.injecting === 0;
    contents.on('before-mouse-event', (event) => {
      if (agentHas() && !cdp.selecting) event.preventDefault();
    });
    contents.on('before-input-event', (event, input) => {
      if (cdp.selecting && input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        void cdp.inspect(false).catch(() => undefined);
      } else if (agentHas()) {
        event.preventDefault();
      }
    });
    contents.on('render-process-gone', () => {
      tab.crashed = true;
      this.changed(run.id);
    });
    for (const name of ['did-navigate', 'did-fail-load', 'did-navigate-in-page', 'page-title-updated',
      'did-start-loading', 'did-stop-loading'] as const) {
      contents.on(name as 'did-stop-loading', () => this.changed(run.id));
    }
    this.hostWindow().contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: cdp.viewport.width, height: cdp.viewport.height });
    return tab;
  }

  /** The tab an agent's call names, else the agent's own; never one the person uses. */
  private tab(run: Run, tabId: unknown): Tab {
    const id = typeof tabId === 'string' ? tabId : run.agentTab;
    const tab = id ? run.tabs.get(id) : undefined;
    if (!tab) {
      throw new ToolError('no_tab', typeof tabId === 'string' ? `There is no tab ${tabId}. List them with browser_tabs.`
        : 'No page is open. Open one with browser_navigate.');
    }
    if (tab.person) {
      throw new ToolError('person_in_control', `The person is using tab ${tab.id}; it is yours again once they give it `
        + 'back. Go on in a tab of your own: browser_navigate without a tabId opens one.');
    }
    if (tab.crashed) throw new ToolError('tab_crashed', 'The page crashed. Load it again with browser_navigate.');
    return tab;
  }

  private closeTab(run: Run, id: string): void {
    const tab = run.tabs.get(id);
    if (!tab) return;
    run.tabs.delete(id);
    this.byContents.delete(tab.contentsId);
    if (this.pane?.tab === tab) this.pane.tab = null;
    for (const w of [this.host, this.options.window()]) {
      if (w && !w.isDestroyed()) w.contentView.removeChildView(tab.view);
    }
    if (!tab.cdp.contents.isDestroyed()) tab.cdp.contents.close();
    if (run.current === id) {
      run.current = tab.opener !== null && run.tabs.has(tab.opener) ? tab.opener : [...run.tabs.keys()].at(-1) ?? null;
      if (this.pane?.run === run.id) this.placePane();
    }
    if (run.agentTab === id) {
      const opener = tab.opener !== null ? run.tabs.get(tab.opener) : undefined;
      run.agentTab = opener && !opener.person ? opener.id : [...run.tabs.values()].filter((t) => !t.person).at(-1)?.id ?? null;
    }
    this.changed(run.id);
  }

  /** Closes the run's browser: its tabs, its sign-ins and its sites. */
  closeRun(id: string): void {
    this.cancelPersonalControl(id);
    this.options.computerUse?.forget(id);
    const run = this.runs.get(id);
    if (!run) return;
    for (const tabId of [...run.tabs.keys()]) this.closeTab(run, tabId);
    this.runs.delete(id);
    if (this.pane?.run === id) this.hidePane();
    this.options.signIns?.detach(run.session);
    void Promise.all([run.session.clearStorageData(), run.session.clearCache(), run.session.clearAuthCache(),
      run.session.clearHostResolverCache()]).catch((e: Error) => this.options.log(`run browser: clearing ${id}: ${e.message}`));
    this.changed(id);
  }

  closeAll(): void {
    this.stopPersonalControl();
    this.options.computerUse?.clear();
    for (const id of [...this.runs.keys()]) this.closeRun(id);
  }

  private closeIdle(): void {
    const now = Date.now();
    for (const run of this.runs.values()) {
      if (run.tabs.size > 0 && this.pane?.run !== run.id && now - run.lastUse > IDLE_MS) {
        for (const tabId of [...run.tabs.keys()]) this.closeTab(run, tabId);
      }
    }
  }

  // ── Tools that are about tabs ──────────────────────────────────────────────────────────────────────────────

  private list(run: Run): string {
    if (run.tabs.size === 0) return 'No tabs are open.';
    return [...run.tabs.values()].map((t) => `- ${t.id}${t.id === run.agentTab ? ' (current)' : ''}${t.person
      ? ' (the person\'s)' : ''}: ${t.cdp.title() || 'Untitled'} ${t.cdp.url()}${t.crashed ? ' (crashed)' : ''}`).join('\n');
  }

  private page(tab: Tab): { tabId: string; url: string; title: string } {
    return { tabId: tab.id, url: tab.cdp.url(), title: tab.cdp.title() };
  }

  private async tabs(run: Run, a: Record<string, unknown>): Promise<Answer> {
    switch (a['action']) {
      case 'new': {
        const tab = await this.newTab(run);
        if (typeof a['url'] === 'string' && a['url']) await this.load(tab, a['url']);
        return { text: this.list(run), page: this.page(tab) };
      }
      case 'select': {
        const tab = this.tab(run, a['tabId']);
        run.agentTab = tab.id;
        if (!this.personShown(run)) this.select(run, tab.id);
        this.changed(run.id);
        return { text: this.list(run) };
      }
      case 'close':
        this.closeTab(run, this.tab(run, a['tabId']).id);
        return { text: this.list(run) };
      default:
        return { text: this.list(run) };
    }
  }

  private async navigate(run: Run, a: Record<string, unknown>): Promise<Answer> {
    // A crashed tab loads again. Without a tabId, a tab the person took from the agent leaves it a new one of its own.
    const named = typeof a['tabId'] === 'string';
    let tab = run.tabs.get(named ? String(a['tabId']) : run.agentTab ?? '');
    if (named && (!tab || tab.person)) this.tab(run, a['tabId']);
    if (tab?.person) tab = undefined;
    tab ??= await this.newTab(run);
    tab.crashed = false;
    let slow = false;
    if (typeof a['url'] === 'string' && a['url']) {
      slow = await this.load(tab, a['url']);
    } else {
      const contents = tab.cdp.contents;
      const history = contents.navigationHistory;
      tab.cdp.refusedHost = null;
      if (a['action'] === 'back' && history.canGoBack()) history.goBack();
      else if (a['action'] === 'forward' && history.canGoForward()) history.goForward();
      else if (a['action'] === 'reload') tab.load.reload();
      else throw new ToolError('not_found', `There is no page to go ${String(a['action'])} to.`);
      slow = !(await this.settled(tab, NAVIGATION_MS));
    }
    const cdp = tab.cdp;
    return { text: `${cdp.url()}\nTitle: ${cdp.title()}${cdp.status ? `\nHTTP ${cdp.status}` : ''}${slow
      ? '\nThe page is still loading after 20 seconds.' : ''}`, page: this.page(tab) };
  }

  /** Opens `url` in the tab; true when it still loads after the time a navigation gets. */
  private async load(tab: Tab, url: string): Promise<boolean> {
    const cdp = tab.cdp;
    cdp.refusedHost = null;
    cdp.status = null;
    const outcome = await Promise.race([tab.load.open(url).then(() => null, (e: Error & { code?: string }) => e),
      sleep(NAVIGATION_MS).then(() => 'slow' as const)]);
    if (outcome === 'slow') return true;
    if (outcome instanceof Error) {
      if (cdp.refusedHost !== null) {
        throw new ToolError('not_granted', `The page went to ${cdp.refusedHost}, which this run may not open. Ask for it `
          + 'with browser_request_access.');
      }
      if (outcome.code !== 'ERR_ABORTED') {
        throw new ToolError('load_failed', `The page didn't load: ${outcome.code ?? outcome.message.slice(0, 200)}.`);
      }
    }
    return false;
  }

  /** Waits until the tab stops loading; false when it still loads after `ms`. */
  private async settled(tab: Tab, ms: number): Promise<boolean> {
    const contents = tab.cdp.contents;
    await sleep(100);
    if (contents.isDestroyed() || !contents.isLoading()) return true;
    return Promise.race([new Promise<boolean>((resolve) => contents.once('did-stop-loading', () => resolve(true))),
      sleep(ms).then(() => false)]);
  }

  /** An act, and in a few lines what changed: where the page went, a new tab, a dialog, new console errors. */
  private async act(run: Run, tab: Tab, a: Record<string, unknown>, act: () => Promise<string>): Promise<Answer> {
    const url = tab.cdp.url();
    const tabs = new Set(run.tabs.keys());
    const errors = tab.cdp.errors;
    tab.cdp.refusedHost = null;
    tab.notes.length = 0;
    const lines = [await act()];
    await sleep(300);
    if (!tab.cdp.dialog) await this.settled(tab, 5000);
    if (tab.cdp.refusedHost !== null) {
      lines.push(`The page tried to go to ${tab.cdp.refusedHost}, which this run may not open. Ask for it with `
        + 'browser_request_access; browser_navigate with action back returns to the page.');
    }
    lines.push(...tab.notes.splice(0));
    if (tab.cdp.url() !== url) lines.push(`The page went to ${tab.cdp.url()}.`);
    for (const [id, t] of run.tabs) if (!tabs.has(id)) lines.push(`A new tab opened: ${id} ${t.cdp.url()}.`);
    if (tab.cdp.dialog) {
      lines.push(`A ${tab.cdp.dialog.type} opened: ${JSON.stringify(tab.cdp.dialog.message)}. Answer it with browser_handle_dialog.`);
    }
    const more = tab.cdp.errors - errors;
    if (more > 0) lines.push(`${more} new console error${more === 1 ? '' : 's'}: see browser_console_messages.`);
    if (a['snapshot'] === true && !tab.cdp.dialog) lines.push('', await tab.cdp.snapshot({}));
    return { text: lines.join('\n') };
  }

  // ── Control ─────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The person gives back that tab, or every tab of the run they use. An agent left without a tab of its own gets the
   * page the pane shows; otherwise the pane shows the agent's tab, unless the person still uses the page there.
   */
  private giveBack(run: Run, only?: Tab): void {
    const given = [...(only ? [only] : run.tabs.values())].filter((t) => t.person);
    if (given.length === 0) return;
    for (const tab of given) tab.person = false;
    const own = run.agentTab ? run.tabs.get(run.agentTab) : undefined;
    if (!own || own.person) run.agentTab = run.current !== null && !run.tabs.get(run.current)?.person ? run.current : given[0]!.id;
    else if (run.current !== own.id && !this.personShown(run)) this.select(run, own.id);
    const win = this.options.window();
    if (win && !win.isDestroyed()) win.webContents.focus();
    this.changed(run.id);
  }

  /** A page's dialog in the person's tab goes to them; the agent answers its own with handle_dialog. */
  private dialogChanged(runId: string, tabId: string): void {
    this.changed(runId);
    const tab = this.runs.get(runId)?.tabs.get(tabId);
    if (tab?.person && tab.cdp.dialog) void this.askPerson(tab);
  }

  private async askPerson(tab: Tab): Promise<void> {
    const d = tab.cdp.dialog;
    if (!d) return;
    const accept = await this.options.askDialog(d.type, d.message);
    if (tab.cdp.dialog === d) await tab.cdp.handleDialog({ accept }).catch(() => undefined);
  }

  // ── The pane ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Only the app window can ask for the run's current page while the drawer is closed. */
  readonly preview = runBrowserPreviews((id) => {
    if (this.pane || this.options.decisionScreen()) return undefined;
    const run = this.runs.get(id);
    return run?.current ? run.tabs.get(run.current) : undefined;
  });

  /**
   * The task page shows a run's browser in `rect`, or stops (null). `parked` while something of the page lies over the
   * pane: the page waits beside the window, and the person keeps control if they have it. Answers the run's browser,
   * or null for none.
   */
  show(runId: unknown, rect: unknown, parked: unknown = false): RunBrowserState | null {
    const id = developmentRunId(runId);
    const run = id ? this.runs.get(id) : undefined;
    const r = rectOf(rect);
    if (!run || !r || this.options.decisionScreen()) {
      if (this.pane && (!id || this.pane.run === id)) this.hidePane();
      return run ? this.state(run) : null;
    }
    if (this.pane && this.pane.run !== run.id) this.hidePane();
    if (this.pane) Object.assign(this.pane, { rect: r, parked: parked === true });
    else this.pane = { run: run.id, rect: r, tab: null, win: null, parked: parked === true };
    run.lastUse = Date.now();
    this.placePane();
    this.paneWatch ??= setInterval(() => {
      if (this.pane && this.options.decisionScreen()) this.hidePane();
    }, 500);
    return this.state(run);
  }

  /** Puts the pane's run's current tab over the pane, scaled to fit, and the tab that was there back. */
  private placePane(): void {
    const pane = this.pane;
    const win = this.options.window();
    if (!pane || !win || win.isDestroyed()) return;
    const run = this.runs.get(pane.run);
    const tab = run?.current ? run.tabs.get(run.current) ?? null : null;
    const moved = pane.tab !== tab || pane.win !== win;
    if (pane.tab && moved) this.unplace(pane.tab);
    pane.tab = tab;
    pane.win = tab ? win : null;
    if (!tab) return;
    const vp = tab.cdp.viewport;
    // The rectangle is in the task page's CSS pixels; the window's zoom makes them larger or smaller than its own.
    const zoom = win.webContents.getZoomFactor();
    const rect = { x: pane.rect.x * zoom, y: pane.rect.y * zoom, width: pane.rect.width * zoom, height: pane.rect.height * zoom };
    const scale = Math.min(1, rect.width / vp.width, rect.height / vp.height);
    const width = Math.floor(vp.width * scale);
    const height = Math.floor(vp.height * scale);
    // Only a tab new to the pane changes windows: moving it on every call would take the keyboard from the person.
    if (moved) {
      this.hostWindow().contentView.removeChildView(tab.view);
      win.contentView.addChildView(tab.view);
    }
    // Parked, the page waits beside the window, still painting, so it comes back at once.
    const bounds = { x: pane.parked ? -20_000 : Math.round(rect.x + (rect.width - width) / 2), y: Math.round(rect.y), width, height };
    const b = tab.view.getBounds();
    if (b.x !== bounds.x || b.y !== bounds.y || b.width !== bounds.width || b.height !== bounds.height) tab.view.setBounds(bounds);
    if (pane.parked) this.hideDot();
    if (tab.cdp.scale !== scale) {
      tab.cdp.scale = scale;
      void tab.cdp.emulate().catch(() => undefined);
    }
  }

  /** A tab goes back to the hidden window at its own size; picking an element there stops. */
  private unplace(tab: Tab): void {
    const win = this.options.window();
    this.hideDot();
    if (win && !win.isDestroyed()) win.contentView.removeChildView(tab.view);
    if (tab.cdp.contents.isDestroyed()) return;
    void tab.cdp.inspect(false).catch(() => undefined);
    this.hostWindow().contentView.addChildView(tab.view);
    tab.view.setBounds({ x: 0, y: 0, width: tab.cdp.viewport.width, height: tab.cdp.viewport.height });
    tab.cdp.scale = 1;
    void tab.cdp.emulate().catch(() => undefined);
  }

  /** The pane closes: its tab goes back, and a person who had taken over gives the page back. */
  hidePane(): void {
    const pane = this.pane;
    this.pane = null;
    if (this.paneWatch) clearInterval(this.paneWatch);
    this.paneWatch = null;
    if (!pane) return;
    if (pane.tab) this.unplace(pane.tab);
    const run = this.runs.get(pane.run);
    if (run) this.giveBack(run);
  }

  /** The agent presses at (x, y) of a tab's viewport: while the pane shows that tab, a dot marks the place a moment. */
  private pointAt(tab: Tab, x: number, y: number): void {
    const win = this.options.window();
    if (this.pane?.tab !== tab || this.pane.parked || !win || win.isDestroyed()) return;
    const b = tab.view.getBounds();
    this.dot ??= dotView();
    // Added again, it comes on top of the page.
    win.contentView.addChildView(this.dot);
    this.dot.setBounds({ x: Math.round(b.x + x * tab.cdp.scale - DOT / 2), y: Math.round(b.y + y * tab.cdp.scale - DOT / 2),
      width: DOT, height: DOT });
    if (this.dotTimer) clearTimeout(this.dotTimer);
    this.dotTimer = setTimeout(() => this.hideDot(), DOT_MS);
  }

  private hideDot(): void {
    if (this.dotTimer) clearTimeout(this.dotTimer);
    this.dotTimer = null;
    const win = this.options.window();
    if (this.dot && win && !win.isDestroyed()) win.contentView.removeChildView(this.dot);
  }

  /**
   * What the person does in the pane; `value` is the tab of select-tab and close-tab, the address of navigate and
   * open. An address the person opens goes to a tab of theirs, never to one of the agent's, and the agent's sites stay
   * the core's to grant: navigate loads it in the tab the pane shows when that one is theirs, open and any other case in
   * a new one. Either starts the run's browser when main has none for it, as after a restart of the app. Take over and
   * Give back are about the tab the pane shows.
   */
  async action(runId: unknown, action: unknown, value?: unknown): Promise<RunBrowserState | null> {
    const id = developmentRunId(runId);
    const opens = action === 'navigate' || action === 'open';
    const url = opens ? personAddress(value) : '';
    const run = id ? this.runs.get(id) ?? (opens ? this.newRun(id) : undefined) : undefined;
    if (!run) return null;
    await run.ready;
    const tab = run.current ? run.tabs.get(run.current) : undefined;
    const contents = tab && !tab.cdp.contents.isDestroyed() ? tab.cdp.contents : null;
    const tabId = value;
    run.lastUse = Date.now();
    switch (action) {
      case 'navigate':
      case 'open': {
        const reuse = action === 'navigate' && tab?.person && !tab.crashed ? tab : null;
        if (!reuse && this.full(run)) throw new Error('The browser has as many tabs as it may have. Close one, then try again.');
        const target = reuse ?? await this.newTab(run, true);
        target.cdp.refusedHost = null;
        void target.load.open(url).catch(() => undefined);
        break;
      }
      case 'select-element':
        if (tab && !tab.crashed) await tab.cdp.inspect(!tab.cdp.selecting);
        break;
      case 'back':
        if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        break;
      case 'forward':
        if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        break;
      case 'reload':
        if (contents) tab?.load.reload();
        break;
      case 'select-tab':
        if (typeof tabId === 'string' && run.tabs.has(tabId)) {
          run.current = tabId;
          if (this.pane?.run === run.id) this.placePane();
        }
        break;
      case 'close-tab':
        if (typeof tabId === 'string') this.closeTab(run, tabId);
        break;
      case 'take-over':
        if (!tab) break;
        tab.person = true;
        contents?.focus();
        if (tab.cdp.dialog) void this.askPerson(tab);
        break;
      case 'give-back':
        if (tab) this.giveBack(run, tab);
        break;
      default:
        throw new Error('Unknown browser action');
    }
    this.changed(run.id);
    return this.state(run);
  }

  /** The address of the run's current page, for Open in my browser. */
  currentUrl(runId: unknown): string | null {
    const id = developmentRunId(runId);
    const run = id ? this.runs.get(id) : undefined;
    const tab = run?.current ? run.tabs.get(run.current) : undefined;
    return tab ? tab.cdp.url() : null;
  }

  private state(run: Run): RunBrowserState {
    const current = run.current ? run.tabs.get(run.current) : undefined;
    const contents = current && !current.cdp.contents.isDestroyed() ? current.cdp.contents : null;
    const dialog = current?.cdp.dialog;
    return {
      runId: run.id,
      tabs: [...run.tabs.values()].map((t) => {
        const waiting = t.load.waitingUrl;
        return { id: t.id, url: waiting ?? t.cdp.url(), title: waiting ? '' : t.cdp.title(),
          loading: !t.cdp.contents.isDestroyed() && t.cdp.contents.isLoading(), crashed: t.crashed,
          waitingForResponse: !!waiting, loadError: waiting ? undefined : t.load.error };
      }),
      current: run.current,
      owner: current?.person ? 'person' : 'agent',
      dialog: dialog ? `${dialog.type}: ${dialog.message}` : null,
      canGoBack: !!contents && contents.navigationHistory.canGoBack(),
      canGoForward: !!contents && contents.navigationHistory.canGoForward(),
      selecting: current?.cdp.selecting === true,
    };
  }

  /** The task page hears of a run's change once per tenth of a second at most. */
  private changed(runId: string): void {
    this.dirty.add(runId);
    this.pushTimer ??= setTimeout(() => {
      this.pushTimer = null;
      for (const id of this.dirty) {
        const run = this.runs.get(id);
        this.options.push(run ? this.state(run) : { runId: id, tabs: [], current: null, owner: 'agent', dialog: null,
          canGoBack: false, canGoForward: false, selecting: false });
      }
      this.dirty.clear();
    }, 100);
  }
}
