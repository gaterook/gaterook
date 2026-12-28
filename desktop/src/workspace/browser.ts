// User-driven browser and personal access. No page, agent, task tool or GRAI process receives
// a reference to the workspace bridge, the sign-in store or a native helper. An agent acts only through
// SiteAgent, on every site that the person has not blocked for agents. A page of GateRook itself has a bridge of its
// own there, with the rights that OwnPage gives it.
import {
  app,
  BrowserWindow,
  dialog,
  clipboard,
  powerMonitor,
  ipcMain,
  nativeImage,
  safeStorage,
  session,
  shell,
  WebContentsView,
  type IpcMainEvent,
  type NativeImage,
  type IpcMainInvokeEvent,
  type Session,
  type Rectangle,
} from 'electron';
import { ToolError } from '../main/run-browser-cdp.ts';
import type { Core } from './core.ts';
import { PersonalAccess, personalActions } from './access.ts';
import { activeReview, applySiteRules, canExcludeDomain, canExcludeSite, type SiteReview } from './browser-review.ts';
import { openExternalLink } from './links.ts';
import { OwnPage } from './own-page.ts';
import { PagePictures } from './page-pictures.ts';
import { mayConfigure, runOnPage } from './run-route.ts';
import { leads, note, SiteAgent, titleOf, touch, type AgentTab } from './site-agent.ts';
import { siteIcon, type Redraw } from './site-icon.ts';
import { cover, originOf, OWN_SITE, shown, type Box, type Size } from './site-tab.ts';
import { hostOf, SiteDesk } from './sites.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { APP_URL, isAppPage } from '../main/app-protocol.ts';
import { writeFileAtomic } from '../main/atomic-file.ts';
import { findSources, normalizeDomain, underDomain } from '../main/browser-cookies.ts';
import { browserKeys } from '../main/browser-keys.ts';
import { BrowserSignIns, MAC_FILES_AND_FOLDERS, refusalAnswer } from '../main/browser-sign-ins.ts';
import { RunBrowserLoad } from '../main/run-browser-load.ts';
import {
  judge,
  localAddress,
  needsAddress,
  NO_SITES,
  seedOrigin,
  siteOf,
  typedAddress,
} from '../main/run-browser-policy.ts';
import { IPC, type BrowserSignIns as SignInState, type ProfileSite } from '../shared/contract.ts';

type Tab = AgentTab & {
  view: WebContentsView;
  mention?: string;
  escape?: boolean;
  /** Drawn in the window behind the scenes. */
  parked?: boolean;
  /** Has the keyboard within its window. */
  keyboard?: boolean;
  /** The icon of its site, as a picture that the conversation can show. */
  icon?: string;
  /** Behind the scenes it runs as if somebody looked at it, until the agent has left it alone for a while. */
  awake?: boolean;
  resting?: NodeJS.Timeout;
};
type Run = {
  id: string;
  session: Session;
  tabs: Map<string, Tab>;
  current: string;
  used?: string;
  /** The tab on the card in the conversation: the one that the agent used last, or the one that the person has left. */
  card?: string;
  ready: Promise<void>;
  /** The pages of GateRook itself. They share nothing with the other sites of the run. */
  own?: { session: Session; page: OwnPage };
};
/** The page on the card in the conversation. */
export interface PageCard {
  /** The tab that the card leads to. One of the person's own browser has none here. */
  readonly tab?: string;
  /** Empty for a page of GateRook itself. */
  readonly host: string;
  readonly title: string;
  readonly icon?: string;
  readonly failed?: boolean;
  /** The person shares this tab from their own browser. Its name is empty when the browser does not tell it. */
  readonly shared?: string;
}
/** What the conversation hears of its page. A picture is a JPEG in Base64. */
export type PageNews = { readonly run: string } & ({ readonly card: PageCard | null } | { readonly picture: string });
/** How a development build shows itself to the agents that test it. */
export type OwnPages = {
  /** The commit that it was built from. */
  build: string;
  preload: string;
  serve: (address: string) => Promise<Response>;
};
type Input = Record<string, unknown>;
const channel = 'workspace:browser';
/** So many runs have a browser at the same time. */
const MOST_BROWSERS = 16;
/** An agent can need this long between two steps on a page. */
const RESTS = 60_000;
/** How wide the conversation gets a page. Its card has 128 pixels for it, and a screen up to three times as many. */
const CARD = 384;
const settings = new Set([
  'settings',
  'toggle',
  'profiles',
  'sites',
  'import',
  'remove',
  'exclude',
  'excludeSite',
  'include',
  'files',
]);
const command = new Set([
  'show',
  'open',
  'new',
  'tab',
  'close',
  'back',
  'forward',
  'reload',
  'select',
  'end',
]);
const siteActions = new Set(['blocked', 'block', 'unblock']);
const required = (ok: unknown): void => {
  if (!ok) throw new Error('DENIED');
};

function address(raw: string): string {
  const url = URL.parse(raw);
  return url && siteOf(raw) ? url.origin + url.pathname.slice(0, 2048) : '';
}

/** The image with its longer side within a limit. */
function fitted(image: NativeImage, most: number): NativeImage {
  const { width, height } = image.getSize();
  const fit = most / Math.max(width, height);
  const side = (length: number) => Math.max(1, Math.round(length * fit));
  return fit < 1 ? image.resize({ width: side(width), height: side(height), quality: 'good' }) : image;
}

const redraw: Redraw = (picture) => {
  const image = nativeImage.createFromDataURL(picture);
  return { ...image.getSize(), picture: image.isEmpty() ? '' : image.toDataURL() };
};

