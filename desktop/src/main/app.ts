// GateRook's main process after the switch check (main.ts): the window and its app:// scheme, the core it starts
// and supervises, the signing proxy, the event stream that drives notifications, badge and tray, the token broker,
// the IPC of `window.gwDesktop`, updates, deep links (ARCHITECTURE.md §7.1–§7.4, A20).
import { app, dialog, ipcMain, Menu, nativeTheme, powerMonitor, protocol, safeStorage, session, shell, systemPreferences, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Broker } from '@gaterook/broker';
import { IPC, type DesktopCoreState, type GeneralSettings } from '../shared/contract.ts';
import { routeAppUrl, serveUi } from './app-protocol.ts';
import { checkResetConfirmation, finishApplicationReset, hasPendingReset, requestApplicationReset, type ResetPaths } from './application-reset.ts';
import { startTokenBroker } from './broker.ts';
import { prepareBridgeLibraries } from './bridge-libraries.ts';
import { callCore } from './core-client.ts';
import { coreArgv, coreEnv } from './core-command.ts';
import { CoreSupervisor, type ReadyCore } from './core-supervisor.ts';
import { deepLinkInArgv, deepLinkRoute, noticeRoute, SCHEME, uiOpenRoute } from './deep-links.ts';
import { desktopConfigPath, ensureHome, portProblem, portRequest, publicPortProblem, readDesktopConfig, writeDesktopConfig,
  type DesktopConfig } from './desktop-config.ts';
import { CoreEventFeed, type CoreEvent } from './events.ts';
import { allowedExternalUrl } from './external.ts';
import { aiPromptUrl } from './ai-prompt.ts';
import { planFileKey } from './file-key.ts';
import { FileKeyUnlock } from './file-key-unlock.ts';
import { NativeUnlockClient } from './native-unlock.ts';
import { OsFileKey } from './os-file-key.ts';
import { chooseAgentFiles, chooseAgentFolder, chooseDatabaseFile, chooseFile, choosePrivateKeyFile, chooseProjectFolder, chooseRepository, chooseVaultTokenFile, openClientConfig, openMcpb, pasteAgentFiles, reveal, type FilesOptions } from './files.ts';
import { databaseKind } from './database-file-picker.ts';
import { developmentRunId, developmentTrackerLink, openChatLink, openInApps, openWorktree } from './development-runs.ts';
import { developmentSignInEnded, developmentSignInUrl } from './development-sign-in.ts';
import { mcpSignInPage, signInEnded } from './mcp-sign-in.ts';
import { VerificationGate, runTeamAction, teamSignInUrl, type DetailedKind } from './team-sign-in.ts';
import { isTrustedSender } from './ipc-guard.ts';
import { IncomingConnections } from './incoming-connections.ts';
import { GoogleSignIn } from './google-sign-in.ts';
import { resolveLayout, type Layout } from './layout.ts';
import { applyLoginItem, launchedHidden } from './login.ts';
import { createLogger, type Logger } from './log.ts';
import { DesktopNotifications } from './notifications.ts';
import { canBind, findFreePort } from './ports.ts';
import { promotionInstallTime } from './promotion-age.ts';
import { Promotions } from './promotions.ts';
import { PeerTransportPump, type OpenTransportPage } from './peer-transport.ts';
import { mayUnlock, proxyToCore } from './proxy.ts';
import { RunBrowserHost } from './run-browser.ts';
import { ComputerUse } from './computer-use.ts';
import { BrowserSignIns, MAC_FILES_AND_FOLDERS, refusalAnswer } from './browser-sign-ins.ts';
import { browserKeys } from './browser-keys.ts';
import { CookieReadError } from './browser-cookies.ts';
import { ShutdownSequence } from './shutdown.ts';
import { createFullBackup, restoreFullBackup, type FullBackupHost, type RestoreContext } from './full-backup.ts';
import { EndpointShares, endpointShareInArgv } from './endpoint-shares.ts';
import { recoverFullRestore } from './full-backup-restore.ts';
import { RestoreValidation, startRestoreValidator } from './full-backup-validator.ts';
import { reportStartupFailure, StartupProblem } from './startup-failure.ts';
import { findDangerousSwitches } from './switches.ts';
import { transportPages } from './transport-window.ts';
import { AppTray, markImage, setBadge } from './tray.ts';
import { Updates } from './updater.ts';
import { autoUpdateWanted, betaUpdatesWanted } from './updates.ts';
import { APP_URL, createAppWindow, hardenAllContents, safeUrl, type AppWindow } from './window.ts';

/** Replaced by esbuild: true in a development bundle, false in a release (scripts/build.mjs). */
declare const __GW_DEV_BUILD__: boolean;
const DEV_BUILD = typeof __GW_DEV_BUILD__ === 'boolean' ? __GW_DEV_BUILD__ : false;
const macDevCwd = typeof __GW_DEV_BUILD__ === 'boolean' && __GW_DEV_BUILD__
  && !app.isPackaged && process.platform === 'darwin' && process.env['GW_DEV_LAUNCH_CWD'];

/** The Windows AppUserModelID: electron-builder's appId, so notifications belong to the installed app. */
export const APP_ID = 'ai.msrv.gaterook.desktop';

/** The title and message of main's dialog that shows a team action's detail before its prompt. */
const REVIEWS: Readonly<Record<DetailedKind, readonly [string, string]>> = {
  'share-audience': ['Change endpoint access', 'Review the affected participants'],
  'share-create-hosts': ['Share an endpoint', 'Review who gets access and the hosts'],
  'share-invite': ['Add people to a share', 'Review everyone it adds'],
  'share-tools': ['Share more tools', 'Review everything it widens'],
  'org-admit': ['Invite people', 'Review everyone it invites'],
  'org-widen': ['Loosen a policy', 'Review every setting it loosens'],
};

export function main(): Desktop | null {
  // Launch Services starts the app in /, while relative development paths belong to the caller.
  if (macDevCwd && __GW_DEV_BUILD__) {
    process.chdir(macDevCwd);
    delete process.env['GW_DEV_LAUNCH_CWD'];
  }
  const layout = resolveLayout({ devBuild: DEV_BUILD, packaged: app.isPackaged, appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath, homedir: homedir(), platform: process.platform, env: process.env });
  const log = createLogger(layout.home, layout.dev);
  app.setName(layout.dev ? 'GateRook Dev' : 'GateRook');
  if (layout.dev) {
    // A development build is another app to the OS: its own Keychain entry ("GateRook Dev Safe Storage"), never
    // the installed app's; and a development home gets its own Chromium profile, with it its own single-instance
    // lock: the smoke and a development window run side by side, each with its own core.
    app.setPath('userData', join(layout.home, 'electron'));
  } else {
    app.setPath('userData', join(app.getPath('appData'), 'GateRook'));
  }
  if (!app.requestSingleInstanceLock()) {
    log('another GateRook is running: it gets the arguments, this one quits');
    app.quit();
    return null;
  }
  protocol.registerSchemesAsPrivileged([
    // No V8 code cache for app:// scripts: a cache in the profile folder is code any program of the account could
    // replace, outside the asar's integrity check.
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
  // MSIX activation assigns the package's AUMID. Keep that identity for taskbar grouping and notifications.
  if (!process.windowsStore) app.setAppUserModelId(APP_ID);
  app.enableSandbox();
  // A development build doesn't claim gaterook:// for the development Electron on this machine.
  // MSIX declares its protocol in the package manifest; a runtime registry entry is private to the package.
  if (!layout.dev && !process.windowsStore) app.setAsDefaultProtocolClient(SCHEME);

  const desktop = new Desktop(layout, log);
  app.on('open-url', (event, url) => {
    event.preventDefault();
    desktop.deepLink(url);
  });
  app.on('second-instance', (_event, argv) => desktop.secondInstance(argv));
  app.on('web-contents-created', (_event, contents) => hardenAllContents(contents, log));
  app.on('window-all-closed', () => undefined); // the tray keeps the app (and the clients' gateway) running
  app.on('activate', () => desktop.showWindow());
  app.on('before-quit', (event) => desktop.beforeQuit(event));
  // A terminal's Ctrl+C or the system's SIGTERM quits like the menu does: the core is stopped, not orphaned.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
  if (macDevCwd && __GW_DEV_BUILD__) {
    // The development launcher owns the other end of this private pipe. Stop on Ctrl+C or launcher exit.
    process.stdin.on('data', () => app.quit());
    process.stdin.once('end', () => app.quit());
  }
  // A bug in main is logged, not shown as Electron's modal error box (which would hold the app, and the core's
  // clients, behind a dialog nobody may be there to close).
  process.on('uncaughtException', (e) => log(`uncaught: ${e.stack ?? e.message}`));
  process.on('unhandledRejection', (e) => log(`unhandled rejection: ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
  const shareFile = endpointShareInArgv(process.argv);
  if (shareFile) desktop.openShareFile(shareFile);
  const first = deepLinkInArgv(process.argv);
  if (first) desktop.deepLink(first);
  app.whenReady().then(async () => {
    if (existsSync(layout.home)) {
      try {
        recoverFullRestore(realpathSync(layout.home));
      } catch (e) {
        // Its messages say what to keep and do; they belong in front of the person, not only in the log.
        throw new StartupProblem(`GateRook couldn't finish restoring a full backup: ${(e as Error).message}`,
          { cause: e });
      }
    }
    if (hasPendingReset(layout.home)) await desktop.finishReset();
    else await desktop.start();
  }).catch((e: unknown) => reportStartupFailure(e, {
    log, logFile: join(layout.home, 'logs', 'desktop.log'),
    showErrorBox: (title, content) => dialog.showErrorBox(title, content),
    exit: (code) => app.exit(code),
  }));
  return desktop;
}

