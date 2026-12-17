// `window.gwDesktop` (ARCHITECTURE.md §7.1 "Preload"; the UI's contract: ui/src/app/core/desktop/desktop-bridge.ts).
// A sandboxed preload: only `electron` can be required. The page
// gets plain functions and structured-cloned data — never `ipcRenderer`, an IPC event (its `sender` would be
// `ipcRenderer` itself) or a secret. File and repository pickers return only explicitly chosen paths. Arguments are
// coerced to the types main expects; main checks them again,
// and checks that the call comes from this window's top frame on app://gw/.
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { isAgentFilePaste, readPastedAttachments, type PastedAttachment } from './pasted-attachments.ts';
import { IPC, type DesktopCoreState, type EndpointShareExport, type EndpointShareFile, type EndpointShareImport, type GeneralSettings, type GrantedPath, type OpenInApp, type PaneRect, type Promotion, type RelayedEvent, type RunBrowserPick, type RunBrowserState, type UpdateState } from '../shared/contract.ts';

type Off = () => void;

/** A main → renderer channel as a callback; the IPC event never reaches the page. */
function subscribe<T>(channel: string, cb: (payload: T) => void): Off {
  const listener = (_event: unknown, payload: T): void => {
    try {
      cb(payload);
    } catch (e) {
      console.error(`gwDesktop: a ${channel} callback failed`, e);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const platform = process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';

/** Chromium provides clipboard bitmaps as PNG files without a path. Keep their bytes in the draft until Send. */
function readClipboardPng(file: File): Promise<{ clipboardPng: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The screenshot could not be read. Paste it again.'));
    reader.onload = () => {
      const data = reader.result as string;
      resolve({ clipboardPng: data.slice(data.indexOf(',') + 1) });
    };
    reader.readAsDataURL(file);
  });
}

// Keep the browser's file selection in the isolated world for the duration of this paste.
let agentPaste: ClipboardEvent | undefined;
window.addEventListener('paste', event => {
  if (!isAgentFilePaste(event)) return;
  agentPaste = event;
  setTimeout(() => { if (agentPaste === event) agentPaste = undefined; }, 0);
}, true);

const gwDesktop = {
  platform,
  ...(platform === 'darwin' ? {
    computerUse(action: 'status' | 'enable' | 'disable' | 'review' | 'pending' | 'grant', runId?: string): Promise<unknown> {
      if (action !== 'status' && action !== 'pending' && !navigator.userActivation?.isActive) {
        return Promise.reject(new Error('Change Computer Use from the GateRook window.'));
      }
      return runId === undefined ? ipcRenderer.invoke(IPC.computerUse, action) : ipcRenderer.invoke(IPC.computerUse, action, runId);
    },
    computerApps(action: 'state' | 'allow' | 'always' | 'deny' | 'stop' | 'saved' | 'remove',
                 runId?: string, token?: string, choice?: string): Promise<unknown> {
      if (action !== 'state' && action !== 'saved' && !navigator.userActivation?.isActive) {
        return Promise.reject(new Error('Change app access from the GateRook window.'));
      }
      return ipcRenderer.invoke(IPC.computerApps, action, runId, token, choice);
    },
    onComputerUseAccess(cb: (runId: string) => void): Off {
      return subscribe(IPC.computerUseAccessChanged, cb);
    },
  } : {}),
  multiTeamInvitations: true,
  shareAudienceChanges: true,
  windowsStore: platform === 'win32' && process.windowsStore === true,
  setNativeTheme(theme: 'system' | 'light' | 'dark'): void {
    ipcRenderer.send(IPC.setNativeTheme, String(theme));
  },
  getPromotions(): Promise<readonly Promotion[]> {
    return ipcRenderer.invoke(IPC.getPromotions);
  },
  openPromotion(id: string): Promise<void> {
    if (!navigator.userActivation?.isActive) return Promise.reject(new Error('Choose a promotion in the GateRook window.'));
    return ipcRenderer.invoke(IPC.openPromotion, id);
  },
  openExternal(url: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openExternal, String(url));
  },
  openAiPrompt(client: 'claude' | 'codex' | 'cursor', prompt: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openAiPrompt, client, prompt);
  },
  saveFile(purpose: string): Promise<string | null> {
    return ipcRenderer.invoke(IPC.saveFile, String(purpose));
  },
  openFile(purpose: string): Promise<string | null> {
    return ipcRenderer.invoke(IPC.openFile, String(purpose));
  },
  choosePrivateKeyFile(): Promise<string | null> {
    return ipcRenderer.invoke(IPC.choosePrivateKeyFile);
  },
  chooseDatabaseFile(kind?: 'sqlite' | 'duckdb' | 'access'): Promise<string | null> {
    return kind === undefined ? ipcRenderer.invoke(IPC.chooseDatabaseFile) : ipcRenderer.invoke(IPC.chooseDatabaseFile, String(kind));
  },
  chooseRepository(): Promise<string | null> {
    return ipcRenderer.invoke(IPC.chooseRepository);
  },
  chooseVaultTokenFile(): Promise<{ readonly token: string; readonly path: string } | null> {
    return ipcRenderer.invoke(IPC.chooseVaultTokenFile);
  },
  chooseProjectFolder(): Promise<GrantedPath | null> {
    return ipcRenderer.invoke(IPC.chooseProjectFolder);
  },
  chooseAgentFiles(): Promise<readonly GrantedPath[] | null> {
    return ipcRenderer.invoke(IPC.chooseAgentFiles);
  },
  async pasteAgentFiles(): Promise<readonly PastedAttachment[]> {
    const event = agentPaste;
    agentPaste = undefined;
    if (!event?.eventPhase || !event.clipboardData) throw new Error('Paste files into the message box.');
    const selection = Array.from(event.clipboardData.files, file => webUtils.getPathForFile(file) || file);
    return readPastedAttachments(selection, readClipboardPng, paths => ipcRenderer.invoke(IPC.pasteAgentFiles, paths));
  },
  chooseAgentFolder(): Promise<GrantedPath | null> {
    return ipcRenderer.invoke(IPC.chooseAgentFolder);
  },
  signInToGoogle(): Promise<void> {
    return ipcRenderer.invoke(IPC.signInToGoogle);
  },
  openMcpb(linkId: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openMcpb, String(linkId));
  },
  openMcpSignIn(id: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openMcpSignIn, String(id));
  },
  openTeamSignIn(id: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openTeamSignIn, String(id));
  },
  openDevelopmentSignIn(flowId: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openDevelopmentSignIn, String(flowId));
  },
  listOpenInApps(): Promise<readonly OpenInApp[]> {
    return ipcRenderer.invoke(IPC.listOpenInApps);
  },
  openWorktree(runId: string, app: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openWorktree, String(runId), String(app));
  },
  openTrackerLink(connectionId: string, url: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openTrackerLink, String(connectionId), String(url));
  },
  openChatLink(url: string): Promise<boolean> {
    // Only right after the person clicked a link in this window: a page can't put the dialog in front of them alone.
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (activation && !activation.isActive) {
      return Promise.reject(new Error('Open the link from the GateRook window.'));
    }
    return ipcRenderer.invoke(IPC.openChatLink, String(url));
  },
  /**
   * Shows a task run's browser over `rect` of this page, or stops (null); `parked` while something of the page lies
   * over that place.
   */
  showRunBrowser(runId: string, rect: PaneRect | null, parked = false): Promise<RunBrowserState | null> {
    return ipcRenderer.invoke(IPC.showRunBrowser, String(runId), rect === null ? null
      : { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height) }, parked === true);
  },
  /** The current tab's in-memory thumbnail as a base64 JPEG, or null when unavailable. */
  runBrowserPreview(runId: string, tabId: string): Promise<string | null> {
    return ipcRenderer.invoke(IPC.runBrowserPreview, String(runId), String(tabId));
  },
  /** An action of the pane; `value` is the tab of select-tab and close-tab, the address of navigate. */
  runBrowserAction(runId: string, action: string, value?: string): Promise<RunBrowserState | null> {
    return value === undefined ? ipcRenderer.invoke(IPC.runBrowserAction, String(runId), String(action))
      : ipcRenderer.invoke(IPC.runBrowserAction, String(runId), String(action), String(value));
  },
  /**
   * Sign-ins from the person's browsers (docs/coding-agents.md §6.8): `state`, the `sites` of a profile, `import`
   * `{profile, sites}`, `remove` sites, `exclude` or `include` a domain, open macOS's Files & Folders (`settings`).
   * Main never answers with a cookie's value.
   */
  browserSignIns(action: string, arg?: unknown): Promise<unknown> {
    const a = String(action);
    // An import can bring up the system's keychain question: only right after the person asked for it in this window.
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (a === 'import' && activation && !activation.isActive) return Promise.reject(new Error('Start the import from the GateRook window.'));
    // System Settings comes to the front: only when the person asked for it.
    if (a === 'settings' && activation && !activation.isActive) return Promise.reject(new Error('Open System Settings from the GateRook window.'));
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 5000).map((x) => String(x)) : []);
    let value: unknown;
    if (a === 'import') {
      const o = (typeof arg === 'object' && arg !== null ? arg : {}) as Record<string, unknown>;
      value = { profile: String(o['profile'] ?? ''), sites: strings(o['sites']) };
    } else if (a === 'remove') {
      value = strings(arg);
    } else if (a === 'sites' || a === 'exclude' || a === 'include') {
      value = String(arg ?? '');
    }
    return value === undefined ? ipcRenderer.invoke(IPC.browserSignIns, a) : ipcRenderer.invoke(IPC.browserSignIns, a, value);
  },
  onRunBrowserState(cb: (state: RunBrowserState) => void): Off {
    return subscribe(IPC.runBrowserStatePush, cb);
  },
  onRunBrowserPick(cb: (pick: RunBrowserPick) => void): Off {
    return subscribe(IPC.runBrowserPickPush, cb);
  },
  teamAction(action: unknown): Promise<unknown> {
    // A confirmation follows something the person just did in this window. A page that asks by itself, with nobody
    // at it, gets no prompt to put in front of them.
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (activation && !activation.isActive) {
      return Promise.reject(new Error('Confirm this from the GateRook window.'));
    }
    return ipcRenderer.invoke(IPC.teamAction, action);
  },
  onIncomingChanged(cb: () => void): Off {
    return subscribe(IPC.incomingChanged, () => cb());
  },
  incomingConnections(): Promise<unknown> {
    return ipcRenderer.invoke(IPC.incomingConnections);
  },
  allowIncomingConnections(): Promise<unknown> {
    // It can bring up a question of the operating system, or its settings: only for someone who just asked for it.
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (activation && !activation.isActive) {
      return Promise.reject(new Error('Choose this from the GateRook window.'));
    }
    return ipcRenderer.invoke(IPC.allowIncomingConnections);
  },
  openClientConfig(client: string): Promise<void> {
    return ipcRenderer.invoke(IPC.openClientConfig, String(client));
  },
  revealInFolder(kind: 'backups' | 'logs'): Promise<void> {
    return ipcRenderer.invoke(IPC.reveal, String(kind));
  },
  onDeepLink(cb: (route: string) => void): Off {
    const off = subscribe<string>(IPC.deepLinkPush, (route) => cb(String(route)));
    // A link that opened the app arrived before the page could listen: main kept it.
    void ipcRenderer.invoke(IPC.pendingDeepLink).then((route: unknown) => {
      if (typeof route === 'string') cb(route);
    });
    return off;
  },
  onCoreState(cb: (state: DesktopCoreState) => void): Off {
    const off = subscribe<DesktopCoreState>(IPC.coreStatePush, cb);
    // What happened before the page subscribed: the steps of the start, then the state now.
    void ipcRenderer.invoke(IPC.coreState).then((states: unknown) => {
      if (Array.isArray(states)) for (const s of states) cb(s as DesktopCoreState);
    });
    return off;
  },
  onEvent(cb: (type: string, data: unknown, id: string | null) => void): Off {
    const off = subscribe<RelayedEvent>(IPC.eventPush, (e) => cb(String(e.type), e.data, e.id ?? null));
    // Main relays the core's events only while someone listens (the UI's fallback when streaming through app://
    // doesn't work).
    ipcRenderer.send(IPC.relayEvents, true);
    return () => {
      off();
      ipcRenderer.send(IPC.relayEvents, false);
    };
  },
  applyGeneral(settings: GeneralSettings): Promise<void> {
    const s = settings ?? {};
    return ipcRenderer.invoke(IPC.applyGeneral, {
      ...(typeof s.openAtLogin === 'boolean' ? { openAtLogin: s.openAtLogin } : {}),
      ...(typeof s.startHidden === 'boolean' ? { startHidden: s.startHidden } : {}),
    });
  },
  restartCore(): Promise<void> {
    return ipcRenderer.invoke(IPC.restartCore);
  },
  resetApplication(confirmation: string): Promise<void> {
    return ipcRenderer.invoke(IPC.resetApplication, String(confirmation));
  },
  createEndpointShare(options: EndpointShareExport, passphrase: string): Promise<{ cancelled: boolean; fileName?: string }> {
    return ipcRenderer.invoke(IPC.createEndpointShare, options, passphrase);
  },
  chooseEndpointShare(): Promise<EndpointShareFile | null> {
    return ipcRenderer.invoke(IPC.chooseEndpointShare);
  },
  previewEndpointShare(passphrase: string): Promise<{ handle: string; preview: unknown }> {
    return ipcRenderer.invoke(IPC.previewEndpointShare, passphrase);
  },
  importEndpointShare(options: EndpointShareImport): Promise<unknown> {
    return ipcRenderer.invoke(IPC.importEndpointShare, options);
  },
  discardEndpointShare(handle?: string): Promise<void> {
    return ipcRenderer.invoke(IPC.discardEndpointShare, handle);
  },
  onEndpointShareFile(cb: (file: EndpointShareFile) => void): Off {
    let active = true;
    let pushed = false;
    const off = subscribe<EndpointShareFile>(IPC.endpointSharePush, (file) => {
      pushed = true;
      if (active) cb(file);
    });
    void ipcRenderer.invoke(IPC.pendingEndpointShare).then((file: EndpointShareFile | null) => {
      if (active && !pushed && file) cb(file);
    }).catch((e: unknown) => console.error('gwDesktop: could not read pending endpoint share', e));
    return () => { active = false; off(); };
  },
  createFullBackup(passphrase: string): Promise<{ cancelled: boolean; fileName?: string }> {
    return ipcRenderer.invoke(IPC.createFullBackup, passphrase);
  },
  restoreFullBackup(passphrase: string, confirmation: string): Promise<{ cancelled: boolean }> {
    return ipcRenderer.invoke(IPC.restoreFullBackup, passphrase, confirmation);
  },
  unlock(): Promise<void> {
    return ipcRenderer.invoke(IPC.unlock);
  },
  usePort(target: number | { readonly port?: number; readonly publicPort?: number }): Promise<void> {
    // A number moves the local API; {port?, publicPort?} may move the tunnel's public listener too.
    const t = typeof target === 'object' && target !== null
      ? { ...(target.port !== undefined ? { port: Number(target.port) } : {}),
        ...(target.publicPort !== undefined ? { publicPort: Number(target.publicPort) } : {}) }
      : Number(target);
    return ipcRenderer.invoke(IPC.usePort, t);
  },
  findFreePort(from: number): Promise<number | null> {
    return ipcRenderer.invoke(IPC.findFreePort, Number(from));
  },
  quit(): void {
    ipcRenderer.send(IPC.quit);
  },
  checkForUpdates(): Promise<void> {
    return ipcRenderer.invoke(IPC.checkForUpdates);
  },
  installUpdate(): Promise<void> {
    return ipcRenderer.invoke(IPC.installUpdate);
  },
  onUpdateState(cb: (state: UpdateState) => void): Off {
    let active = true;
    let pushed = false;
    const off = subscribe<UpdateState>(IPC.updateStatePush, (state) => {
      pushed = true;
      if (active) cb(state);
    });
    void ipcRenderer.invoke(IPC.updateState).then((s: unknown) => {
      // A push may overtake this initial snapshot, or the subscriber may already have gone away.
      if (active && !pushed && s && typeof s === 'object') cb(s as UpdateState);
    }).catch((e: unknown) => console.error('gwDesktop: could not read update state', e));
    return () => { active = false; off(); };
  },
};

contextBridge.exposeInMainWorld('gwDesktop', gwDesktop);
