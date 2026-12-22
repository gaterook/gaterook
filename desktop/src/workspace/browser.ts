// User-driven browser and personal access. No page, agent, task tool or GRAI process receives
// a reference to the workspace bridge, the sign-in store or a native helper.
import {
  app,
  BrowserWindow,
  dialog,
  clipboard,
  powerMonitor,
  ipcMain,
  safeStorage,
  session,
  shell,
  systemPreferences,
  WebContentsView,
  type IpcMainEvent,
  type Session,
  type Rectangle,
} from 'electron';
import { runningApps } from '../main/computer-apps.ts';
import { captureRunScreen, manageRunWindow, selectRunWindow, sendWindowInput } from '../main/run-window.ts';
import { ToolError } from '../main/run-browser-cdp.ts';
import type { Core } from './core.ts';
import { PersonalAccess, personalActions } from './access.ts';
import { activeReview, applySiteRules, canExcludeSite, type SiteReview } from './browser-review.ts';
import { runOnPage } from './run-route.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAppPage } from '../main/app-protocol.ts';
import { writeFileAtomic } from '../main/atomic-file.ts';
import { findSources, normalizeDomain, underDomain } from '../main/browser-cookies.ts';
import { browserKeys } from '../main/browser-keys.ts';
import { BrowserSignIns, MAC_FILES_AND_FOLDERS, refusalAnswer } from '../main/browser-sign-ins.ts';
import { ComputerUse } from '../main/computer-use.ts';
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