/** A JPEG for the agent within the limits of the core, without what belongs to other sites. */
function draw(jpeg: Buffer, view: Size, hidden: readonly Box[], part?: Box): string {
  let image = nativeImage.createFromBuffer(jpeg);
  const size = image.getSize();
  const [across, down] = [size.width / view.width, size.height / view.height];
  const scaled = (box: Box) => ({
    x: Math.round(box.x * across),
    y: Math.round(box.y * down),
    width: Math.round(box.width * across),
    height: Math.round(box.height * down),
  });
  if (hidden.length) {
    const pixels = image.toBitmap();
    cover(pixels, size, hidden.map(scaled));
    image = nativeImage.createFromBitmap(pixels, size);
  }
  if (part) {
    const { x, y, width, height } = scaled(part);
    const [left, top] = [Math.max(0, x), Math.max(0, y)];
    const crop = {
      x: left,
      y: top,
      width: Math.min(size.width, x + width) - left,
      height: Math.min(size.height, y + height) - top,
    };
    if (crop.width < 1 || crop.height < 1) throw new ToolError('not_found', 'The element is not visible.');
    image = image.crop(crop);
  }
  image = fitted(image, 1280);
  for (const quality of [80, 60, 40, 20]) {
    const picture = image.toJPEG(quality);
    if (picture.length <= 512 << 10) return picture.toString('base64');
  }
  throw new ToolError('not_found', 'The picture is too large. Take one of a single element with ref.');
}

// An isolated world with no preload API. Only genuine clicks and key presses
// count. Never read field values, selection text, hrefs or data attributes.
// The element stays in that world, so the agent can find it by the token.
const select = (token: string) => `new Promise(done => {
  const cancel = new AbortController();
  const finish = value => { cancel.abort(); clearTimeout(timer); done(value) };
  const timer = setTimeout(() => finish(null), 60000);
  const pick = event => {
    if (!event.isTrusted || (event.type === 'keydown' && !['Enter', ' ', 'Escape'].includes(event.key))) return;
    event.stopImmediatePropagation(); event.preventDefault();
    const el = event.target;
    if (event.key === 'Escape' || !(el instanceof Element)) return finish(null);
    const control = el.closest('button, a, h1, h2, h3, [role="button"]');
    const label = control && !control.querySelector('input, textarea, select, [contenteditable]') && !control.closest('[contenteditable]')
      ? (control.getAttribute('aria-label') || control.innerText || '').slice(0, 80) : '';
    globalThis.gaterookSelected = { token: '${token}', element: control || el };
    finish({ tag: el.localName, label });
  };
  for (const name of ['click', 'keydown']) window.addEventListener(name, pick, {capture: true, signal: cancel.signal});
  window.addEventListener('gaterook-cancel-picker', () => finish(null), {signal: cancel.signal});
})`;

function cancelSelection(tab?: Tab): void {
  if (!tab?.selection) return;
  tab.selection = undefined;
  if (!tab.view.webContents.isDestroyed())
    void tab.view.webContents
      .executeJavaScriptInIsolatedWorld(101, [{ code: "window.dispatchEvent(new Event('gaterook-cancel-picker'))" }])
      .catch(() => undefined);
}