/** Everything main runs once the app is ready; the smoke (development builds) reaches in through `smokeHost()`. */
export class Desktop {
  readonly layout: Layout;
  readonly log: Logger;
  readonly supervisor: CoreSupervisor;
  private readonly fileKeyUnlock: FileKeyUnlock;
  private readonly nativeUnlock: NativeUnlockClient;
  private readonly osFileKey: OsFileKey;
  private readonly events: CoreEventFeed;
  private readonly googleSignIn = new GoogleSignIn();
  private readonly promotions: Promotions;
  /** The pump between the core and the hidden transport renderer of team sessions (docs/teams.md §10). */
  private peerTransport: PeerTransportPump | null = null;
  private readonly onResume = (): void => {
    if (!this.resetting && !this.quitting) this.peerTransport?.resumed();
  };
  private openTransportPage: OpenTransportPage | null = null;
  /** The browsers of task runs (docs/coding-agents.md §6.8). */
  private runBrowser: RunBrowserHost | null = null;
  private computerUse?: ComputerUse;
  /** Sign-ins the person imported from their own browsers, for the browsers of task runs. */
  private signIns: BrowserSignIns | null = null;
  /** What the operating system's firewall says about connections to GateRook, and asking it again. */
  private readonly incoming = new IncomingConnections({
    directIncoming: () => this.peerTransport?.hasDirectIncoming() ?? false,
    platform: process.platform, execPath: process.execPath, packaged: app.isPackaged,
    openPage: () => this.openTransportPage, openExternal: (url) => shell.openExternal(url), log: (line) => this.log(line),
  });
  private window: AppWindow | null = null;
  private windowReady = false;
  private tray: AppTray | null = null;
  private notifications: DesktopNotifications | null = null;
  private updates: Updates | null = null;
  private broker: Broker | null = null;
  private config: DesktopConfig;
  private pendingLink: string | null = null;
  /** The page asked for the core's state since it last loaded: pushes reach it. */
  private rendererSubscribed = false;
  /** The page listens to deep links since it last loaded (it asked for the pending one): a link can be pushed. */
  private deepLinksSubscribed = false;
  /** The instance of the core whose `ready` the page has: the proxy opens for that one only (§7.1). */
  private readyDeliveredFor: string | null = null;
  private relayEvents = false;
  private readonly consents = new Set<string>();
  private readonly requestedConsents = new Set<string>();
  private consentRevision = 0;
  private quitting = false;
  private stopped = false;
  private shutdown: ShutdownSequence | null = null;
  private resetting = false;
  private fullBackupBusy = false;
  /** A user-verification prompt of a team action is open. */
  private readonly verification = new VerificationGate((reason) => this.promptUser(reason));
  /** A restore that still validates its backup: a quit request ends it (`beforeQuit`). */
  private restoreValidation: RestoreValidation | null = null;
  private readonly endpointShares: EndpointShares;
  private endpointSharesSubscribed = false;
  /** A development smoke run (smoke.ts): no focus stealing, no notifications on screen. */
  private readonly smoke: boolean;
  private readonly smokeConsole: string[] = [];
  /** Set only by the development smoke: its answer to main's reset question, which it can't click. */
  private smokeResetAnswer: boolean | null = null;