type Tab = {
  id: string;
  view: WebContentsView;
  load: RunBrowserLoad;
  failed: boolean;
  selection?: string;
  mention?: string;
  escape?: boolean;
};
type Run = { id: string; session: Session; tabs: Map<string, Tab>; current: string; ready: Promise<void> };
type Input = Record<string, unknown>;
const channel = 'workspace:browser';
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
  'computer',
]);
const command = new Set([
  'status',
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
const required = (ok: unknown): void => {
  if (!ok) throw new Error('DENIED');
};

function address(raw: string): string {
  const url = URL.parse(raw);
  return url && siteOf(raw) ? url.origin + url.pathname.slice(0, 2048) : '';
}

// An isolated world with no preload API. Only genuine clicks and key presses
// count. Never read field values, selection text, hrefs or data attributes.
const select = `new Promise(done => {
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
  const helper = join(native, 'gaterook-window');
  const extension = join(app.isPackaged ? process.resourcesPath : __dirname, 'browser-extension');
  const environment = { home: homedir(), env: process.env, platform: process.platform, app: 'GateRook' };
  const mac = process.platform === 'darwin';
  const computer = mac
    ? new ComputerUse(
        join(native, 'gaterook-window'),
        () => true,
        () => {},
      )
    : undefined;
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
  const permissions = () =>
    mac &&
    systemPreferences.isTrustedAccessibilityClient(false) &&
    systemPreferences.getMediaAccessStatus('screen') === 'granted';
  const access = new PersonalAccess({
    core,
    tabPairing,
    mac,
    allowed: (id, tab) =>
      (!tab || (enabled && runs.has(id))) &&
      owner(id) &&
      win.isVisible() &&
      !win.isMinimized() &&
      ['active', 'idle'].includes(powerMonitor.getSystemIdleState(1)),
    permissions,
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
    list: (signal) => runningApps(helper, signal),
    select: (instance, id, signal, expires) => selectRunWindow(helper, instance, id, signal, expires),
    capture: ({ app, nativeId, windowToken }, signal, expires) =>
      captureRunScreen(helper, app.instance, nativeId, signal, expires, undefined, windowToken),
    input: ({ app, nativeId, windowToken }, command, signal, expires, authorize) =>
      sendWindowInput(helper, app.instance, nativeId, windowToken, command, signal, expires, authorize),
    perform: ({ app, nativeId, windowToken }, action, button, signal, expires) =>
      manageRunWindow(helper, app.instance, nativeId, action, signal, undefined, button, expires, windowToken),
  });
  const revoke = () => access.revoke();
  powerMonitor.on('lock-screen', revoke);
  powerMonitor.on('suspend', revoke);
  win.on('hide', revoke);
  win.on('minimize', revoke);
  const excluded = (host: string) => exclusions.some((d) => underDomain(host.replace(/\.$/, ''), d));
  const hide = () => {
    cancelSelection(visible);
    if (visible && !win.isDestroyed()) win.contentView.removeChildView(visible.view);
    visible = undefined;
  };
  function close(run: Run, tab: Tab) {
    if (tab === visible) hide();
    cancelSelection(tab);
    run.tabs.delete(tab.id);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    if (tab.id === run.current) run.current = [...run.tabs.keys()].at(-1) ?? '';
    if (!run.tabs.size) {
      if (owner(run.id)) revoke();
      runs.delete(run.id);
      vault.detach(run.session);
      void run.session.closeAllConnections().catch(() => undefined);
      void run.session.clearStorageData().catch(() => undefined);
    }
  }
  const end = (run: Run) => {
    for (const tab of run.tabs.values()) close(run, tab);
  };

  function add(run: Run) {
    required(run.tabs.size < 8);
    hide();
    const view = new WebContentsView({
      webPreferences: {
        session: run.session,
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
    });
    const wc = view.webContents;
    const tab: Tab = { id: randomUUID(), view, load: new RunBrowserLoad(wc), failed: false };
    run.tabs.set(tab.id, tab);
    run.current = tab.id;
    wc.on('login', (event, _details, _authInfo, reply) => {
      event.preventDefault();
      reply();
    });
    wc.setAudioMuted(true);
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.on('will-frame-navigate', (e) => {
      if (!siteOf(e.url)) e.preventDefault();
    });
    wc.on('will-redirect', (e) => {
      if (!siteOf(e.url)) e.preventDefault();
    });
    wc.on('did-start-navigation', (e) => {
      if (e.isMainFrame) {
        cancelSelection(tab);
        tab.mention = undefined;
        tab.failed = false;
      }
    });
    wc.on('render-process-gone', () => {
      tab.failed = true;
      if (tab === visible) hide();
    });
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape' && !input.isAutoRepeat) {
        event.preventDefault();
        if (tab.selection) cancelSelection(tab);
        else tab.escape = true;
      }
    });
    return tab;
  }

  function create(id: string): Run {
    required(enabled && runs.size < 16 && hasRun(id));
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
      const known = () =>
        !!wc &&
        !wc.isDestroyed() &&
        runs.get(id) === run &&
        [...run.tabs.values()].some((t) => t.view.webContents === wc);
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
      const policy = { ...NO_SITES, sites: [siteOf(wc!.getURL() ?? '') ?? ''] };
      if (!needsAddress(policy, details.url, main)) {
        reply({ cancel: !judge(policy, details.url, main, undefined, true).allow });
        return;
      }
      void jar.resolveHost(parsed.hostname).then(
        ({ endpoints }) => {
          reply({ cancel: !known() || !endpoints.length || endpoints.some((e) => localAddress(e.address)) });
        },
        () => reply({ cancel: true }),
      );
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
    add(run);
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
      win.contentView.addChildView(tab.view);
      visible = tab;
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
    const tab = current(run)!;
    const wc = tab.view.webContents;
    if (action === 'show') show(tab, data);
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
      tab.load.error = undefined;
      void tab.load.open(url).catch(() => undefined);
    }
    if (action === 'end') {
      await confirm(
        'Close this browser?',
        'Close all tabs in this conversation. Your draft and saved sign-ins stay available.',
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
          .executeJavaScriptInIsolatedWorld(101, [{ code: select }])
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
              tab.mention = '[' + label + ' · ref ' + token + ' in browser tab ' + tab.id + ' · ' + siteOf(url) + ']';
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
      tabs: [...run.tabs.values()].map((t) => ({
        id: t.id,
        title: t.view.webContents.getTitle().slice(0, 100) || 'New tab',
      })),
      address: address(active.load.waitingUrl ?? page.getURL()),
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
    } else if (action === 'computer') {
      if (!computer) throw new Error('UNAVAILABLE');
      await confirm(
        'Review Computer Use on Mac?',
        'macOS manages Window control and Screen Recording separately. This grants no agent access.',
      );
      await computer.settings('review');
    } else if (action === 'profiles') {
      await confirm(
        'Find browser profiles?',
        'Show the names of local Chrome, Edge, Brave, Chromium and Firefox profiles. Review sites separately before importing.',
      );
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
        await confirm('Review sites in ' + label + '?', 'Read only the site list and counts for this profile.');
        const rows = await read();
        reviewed = { profile: selected.id, label, rows };
        return rows;
      }
      if (!plan || !activeReview(plan, profile, status, authorizedUntil)) throw new Error('STALE');
      const selectedSites = plan.rows.filter((r) => !r.excluded);
      required(selectedSites.length > 0 && selectedSites.length <= 5000);
      await confirm(
        'Import sign-ins from ' + label + '?',
        'Replace or add ' +
          selectedSites.length +
          ' reviewed sites in all task browsers. Matching pages may reload. Only GateRook copies change.\n\n' +
          selectedSites.map((s) => s.site).join(', '),
      );
      const fresh = await vault.state();
      if (
        !activeReview(plan, profile, fresh, authorizedUntil) ||
        JSON.stringify(plan.rows) !== JSON.stringify(await read()) ||
        authorizedUntil <= Date.now()
      )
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
      computer: mac
        ? {
            control: systemPreferences.isTrustedAccessibilityClient(false),
            screen: systemPreferences.getMediaAccessStatus('screen') === 'granted',
          }
        : null,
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
        required(new URL(here).hash === '#settings/browser');
        if (busy) return { error: 'BUSY' };
        busy = true;
        try {
          const value = await configure(action, data, confirm);
          return valid() && here === workspace.getURL() ? { value } : { error: 'CANCELLED' };
        } finally {
          busy = false;
        }
      }
      const id = data['runId'];
      if (typeof id !== 'string') throw new Error('DENIED');
      if (action === 'hide') {
        if (visible && runs.get(id)?.tabs.has(visible.id)) hide();
        return { value: null };
      }
      if (personalActions.has(action) || action === 'permissions' || action === 'extension') {
        required(owner(id));
        if (action === 'pair' || action === 'extension') required(enabled && runs.has(id));
        if (action === 'permissions') {
          required(!!computer);
          await confirm(
            'Review Computer Use on Mac?',
            'Window control and Screen Recording are separate OS permissions. No app or agent access is granted.',
          );
          await computer!.settings('review');
          required(valid() && owner(id));
          return { value: permissions() };
        }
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
      if (action === 'allow' && e instanceof ToolError) {
        return { error: ['denied', 'cancelled'].includes(e.code) ? 'CANCELLED' : 'WINDOW' };
      }
      if (refusalAnswer(e)) return { error: 'FILES' };
      return {
        error:
          e instanceof Error && ['CANCELLED', 'STALE', 'ADDRESS', 'DENIED'].includes(e.message)
            ? e.message
            : 'UNAVAILABLE',
      };
    }
  });
  workspace.on('did-start-navigation', revoke);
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
    powerMonitor.off('lock-screen', revoke);
    powerMonitor.off('suspend', revoke);
    ipcMain.removeHandler(channel);
    ipcMain.removeListener(IPC.runStorageSeed, seed);
    app.off('select-client-certificate', denyClientCertificate);
    for (const run of runs.values()) end(run);
    computer?.cancel();
    void vault.flush().catch(() => undefined);
  });
  return { revoke };
}