export function installBrowser(
  win: BrowserWindow,
  home: string,
  hasRun: (id: string) => boolean,
  core?: Pick<Core, 'call'>,
  pages?: OwnPages,
  /** Asks the core about a run that the window has not told yet. */
  learns: (id: string) => Promise<boolean> = async (id) => hasRun(id),
) {
  const workspace = win.webContents;
  const dir = join(home, 'workspace', 'browser');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  required(realpathSync(dir) === dir);
  for (const name of ['browser-sign-ins.json', 'browser-sign-ins.bin', 'browser-sign-ins-storage.bin', 'enabled']) {
    const file = join(dir, name);
    if (existsSync(file)) required(lstatSync(file).isFile() && lstatSync(file).nlink === 1);
  }
  const flag = join(dir, 'enabled');
  let enabled = !existsSync(flag) || readFileSync(flag, 'utf8') === 'yes';
  const runs = new Map<string, Run>();
  const native = join(app.isPackaged ? process.resourcesPath : join(__dirname, '..'), 'native');
  const extension = join(app.isPackaged ? process.resourcesPath : __dirname, 'browser-extension');
  const environment = { home: homedir(), env: process.env, platform: process.platform, app: 'GateRook' };
  const mac = process.platform === 'darwin';
  const openInBrowser = openExternalLink((address) => shell.openExternal(address));
  let authorizedUntil = 0;
  const vault = new BrowserSignIns({
    dir,
    safe: safeStorage,
    environment,
    log: () => {},
    sources: () => (Date.now() < authorizedUntil ? findSources(environment) : []),
    keys: (source) =>
      browserKeys(source, { platform: process.platform, helper: mac ? join(native, 'gaterook-browser-key') : null }),
    openSettings: () => shell.openExternal(MAC_FILES_AND_FOLDERS),
  });
  let exclusions: readonly string[] = [];
  let visible: Tab | undefined;
  let busy = false;
  let reviewed: SiteReview | undefined;
  const current = (run: Run) => run.tabs.get(run.current);
  const owner = (id: string) =>
    !win.isDestroyed() &&
    isAppPage(workspace.getURL()) &&
    runOnPage(workspace.getURL()) === id &&
    hasRun(id);
  const tabPairing = !!core && existsSync(join(extension, 'manifest.json'));
  const access = new PersonalAccess({
    core,
    tabPairing,
    changed: (id) => present(id),
    allowed: (id) =>
      enabled &&
      runs.has(id) &&
      owner(id) &&
      win.isVisible() &&
      !win.isMinimized() &&
      ['active', 'idle'].includes(powerMonitor.getSystemIdleState(1)),
    copy: async (link) => {
      await clipboard.writeText(link);
      return () => {
        void clipboard
          .readText()
          .then((value) => {
            if (value === link) clipboard.clear();
          })
          .catch(() => undefined);
      };
    },
  });
  const revoke = () => access.revoke();

  // The card in the conversation, with the page that the agent works on.
  const tell = (news: PageNews) => {
    if (owner(news.run)) workspace.send('workspace:browser:news', news);
  };
  const onCard = (run: Run) => run.tabs.get(run.card ?? '') ?? current(run);
  /** Takes the upper part of a page that is drawn now, small. */
  async function picture(tab: Tab): Promise<string | undefined> {
    const { webContents: page } = tab.view;
    if (page.isDestroyed() || tab.failed || tab.load.error) return;
    const { width, height } = tab.view.getBounds();
    const take = () => page.capturePage({ x: 0, y: 0, width, height: Math.min(width, height) });
    // Behind the scenes Chromium draws a page only if it may. One that rests may do so just for the picture.
    const brief = tab.parked && !tab.awake;
    if (brief) page.setBackgroundThrottling(false);
    const image = await take().catch(async () => {
      if (!tab.parked) return;
      await new Promise((done) => setTimeout(done, 250));
      return page.isDestroyed() ? undefined : take().catch(() => undefined);
    });
    if (brief && !tab.awake && !page.isDestroyed()) page.setBackgroundThrottling(true);
    return image && !image.isEmpty() ? fitted(image, CARD).toJPEG(65).toString('base64') : undefined;
  }
  const pictures = new PagePictures({
    take: async (id) => {
      const run = runs.get(id);
      const tab = run && onCard(run);
      return tab && owner(id) && win.isVisible() && !win.isMinimized() ? picture(tab) : undefined;
    },
    tell: (run, picture) => tell({ run, picture }),
  });
  function cardOf(id: string): PageCard | null {
    const shared = access.tab(id);
    if (shared) return { host: new URL(shared.origin).host, title: shared.origin, shared: shared.browser };
    const run = runs.get(id);
    const tab = enabled && run ? onCard(run) : undefined;
    const url = tab && (tab.load.waitingUrl ?? tab.view.webContents.getURL());
    if (!tab || !url || (tab.build === undefined && !address(url))) return null;
    const host = tab.build === undefined ? new URL(url).host : '';
    return { tab: tab.id, host, title: titleOf(tab), icon: tab.icon, failed: tab.failed || !!tab.load.error };
  }
  /** What the conversation knows of its card. */
  let told = { run: '', card: '' };
  /** Tells the conversation when another page is on its card, or when this one says something else of itself. */
  function present(id: string) {
    const card = owner(id) ? cardOf(id) : null;
    const said = JSON.stringify(card);
    if (!owner(id) || (told.run === id && told.card === said)) return;
    told = { run: id, card: said };
    tell({ run: id, card });
  }
  /** Puts a tab on the card. The picture of another one does not stay there. */
  function put(run: Run, tab: Tab) {
    if (onCard(run) !== tab) pictures.forget(run.id);
    run.card = tab.id;
    present(run.id);
  }
  powerMonitor.on('lock-screen', revoke);
  powerMonitor.on('suspend', revoke);
  win.on('hide', revoke);
  win.on('minimize', revoke);
  const excluded = (host: string) => exclusions.some((d) => underDomain(host.replace(/\.$/, ''), d));
  // A person who types in a page goes on there after a dialog, after another application and in the new tab of a
  // link. On its own the keyboard belongs to nobody when a page leaves, and to the workspace when the window returns.
  let typing = false;
  const resume = () => {
    if (!typing || win.isDestroyed() || !win.isFocused()) return;
    (visible?.view.webContents ?? workspace).focus();
    if (visible) typing = false;
  };
  win.on('focus', resume);
  // The person went on in the workspace.
  workspace.on('before-input-event', () => (typing = false));
  workspace.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown') typing = false;
  });
  const hide = () => {
    cancelSelection(visible);
    const tab = visible;
    visible = undefined;
    if (tab && !win.isDestroyed()) {
      typing ||= !!tab.keyboard;
      // The card in the conversation goes on with the page as the person has left it.
      const run = [...runs.values()].find(({ tabs }) => tabs.get(tab.id) === tab);
      if (run) {
        put(run, tab);
        void picture(tab).then((last) => last && onCard(run) === tab && pictures.keep(run.id, last), () => undefined);
      }
      win.contentView.removeChildView(tab.view);
      resume();
    }
    if (tab?.site) park(tab);
  };

  // An agent can work in a tab that the person does not see. Chromium draws a page only in a window.
  let backstage: BrowserWindow | undefined;
  function park(tab: Tab) {
    if (tab === visible || tab.parked || win.isDestroyed() || tab.view.webContents.isDestroyed()) return;
    backstage ??= new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      title: 'GateRook browser',
      skipTaskbar: true,
      focusable: false,
      paintWhenInitiallyHidden: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
    });
    const { width, height } = tab.view.getBounds();
    backstage.contentView.addChildView(tab.view);
    tab.view.setBounds({ x: 0, y: 0, width: width || 1280, height: height || 800 });
    tab.parked = true;
  }
  function unpark(tab: Tab) {
    if (tab.parked && backstage && !backstage.isDestroyed()) backstage.contentView.removeChildView(tab.view);
    tab.parked = false;
  }
  /** A page behind the scenes runs as if somebody looked at it, but not for longer than the agent needs it. */
  function wake(tab: Tab) {
    const { webContents: page } = tab.view;
    clearTimeout(tab.resting);
    tab.awake = true;
    page.setBackgroundThrottling(false);
    tab.resting = setTimeout(() => {
      if (page.isDestroyed() || tab.interrupt) return;
      tab.awake = false;
      tab.site?.rest();
      page.setBackgroundThrottling(true);
    }, RESTS);
    tab.resting.unref();
  }
  /** With too many browsers, the one that agents left alone for the longest closes. One that the person uses or sees stays. */
  function hasRoom(): boolean {
    if (runs.size < MOST_BROWSERS) return true;
    const last = (run: Run) => Math.max(...[...run.tabs.values()].map((tab) => tab.led ?? 0));
    const idle = [...runs.values()].filter(
      (run) => run.tabs.size && !owner(run.id) && [...run.tabs.values()].every((tab) => !tab.touched && !tab.interrupt),
    );
    const oldest = idle.sort((a, b) => last(a) - last(b))[0];
    if (oldest) end(oldest);
    return !!oldest;
  }
  const agent: SiteAgent = new SiteAgent({
    off: () => !enabled,
    run: (id) => (hasRun(id) ? runs.get(id) : undefined),
    async start(id) {
      // The core begins runs by itself, and their agents can be faster than the window.
      if (!(await learns(id)) || !hasRoom()) return;
      const run = runs.get(id) ?? create(id, false);
      try {
        await run.ready;
      } catch {
        forget(run);
        throw new ToolError('not_found', 'The browser could not start with the imported sign-ins. Ask the developer to open Browser.');
      }
      return run;
    },
    rules: () => sites!,
    add: (id, site) => {
      const run = runs.get(id);
      return run && run.tabs.size < 8 ? add(run, true, site === OWN_SITE) : undefined;
    },
    close: (id, tab) => {
      const run = runs.get(id);
      const own = run?.tabs.get(tab.id);
      if (run && own) close(run, own);
    },
    place: (tab) => {
      park(tab as Tab);
      wake(tab as Tab);
    },
    step: (id, tab, state) => {
      const run = runs.get(id);
      if (!run || run.tabs.get(tab.id) !== tab) return;
      put(run, tab as Tab);
      if (state !== 'begins' && !tab.view.webContents.isDestroyed()) wake(tab as Tab);
      if (state === 'stopped') pictures.still(id);
      else pictures.change(id);
    },
    draw,
  });
  const sites: SiteDesk | undefined =
    core && new SiteDesk(core, (command, signal) => agent.perform(command, signal), leave);
  const withdrawn = sites?.open(() => enabled && !!pages);
  /** Takes the tabs away from the agents that may no longer use them. */
  function leave() {
    for (const run of runs.values())
      for (const tab of run.tabs.values()) {
        const origin = tab.build === undefined ? originOf(tab.view.webContents.getURL()) : OWN_SITE;
        // A tab without a page is on its way to one, and that is checked when it comes.
        const why = origin && sites?.refusal(run.id, origin);
        if (!why) continue;
        // The person has GateRook itself, and this page can do less.
        if (tab.build !== undefined) close(run, tab);
        else if (tab.site || tab.interrupt) {
          agent.release(tab, why);
          unpark(tab);
          if (onCard(run) === tab) pictures.still(run.id);
        }
      }
    clear();
  }
  /** The window behind the scenes is there only for pages. */
  function clear() {
    if ([...runs.values()].some((run) => [...run.tabs.values()].some((tab) => tab.parked))) return;
    backstage?.destroy();
    backstage = undefined;
  }
  /** Reads or changes the sites that agents have to stay away from. */
  async function blockedSites(action: string, data: Input) {
    if (action === 'blocked') return { blocked: await sites!.list() };
    if (action === 'unblock') {
      // This opens a site to every agent. Preload binds a trusted click to the rule.
      required(win.isFocused() && typeof data['domain'] === 'string');
      return { blocked: await sites!.save({ unblock: String(data['domain']) }) };
    }
    const host = typeof data['site'] === 'string' ? hostOf(data['site']) : '';
    if (!host) throw new Error('DOMAIN');
    const by = sites!.covering(host);
    return by ? { blocked: await sites!.list(), by } : { blocked: await sites!.save({ block: host }) };
  }

  function close(run: Run, tab: Tab) {
    agent.release(tab, 'The tab was closed.');
    if (tab === visible) hide();
    unpark(tab);
    cancelSelection(tab);
    if (onCard(run) === tab) pictures.forget(run.id);
    run.tabs.delete(tab.id);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    if (tab.id === run.current) run.current = [...run.tabs.keys()].at(-1) ?? '';
    if (tab.build !== undefined && ![...run.tabs.values()].some((t) => t.build !== undefined)) {
      void run.own?.session.clearStorageData().catch(() => undefined);
      run.own = undefined;
    }
    clearTimeout(tab.resting);
    if (!run.tabs.size) forget(run);
    clear();
    present(run.id);
  }
  /** The browser of a run ends with its last tab, and with it the use of GateRook's own page. */
  function forget(run: Run) {
    if (owner(run.id)) revoke();
    runs.delete(run.id);
    sites?.revoke(run.id);
    vault.detach(run.session);
    void run.session.closeAllConnections().catch(() => undefined);
    void run.session.clearStorageData().catch(() => undefined);
  }
  const end = (run: Run) => {
    for (const tab of run.tabs.values()) close(run, tab);
  };

  /** What the pages of GateRook itself have in a run. Only the files of the interface load there. */
  function ownPages(run: Run) {
    const jar = session.fromPartition('gaterook-' + randomUUID(), { cache: false });
    jar.setPermissionRequestHandler((_wc, _p, answer) => answer(false));
    jar.setPermissionCheckHandler(() => false);
    jar.setDevicePermissionHandler(() => false);
    jar.on('will-download', (e) => e.preventDefault());
    jar.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !isAppPage(url) }));
    jar.protocol.handle('app', (request) => pages!.serve(request.url));
    const page = new OwnPage({
      core: core!,
      run: run.id,
      allowed: () => sites?.bars(run.id, OWN_SITE) === '',
      open: async (tab, address) => {
        if (leads(tab) || !win.isFocused()) return false;
        await openInBrowser(address);
        return true;
      },
    });
    return { session: jar, page };
  }

  function add(run: Run, behind = false, own = false) {
    required(run.tabs.size < 8 && (!own || (pages && core)));
    if (!behind) hide();
    if (own) run.own ??= ownPages(run);
    const view = new WebContentsView({
      webPreferences: {
        session: own ? run.own!.session : run.session,
        ...(own ? { preload: pages!.preload } : {}),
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
        // A page that loads on its own or for an agent must not take the keyboard from the person.
        focusOnNavigation: false,
      },
    });
    const wc = view.webContents;
    const tab: Tab = { id: randomUUID(), view, load: new RunBrowserLoad(wc), failed: false, notes: [], ...(own ? { build: pages!.build } : {}) };
    run.tabs.set(tab.id, tab);
    if (!behind || !run.current) run.current = tab.id;
    wc.on('login', (event, _details, _authInfo, reply) => {
      event.preventDefault();
      reply();
    });
    wc.setAudioMuted(true);
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    // As in any browser, a page gets a new window only for a click or a key of the person, and one at most.
    // It opens as a tab of this run, without a way back to the page that asked for it.
    let used = 0;
    wc.setWindowOpenHandler(({ url, disposition, postBody }) => {
      if (own) note(tab, `The page tried to open a new window: ${shown(url)}.`);
      else if (leads(tab)) {
        const open = originOf(url) && !sites?.bars(run.id, originOf(url));
        const where = open ? `: ${shown(url)}. Use open if you need this address.` : '. It is closed to you.';
        note(tab, 'The page tried to open a new window' + where);
      } else if (Date.now() - used < 5000 && !postBody && siteOf(url)) {
        used = 0;
        const next = run.tabs.size < 8 ? add(run, true) : tab;
        if (disposition !== 'background-tab' && tab === visible) run.current = next.id;
        void next.load.open(url).catch(() => undefined);
      }
      return { action: 'deny' };
    });
    wc.on('will-prevent-unload', () => {
      if (!leads(tab)) return;
      tab.refused = 'The page has unsaved changes, so it stays open. Ask the developer before you leave it.';
      wc.stop();
    });
    wc.on('will-attach-webview', (e) => e.preventDefault());
    // While the agent leads a tab, the page goes only where the agent may go. Otherwise it stays as it is.
    const follow = (e: { url: string; isMainFrame: boolean; preventDefault: () => void }) => {
      if (own) {
        if (!isAppPage(e.url)) e.preventDefault();
      } else if (!siteOf(e.url)) e.preventDefault();
      else if (e.isMainFrame && leads(tab)) {
        const why = sites?.bars(run.id, originOf(e.url));
        if (!why) return;
        tab.refused = `The page tried to open ${originOf(e.url)}. ${why}`;
        e.preventDefault();
      }
    };
    wc.on('will-frame-navigate', follow);
    wc.on('will-redirect', follow);
    wc.on('did-start-navigation', (e) => {
      if (e.isMainFrame) {
        cancelSelection(tab);
        tab.mention = undefined;
        tab.selected = undefined;
        tab.failed = false;
        if (originOf(e.url) !== originOf(wc.getURL())) tab.icon = undefined;
        present(run.id);
      }
    });
    wc.on('render-process-gone', () => {
      tab.failed = true;
      if (tab === visible) hide();
      present(run.id);
    });
    // The page on the card goes on to another one, or tells its name and its icon.
    const turns = () => {
      present(run.id);
      if (run.tabs.get(tab.id) === tab && onCard(run) === tab) pictures.change(run.id);
    };
    wc.on('did-navigate', () => turns());
    wc.on('did-navigate-in-page', () => turns());
    wc.on('did-stop-loading', () => turns());
    wc.on('did-fail-load', () => turns());
    wc.on('page-title-updated', () => turns());
    wc.on('page-favicon-updated', (_event, addresses) => {
      const from = originOf(wc.getURL());
      void siteIcon(wc, addresses, redraw).then((icon) => {
        if (wc.isDestroyed() || originOf(wc.getURL()) !== from) return;
        tab.icon = icon || undefined;
        present(run.id);
      });
    });
    wc.on('focus', () => (tab.keyboard = true));
    wc.on('blur', () => {
      tab.keyboard = false;
      // The whole window lost it.
      if (!win.isDestroyed() && !win.isFocused()) typing = true;
    });
    // What the agent sends does not count as the person's.
    const person = () => touch(tab, 'The developer used the page just now. Take a new snapshot, then go on.');
    wc.on('before-mouse-event', (_event, mouse) => {
      if (tab.site?.sent(mouse.type)) return;
      if (['mouseDown', 'mouseWheel'].includes(mouse.type)) person();
      if (mouse.type === 'mouseUp') used = Date.now();
    });
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown') {
        person();
        used = Date.now();
      }
      if (input.type === 'keyDown' && input.key === 'Escape' && !input.isAutoRepeat) {
        event.preventDefault();
        if (tab.selection) cancelSelection(tab);
        else tab.escape = true;
      }
    });
    return tab;
  }

  function create(id: string, blank = true): Run {
    required(enabled && hasRun(id) && hasRoom());
    const jar = session.fromPartition('workspace-' + randomUUID(), { cache: false });
    const run: Run = { id, session: jar, tabs: new Map(), current: '', ready: Promise.resolve() };
    runs.set(id, run);
    jar.setPermissionRequestHandler((_wc, _p, answer) => answer(false));
    jar.setPermissionCheckHandler(() => false);
    jar.setDevicePermissionHandler(() => false);
    jar.setDisplayMediaRequestHandler((_req, cb) => cb({}));
    jar.on('will-download', (e) => e.preventDefault());
    jar.registerPreloadScript({
      type: 'frame',
      id: 'workspace-sign-ins',
      filePath: join(__dirname, 'run-storage-preload.cjs'),
    });
    jar.webRequest.onBeforeRequest((details, reply) => {
      const wc = details.webContents;
      const main = details.resourceType === 'mainFrame';
      const parsed = URL.parse(details.url);
      const tab = wc && [...run.tabs.values()].find((t) => t.view.webContents === wc);
      const known = () => !!tab && !wc!.isDestroyed() && runs.get(id) === run && run.tabs.has(tab.id);
      // A parent-domain cookie can cover an excluded child in document.cookie.
      // Refuse to load such a child in an authenticated partition.
      if (
        !parsed ||
        !known() ||
        (excluded(parsed.hostname) &&
          exclusions.some(
            (d) =>
              underDomain(parsed.hostname, d) &&
              d
                .split('.')
                .slice(1)
                .some((_, i) =>
                  vault.covers(
                    d
                      .split('.')
                      .slice(i + 1)
                      .join('.'),
                  ),
                ),
          ))
      ) {
        reply({ cancel: true });
        return;
      }
      // The last word on what an agent opens. Usually a page of a blocked site has not come this far.
      const led = main && leads(tab!);
      const bar = (why?: string) => {
        if (!why) return false;
        tab!.refused = `The page tried to open ${originOf(details.url)}. ${why}`;
        // The page stays where it is. A request that only fails would leave an error in its place.
        setImmediate(() => {
          if (!wc!.isDestroyed()) wc!.stop();
          reply({ cancel: true });
        });
        return true;
      };
      if (led && bar(sites?.bars(id, originOf(details.url)))) return;
      const policy = { ...NO_SITES, sites: [siteOf(wc!.getURL() ?? '') ?? ''] };
      const go = () => {
        if (!needsAddress(policy, details.url, main)) {
          reply({ cancel: !known() || !judge(policy, details.url, main, undefined, true).allow });
          return;
        }
        void jar.resolveHost(parsed.hostname).then(
          ({ endpoints }) => {
            reply({ cancel: !known() || !endpoints.length || endpoints.some((e) => localAddress(e.address)) });
          },
          () => reply({ cancel: true }),
        );
      };
      // Who serves a page shows only now. The person goes on at once, and an agent waits for the answer.
      const served = main || details.resourceType === 'subFrame' ? sites?.check(details.url) : undefined;
      if (led && served) void served.then((why) => bar(why) || go());
      else go();
    });
    jar.webRequest.onBeforeSendHeaders((details, reply) => {
      const url = URL.parse(details.url);
      const headers = { ...details.requestHeaders };
      if (!url || excluded(url.hostname))
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'cookie') delete headers[key];
        }
      reply({ requestHeaders: headers });
    });
    if (blank) add(run);
    run.ready = (async () => {
      exclusions = (await vault.state()).excluded;
      if (runs.get(id) !== run) return;
      await vault.attach(jar, (matches) => {
        for (const tab of run.tabs.values()) tab.load.refreshAfterImport((url) => matches(url.hostname));
      });
    })();
    return run;
  }

  function storageFor(e: IpcMainEvent): [string, string][] | null | undefined {
    const frame = e.senderFrame;
    if (!frame || frame !== e.sender.mainFrame || frame.parent) return;
    for (const run of runs.values()) {
      if (run.session !== e.sender.session || ![...run.tabs.values()].some((t) => t.view.webContents === e.sender))
        continue;
      const origin = seedOrigin(
        { url: frame.url, origin: frame.origin, main: true },
        NO_SITES,
        true,
        (host) => !excluded(host) && vault.covers(host),
      );
      if (origin) return vault.storageFor(run.session, origin);
      return;
    }
    return;
  }
  function seed(e: IpcMainEvent) {
    try {
      e.returnValue = storageFor(e) ?? null;
    } catch {
      e.returnValue = null;
    }
  }
  ipcMain.on(IPC.runStorageSeed, seed);
  const denyClientCertificate = (
    e: Electron.Event,
    contents: Electron.WebContents | null,
    _url: string,
    _list: Electron.Certificate[],
    reply: (certificate?: Electron.Certificate) => void,
  ) => {
    if (contents && [...runs.values()].some((run) => run.session === contents.session)) {
      e.preventDefault();
      reply();
    }
  };
  app.on('select-client-certificate', denyClientCertificate);

  function show(tab: Tab, data: Input) {
    const [width, height] = win.getContentSize();
    const zoom = workspace.getZoomFactor();
    const r = {} as Rectangle;
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      const value = data[key];
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('DENIED');
      r[key] = Math.round(value * zoom);
    }
    if (
      !width ||
      !height ||
      r.x < 0 ||
      r.y < 50 ||
      r.width < 20 ||
      r.height < 20 ||
      r.x + r.width > width + 1 ||
      r.y + r.height > height + 1 ||
      !tab.view.webContents.getURL() ||
      tab.failed ||
      tab.load.error
    ) {
      hide();
      return;
    }
    if (visible !== tab) {
      hide();
      unpark(tab);
      win.contentView.addChildView(tab.view);
      visible = tab;
      resume();
      const run = [...runs.values()].find(({ tabs }) => tabs.get(tab.id) === tab);
      if (run) put(run, tab);
    }
    tab.view.setBounds(r);
  }

  async function act(
    id: string,
    action: string,
    data: Input,
    confirm: (message: string, detail: string) => Promise<void>,
  ) {
    required(command.has(action) && owner(id) && /^[\w-]{1,128}$/.test(id));
    if (!enabled) return { off: true };
    const run = runs.get(id) ?? (action === 'show' ? create(id) : null);
    if (!run) return { closed: true };
    try {
      await run.ready;
    } catch {
      end(run);
      throw new Error('UNAVAILABLE');
    }
    required(owner(id) && runs.get(id) === run);
    // An agent has just started this browser and has no page yet.
    if (!run.tabs.size) add(run);
    const tab = current(run)!;
    const wc = tab.view.webContents;
    if (action === 'show') show(tab, data);
    if (['open', 'back', 'forward', 'reload', 'select'].includes(action))
      touch(tab, 'The developer uses this page now. Take a new snapshot, then go on.');
    if (action === 'new') add(run);
    if (action === 'tab' || action === 'close') {
      const target = run.tabs.get(String(data['tab']));
      if (!target) throw new Error('STALE');
      if (action === 'tab') {
        hide();
        run.current = target.id;
      } else close(run, target);
    }
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    if (action === 'reload') {
      tab.failed = false;
      tab.load.error = undefined;
      tab.load.reload();
    }
    if (action === 'open') {
      const url = typeof data['url'] === 'string' ? typedAddress(data['url']) : null;
      if (!url || new URL(url).search || new URL(url).hash) throw new Error('ADDRESS');
      // A page of GateRook itself stays what it is.
      const target = tab.build === undefined ? tab : add(run);
      target.load.error = undefined;
      void target.load.open(url).catch(() => undefined);
      if (target === visible) wc.focus();
    }
    if (action === 'end') {
      await confirm(
        'Close browser?',
        'Close all tabs in this run and end any shared access. The chat and imported sign-ins stay available.',
      );
      if (owner(id) && runs.get(id) === run) end(run);
    }
    if (action === 'select') {
      required(visible === tab);
      if (tab.selection) cancelSelection(tab);
      else {
        const token = (tab.selection = randomUUID());
        const url = wc.getURL();
        void wc
          .executeJavaScriptInIsolatedWorld(101, [{ code: select(token) }])
          .then((item: unknown) => {
            if (tab.selection !== token || visible !== tab || wc.isDestroyed() || wc.getURL() !== url || !owner(id))
              return;
            if (
              item &&
              typeof item === 'object' &&
              'tag' in item &&
              'label' in item &&
              typeof item.tag === 'string' &&
              typeof item.label === 'string'
            ) {
              const label = (item.tag + ' ' + item.label)
                .replace(/[\p{Cc}\p{Cf}\[\]]/gu, ' ')
                .trim()
                .slice(0, 90);
              tab.selected = { token, label };
              const site = tab.build === undefined ? siteOf(url) : OWN_SITE;
              tab.mention = '[' + label + ' · ref ' + token + ' in browser tab ' + tab.id + ' · ' + site + ']';
            }
          })
          .catch(() => undefined)
          .finally(() => {
            if (tab.selection === token) tab.selection = undefined;
          });
      }
    }
    const active = current(run);
    if (!active) return { closed: true };
    const page = active.view.webContents;
    const host = URL.parse(page.getURL())?.hostname;
    const state = {
      current: active.id,
      imported: host && !excluded(host) ? vault.importedFrom(host) : '',
      rule: (host && sites?.covering(host)) || '',
      decides: !!sites?.decides(originOf(page.getURL())),
      tabs: [...run.tabs.values()].map((t) => ({
        id: t.id,
        title: titleOf(t) || 'New tab',
        ...(t.build === undefined ? {} : { own: true }),
      })),
      own: active.build !== undefined,
      address: active.build === undefined ? address(active.load.waitingUrl ?? page.getURL()) : APP_URL,
      failed: active.failed || !!active.load.error,
      loading: page.isLoadingMainFrame(),
      back: page.navigationHistory.canGoBack(),
      forward: page.navigationHistory.canGoForward(),
      selecting: !!active.selection,
      mention: active.mention,
      escape: active.escape,
    };
    active.mention = undefined;
    active.escape = false;
    return state;
  }

  async function configure(action: string, data: Input, confirm: (message: string, detail: string) => Promise<void>) {
    let state: SignInState | undefined;
    let profileSites: ProfileSite[] | undefined;
    if (action === 'toggle') {
      if (enabled)
        await confirm(
          'Turn off task browsers?',
          'Close all tabs in every conversation. Saved sign-ins and exclusions stay in place.',
        );
      writeFileAtomic(flag, enabled ? 'no' : 'yes');
      enabled = !enabled;
      if (!enabled) for (const run of runs.values()) end(run);
    } else if (action === 'profiles') {
      // Preload binds this to a trusted click on Import cookies. That click opens the profiles for a few minutes.
      required(win.isFocused());
      authorizedUntil = Date.now() + 300000;
      reviewed = undefined;
    } else if (action === 'files') {
      await vault.action('settings');
    } else if (action === 'sites' || action === 'import') {
      const profile = data['profile'];
      const plan = reviewed;
      reviewed = undefined;
      required(typeof profile === 'string' && authorizedUntil > Date.now());
      const status = await vault.state();
      const selected = status.profiles.find((p) => p.id === profile);
      if (!selected || status.unavailable) throw new Error('UNAVAILABLE');
      const label = selected.browser + ' · ' + selected.profile;
      const read = async () => (await vault.action('sites', profile)) as ProfileSite[];
      if (action === 'sites') {
        // Only site names and counts. Nothing is copied before the person chooses Import under that list.
        required(win.isFocused());
        const rows = await read();
        reviewed = { profile: selected.id, label, rows };
        return rows;
      }
      if (!plan || !activeReview(plan, profile, status, authorizedUntil)) throw new Error('STALE');
      const selectedSites = plan.rows.filter((r) => !r.excluded);
      required(selectedSites.length > 0 && selectedSites.length <= 5000);
      // Preload binds this to a trusted click on Import for this profile, under the list that the person reviewed.
      required(win.isFocused());
      if (JSON.stringify(plan.rows) !== JSON.stringify(await read()) || authorizedUntil <= Date.now())
        throw new Error('STALE');
      return vault.action('import', { profile, sites: selectedSites.map((r) => r.site) });
    } else if (action === 'remove' || action === 'exclude' || action === 'excludeSite' || action === 'include') {
      const domain = normalizeDomain(data['domain']);
      const stored = await vault.state();
      const plan = activeReview(reviewed, data['profile'], stored, authorizedUntil);
      if (action === 'remove') {
        required(stored.sites.some((s) => s.site === domain));
        await confirm(
          'Remove the copy of ' + domain + '?',
          'This signs out matching task browsers. Your original browser stays signed in.',
        );
      } else if (action === 'include') {
        required(stored.excluded.includes(domain));
        await confirm('Allow future imports of ' + domain + '?', 'No deleted data will be restored.');
      } else {
        if (action === 'excludeSite') {
          // Preload binds a trusted click to this row. Only a site already shown in this review qualifies.
          if (!plan) throw new Error('STALE');
          required(win.isFocused() && domain === data['domain'] && canExcludeSite(plan, domain));
        } else {
          required(canExcludeDomain(domain));
          const affected = stored.sites.filter((s) => underDomain(s.site, domain) || underDomain(domain, s.site));
          await confirm(
            'Exclude ' + domain + ' and its subdomains?',
            'Remove matching data from GateRook and open task browsers. A page under a shared parent sign-in may become unavailable.\n' +
              affected.map((s) => s.site).join(', '),
          );
        }
        exclusions = [...stored.excluded, domain];
      }
      if (action !== 'include') {
        for (const run of runs.values())
          for (const tab of run.tabs.values()) {
            const host = URL.parse(tab.view.webContents.getURL())?.hostname;
            if (host && underDomain(host, domain)) close(run, tab);
          }
      }
      const change = action === 'excludeSite' ? 'exclude' : action;
      state = (await vault.action(change, change === 'remove' ? [domain] : domain)) as SignInState;
      if (action !== 'remove' && plan && plan === activeReview(reviewed, data['profile'], state, authorizedUntil)) {
        profileSites = applySiteRules(plan.rows, state);
        plan.rows = profileSites;
      } else {
        reviewed = undefined;
      }
    }
    state ??= await vault.state();
    exclusions = state.excluded;
    return {
      ...state,
      profileSites,
      enabled,
      capabilities: { tabPairing, sampleData: false },
    };
  }

  ipcMain.handle(channel, async (event, action: unknown, raw: unknown) => {
    const valid = () =>
      !win.isDestroyed() &&
      event.sender === workspace &&
      event.senderFrame === workspace.mainFrame &&
      isAppPage(workspace.getURL());
    if (!valid() || typeof action !== 'string' || !raw || typeof raw !== 'object' || Array.isArray(raw))
      return { error: 'DENIED' };
    const data = raw as Input;
    const here = workspace.getURL();
    const confirm = async (message: string, detail: string, signal?: AbortSignal) => {
      if (!valid() || here !== workspace.getURL() || signal?.aborted) throw new Error('DENIED');
      // A granted focus command or the native picker can leave another window in front.
      if (signal && win.isVisible() && !win.isMinimized() && !win.isFocused()) win.focus();
      if (!signal && !win.isFocused()) throw new Error('DENIED');
      const answer = await dialog.showMessageBox(win, {
        message,
        detail,
        signal,
        buttons: ['Cancel', 'Continue'],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response !== 1 || signal?.aborted || !valid() || here !== workspace.getURL()) throw new Error('CANCELLED');
    };
    try {
      if (settings.has(action)) {
        required(mayConfigure(here, action, owner));
        if (busy) return { error: 'BUSY' };
        busy = true;
        try {
          const value = await configure(action, data, confirm);
          return valid() && here === workspace.getURL() ? { value } : { error: 'CANCELLED' };
        } finally {
          busy = false;
        }
      }
      if (siteActions.has(action)) {
        required(sites && mayConfigure(here, action, owner));
        const value = await blockedSites(action, data);
        return valid() ? { value } : { error: 'DENIED' };
      }
      const id = data['runId'];
      if (typeof id !== 'string') throw new Error('DENIED');
      if (action === 'hide') {
        if (visible && runs.get(id)?.tabs.has(visible.id)) hide();
        return { value: null };
      }
      if (action === 'card') {
        required(owner(id));
        const card = cardOf(id);
        told = { run: id, card: JSON.stringify(card) };
        return { value: card };
      }
      if (action === 'watch') {
        required(owner(id));
        // One card is on screen at a time, that of the run on this page.
        if (data['seen'] === true) pictures.watch({ run: id, live: data['live'] === true, rest: data['calm'] === true ? 2000 : 1000 });
        else pictures.away();
        return { value: null };
      }
      if (action === 'outside') {
        // Preload binds a trusted click to this tab. The address is the one that the page has now, with its query.
        required(owner(id) && win.isFocused());
        const url = runs.get(id)?.tabs.get(String(data['tab']))?.view.webContents.getURL() ?? '';
        if (!siteOf(url)) throw new Error('STALE');
        await openInBrowser(url);
        return { value: null };
      }
      if (action === 'leave') {
        required(owner(id));
        sites?.revoke(id);
        return { value: null };
      }
      if (personalActions.has(action) || action === 'extension') {
        required(owner(id));
        if (action === 'pair' || action === 'extension') required(enabled && runs.has(id));
        if (action === 'extension') {
          required(tabPairing);
          await confirm(
            'Show GateRook Task Browser?',
            'Open the bundled extension folder. Load the extension in the browser where you want to share one tab.',
          );
          required(realpathSync(extension) === extension && !(await shell.openPath(extension)));
          return { value: true };
        }
        const value = await access.handle(id, action, data, confirm);
        if (!valid() || !owner(id)) {
          revoke();
          return { error: 'DENIED' };
        }
        return { value };
      }
      const value = await act(id, action, data, confirm);
      return valid() && owner(id) ? { value } : { error: 'DENIED' };
    } catch (e) {
      if (refusalAnswer(e)) return { error: 'FILES' };
      return {
        error:
          e instanceof Error && ['CANCELLED', 'STALE', 'ADDRESS', 'DENIED', 'DOMAIN', 'LIMIT'].includes(e.message)
            ? e.message
            : 'UNAVAILABLE',
      };
    }
  });
  workspace.on('did-start-navigation', () => {
    revoke();
    pictures.away();
  });
  workspace.on('did-navigate-in-page', () => {
    revoke();
    hide();
    reviewed = undefined;
    authorizedUntil = 0;
  });
  workspace.on('render-process-gone', () => {
    revoke();
    hide();
    for (const run of runs.values()) end(run);
  });
  win.on('closed', () => {
    revoke();
    pictures.away();
    withdrawn?.();
    powerMonitor.off('lock-screen', revoke);
    powerMonitor.off('suspend', revoke);
    ipcMain.removeHandler(channel);
    ipcMain.removeListener(IPC.runStorageSeed, seed);
    app.off('select-client-certificate', denyClientCertificate);
    for (const run of runs.values()) end(run);
    backstage?.destroy();
    void vault.flush().catch(() => undefined);
  });
  return {
    revoke,
    /** How a page of GateRook that an agent tests gets its answers. Nothing if somebody else asks. */
    page: ({ sender, senderFrame }: IpcMainInvokeEvent) => {
      for (const run of runs.values())
        for (const tab of run.tabs.values())
          if (tab.build !== undefined && tab.view.webContents === sender)
            return async (method: string, input: unknown) =>
              run.own && senderFrame === sender.mainFrame && isAppPage(sender.getURL())
                ? run.own.page.answer(tab, method, input)
                : { error: 'DENIED' };
      return;
    },
    /** Closes the tabs of a run that is gone. */
    end: (id: string) => {
      const run = runs.get(id);
      if (run) end(run);
    },
  };
}