  constructor(layout: Layout, log: Logger) {
    this.layout = layout;
    this.log = log;
    this.promotions = new Promotions({ platform: process.platform,
      installedAt: process.platform === 'darwin' || process.platform === 'win32' ? promotionInstallTime(app.getPath('userData')) : null });
    this.endpointShares = new EndpointShares({
      home: layout.home, core: () => this.supervisor.endpoint(),
      saveDialog: (options) => this.window ? dialog.showSaveDialog(this.window.win, options) : dialog.showSaveDialog(options),
      openDialog: (options) => this.window ? dialog.showOpenDialog(this.window.win, options) : dialog.showOpenDialog(options),
    });
    this.smoke = layout.dev && !!process.env['GW_SMOKE'];
    this.config = readDesktopConfig(layout.home).config;
    this.nativeUnlock = new NativeUnlockClient(join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'dist'),
      'native', process.platform === 'win32' ? 'gaterook-unlock.exe' : 'gaterook-unlock'));
    this.osFileKey = new OsFileKey({ home: layout.home, platform: process.platform, safe: safeStorage,
      native: this.nativeUnlock.call,
      windowHandle: () => {
        const handle = this.window?.win.getNativeWindowHandle();
        if (!handle) throw new Error('The unlock window is unavailable.');
        return handle.length === 8 ? handle.readBigUInt64LE().toString() : handle.readUInt32LE().toString();
      },
      keychainService: `${layout.dev ? 'GateRook Dev' : 'GateRook'} Safe Storage`,
    });
    this.fileKeyUnlock = new FileKeyUnlock({
      load: () => this.osFileKey.load(),
      changed: (state) => this.onCoreState(state ?? this.supervisor.state()),
      log: (line) => log(line),
      denied: () => app.quit(),
      details: () => this.osFileKey.details(),
    });
    this.supervisor = new CoreSupervisor({
      version: app.getVersion(),
      home: layout.home,
      ports: () => ({ port: this.config.port, publicPort: this.config.publicPort }),
      command: () => {
        const { file, args } = coreArgv(layout.core, { home: layout.home, resources: layout.resources, bridgeJar: layout.bridgeJar,
          pluginHostJar: layout.pluginHostJar });
        return { file, args, env: coreEnv(process.env, layout.dev, { home: layout.home }) };
      },
      fileKey: () => this.prepareFileKey(),
      log: (line) => log(line),
      ...(layout.dev && process.env['GW_DEV_CORE_STDERR'] === '1' ? { stderrLine: (l: string) => process.stderr.write(`[core] ${l}\n`) } : {}),
    });
    this.events = new CoreEventFeed({
      onEvent: (e) => this.onCoreEvent(e),
      // The stream (re)opened: what happened meanwhile may be missed; ask for the counts and the waiting sign-ins.
      onOpen: () => {
        void this.refreshCounters();
        const core = this.supervisor.endpoint();
        if (core && !core.locked) void this.syncConsents(core);
      },
      log: (line) => log(line),
    });
  }

  async start(): Promise<void> {
    // Use the macOS export's transparent margins so the Dock matches the visual size of neighboring apps.
    if (process.platform === 'darwin') app.dock?.setIcon(markImage(512, 'macos'));
    ensureHome(this.layout.home);
    if (!this.layout.dev) prepareBridgeLibraries(this.layout.resources, this.layout.home, process.platform);
    const { config, problem } = readDesktopConfig(this.layout.home);
    if (problem) this.log(problem);
    this.config = config;
    if (!existsSync(desktopConfigPath(this.layout.home))) writeDesktopConfig(this.layout.home, config);
    this.log(`GateRook ${app.getVersion()} starting (${this.layout.dev ? 'development build' : 'release'}), `
      + `home ${this.layout.home}, UI ${this.layout.uiRoot}, core ${this.layout.core.kind}`);

    this.hardenSession();
    this.registerProtocol();
    this.registerIpc();
    app.setAboutPanelOptions({ applicationName: 'GateRook', applicationVersion: app.getVersion(),
      copyright: 'Copyright © 2026 GateRook' });
    Menu.setApplicationMenu(appMenu(this.layout.dev));

    const window = createAppWindow({ preload: this.layout.preload, dev: this.layout.dev, log: this.log,
      consentPending: () => this.consents.size > 0, onProtected: () => this.computerUse?.cancel() });
    this.window = window;
    // Behind the CSP, a second wall: nothing the window asks for leaves the app (main's own requests to the core and
    // the updater's are not the window's and pass).
    const appContents = window.win.webContents.id;
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'file://*/*'] },
      (details, callback) => {
        const refuse = details.webContentsId === appContents;
        if (refuse) this.log(`refused a ${details.resourceType} request of the window to ${safeUrl(details.url)}`);
        callback({ cancel: refuse });
      });
    window.win.on('close', (event) => {
      if (this.quitting) return;
      event.preventDefault();
      window.win.hide();
    });
    window.win.webContents.on('did-navigate', (_event, url) => {
      // A new document in the window (a reload, a crash recovery): it subscribes again, and the proxy waits until it
      // has `ready` again. Not `did-start-loading`: that also fires for loads inside the page that keep the document.
      this.log(`page loaded: ${safeUrl(url)}`);
      this.computerUse?.cancel();
      this.promotions.forgetWindow();
      this.rendererSubscribed = false;
      this.deepLinksSubscribed = false;
      this.endpointSharesSubscribed = false;
      this.endpointShares.invalidateReview();
      this.readyDeliveredFor = null;
      this.relayEvents = false;
    });
    window.win.webContents.on('render-process-gone', (_event, details) => {
      this.promotions.forgetWindow();
      this.log(`renderer gone (${details.reason}); reloading`);
      if (!this.quitting) setTimeout(() => window.win.loadURL(APP_URL), 1000).unref();
    });
    if (this.smoke) {
      // The smoke reads what the page said: a CSP or Trusted Types refusal in normal use is a finding.
      window.win.webContents.on('console-message', (event) => {
        if (event.level === 'error' || event.level === 'warning') this.smokeConsole.push(`${event.level}: ${event.message.slice(0, 500)}`);
      });
    }
    const hidden = launchedHidden(this.config.startHidden) || (this.smoke && process.env['GW_SMOKE_HIDDEN'] === '1');
    window.win.once('ready-to-show', () => {
      this.windowReady = true;
      if (!hidden || (this.fileKeyUnlock.state() && !this.smoke)) this.showWindow();
    });
    void window.win.loadURL(APP_URL);

    this.tray = new AppTray({
      open: () => this.showWindow(),
      openApprovals: () => this.openRoute('approvals'),
      quit: () => app.quit(),
    });
    this.notifications = new DesktopNotifications({
      log: this.log,
      windowFocused: () => !!this.window && this.window.win.isVisible() && this.window.win.isFocused(),
      review: (route) => this.openRoute(noticeRoute(route) ?? 'approvals'),
      focus: () => this.showWindow(),
      deny: async (path, body) => {
        const core = this.supervisor.endpoint();
        if (!core) throw new Error('The core is not running');
        return (await callCore(core, 'POST', path, body)).status;
      },
      report: (event, detail) => {
        const core = this.supervisor.endpoint();
        if (core) void callCore(core, 'POST', '/internal/notifications/desktop', { event, ...(detail ? { detail } : {}) })
          .catch((e: Error) => this.log(`notification report failed: ${e.message}`));
      },
      badge: (pending) => this.setPending(pending),
      display: !this.smoke,
    });
    this.updates = new Updates({
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      userDataPath: app.getPath('userData'),
      log: this.log,
      push: (state) => this.send(IPC.updateStatePush, state),
      autoUpdate: async () => {
        const general = await this.generalSettings();
        if (general) this.rememberUpdateSettings(general);
        return autoUpdateWanted(general?.autoUpdate, this.config.autoUpdate);
      },
      betaUpdates: async () => {
        const general = await this.generalSettings();
        if (general) this.rememberUpdateSettings(general);
        return betaUpdatesWanted(general?.betaUpdates, this.config.betaUpdates);
      },
      prepareInstall: async () => {
        if (this.resetting || this.quitting || this.fullBackupBusy) throw new Error('GateRook is busy or closing.');
        // Squirrel closes windows before before-quit; let our close handler release them.
        this.quitting = true;
        await this.stopForQuit();
      },
      installFailed: (message) => {
        this.log(`update install failed: ${message}`);
        dialog.showErrorBox('GateRook could not install the update',
          `${message}\n\nGateRook will reopen. Check for updates and try again.`);
        app.relaunch();
        app.quit();
      },
    });
    this.updates.schedule();
    this.openTransportPage = transportPages({ preload: this.layout.transportPreload, script: this.layout.transportScript,
      dev: this.layout.dev, log: this.log });
    this.peerTransport = new PeerTransportPump({ openPage: this.openTransportPage, log: this.log, incomingChanged: () => {
      this.incoming.invalidate();
      this.send(IPC.incomingChanged, null);
    } });
    const native = join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'dist'), 'native');
    if (process.platform === 'darwin') {
      this.computerUse = new ComputerUse(join(native, 'gaterook-window'), () => this.config.computerUse,
        computerUse => {
          const next = { ...this.config, computerUse };
          // A failed write must never enable capture or leave it active for this session after a withdrawal.
          if (!computerUse) this.config = next;
          writeDesktopConfig(this.layout.home, next);
          this.config = next;
        }, id => this.send(IPC.computerUseAccessChanged, id), { home: this.layout.home, safe: safeStorage });
    }
    this.signIns = new BrowserSignIns({ dir: app.getPath('userData'), safe: safeStorage, log: this.log,
      // Launch Services attributes file access to the signed development bundle too.
      environment: { platform: process.platform, home: homedir(), env: process.env,
        app: app.isPackaged ? app.getName() : macDevCwd ? 'GateRook' : undefined },
      keys: (source) => browserKeys(source, { platform: process.platform,
        helper: process.platform === 'darwin' ? join(native, 'gaterook-browser-key') : null }),
      openSettings: () => shell.openExternal(MAC_FILES_AND_FOLDERS) });
    this.runBrowser = new RunBrowserHost({
      log: this.log,
      computerUse: this.computerUse,
      signIns: this.signIns,
      storagePreload: this.layout.runStoragePreload,
      window: () => this.window?.win ?? null,
      decisionScreen: () => this.window?.decisionScreen() ?? false,
      push: (state) => this.send(IPC.runBrowserStatePush, state),
      picked: (pick) => this.send(IPC.runBrowserPickPush, pick),
      askDialog: async (type, message) => {
        const alert = type === 'alert';
        const options = { type: 'question' as const, title: 'The page asks', message: message || 'The page asks to continue.',
          buttons: alert ? ['OK'] : ['Cancel', 'OK'], defaultId: alert ? 0 : 1, cancelId: 0 };
        const answer = this.window ? await dialog.showMessageBox(this.window.win, options) : await dialog.showMessageBox(options);
        return alert || answer.response === 1;
      },
    });
    powerMonitor.on('resume', this.onResume);

    this.supervisor.onState((state) => this.onCoreState(state));
    this.supervisor.onReady((core) => this.onCoreReady(core));
    this.supervisor.onDown(() => this.onCoreDown());
    this.broker = await startTokenBroker({ home: this.layout.home, core: () => this.supervisor.endpoint(), log: this.log });
    await this.supervisor.start();
  }

  // ── The core ────────────────────────────────────────────────────────────────────────────────────────────────

  private async prepareFileKey(): Promise<{ fileKey: Buffer | null; protection: string }> {
    const off = this.layout.dev && process.env['GW_DESKTOP_PROTECTION'] === 'off';
    if (!off) await this.osFileKey.initialize();
    const plan = await (off ? planFileKey(this.layout.home, null) : this.fileKeyUnlock.prepare());
    if (plan.note) this.log(`OS protection: ${plan.note}`);
    return { fileKey: plan.fileKey, protection: plan.protection };
  }

  private onCoreState(state: DesktopCoreState): void {
    this.endpointShares.coreChanged();
    if (this.resetting) return;
    if (!(this.fullBackupBusy && state.kind === 'starting')) this.send(IPC.coreStatePush, state);
    // A hidden login launch may finish loading before the broker starts and the unlock gate is published.
    if (state.kind === 'unlock-required' && !state.unlocking && !this.smoke && this.windowReady) this.showWindow();
    if (state.kind === 'ready' && this.rendererSubscribed) this.readyDeliveredFor = this.supervisor.endpoint()?.instanceNonce ?? null;
    this.tray?.update({ core: state.kind === 'ready' ? (state.locked ? 'locked' : null)
      : state.kind === 'unlock-required' ? 'locked' : state.kind === 'starting' ? 'starting' : state.kind === 'failed' ? 'didn’t start' : 'stopped' });
  }

  private onCoreReady(core: ReadyCore): void {
    if (this.resetting) return;
    this.events.start(core);
    this.notifications?.coreRestarted();
    void this.afterReady(core);
  }

  private async afterReady(core: ReadyCore): Promise<void> {
    if (core.locked) return; // a locked core answers only the master key's routes
    // Team sessions reach other computers through main's transport; without its stream the core says so.
    if (!this.resetting && !this.quitting) this.peerTransport?.start(core);
    // Task runs' browser tools reach pages through main's browser host and its command stream.
    if (!this.resetting && !this.quitting) this.runBrowser?.start(core);
    await this.refreshCounters();
    await this.syncConsents(core);
    const general = await this.generalSettings();
    if (general) {
      this.storeLoginSettings({ openAtLogin: general.openAtLogin, startHidden: general.startHidden });
      this.rememberUpdateSettings(general);
    }
  }

  /** Main's copy of "Check for updates automatically" and "Get beta versions", for the hours the core doesn't answer. */
  private rememberUpdateSettings(s: { autoUpdate: boolean; betaUpdates: boolean }): void {
    if (this.resetting || this.quitting) return;
    if (this.config.autoUpdate === s.autoUpdate && this.config.betaUpdates === s.betaUpdates) return;
    this.config = { ...this.config, autoUpdate: s.autoUpdate, betaUpdates: s.betaUpdates };
    try {
      writeDesktopConfig(this.layout.home, this.config);
    } catch (e) {
      this.log(`desktop.json: ${(e as Error).message}`);
    }
  }

  private onCoreDown(): void {
    this.events.stop();
    this.peerTransport?.stop();
    this.runBrowser?.disconnect();
    this.readyDeliveredFor = null;
    this.consents.clear();
    this.requestedConsents.clear();
    this.consentRevision++;
    this.window?.refreshProtection();
  }

  private onCoreEvent(e: CoreEvent): void {
    if (this.resetting || this.fullBackupBusy) return;
    if (this.relayEvents) this.send(IPC.eventPush, { type: e.type, data: e.data, id: e.id });
    const data = (typeof e.data === 'object' && e.data !== null ? e.data : {}) as Record<string, unknown>;
    switch (e.type) {
      case 'notify.desktop':
        this.notifications?.onNotice(e.data);
        break;
      case 'notify.resolved':
        this.notifications?.resolved(data['id']);
        break;
      case 'team.inbox':
      case 'team.window-request': {
        // The main window may be closed to the tray. Reading the inbox also reconciles its desktop notice.
        const core = this.supervisor.endpoint();
        if (core && !core.locked && !this.window?.win.isFocused()) {
          void callCore(core, 'GET', e.type === 'team.window-request' ? '/api/teams/inbox?fresh=true' : '/api/teams/inbox')
            .catch((err: Error) => this.log(`team inbox: ${err.message}`));
        }
        break;
      }
      case 'approval.resolved':
        this.notifications?.resolved(data['id']);
        void this.refreshCounters();
        break;
      case 'approval.requested':
        void this.refreshCounters();
        break;
      case 'oauth.consent.requested': {
        const core = this.supervisor.endpoint();
        if (core && !core.locked && typeof data['id'] === 'string') void this.syncConsents(core, data['id']);
        break;
      }
      case 'oauth.consent.resolved': {
        this.consentRevision++;
        if (typeof data['id'] === 'string') {
          this.consents.delete(data['id']);
          this.requestedConsents.delete(data['id']);
        }
        this.window?.refreshProtection();
        this.notifications?.consentResolved(data['id']);
        const core = this.supervisor.endpoint();
        if (core && !core.locked) void this.syncConsents(core);
        break;
      }
      case 'mcp-server.sign-in':
        // The person signed in to an MCP server in the browser: GateRook comes back to the front with the result.
        if (signInEnded(e.type, e.data)) this.showWindow();
        break;
      case 'development.sign-in':
        // A tracker sign-in came back from the browser: GateRook comes forward with the result, or the sites to choose.
        if (developmentSignInEnded(e.type, e.data)) this.showWindow();
        break;
      case 'ui.open': {
        // "Open in app" in Slack or Telegram (§7.4 `ui.open {path}`): the window comes forward on that path, through
        // the allowlist a notification's Review uses; any other path only brings the window forward.
        const route = uiOpenRoute(e.data);
        if (route) this.openRoute(route);
        else {
          this.showWindow();
          this.window?.gate.rearm();
        }
        break;
      }
      case 'tunnel.state':
        if (typeof data['state'] === 'string') this.tray?.update({ tunnel: data['state'] });
        break;
      case 'core.restart-required':
        void this.onRestartRequired(data);
        break;
      default:
        break;
    }
  }

  /** Settings › Local API or Tunnel changed what the core starts with: new ports into desktop.json, then a restart. */
  private async onRestartRequired(data: Record<string, unknown>): Promise<void> {
    const port = Number.isInteger(data['port']) ? (data['port'] as number) : this.config.port;
    const publicPort = Number.isInteger(data['publicPort']) ? (data['publicPort'] as number) : this.config.publicPort;
    const problem = portProblem(port, publicPort) ?? publicPortProblem(publicPort, port);
    if (problem) {
      this.log(`core.restart-required ignored: ${problem}`);
      return;
    }
    if (port !== this.config.port || publicPort !== this.config.publicPort) {
      this.config = { ...this.config, port, publicPort };
      writeDesktopConfig(this.layout.home, this.config);
    }
    this.log(`restarting the core (${String(data['reason'] ?? 'settings changed').slice(0, 40)}) on 127.0.0.1:${port}`);
    await this.supervisor.restart();
  }

  private async refreshCounters(): Promise<void> {
    const core = this.supervisor.endpoint();
    if (!core || core.locked) return;
    try {
      const answer = await callCore<{ pendingApprovals?: unknown; tunnel?: unknown }>(core, 'GET', '/api/nav/counters');
      if (answer.status !== 200) return;
      if (Number.isInteger(answer.body.pendingApprovals)) this.setPending(answer.body.pendingApprovals as number);
      if (typeof answer.body.tunnel === 'string') this.tray?.update({ tunnel: answer.body.tunnel });
    } catch (e) {
      this.log(`counters: ${(e as Error).message}`);
    }
  }

  private async syncConsents(core: ReadyCore, requestedId?: string): Promise<void> {
    if (requestedId) this.requestedConsents.add(requestedId);
    const revision = ++this.consentRevision;
    try {
      const answer = await callCore<unknown>(core, 'GET', '/api/oauth/consents');
      if (revision !== this.consentRevision || core.instanceNonce !== this.supervisor.endpoint()?.instanceNonce) return;
      if (answer.status !== 200 || !Array.isArray(answer.body)) return;
      this.consents.clear();
      for (const c of answer.body as { id?: unknown; ingress?: unknown }[]) {
        if (c.ingress !== 'LOCAL' || typeof c.id !== 'string') continue;
        this.consents.add(c.id);
        if (this.requestedConsents.has(c.id)) {
          this.window?.gate.rearm();
          this.notifications?.onConsent(c);
        }
      }
      this.requestedConsents.clear();
      this.window?.refreshProtection();
    } catch {
      // A core without K3's routes: no sign-ins to wait for.
    }
  }

  private setPending(pending: number): void {
    this.tray?.update({ pending });
    setBadge(this.window?.win ?? null, pending);
  }

  private async generalSettings(): Promise<{ openAtLogin: boolean; startHidden: boolean; autoUpdate: boolean;
    betaUpdates: boolean } | null> {
    const core = this.supervisor.endpoint();
    if (!core || core.locked) return null;
    try {
      const answer = await callCore<{ values?: Record<string, unknown> }>(core, 'GET', '/api/settings/general');
      const v = answer.status === 200 ? answer.body.values : undefined;
      if (!v) return null;
      return { openAtLogin: v['openAtLogin'] !== false, startHidden: v['startHidden'] !== false,
        autoUpdate: v['autoUpdate'] !== false, betaUpdates: v['betaUpdates'] === true };
    } catch {
      return null;
    }
  }

  /**
   * The person confirms a team action (docs/teams.md §6): Touch ID where the Mac has it, otherwise a dialog of main's
   * own that the page can't answer. `reason` is the core's description of the action, completing "GateRook is trying
   * to …". Resolves false when they cancel. {@link VerificationGate} lets one prompt through at a time.
   */
  private async promptUser(reason: string): Promise<boolean> {
    if (process.platform === 'darwin' && systemPreferences.canPromptTouchID()) {
      try {
        await systemPreferences.promptTouchID(reason);
        return true;
      } catch {
        return false;
      }
    }
    const options = {
      type: 'question' as const,
      buttons: ['Confirm', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'Confirm in GateRook',
      detail: `GateRook is trying to ${reason}.`,
    };
    const answer = this.window ? await dialog.showMessageBox(this.window.win, options) : await dialog.showMessageBox(options);
    return answer.response === 0;
  }

  private storeLoginSettings(s: { openAtLogin: boolean; startHidden: boolean }): void {
    if (this.resetting || this.quitting) return;
    if (this.config.openAtLogin !== s.openAtLogin || this.config.startHidden !== s.startHidden) {
      this.config = { ...this.config, ...s };
      writeDesktopConfig(this.layout.home, this.config);
    }
    applyLoginItem(s, this.layout.dev, this.log);
  }

  // ── The window, deep links ──────────────────────────────────────────────────────────────────────────────────

  showWindow(): void {
    // The development smoke shows the window without taking the person's focus.
    if (this.smoke) this.window?.win.showInactive();
    else this.window?.show();
  }

  /** Brings the window forward on an allowlisted route (navigation only, §7.1). */
  openRoute(route: string): void {
    if (route === 'approvals') {
      void this.openQueue();
      return;
    }
    this.showWindow();
    this.window?.gate.rearm();
    this.pendingLink = route;
    // Pushed once the page listens to deep links (it asked for the pending one), else kept until it asks.
    const contents = this.window?.win.webContents;
    if (this.deepLinksSubscribed && contents && !contents.isDestroyed()) {
      contents.send(IPC.deepLinkPush, route);
      this.pendingLink = null;
    }
  }

  /**
   * The queue (a burst summary's Review, the tray's Approvals): the UI takes a request, not the bare queue, as a link
   * from outside (ui/src/app/shell/deep-links.ts), so main opens the first waiting one — the queue is beside it.
   */
  private async openQueue(): Promise<void> {
    const core = this.supervisor.endpoint();
    let first: string | null = null;
    if (core && !core.locked) {
      try {
        const answer = await callCore<{ items?: { id?: unknown }[] }>(core, 'GET', '/api/approvals?status=pending&limit=1');
        const id = answer.status === 200 ? answer.body.items?.[0]?.id : undefined;
        first = typeof id === 'string' ? deepLinkRoute(`approvals/${id}`) : null;
      } catch (e) {
        this.log(`approvals queue: ${(e as Error).message}`);
      }
    }
    if (first) this.openRoute(first);
    else this.showWindow();
  }

  deepLink(link: string): void {
    const route = deepLinkRoute(link);
    if (!route) {
      this.log('ignored a deep link that leads nowhere allowed');
      return;
    }
    if (!this.window) {
      this.pendingLink = route; // before the window exists: delivered once the page asks
      return;
    }
    this.openRoute(route);
  }

  /** Opening a shared file only presents the import screen; decryption and writes need explicit UI actions. */
  openShareFile(path: string): void {
    const file = this.endpointShares.openFile(path);
    if (!file) return;
    if (this.window) {
      this.showWindow();
      this.window.gate.rearm();
      if (this.endpointSharesSubscribed) this.window.win.webContents.send(IPC.endpointSharePush, file);
    }
  }

  secondInstance(argv: string[]): void {
    // The other process checked its own switches before it got here; a launch that carries dangerous ones is
    // ignored all the same (only the deep link would be used, never the switches).
    if (findDangerousSwitches(argv, () => false, { allowNoSandbox: false }).length > 0) {
      this.log('ignored a second launch with dangerous switches');
      return;
    }
    const shareFile = endpointShareInArgv(argv);
    if (shareFile) { this.openShareFile(shareFile); return; }
    const link = deepLinkInArgv(argv);
    if (link) this.deepLink(link);
    else this.showWindow();
  }

  private send(channel: string, payload: unknown): void {
    const contents = this.window?.win.webContents;
    if (!contents || contents.isDestroyed() || !this.rendererSubscribed) return;
    contents.send(channel, payload);
  }

  // ── app:// and IPC ──────────────────────────────────────────────────────────────────────────────────────────

  private hardenSession(): void {
    const s = session.defaultSession;
    // The only permission the UI uses: writing (sanitized) text to the clipboard.
    s.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
    s.setPermissionCheckHandler((_contents, permission) => permission === 'clipboard-sanitized-write');
    s.setDevicePermissionHandler(() => false);
    s.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    s.on('will-download', (event) => event.preventDefault());
  }

  private registerProtocol(): void {
    protocol.handle('app', async (request) => {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return new Response(null, { status: 404 });
      }
      const route = routeAppUrl(url);
      if (route.kind === 'api') {
        // The core checks Store client methods and resolved destinations before previewing or applying changes.
        const core = this.supervisor.endpoint();
        // Only once the page got `ready` from this core: before that, the status screen owns the window.
        const open = !this.resetting && !this.fullBackupBusy && core && this.readyDeliveredFor === core.instanceNonce ? core : null;
        const answer = await proxyToCore(request, route.target, open);
        // Restore or Create of the master key unlocks the core without a restart: main asks it again.
        if (open?.locked && mayUnlock(request.method, route.target, answer.status)) void this.recheckLock(open);
        return answer;
      }
      return serveUi(this.layout.uiRoot, route);
    });
  }

  /**
   * After a Restore or Create through the window: whether the locked core is unlocked now (`GET /api/health`). Then
   * main does what it skipped while the core was locked — the tray, the counters, the waiting sign-ins, General.
   */
  private async recheckLock(core: ReadyCore): Promise<void> {
    try {
      const answer = await callCore<{ locked?: unknown } | null>(core, 'GET', '/api/health');
      const health = answer.body;
      if (answer.status !== 200 || typeof health !== 'object' || health === null || health.locked) return;
      const unlocked = this.supervisor.unlocked(core.instanceNonce);
      if (unlocked) await this.afterReady(unlocked);
    } catch (e) {
      this.log(`health after a master key change: ${(e as Error).message}`);
    }
  }

  private trusted(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame;
    return isTrustedSender({
      frameUrl: frame?.url,
      isMainFrame: !!frame && frame.parent === null,
      isAppWindow: !!this.window && event.sender === this.window.win.webContents,
    });
  }

  private registerIpc(): void {
    const files: FilesOptions = { home: this.layout.home, core: () => this.supervisor.endpoint(),
      window: () => this.window?.win ?? null, log: this.log };
    const handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
      ipcMain.handle(channel, async (event, ...args: unknown[]) => {
        if (!this.trusted(event)) {
          this.log(`IPC ${channel} refused: not the app's window`);
          throw new Error('Not allowed');
        }
        if (this.resetting || this.quitting || (this.fullBackupBusy
            && channel !== IPC.coreState && channel !== IPC.updateState && channel !== IPC.pendingDeepLink)) {
          throw new Error('GateRook is busy or closing.');
        }
        return fn(...args);
      });
    };
    const on = (channel: string, fn: (...args: unknown[]) => void): void => {
      ipcMain.on(channel, (event, ...args: unknown[]) => {
        if (!this.trusted(event)) {
          this.log(`IPC ${channel} refused: not the app's window`);
          return;
        }
        if (this.resetting || this.quitting || this.fullBackupBusy) return;
        fn(...args);
      });
    };

    handle(IPC.coreState, () => {
      this.rendererSubscribed = true;
      const unlock = this.fileKeyUnlock.state();
      if (unlock) return [unlock];
      const core = this.supervisor.endpoint();
      if (this.supervisor.state().kind === 'ready' && core) this.readyDeliveredFor = core.instanceNonce;
      return this.supervisor.replay();
    });
    handle(IPC.pendingDeepLink, () => {
      // The page subscribes to deep links (preload onDeepLink): from now on they are pushed.
      this.deepLinksSubscribed = true;
      const link = this.pendingLink;
      this.pendingLink = null;
      return link;
    });
    handle(IPC.pendingEndpointShare, () => {
      this.endpointSharesSubscribed = true;
      return this.endpointShares.selectedFile();
    });
    handle(IPC.createEndpointShare, (options, passphrase) => this.endpointShares.create(options, passphrase));
    handle(IPC.chooseEndpointShare, () => this.endpointShares.choose());
    handle(IPC.previewEndpointShare, (passphrase) => this.endpointShares.preview(passphrase));
    handle(IPC.importEndpointShare, (options) => this.endpointShares.import(options));
    handle(IPC.discardEndpointShare, (handle) => this.endpointShares.discard(handle));
    handle(IPC.updateState, () => this.updates?.current() ?? null);
    handle(IPC.getPromotions, (...args) => {
      if (args.length) throw new Error('Promotion selection does not accept arguments.');
      return this.promotions.list();
    });
    handle(IPC.openPromotion, (...args) => {
      if (args.length !== 1 || !this.window?.win.isFocused()) throw new Error('Choose a promotion in the GateRook window.');
      return this.promotions.open(args[0], async url => {
        if (this.resetting || this.quitting || this.fullBackupBusy || !this.window?.win.isFocused()) {
          throw new Error('Choose a promotion in the GateRook window.');
        }
        await shell.openExternal(url);
      });
    });
    handle(IPC.openExternal, async (url) => {
      const allowed = allowedExternalUrl(url);
      if (!allowed) throw new Error('GateRook opens only https links to documentation.');
      await shell.openExternal(allowed);
    });
    handle(IPC.openAiPrompt, async (client, prompt) => {
      await shell.openExternal(aiPromptUrl(client, prompt));
    });
    handle(IPC.saveFile, (purpose) => chooseFile(files, purpose, true));
    handle(IPC.openFile, (purpose) => chooseFile(files, purpose, false));
    handle(IPC.choosePrivateKeyFile, () => choosePrivateKeyFile(files));
    handle(IPC.chooseDatabaseFile, (...args) => chooseDatabaseFile(files, databaseKind(args)));
    handle(IPC.chooseRepository, (...args) => {
      if (args.length) throw new Error('Repository selection does not accept arguments.');
      return chooseRepository(files);
    });
    handle(IPC.chooseVaultTokenFile, (...args) => {
      if (args.length) throw new Error('Choosing a Vault token file does not accept arguments.');
      return chooseVaultTokenFile(files);
    });
    handle(IPC.chooseProjectFolder, (...args) => {
      if (args.length) throw new Error('Choosing a project folder does not accept arguments.');
      return chooseProjectFolder(files);
    });
    handle(IPC.chooseAgentFiles, (...args) => {
      if (args.length) throw new Error('Choosing files for an agent does not accept arguments.');
      return chooseAgentFiles(files);
    });
    handle(IPC.pasteAgentFiles, (...args) => {
      if (args.length !== 1 || !this.window?.win.isFocused()) throw new Error('Paste files in the GateRook window.');
      return pasteAgentFiles(files, args[0]);
    });
    handle(IPC.chooseAgentFolder, (...args) => {
      if (args.length) throw new Error('Choosing a folder for an agent does not accept arguments.');
      return chooseAgentFolder(files);
    });
    handle(IPC.signInToGoogle, (...args) => {
      if (args.length) throw new Error('Google sign-in does not accept arguments.');
      return this.googleSignIn.signIn();
    });
    handle(IPC.openMcpb, (id) => openMcpb(files, id));
    handle(IPC.openMcpSignIn, async (id) => {
      await shell.openExternal(await mcpSignInPage(this.supervisor.endpoint(), id));
    });
    handle(IPC.openTeamSignIn, async (id) => {
      // Only a development build has a sign-in page on this computer (the test provider).
      await shell.openExternal(await teamSignInUrl(this.supervisor.endpoint(), id, DEV_BUILD && !app.isPackaged));
    });
    handle(IPC.openDevelopmentSignIn, async (...args) => {
      if (args.length !== 1) throw new Error('Opening a sign-in takes its id only.');
      // Only a development build opens a page on this computer: a stand-in provider of the tests.
      await shell.openExternal(await developmentSignInUrl(this.supervisor.endpoint(), args[0], DEV_BUILD && !app.isPackaged));
    });
    handle(IPC.listOpenInApps, (...args) => {
      if (args.length) throw new Error('Listing the apps for a worktree does not accept arguments.');
      return openInApps();
    });
    handle(IPC.openWorktree, (...args) => {
      if (args.length !== 2) throw new Error('Opening a worktree takes a run and an app only.');
      // It starts another program on the run's files: only for someone at GateRook's own window.
      if (!this.window?.win.isFocused()) throw new Error('Choose this from the GateRook window.');
      return openWorktree(this.supervisor.endpoint(), args[0], args[1], { openPath: (dir) => shell.openPath(dir) });
    });
    handle(IPC.openTrackerLink, async (...args) => {
      if (args.length !== 2) throw new Error('Opening a ticket system link takes a connection and a link only.');
      await shell.openExternal(await developmentTrackerLink(this.supervisor.endpoint(), args[0], args[1]));
    });
    handle(IPC.openChatLink, (...args) => {
      if (args.length !== 1) throw new Error('Opening a link from a conversation takes the link only.');
      return openChatLink(args[0], {
        confirm: async (page) => {
          const options = { type: 'question' as const, title: 'Open link', message: 'Open this link in your browser?',
            detail: page, buttons: ['Cancel', 'Open'], defaultId: 0, cancelId: 0 };
          const answer = this.window ? await dialog.showMessageBox(this.window.win, options) : await dialog.showMessageBox(options);
          return answer.response === 1;
        },
        open: (page) => shell.openExternal(page),
      });
    });
    handle(IPC.showRunBrowser, (...args) => {
      if (args.length < 2 || args.length > 3) throw new Error('Showing a run\'s browser takes the run, the pane\'s place and whether it waits aside only.');
      return this.runBrowser?.show(args[0], args[1], args[2]) ?? null;
    });
    handle(IPC.runBrowserPreview, (...args) => {
      if (args.length !== 2) return null;
      return this.runBrowser?.preview(args[0], args[1]) ?? null;
    });
    handle(IPC.runBrowserAction, async (...args) => {
      if (args.length < 2 || args.length > 3) throw new Error('A browser action takes the run, the action and a tab or an address only.');
      if (args[1] !== 'open-outside') return (await this.runBrowser?.action(args[0], args[1], args[2])) ?? null;
      // The run's page in the person's own browser, after the same confirmation as a link in a conversation.
      const page = this.runBrowser?.currentUrl(args[0]);
      if (page) {
        await openChatLink(page, {
          confirm: async (url) => {
            const options = { type: 'question' as const, title: 'Open page', message: 'Open this page in your browser?',
              detail: url, buttons: ['Cancel', 'Open'], defaultId: 0, cancelId: 0 };
            const answer = this.window ? await dialog.showMessageBox(this.window.win, options) : await dialog.showMessageBox(options);
            return answer.response === 1;
          },
          open: (url) => shell.openExternal(url),
        });
      }
      return null; // the run's browser didn't change
    });
    handle(IPC.computerApps, async (...args) => {
      const core = this.supervisor.endpoint();
      const [action, id, token, choice] = args;
      const read = action === 'state' || action === 'saved';
      const grant = action === 'allow' || action === 'always';
      const apps = this.computerUse?.apps;
      if (!apps || args.length !== 4 || !core || core.locked || this.readyDeliveredFor !== core.instanceNonce
          || !this.window || (!read && (!this.window.win.isFocused() || this.window.decisionScreen()
            || powerMonitor.getSystemIdleState(1) === 'locked')) || (grant && !this.window.gate.ready())) {
        throw new Error('Change app access from the unlocked GateRook window.');
      }
      if (action === 'saved') {
        await apps.ready;
        return apps.saved();
      }
      if (action === 'state') {
        const runId = developmentRunId(id);
        if (!runId) throw new Error('Choose a task.');
        return apps.state(runId);
      }
      return apps.respond(action, id, token, choice);
    });
    handle(IPC.computerUse, async (...args) => {
      const core = this.supervisor.endpoint();
      const [action, id] = args;
      const task = action === 'pending' || action === 'grant';
      if (!this.computerUse || args.length !== (task ? 2 : 1) || !core || core.locked
          || this.readyDeliveredFor !== core.instanceNonce || !this.window
          || (action !== 'status' && action !== 'pending' && (!this.window.win.isFocused() || this.window.decisionScreen()))) {
        throw new Error('Change Computer Use from the unlocked GateRook window.');
      }
      if (!task) return this.computerUse.settings(action);
      const runId = developmentRunId(id);
      if (!runId) throw new Error('Choose a task.');
      if (action === 'grant') await this.computerUse.retry(runId);
      return this.computerUse.pending(runId);
    });
    handle(IPC.browserSignIns, (...args) => {
      if (args.length < 1 || args.length > 2) throw new Error('A sign-in action takes the action and one argument only.');
      if (!this.signIns) throw new Error('GateRook is still starting.');
      return this.signIns.action(args[0], args[1]).catch((e: unknown) => {
        if (e instanceof CookieReadError) {
          // What stopped a read of the browser's files, for a report: a system error code or the reader's reason only.
          const cause = e.cause as { code?: unknown; reason?: unknown } | undefined;
          const why = typeof cause?.code === 'string' ? cause.code : typeof cause?.reason === 'string' ? cause.reason : null;
          if (why) this.log(`browser sign-ins: reading the browser's files failed: ${why}`);
          // What macOS refused goes to the page as data: the page says what to turn on and opens Files & Folders.
          const refused = refusalAnswer(e);
          if (refused) return refused;
          throw e;
        }
        this.log(`browser sign-ins: ${String(args[0])} failed: ${(e as Error).message}`);
        throw new Error('GateRook couldn\'t do that with your browser\'s sign-ins.');
      });
    });
    handle(IPC.teamAction, (action) =>
      runTeamAction(this.supervisor.endpoint(), (reason) => this.verification.verify(reason), action, undefined,
        async (detail, kind) => {
          const [title, message] = REVIEWS[kind];
          const options = { type: 'question' as const, title, message, detail, buttons: ['Cancel', 'Continue'], defaultId: 0, cancelId: 0 };
          const answer = this.window ? await dialog.showMessageBox(this.window.win, options) : await dialog.showMessageBox(options);
          return answer.response === 1;
        }));
    handle(IPC.incomingConnections, () => this.incoming.status());
    handle(IPC.allowIncomingConnections, () => {
      // It may bring up a window of the operating system: only for someone who is at GateRook's own window.
      if (!this.window?.win.isFocused()) throw new Error('Choose this from the GateRook window.');
      return this.incoming.allow();
    });
    handle(IPC.openClientConfig, (id) => openClientConfig(files, id));
    handle(IPC.reveal, (kind) => reveal(files, kind));
    handle(IPC.applyGeneral, (raw) => {
      if (process.windowsStore) throw new Error('Manage startup in Windows Settings > Apps > Startup.');
      const s = (typeof raw === 'object' && raw !== null ? raw : {}) as GeneralSettings;
      this.storeLoginSettings({
        openAtLogin: typeof s.openAtLogin === 'boolean' ? s.openAtLogin : this.config.openAtLogin !== false,
        startHidden: typeof s.startHidden === 'boolean' ? s.startHidden : this.config.startHidden !== false,
      });
    });
    handle(IPC.restartCore, async () => {
      void this.supervisor.restart();
    });
    handle(IPC.createFullBackup, (passphrase) => this.fullBackup(false, passphrase));
    handle(IPC.restoreFullBackup, (passphrase, confirmation) => this.fullBackup(true, passphrase, confirmation));
    handle(IPC.resetApplication, async (confirmation) => {
      if (this.quitting) throw new Error('GateRook is closing.');
      checkResetConfirmation(confirmation);
      // The page's typed RESET is not enough for deleting the vault, its keys and backups for good: main asks the
      // person itself, at GateRook's own window, as a full restore does.
      if (!(this.smokeResetAnswer ?? await this.confirmReset())) throw new Error('Reset cancelled. Nothing was deleted.');
      if (this.quitting) throw new Error('GateRook is closing.');
      if (this.endpointShares.isBusy()) throw new Error('Wait for the endpoint share operation to finish.');
      this.endpointShares.discard();
      requestApplicationReset(this.resetPaths(), confirmation, this.supervisor.pid());
      return this.finishReset();
    });
    handle(IPC.unlock, () => {
      if (this.quitting) return;
      return this.fileKeyUnlock.unlock();
    });
    handle(IPC.usePort, async (raw) => {
      // A number moves the local API; {port?, publicPort?} also moves the tunnel's public listener, which the core
      // binds at start too (a port someone holds there stops it the same way).
      const asked = portRequest(raw, this.config);
      if ('problem' in asked) throw new Error(asked.problem);
      const running = this.supervisor.endpoint();
      for (const which of asked.named) {
        const port = asked[which];
        const ours = !!running && (running.port === port || running.publicPort === port);
        if (!ours && !(await canBind(port))) throw new Error(`Port ${port} is in use. Choose another one.`);
      }
      if (this.resetting || this.quitting) throw new Error('GateRook is closing.');
      this.config = { ...this.config, port: asked.port, publicPort: asked.publicPort };
      writeDesktopConfig(this.layout.home, this.config);
      this.log(`Use another port: ${asked.port} (public ${asked.publicPort})`);
      void this.supervisor.restart();
    });
    // Never a port the core is configured with: neither the tunnel's nor the local API's.
    handle(IPC.findFreePort, (from) => findFreePort(Number(from), [this.config.port, this.config.publicPort]));
    handle(IPC.checkForUpdates, async () => {
      await this.updates?.check();
    });
    handle(IPC.installUpdate, async () => {
      await this.updates?.install();
    });
    on(IPC.setNativeTheme, (theme) => {
      if (theme === 'system' || theme === 'light' || theme === 'dark') nativeTheme.themeSource = theme;
    });
    on(IPC.quit, () => app.quit());
    on(IPC.relayEvents, (enabled) => {
      this.relayEvents = enabled === true;
    });
  }

  // ── Quit ────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Imported SQLite data is validated in an isolated, empty home, including when the main database cannot start. The
   * validator gets the file key this session already unlocked, never the unlock gate (full-backup-validator.ts).
   */
  private fullRestoreContext(signal: AbortSignal): Promise<RestoreContext> {
    return startRestoreValidator({
      home: this.layout.home, version: app.getVersion(), live: this.supervisor,
      ports: () => ({ port: this.config.port, publicPort: this.config.publicPort }),
      command: (home) => {
        const command = coreArgv(this.layout.core, { home, resources: this.layout.resources,
          bridgeJar: this.layout.bridgeJar, pluginHostJar: this.layout.pluginHostJar });
        return { ...command, env: coreEnv(process.env, false, { home }) };
      },
      sessionKey: () => this.fileKeyUnlock.unlocked(),
      signal,
    });
  }

  /** Main's own question before a reset; only the development smoke answers it instead (smokeHost). */
  private async confirmReset(): Promise<boolean> {
    if (!this.window?.win.isFocused()) throw new Error('Choose this from the GateRook window.');
    const answer = await dialog.showMessageBox(this.window.win, {
      type: 'warning', title: 'Reset GateRook', message: 'Delete all GateRook data on this computer?',
      detail: 'Connections, stored credentials, the master key, settings, history and local backups are deleted. '
        + 'This cannot be undone.',
      buttons: ['Cancel', 'Delete all local data'], defaultId: 0, cancelId: 0,
    });
    return answer.response === 1;
  }

  private async fullBackup(restore: boolean, passphrase: unknown, confirmation?: unknown): Promise<{ cancelled: boolean; fileName?: string }> {
    if (this.fullBackupBusy) throw new Error('A full backup or restore is already running.');
    if (this.endpointShares.isBusy()) throw new Error('Wait for the endpoint share operation to finish.');
    this.endpointShares.discard();
    this.fullBackupBusy = true;
    // Until the person is asked to confirm, a restore has replaced nothing: a quit request ends it (beforeQuit).
    const validation = new RestoreValidation();
    this.restoreValidation = restore ? validation : null;
    let stopped = false;
    const host: FullBackupHost = {
      home: this.layout.home, version: app.getVersion(),
      saveDialog: (options) => this.window ? dialog.showSaveDialog(this.window.win, options) : dialog.showSaveDialog(options),
      openDialog: (options) => this.window ? dialog.showOpenDialog(this.window.win, options) : dialog.showOpenDialog(options),
      confirmRestore: async (options) => {
        validation.confirming();
        return this.window ? dialog.showMessageBox(this.window.win, options) : dialog.showMessageBox(options);
      },
      core: () => this.supervisor.endpoint(),
      restoreContext: () => this.fullRestoreContext(validation.signal),
      pause: async () => { await this.supervisor.pause(); },
      resume: async () => { await this.supervisor.resume(); },
      stop: async () => {
        this.updates?.stop();
        this.events.stop();
        // As on quit and reset: a live start that waits at the unlock gate is released, so stopping never waits for it.
        this.fileKeyUnlock.close();
        this.googleSignIn.close();
        await this.supervisor.stop();
        stopped = true;
        await this.broker?.close();
        this.broker = null;
      },
      restored: async () => {
        applyLoginItem({ openAtLogin: false, startHidden: false }, this.layout.dev, this.log);
        this.window?.win.destroy();
        this.window = null;
        await session.defaultSession.closeAllConnections();
        await session.defaultSession.clearStorageData();
        await session.defaultSession.clearAuthCache();
        session.defaultSession.flushStorageData();
        await dialog.showMessageBox({ type: 'info', title: 'Full backup restored',
          message: 'Open GateRook again to use the restored data.',
          detail: 'Reconnect AI apps and review restored plugins, MCP servers, and external file references.', buttons: ['Close'] });
      },
    };
    try {
      return restore ? await restoreFullBackup(host, passphrase, confirmation) : await createFullBackup(host, passphrase);
    } catch (error) {
      if (stopped) dialog.showErrorBox('GateRook restore needs attention',
        'GateRook will close. Reopen it to complete recovery before using this gateway.\n\n'
        + (error instanceof Error ? error.message : 'The restore did not finish.'));
      // A restore that quitting ended says so, whatever its interrupted step reported.
      throw validation.signal.aborted ? validation.signal.reason : error;
    } finally {
      this.restoreValidation = null;
      this.fullBackupBusy = false;
      // The quit request that ended the validation is carried out now that its temporary core and files are gone.
      if (stopped || validation.signal.aborted) app.quit();
    }
  }

  private resetPaths(): ResetPaths {
    return { home: this.layout.home, userData: app.getPath('userData'),
      protectedPaths: [homedir(), app.getAppPath(), process.resourcesPath, this.layout.uiRoot,
        ...(this.layout.resources ? [this.layout.resources] : [])] };
  }

  /** Also runs before normal startup when the last confirmed reset was interrupted. */
  async finishReset(): Promise<void> {
    if (this.resetting) return;
    this.resetting = true;
    this.readyDeliveredFor = null;
    this.relayEvents = false;
    try {
      await finishApplicationReset(this.resetPaths(), {
        stop: async () => {
          this.updates?.stop();
          this.events.stop();
          this.runBrowser?.stop();
          this.signIns?.close();
          this.fileKeyUnlock.close();
          this.googleSignIn.close();
          await this.supervisor.stop();
          await this.broker?.close();
          this.broker = null;
        },
        disableLogin: () => applyLoginItem({ openAtLogin: false, startHidden: false }, this.layout.dev, this.log),
        removeKey: () => this.osFileKey.reset(),
        clearProfile: async () => {
          // No renderer may write preferences back after storage was cleared. Keep Chromium's profile files
          // open and let its APIs clear them, including on Windows where unlinking an active profile fails.
          this.window?.win.destroy();
          this.window = null;
          await session.defaultSession.closeAllConnections();
          await session.defaultSession.clearData();
          await session.defaultSession.clearStorageData();
          await session.defaultSession.clearAuthCache();
          await session.defaultSession.clearCache();
          session.defaultSession.flushStorageData();
        },
      });
      this.stopped = true;
    } catch (error) {
      // The marker remains; never start a core against a partially reset home. A native dialog remains usable
      // even when the renderer has already been destroyed or the reset was resumed before creating a window.
      this.log(`application reset could not finish: ${(error as Error).message}`);
      dialog.showErrorBox('GateRook reset could not finish',
        'GateRook will close. The reset will be retried the next time you open the app.\n\n'
        + ((error as Error).message || 'Some local data could not be removed.'));
    } finally {
      this.nativeUnlock.close();
      this.tray?.destroy();
      this.tray = null;
      this.quitting = true;
      this.resetting = false;
      app.quit();
    }
  }

  /** Quit stops the core first (stdin EOF), then lets Electron go. */
  beforeQuit(event: { preventDefault(): void }): void {
    if (this.resetting || this.fullBackupBusy) {
      event.preventDefault();
      // A reset, a backup being written and a confirmed restore finish first. A restore that still validates its backup
      // has replaced nothing: the request ends it, a validator that hangs included, and fullBackup quits afterwards.
      this.restoreValidation?.quit();
      return;
    }
    this.quitting = true;
    this.endpointShares.discard();
    if (this.stopped || this.shutdown?.completed) return;
    event.preventDefault();
    // Repeated quit events must not bypass an in-flight shutdown, including an update's shutdown.
    if (this.shutdown) return;
    // A cleanup failure aborts an update, but must not trap an ordinary quit after all resources were attempted.
    void this.stopForQuit().then(() => app.quit(), () => app.quit());
  }

  private stopForQuit(): Promise<void> {
    this.shutdown ??= new ShutdownSequence([
      { name: 'updates', run: () => this.updates?.stop() },
      { name: 'events', run: () => this.events.stop() },
      { name: 'peer transport', run: () => {
        powerMonitor.off('resume', this.onResume);
        this.peerTransport?.stop();
      } },
      { name: 'run browser', run: () => this.runBrowser?.stop() },
      { name: 'browser sign-ins', run: () => this.signIns?.flush() },
      { name: 'unlock', run: () => this.fileKeyUnlock.close() },
      { name: 'native unlock', run: () => this.nativeUnlock.close() },
      { name: 'Google sign-in', run: () => this.googleSignIn.close() },
      { name: 'core', run: () => this.supervisor.stop() },
      { name: 'broker', run: async () => {
        try { await this.broker?.close(); } finally { this.broker = null; }
      } },
      { name: 'tray', run: () => {
        try { this.tray?.destroy(); } finally { this.tray = null; }
      } },
      { name: 'complete', run: () => { this.stopped = true; this.log('quit'); } },
    ], (step, error) => this.log(`quit ${step}: ${error.message}`));
    return this.shutdown.run();
  }

  /** What the development smoke may reach (smoke.ts). */
  smokeHost() {
    return {
      layout: this.layout,
      log: this.log,
      supervisor: this.supervisor,
      unlockState: () => this.fileKeyUnlock.state(),
      cancelUnlock: () => this.fileKeyUnlock.close(),
      window: () => this.window,
      peerTransport: () => this.peerTransport,
      openTransportPage: () => this.openTransportPage,
      tray: () => this.tray,
      notifications: () => this.notifications,
      openRoute: (route: string) => this.openRoute(route),
      deepLink: (link: string) => this.deepLink(link),
      readyDelivered: () => this.readyDeliveredFor,
      relaying: () => this.relayEvents,
      config: () => this.config,
      consents: () => [...this.consents],
      console: () => [...this.smokeConsole],
      answerResetConfirmation: (yes: boolean) => { this.smokeResetAnswer = yes; },
    };
  }
}

export type SmokeHost = ReturnType<Desktop['smokeHost']>;

/** A minimal menu: no reload, no developer tools in a release; Edit for the clipboard shortcuts. */
function appMenu(dev: boolean): Menu {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ label: 'GateRook', submenu: [
      { role: 'about' as const, label: 'About GateRook' }, { type: 'separator' as const },
      { role: 'hide' as const, label: 'Hide GateRook' }, { role: 'hideOthers' as const },
      { role: 'unhide' as const }, { type: 'separator' as const }, { role: 'quit' as const, label: 'Quit GateRook' }] }] : []),
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' },
      { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
    ...(dev ? [{ label: 'Develop', submenu: [{ role: 'reload' as const }, { role: 'toggleDevTools' as const }] }] : []),
  ];
  return Menu.buildFromTemplate(template);
}
