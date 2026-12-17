import { Injectable } from '@angular/core';
import type { ClipboardPng } from '../api/development.api';
import type { NewShare, ShareAudience } from '../api/teams.api';
import { ComputerAppDecision, ComputerAppGrant, ComputerAppState, appGrants, appState, appToken } from './computer-apps';
import { EndpointShareExport, EndpointShareImport, EndpointShareImportOutcome, EndpointShareReview } from './endpoint-share';

/**
 * A progress line of the core's start (stdout protocol, ARCHITECTURE.md §7.1). Main adds `runtime` itself (the
 * process started: running at spawn, done with the core's first line) and how long each finished step took.
 */
export interface CoreStep {
  readonly step: 'runtime' | 'master-key' | 'db-migrations' | 'local-api' | string;
  readonly state: 'running' | 'done' | 'failed';
  /** Main's measure between the step's running and done lines; absent while it runs. */
  readonly ms?: number | null;
}

/**
 * The core's state as Electron's main process sees it: progress lines, the ready line, a failed start, an exit.
 * In a browser (development against a separately started core) nothing is reported: CoreStore asks `/api/health`.
 */
export type DesktopCoreState =
  | {
      readonly kind: 'unlock-required';
      readonly unlocking: boolean;
      readonly error: string | null;
      /** Available system authentication; the renderer never receives passwords or biometric data. */
      readonly authentication?: 'touch-id' | 'mac-password' | 'windows-hello' | 'windows-password' | 'system';
      /** The existing macOS Keychain entry that its permission dialog may name. */
      readonly keychainService?: string;
    }
  | {
      readonly kind: 'starting';
      readonly steps: readonly CoreStep[];
      /** The ports main started the core on (`desktop.json`): the status screen names them before the API answers. */
      readonly port?: number;
      readonly publicPort?: number;
      /** The bundled core's version (the app's): the status screen's meta line before `/api/health` answers. */
      readonly version?: string;
    }
  | {
      readonly kind: 'ready';
      readonly firstRun: boolean;
      readonly locked: 'MASTER_KEY_MISSING' | 'MASTER_KEY_INVALID' | null;
      readonly version: string;
      readonly ports: { readonly local: number; readonly public: number };
      readonly runtime: 'native' | 'jvm';
    }
  | {
      /** The core didn't start: the `ready:false` line (`reason` PORT_IN_USE, DB_LOCKED, …), or no ready line in time. */
      readonly kind: 'failed';
      readonly reason: string;
      readonly detail: string | null;
      readonly portOwner: { readonly pid: number; readonly user: string } | null;
      /** The core's log file, as the `ready:false` line names it (`log`). */
      readonly log: string | null;
      /** The last lines of that file, read by main. */
      readonly logTail?: string | null;
      readonly exitCode?: number | null;
      readonly port?: number;
      readonly publicPort?: number;
      readonly version?: string;
    }
  | {
      /** The core ran and exited (after main's automatic restarts gave up). */
      readonly kind: 'stopped';
      readonly exitCode: number | null;
      /** What main knows of the cause: the signal, or the log's last error line. */
      readonly reason: string | null;
      readonly uptimeMs: number | null;
      /** When it exited (ISO). */
      readonly at?: string | null;
      /** The core's log file. */
      readonly log: string | null;
      readonly logTail?: string | null;
      readonly port?: number;
    };

/** `beta` marks an offered `version` that only the beta channel has: a pre-release, not yet a stable release. */
export type UpdateState =
  | { readonly state: 'checking' | 'available' | 'downloaded' | 'installing' | 'up-to-date'; readonly version?: string; readonly beta?: boolean; readonly lastCheckedAt?: string }
  | { readonly state: 'downloading'; readonly version?: string; readonly beta?: boolean; readonly percent?: number; readonly lastCheckedAt?: string }
  | { readonly state: 'error'; readonly message: string; readonly version?: string; readonly beta?: boolean; readonly lastCheckedAt?: string };

/** The listeners `usePort` may move: the local API's, the tunnel's public one, or both. */
export interface DesktopPorts {
  readonly port?: number;
  readonly publicPort?: number;
}

/** The desktop owns file selection and contents; only the outcome and a display name reach the renderer. */
export interface FullBackupResult {
  readonly cancelled: boolean;
  readonly fileName?: string;
}

/**
 * `allowed` means the desktop has evidence that GateRook accepts incoming connections.
 * `not-asked` means no applicable firewall rule was found. `blocked` means the firewall recorded a refusal
 * or blocks everything. `unknown` means the operating system has not reported a definite decision.
 */
export interface IncomingConnections {
  readonly state: 'allowed' | 'not-asked' | 'blocked' | 'unknown';
  readonly system: 'macos' | 'windows' | 'other';
  /** The name under which the system's firewall lists this app, where main knows it ("GateRook Helper"). */
  readonly program?: string;
}

export interface IncomingAnswer extends IncomingConnections {
  /** The transport opened a session's sockets for a moment: the system asked if it had a question left. */
  readonly asked: boolean;
  /** The system's firewall settings were opened. */
  readonly settings: boolean;
}

/** A name main gives the page to show, never markup or a path: letters, digits, spaces and a few marks. */
const PLAIN_NAME = /^[\p{L}\p{N} ._()-]{1,60}$/u;

function incoming(value: unknown): IncomingConnections | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const state = v['state'];
  const system = v['system'];
  if (state !== 'allowed' && state !== 'not-asked' && state !== 'blocked' && state !== 'unknown') return null;
  const program = v['program'];
  const named = typeof program === 'string' && PLAIN_NAME.test(program) ? { program } : {};
  return { state, system: system === 'macos' || system === 'windows' ? system : 'other', ...named };
}

/** Display data only. The desktop keeps the external destination and rechecks it when opening the promotion. */
export interface OverviewPromotion {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly icon: 'star' | 'messages-square' | 'book-open';
  readonly illustration?: string;
  readonly startsAt: string;
  readonly endsAt: string;
}

/** A path the person chose in the desktop's dialog, granted to the core: the one-time token to send, and the path to show. */
export interface GrantedPath {
  readonly token: string;
  readonly display: string;
  /** A bounded raster image for the draft, from an explicitly selected agent file. */
  readonly preview?: { readonly mimeType: string; readonly data: string };
}

export type PastedAgentFile = GrantedPath | ClipboardPng;

/** An app a run's worktree opens in ({@link GwDesktop.listOpenInApps}): the id main takes, and the name to show. */
export interface OpenInApp {
  readonly id: string;
  readonly name: string;
}

/** A tab of a task run's browser (docs/coding-agents.md §6.8). */
export interface RunBrowserTab {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  /** An address opened by GateRook is still waiting for its first response. */
  readonly waitingForResponse?: boolean;
  /** Main document only. HTTP error status or a negative Chromium network error code. */
  readonly loadError?: number;
  readonly crashed: boolean;
}

/** A task run's browser as main shows it: its tabs, who uses the page shown, and a page's dialog that waits. */
export interface RunBrowserState {
  readonly runId: string;
  readonly tabs: readonly RunBrowserTab[];
  readonly current: string | null;
  readonly owner: 'agent' | 'person';
  readonly dialog: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** The person is picking an element of the page (Select element). */
  readonly selecting: boolean;
}

/** An element the person picked in a run's page: the agent's reference to it in that tab, for their next message. */
export interface RunBrowserPick {
  readonly runId: string;
  readonly tabId: string;
  readonly ref: string;
  readonly label: string;
  readonly url: string;
}

/** Where the page shows a run's browser, in its CSS pixels. */
export interface PaneRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A profile of a browser on this computer whose sign-ins can be imported (docs/coding-agents.md §6.8). */
export interface BrowserProfile {
  readonly id: string;
  readonly browser: string;
  readonly profile: string;
}

/** A site whose sign-in cookies and Local Storage the browsers of task runs start with. */
export interface ImportedSite {
  readonly site: string;
  readonly cookies: number;
  /** Local Storage items of the site's origins. */
  readonly storage: number;
  readonly from: string;
  readonly importedAt: string;
}

/** Sign-ins from the person's browsers: profiles, imported sites, and the domains never imported. */
export interface BrowserSignIns {
  readonly unavailable: string | null;
  readonly profiles: readonly BrowserProfile[];
  readonly sites: readonly ImportedSite[];
  readonly excluded: readonly string[];
}

/** A site of a profile's cookies or Local Storage before the import: counts only. */
export interface ProfileSite {
  readonly site: string;
  readonly cookies: number;
  readonly storage: number;
  readonly imported: boolean;
  readonly excluded: boolean;
}

export interface CookieImportResult {
  readonly sites: number;
  readonly cookies: number;
  /** Local Storage items imported. */
  readonly storage: number;
  /** Why the profile's Local Storage wasn't imported, when it wasn't; the cookies are imported all the same. */
  readonly storageError: string | null;
  readonly unreadable: number;
  readonly state: BrowserSignIns;
}

/**
 * macOS keeps the browser's data from GateRook (docs/coding-agents.md §6.8): the person turns `browser` on under `app`
 * in System Settings › Privacy & Security › Files & Folders. `app` is null in a development run, which macOS counts as
 * the app that started it.
 */
export class BrowserAccessRefused extends Error {
  readonly browser: string;
  readonly app: string | null;

  constructor(message: string, browser: string, app: string | null) {
    super(message);
    this.name = 'BrowserAccessRefused';
    this.browser = browser;
    this.app = app;
  }
}

/** Main's answer when macOS refused a read, `{ refused: { message, browser, app } }`, as the error the page shows. */
function refusedRead(refused: unknown): Error {
  const r = (typeof refused === 'object' && refused !== null ? refused : {}) as Record<string, unknown>;
  const { message, browser, app } = r;
  if (typeof message !== 'string' || !message.trim() || message.length > 1000 || typeof browser !== 'string' || !PLAIN_NAME.test(browser)
    || (app !== null && (typeof app !== 'string' || !PLAIN_NAME.test(app)))) {
    return new Error('GateRook could not do that with your browser’s sign-ins. Try again.');
  }
  return new BrowserAccessRefused(message, browser, app);
}

/** What the person does in a run's browser. */
export type RunBrowserAction =
  | 'back' | 'forward' | 'reload' | 'navigate' | 'open' | 'select-tab' | 'close-tab' | 'select-element' | 'take-over'
  | 'give-back' | 'open-outside';

export type ComputerUseAction = 'status' | 'enable' | 'disable' | 'review';
export type ComputerUseStatus = 'off' | 'on' | 'needs-access';

/** What Electron's preload exposes as `window.gwDesktop` (§7.1): no secrets; paths only from explicit selection. */
export interface GwDesktop {
  readonly multiTeamInvitations?: boolean;
  readonly shareAudienceChanges?: boolean;
  readonly platform: 'darwin' | 'win32' | 'linux';
  /** True for MSIX packages whose startup and updates are managed by Windows. */
  readonly windowsStore?: boolean;
  setNativeTheme(theme: 'system' | 'light' | 'dark'): void;
  openExternal(url: string): Promise<void>;
  getPromotions?(): Promise<readonly OverviewPromotion[]>;
  openPromotion?(id: string): Promise<void>;
  openAiPrompt(client: 'claude' | 'codex' | 'cursor', prompt: string): Promise<void>;
  /** Shows a save dialog in main; resolves the one-time `saveToken` for the core, or null when cancelled. */
  saveFile(purpose: string): Promise<string | null>;
  openFile(purpose: string): Promise<string | null>;
  /** Shows the native picker and returns the selected private key path, without reading its contents. */
  choosePrivateKeyFile(): Promise<string | null>;
  /**
   * Shows the native picker for a SQLite database (or, with `duckdb` or `access`, a DuckDB or Access one) and returns
   * its path; the core or the plugin opens the file, not main.
   */
  chooseDatabaseFile?(kind?: 'sqlite' | 'duckdb' | 'access'): Promise<string | null>;
  /** Selects the repository folder for an AI prompt without reading its files. */
  chooseRepository?(): Promise<string | null>;
  /**
   * Shows the native picker for a Vault token file and grants it to the core: the one-time token to send with the store
   * (`files: {"/auth/file": token}`) and the chosen path to show. The renderer never reads the file.
   */
  chooseVaultTokenFile?(): Promise<{ readonly token: string; readonly path: string } | null>;
  /**
   * Shows the native picker for a Development project's folder and grants it to the core: the one-time token to send
   * and the chosen path to show. The renderer never reads the folder.
   */
  chooseProjectFolder?(): Promise<GrantedPath | null>;
  /** As {@link chooseProjectFolder}, for up to 10 files an agent may use. */
  chooseAgentFiles?(): Promise<readonly GrantedPath[] | null>;
  /** Returns file grants or clipboard screenshots from a paste into the run's message box. */
  pasteAgentFiles?(): Promise<readonly PastedAgentFile[]>;
  /** As {@link chooseProjectFolder}, for a folder an agent may use. */
  chooseAgentFolder?(): Promise<GrantedPath | null>;
  /** Runs the fixed Google ADC sign-in flow in main; no command, token or credential crosses IPC. */
  signInToGoogle(): Promise<void>;
  openMcpb(linkId: string): Promise<void>;
  /**
   * Opens the authorization page of an MCP server's sign-in in the browser; main asks the core for it by the sign-in's
   * id, so no URL crosses IPC.
   */
  openMcpSignIn?(id: string): Promise<void>;
  /** Opens a GateRook Teams sign-in at Google or Microsoft; main asks the core for the page by the sign-in's id. */
  openTeamSignIn?(id: string): Promise<void>;
  /**
   * Opens a tracker sign-in (Development › Trackers) at Atlassian or GitHub; main asks the core for the page by the
   * sign-in's id, so the page never sees the address or its state.
   */
  openDevelopmentSignIn?(flowId: string): Promise<void>;
  /**
   * The apps a run's worktree opens in on this computer: the AI editors found here (Cursor, VS Code, Windsurf, Zed),
   * then a terminal and the file manager, named as the OS names them (Finder, File Explorer, Files).
   */
  listOpenInApps?(): Promise<readonly OpenInApp[]>;
  /**
   * Opens run `runId`'s worktree in `app`, an id of {@link listOpenInApps}, while the GateRook window has the focus.
   * Main asks the core for the folder, so no path crosses IPC.
   */
  openWorktree?(runId: string, app: string): Promise<void>;
  /** Opens the page comparing run `runId`'s changes in the browser; main asks the core for its address. */
  /**
   * Opens a link of a tracker connection's site in the browser: an issue on Jira Cloud or Data Center, GitHub or GitHub
   * Enterprise Server. Main opens it only at the origin the core keeps for that connection.
   */
  openTrackerLink?(connectionId: string, url: string): Promise<void>;
  /**
   * Opens an http or https link of a run's conversation in the browser once the person confirms its address in
   * main's dialog; false when they don't.
   */
  openChatLink?(url: string): Promise<boolean>;
  /**
   * Shows run `runId`'s browser over `rect` of this page, scaled to fit, or stops showing it (null); `parked` while
   * something of this page lies over that place. Main hides it while the window shows a decision. Null when the run has
   * no browser.
   */
  showRunBrowser?(runId: string, rect: PaneRect | null, parked?: boolean): Promise<RunBrowserState | null>;
  /** A small JPEG of the run's current tab while it is in the hidden window. */
  runBrowserPreview?(runId: string, tabId: string): Promise<string | null>;
  /** The person's toolbar in a run's browser; `value` is the tab of select-tab and close-tab, the address of navigate. */
  runBrowserAction?(runId: string, action: RunBrowserAction, value?: string): Promise<RunBrowserState | null>;
  onRunBrowserState?(cb: (state: RunBrowserState) => void): () => void;
  /** Native macOS setup. Screenshot data stays outside the renderer. */
  computerUse?(action: ComputerUseAction | 'pending' | 'grant', runId?: string): Promise<unknown>;
  computerApps?(...args: ['state', string] | ['saved'] | ComputerAppDecision): Promise<unknown>;
  onComputerUseAccess?(cb: (runId: string) => void): () => void;
  browserSignIns?(action: string, arg?: unknown): Promise<unknown>;
  /** An element the person picked with Select element. */
  onRunBrowserPick?(cb: (pick: RunBrowserPick) => void): () => void;
  /**
   * Runs a team action that gives someone access or widens it (approving a request, opening access, resuming or
   * loosening a share, sharing more tools, accepting a proxy role). Main asks the core what the action will do, shows
   * those words in a prompt the page can't answer (Touch ID where the Mac has it, otherwise main's own dialog), and
   * runs it only after the person confirmed. The page names the action by ids; it never words the prompt. Resolves
   * `'done'`, or `'cancelled'` when the person said no in the prompt; where the core's answer is for the person (a
   * new recovery code, shown once), main passes it on as `{ outcome: 'done', answer }` ({@link TeamActionResult}).
   */
  teamAction?(action: TeamAction): Promise<unknown>;
  /** What the operating system's firewall says about connections to GateRook ({@link IncomingConnections}). */
  incomingConnections?(): Promise<unknown>;
  onIncomingChanged?(cb: () => void): () => void;
  /**
   * Gives the operating system its occasion to ask whether GateRook may accept incoming connections, or opens its
   * firewall settings when it recorded a refusal and so won't ask again ({@link IncomingAnswer}).
   */
  allowIncomingConnections?(): Promise<unknown>;
  /** Opens an MCP client's config file in the default editor; main resolves the path from the client id itself. */
  openClientConfig(client: string): Promise<void>;
  revealInFolder(kind: 'backups' | 'logs'): Promise<void>;
  onDeepLink(cb: (route: string) => void): () => void;
  onCoreState(cb: (state: DesktopCoreState) => void): () => void;
  onEvent(cb: (type: string, data: unknown, id: string | null) => void): () => void;
  applyGeneral(settings: { readonly openAtLogin?: boolean; readonly startHidden?: boolean }): Promise<void>;
  /** Requests OS access to the encryption key after the person chooses Unlock GateRook. */
  unlock(): Promise<void>;
  restartCore(): Promise<void>;
  /** Deletes local application data and closes GateRook after an exact RESET confirmation. */
  resetApplication(confirmation: string): Promise<void>;
  createFullBackup(passphrase: string): Promise<FullBackupResult>;
  restoreFullBackup(passphrase: string, confirmation: string): Promise<FullBackupResult>;
  createEndpointShare?(options: EndpointShareExport, passphrase: string): Promise<FullBackupResult>;
  chooseEndpointShare?(): Promise<{ readonly fileName: string } | null>;
  previewEndpointShare?(passphrase: string): Promise<EndpointShareReview>;
  importEndpointShare?(options: EndpointShareImport): Promise<EndpointShareImportOutcome>;
  discardEndpointShare?(handle?: string): Promise<void>;
  onEndpointShareFile?(cb: (file: { readonly fileName: string }) => void): () => void;
  /**
   * Writes `desktop.json` and restarts the core on `port` — a number moves the local API, `{ publicPort }` the tunnel's
   * public listener (or both at once); rejects with a reason main can't use it (taken, reserved).
   */
  usePort(port: number | DesktopPorts): Promise<void>;
  /** The first port from `from` up that main could bind just now (never the public listener's), or null. */
  findFreePort(from: number): Promise<number | null>;
  /** Quits the app (the status screen's Quit). */
  quit(): void;
  checkForUpdates(): Promise<void>;
  /** Downloads the available update, then installs it and restarts GateRook. */
  installUpdate(): Promise<void>;
  onUpdateState(cb: (state: UpdateState) => void): () => void;
}

declare global {
  interface Window {
    gwDesktop?: GwDesktop;
  }
}

const NOOP = (): void => undefined;

/**
 * A team action main runs after the person confirmed it (docs/teams.md §6): ids and settings, and the few words the
 * person typed for the action itself (a new organization's name, addresses to invite, a recovery code).
 * `approve-request` names a share and a request; `open-window` a grant and how long; `resume-share` a share;
 * `share-settings` a share and the settings to change; `share-new-tools` a share; `share-tools` a share and the
 * tools whose ceilings change, a change that widens access; `copy-host` a copy an admin's share gives this computer
 * as a host, which it then serves to the share's people. In an organization: `org-create`
 * makes one; `org-admit` invites addresses (with the role they take once they join, a host or an admin, which this
 * computer gives then) or puts another computer of a member in place of theirs; `org-host` makes a member's computer
 * a host or relay; `accept-host` takes that role on this computer; `org-root` changes who administers (make or
 * unmake an admin, the number of admins a change needs, the recovery code, deleting the organization, signing
 * another admin's proposal); `org-recovery` recovers admin access with the recovery code; `org-widen` lets more
 * people in or gives them more (external members on, hosts admitting colleagues, a domain or tenant the company
 * trusts, a looser policy, a member put in a team or made its admin). What narrows has routes of its own. People join
 * an organization only by accepting an invitation.
 */
export type TeamAction =
  | { readonly kind: 'approve-request'; readonly share: string; readonly request: string }
  | { readonly kind: 'open-window'; readonly grant: string; readonly duration: '1h' | '8h' | 'forever' }
  | { readonly kind: 'resume-share'; readonly share: string }
  | { readonly kind: 'share-settings'; readonly share: string; readonly approvals?: 'host' | 'recipient';
      readonly access?: 'anytime' | 'ask'; readonly updates?: 'auto' | 'confirm' }
  | { readonly kind: 'share-participant'; readonly share: string; readonly address: string; readonly role: 'host' | 'client'; readonly revision: number }
  | { readonly kind: 'share-audience'; readonly share: string; readonly revision: number; readonly audience: ShareAudience }
  | { readonly kind: 'share-create-hosts'; readonly org: string; readonly change: NewShare }
  | { readonly kind: 'copy-host'; readonly grant: string; readonly copy: { readonly endpoint?: string; readonly version: number; readonly hash: string } }
  | { readonly kind: 'org-share-participant'; readonly org: string; readonly share: string; readonly address: string; readonly role: 'host' | 'client'; readonly revision: number }
  | { readonly kind: 'share-role-approve'; readonly org: string; readonly request: string }
  | { readonly kind: 'share-new-tools'; readonly share: string }
  | { readonly kind: 'share-invite'; readonly share: string; readonly invitees: readonly { readonly address: string; readonly external: boolean }[] }
  | { readonly kind: 'share-tools'; readonly share: string;
      readonly tools: readonly { readonly connection: string; readonly tool: string; readonly ceiling: 'OFF' | 'READ_ONLY' | 'APPROVAL' | 'BYPASS' }[] }
  | { readonly kind: 'org-create';
      readonly change: { readonly name: string; readonly orgKind: 'company' | 'group'; readonly recovery: boolean } }
  | { readonly kind: 'org-admit'; readonly org: string;
      readonly change: { readonly what: 'invite'; readonly addresses: readonly string[]; readonly team?: string; readonly teams?: readonly string[];
        readonly role?: 'host' | 'admin' } }
  | { readonly kind: 'org-admit'; readonly org: string;
      readonly change: { readonly what: 'device'; readonly member: string; readonly device: string } }
  // An invitation that somebody whose address only an emailed code vouches for accepted, by its id: an admin lets
  // them in by hand.
  | { readonly kind: 'org-admit'; readonly org: string; readonly request: string;
      readonly change: { readonly what: 'accepted' } }
  | { readonly kind: 'org-host'; readonly org: string;
      readonly change: { readonly member: string; readonly roles: readonly ('relay' | 'serve')[];
        readonly team?: string; readonly device?: string; readonly until?: string } }
  | { readonly kind: 'accept-host'; readonly org: string }
  | { readonly kind: 'org-root'; readonly org: string;
      readonly change:
        | { readonly what: 'admin' | 'member'; readonly member: string }
        | { readonly what: 'computer'; readonly device: string }
        | { readonly what: 'threshold'; readonly threshold: number }
        | { readonly what: 'recovery' | 'delete' }
        | { readonly what: 'sign'; readonly proposal: string } }
  | { readonly kind: 'org-recovery'; readonly org: string; readonly change: { readonly code: string } }
  | { readonly kind: 'org-widen'; readonly org: string;
      readonly change:
        | { readonly what: 'external' | 'admission' | 'source' }
        | { readonly what: 'domain'; readonly domain: string }
        | { readonly what: 'team'; readonly team: string; readonly member: string; readonly role?: 'member' | 'admin' }
        | { readonly what: 'invite-teams'; readonly invitation: string; readonly teams: readonly string[]; readonly version: string }
        | { readonly what: 'policy'; readonly team?: string; readonly policy: PolicySettings } };

/** A policy's settings, as an organization's or a team's policy holds them: further settings, or a value. */
export interface PolicySettings {
  readonly [name: string]: PolicySettings | boolean | number | string;
}

/**
 * What became of a team action: whether it ran (false: the person said no in the prompt, and nothing ran), and what
 * the core answered when the desktop passed that on, as data to check member by member; null otherwise.
 */
export interface TeamActionResult {
  readonly done: boolean;
  readonly answer: unknown;
}

/**
 * Reads what main resolved a team action with: `'done'` or `'cancelled'`, or an object that says the outcome and
 * carries the core's answer (`{ outcome, answer }`). An object without an outcome is the answer itself: nothing
 * main resolves with is dropped unread, since an answer may hold a code that is shown this once.
 */
function teamActionResult(raw: unknown): TeamActionResult {
  if (raw === 'cancelled') return { done: false, answer: null };
  if (typeof raw !== 'object' || raw === null) return { done: true, answer: null };
  const r = raw as Record<string, unknown>;
  if (r['outcome'] === 'cancelled') return { done: false, answer: null };
  if (r['outcome'] === 'done') return { done: true, answer: r['answer'] ?? null };
  return { done: true, answer: raw };
}

/**
 * What main said when a desktop call failed (an Error over IPC, prefixed by Electron with "Error invoking remote
 * method '…': Error: "), or `fallback`. `saveFile`/`openFile` reject too — when the core isn't ready or refuses the
 * file the dialog chose — so pages call them inside their `try` and show this.
 */
export function desktopErrorText(e: unknown, fallback: string): string {
  const message = e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim() : '';
  return message || fallback;
}

/**
 * The desktop shell, if there is one. In a browser every call is a no-op that says so (`available` false), so pages
 * can disable desktop-only actions with a reason ("Available in the desktop app") instead of failing.
 */
@Injectable({ providedIn: 'root' })
export class DesktopBridge {
  private readonly desktop: GwDesktop | undefined = typeof window === 'undefined' ? undefined : window.gwDesktop;

  /** Whether the app runs inside Electron. */
  readonly available = this.desktop !== undefined;
  /** Older shells only forward a single team when confirming an invitation. */
  readonly multiTeamInvitations = this.desktop?.multiTeamInvitations === true;
  readonly shareAudienceChanges = this.desktop?.shareAudienceChanges === true;

  /** Also false when a browser UI connects to an older desktop shell. */
  readonly privateKeyPickerAvailable = typeof this.desktop?.choosePrivateKeyFile === 'function';
  readonly databasePickerAvailable = typeof this.desktop?.chooseDatabaseFile === 'function';
  readonly repositoryPickerAvailable = typeof this.desktop?.chooseRepository === 'function';
  readonly vaultTokenPickerAvailable = typeof this.desktop?.chooseVaultTokenFile === 'function';
  readonly projectFolderPickerAvailable = typeof this.desktop?.chooseProjectFolder === 'function';
  readonly agentFilesPickerAvailable = typeof this.desktop?.chooseAgentFiles === 'function';
  readonly agentFilePasteAvailable = typeof this.desktop?.pasteAgentFiles === 'function';
  readonly agentFolderPickerAvailable = typeof this.desktop?.chooseAgentFolder === 'function';
  /** The desktop app shows a task run's browser in its window. */
  readonly runBrowserAvailable = typeof this.desktop?.showRunBrowser === 'function'
    && typeof this.desktop?.runBrowserAction === 'function';
  readonly computerUseAvailable = this.desktop?.platform === 'darwin' && typeof this.desktop.computerUse === 'function';
  readonly computerAppsAvailable = this.desktop?.platform === 'darwin' && typeof this.desktop.computerApps === 'function';
  /** The desktop app imports sign-ins from the person's browsers. */
  readonly browserSignInsAvailable = typeof this.desktop?.browserSignIns === 'function';
  readonly promotionsAvailable = typeof this.desktop?.getPromotions === 'function' && typeof this.desktop?.openPromotion === 'function';
  readonly aiPromptAvailable = typeof this.desktop?.openAiPrompt === 'function';
  readonly googleSignInAvailable = typeof this.desktop?.signInToGoogle === 'function';
  readonly fullBackupAvailable = typeof this.desktop?.createFullBackup === 'function' && typeof this.desktop?.restoreFullBackup === 'function';
  readonly endpointShareAvailable = typeof this.desktop?.createEndpointShare === 'function'
    && typeof this.desktop?.chooseEndpointShare === 'function' && typeof this.desktop?.previewEndpointShare === 'function'
    && typeof this.desktop?.importEndpointShare === 'function' && typeof this.desktop?.discardEndpointShare === 'function';

  /** The OS, for `gw-titlebar--mac`; `web` in a browser. */
  readonly platform: GwDesktop['platform'] | 'web' = this.desktop?.platform ?? 'web';
  readonly windowsStore = this.platform === 'win32' && this.desktop?.windowsStore === true;

  setNativeTheme(theme: 'system' | 'light' | 'dark'): void {
    this.desktop?.setNativeTheme(theme);
  }

  async getPromotions(): Promise<readonly OverviewPromotion[]> {
    return await this.desktop?.getPromotions?.() ?? [];
  }

  async openPromotion(id: string): Promise<void> {
    if (!this.desktop?.openPromotion) throw new Error('Promotions require the desktop app.');
    await this.desktop.openPromotion(id);
  }

  async openExternal(url: string): Promise<void> {
    if (this.desktop) await this.desktop.openExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }

  /** The `saveToken` for a file chosen in main's dialog; null when cancelled or outside Electron. */
  async openAiPrompt(client: 'claude' | 'codex' | 'cursor', prompt: string): Promise<void> {
    if (!this.aiPromptAvailable) throw new Error('Opening AI apps requires the current desktop app. Use Copy prompt instead.');
    await this.desktop!.openAiPrompt(client, prompt);
  }

  async saveFile(purpose: string): Promise<string | null> {
    return this.desktop ? this.desktop.saveFile(purpose) : null;
  }

  async openFile(purpose: string): Promise<string | null> {
    return this.desktop ? this.desktop.openFile(purpose) : null;
  }

  async choosePrivateKeyFile(): Promise<string | null> {
    return this.desktop?.choosePrivateKeyFile?.() ?? null;
  }

  async chooseDatabaseFile(kind: 'sqlite' | 'duckdb' | 'access' = 'sqlite'): Promise<string | null> {
    return (kind === 'sqlite' ? this.desktop?.chooseDatabaseFile?.() : this.desktop?.chooseDatabaseFile?.(kind)) ?? null;
  }

  async chooseRepository(): Promise<string | null> {
    return this.desktop?.chooseRepository?.() ?? null;
  }

  async chooseVaultTokenFile(): Promise<{ readonly token: string; readonly path: string } | null> {
    if (!this.desktop?.chooseVaultTokenFile) throw new Error('Choosing a token file needs the GateRook desktop app. Paste the token instead.');
    return this.desktop.chooseVaultTokenFile();
  }

  async chooseProjectFolder(): Promise<GrantedPath | null> {
    if (!this.desktop?.chooseProjectFolder) throw new Error('Choosing a project folder needs the GateRook desktop app.');
    return this.desktop.chooseProjectFolder();
  }

  async chooseAgentFiles(): Promise<readonly GrantedPath[] | null> {
    if (!this.desktop?.chooseAgentFiles) throw new Error('Choosing files for an agent needs the GateRook desktop app.');
    return this.desktop.chooseAgentFiles();
  }

  async pasteAgentFiles(): Promise<readonly PastedAgentFile[]> {
    if (!this.desktop?.pasteAgentFiles) throw new Error('Pasting files for an agent needs the GateRook desktop app.');
    return this.desktop.pasteAgentFiles();
  }

  async chooseAgentFolder(): Promise<GrantedPath | null> {
    if (!this.desktop?.chooseAgentFolder) throw new Error('Choosing a folder for an agent needs the GateRook desktop app.');
    return this.desktop.chooseAgentFolder();
  }

  async signInToGoogle(): Promise<void> {
    if (!this.desktop?.signInToGoogle) throw new Error('Google sign-in is available in the desktop app. Run gcloud auth application-default login in a terminal, then test again.');
    await this.desktop.signInToGoogle();
  }

  async openMcpb(linkId: string): Promise<void> {
    await this.desktop?.openMcpb(linkId);
  }

  /** Whether the desktop opens a sign-in page itself; in a browser the person opens the link shown. */
  get opensSignIns(): boolean {
    return typeof this.desktop?.openMcpSignIn === 'function';
  }

  async openMcpSignIn(id: string): Promise<void> {
    if (!this.desktop?.openMcpSignIn) throw new Error('Open the sign-in link in your browser.');
    await this.desktop.openMcpSignIn(id);
  }

  async openTeamSignIn(id: string): Promise<void> {
    if (!this.desktop?.openTeamSignIn) throw new Error('Sign in to GateRook Teams in the desktop app.');
    try {
      await this.desktop.openTeamSignIn(id);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not open the sign-in page. Try again.'));
    }
  }

  async openDevelopmentSignIn(flowId: string): Promise<void> {
    if (!this.desktop?.openDevelopmentSignIn) throw new Error('Sign in with Atlassian or GitHub in the GateRook desktop app.');
    try {
      await this.desktop.openDevelopmentSignIn(flowId);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not open the sign-in page. Try again.'));
    }
  }

  /** The apps a run's worktree opens in; none in a browser tab or an older desktop app. */
  async listOpenInApps(): Promise<readonly OpenInApp[]> {
    return (await this.desktop?.listOpenInApps?.()) ?? [];
  }

  async openWorktree(runId: string, app: string): Promise<void> {
    if (!this.desktop?.openWorktree)
      throw new Error('Open a run’s worktree from the GateRook desktop app.');
    try {
      await this.desktop.openWorktree(runId, app);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not open the worktree. Try again.'));
    }
  }

  async openTrackerLink(connectionId: string, url: string): Promise<void> {
    if (!this.desktop?.openTrackerLink)
      throw new Error('Open the link from the GateRook desktop app.');
    try {
      await this.desktop.openTrackerLink(connectionId, url);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not open the link. Try again.'));
    }
  }

  /** A link the agent wrote: main asks the person before it opens; a browser tab opens it as a page would. */
  async openChatLink(url: string): Promise<boolean> {
    if (!this.desktop) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (!this.desktop.openChatLink)
      throw new Error('Open the link from the current GateRook desktop app.');
    try {
      return await this.desktop.openChatLink(url);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not open the link. Try again.'));
    }
  }

  /**
   * Shows run `runId`'s browser over `rect` of the page, or stops (null); `parked` while something of the page lies
   * over it. Null when the run has none.
   */
  async showRunBrowser(runId: string, rect: PaneRect | null, parked = false): Promise<RunBrowserState | null> {
    if (!this.desktop?.showRunBrowser) return null;
    try {
      return await this.desktop.showRunBrowser(runId, rect, parked);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not show the browser. Try again.'));
    }
  }

  async runBrowserPreview(runId: string, tabId: string): Promise<string | null> {
    try {
      return await this.desktop?.runBrowserPreview?.(runId, tabId) ?? null;
    } catch {
      // A missing picture must not prevent opening the browser.
      return null;
    }
  }

  async runBrowserAction(runId: string, action: RunBrowserAction, value?: string): Promise<RunBrowserState | null> {
    if (!this.desktop?.runBrowserAction) throw new Error('Use the run’s browser from the GateRook desktop app.');
    try {
      return value === undefined
        ? await this.desktop.runBrowserAction(runId, action)
        : await this.desktop.runBrowserAction(runId, action, value);
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not do that in the browser. Try again.'));
    }
  }

  async computerUse(action: ComputerUseAction): Promise<ComputerUseStatus> {
    if (!this.computerUseAvailable) throw new Error('Computer Use requires GateRook for macOS.');
    const failure = 'GateRook could not check Computer Use permissions. Try again.';
    let status: unknown;
    try {
      status = await this.desktop!.computerUse!(action);
    } catch (e) {
      throw new Error(desktopErrorText(e, failure));
    }
    if (status !== 'off' && status !== 'on' && status !== 'needs-access') throw new Error(failure);
    return status;
  }

  onComputerUseAccess(cb: (runId: string) => void): () => void {
    return this.desktop?.onComputerUseAccess?.(cb) ?? NOOP;
  }

  async computerAppState(runId: string): Promise<ComputerAppState> {
    if (!this.computerAppsAvailable) throw new Error('Computer Use requires GateRook for macOS.');
    return appState(await this.desktop!.computerApps!('state', runId));
  }

  async savedComputerApps(): Promise<readonly ComputerAppGrant[]> {
    if (!this.computerAppsAvailable) throw new Error('Computer Use requires GateRook for macOS.');
    return appGrants(await this.desktop!.computerApps!('saved'));
  }

  async computerAppDecision(...args: ComputerAppDecision): Promise<void> {
    if (!this.computerAppsAvailable || !appToken(args[2]) || (args.length === 4 && !appToken(args[3]))) {
      throw new Error('GateRook could not change app access.');
    }
    await this.desktop!.computerApps!(...args);
  }

  async computerUseAccess(runId: string, action: 'pending' | 'grant'): Promise<'screen' | 'control' | null> {
    if (!this.computerUseAvailable) return null;
    const result = await this.desktop!.computerUse!(action, runId);
    if (result === null || result === 'screen' || result === 'control') return result;
    throw new Error('GateRook could not check this task’s access.');
  }

  private async signIns<T>(action: string, arg?: unknown): Promise<T> {
    if (!this.desktop?.browserSignIns) throw new Error('Import sign-ins from the GateRook desktop app.');
    let answer: unknown;
    try {
      answer = await (arg === undefined ? this.desktop.browserSignIns(action) : this.desktop.browserSignIns(action, arg));
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not do that with your browser’s sign-ins. Try again.'));
    }
    // macOS refused a read: main says so as data, since an error would bring its message alone.
    if (typeof answer === 'object' && answer !== null && 'refused' in answer) throw refusedRead(answer.refused);
    return answer as T;
  }

  /** The browser profiles on this computer, the imported sites, and the domains never imported. */
  browserSignIns(): Promise<BrowserSignIns> {
    return this.signIns('state');
  }

  /** The sites of a profile's cookies and Local Storage, with how many of each a site has. */
  profileSites(profile: string): Promise<ProfileSite[]> {
    return this.signIns('sites', profile);
  }

  /** Imports the sign-ins of `sites` from `profile`; the system may ask the person for the browser's key. */
  importCookies(profile: string, sites: readonly string[]): Promise<CookieImportResult> {
    return this.signIns('import', { profile, sites: [...sites] });
  }

  removeImportedSites(sites: readonly string[]): Promise<BrowserSignIns> {
    return this.signIns('remove', [...sites]);
  }

  /** Never imports `domain` and what lies under it again, and removes what was imported of it; or allows it again. */
  excludeDomain(domain: string, excluded: boolean): Promise<BrowserSignIns> {
    return this.signIns(excluded ? 'exclude' : 'include', domain);
  }

  /** Opens Files & Folders in macOS's System Settings, where the person lets GateRook read a browser's data. */
  async openBrowserAccessSettings(): Promise<void> {
    await this.signIns('settings');
  }

  onRunBrowserState(cb: (state: RunBrowserState) => void): () => void {
    return this.desktop?.onRunBrowserState?.(cb) ?? NOOP;
  }

  onRunBrowserPick(cb: (pick: RunBrowserPick) => void): () => void {
    return this.desktop?.onRunBrowserPick?.(cb) ?? NOOP;
  }

  onIncomingChanged(cb: () => void): () => void {
    return this.desktop?.onIncomingChanged?.(cb) ?? NOOP;
  }

  /**
   * Whether this computer lets GateRook accept incoming connections: team sessions connect two computers directly
   * when it does, and through the relay otherwise. Null in a browser tab, on a desktop app that doesn't say, or when
   * main couldn't tell.
   */
  async incomingConnections(): Promise<IncomingConnections | null> {
    if (!this.desktop?.incomingConnections) return null;
    try {
      return incoming(await this.desktop.incomingConnections());
    } catch {
      return null;
    }
  }

  /** The person chose "Allow incoming connections": the system asks if it still can, or its settings open. */
  async allowIncomingConnections(): Promise<IncomingAnswer> {
    if (!this.desktop?.allowIncomingConnections) throw new Error('Allow incoming connections in the GateRook desktop app.');
    let answer: unknown;
    try {
      answer = await this.desktop.allowIncomingConnections();
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not ask your system. Try again.'));
    }
    const status = incoming(answer);
    const a = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, unknown>;
    if (!status) throw new Error('GateRook could not ask your system. Try again.');
    return { ...status, asked: a['asked'] === true, settings: a['settings'] === true };
  }

  /** Whether this window can confirm team actions (the desktop app; never a browser tab). */
  get confirmsTeamActions(): boolean {
    return typeof this.desktop?.teamAction === 'function';
  }

  /**
   * Runs a team action after the person confirmed it in the desktop's prompt. Resolves false when they said no there
   * (nothing ran, and that is their answer, not a problem); rejects with words to show when it couldn't be done or
   * nobody can tell whether it was.
   */
  async teamAction(action: TeamAction): Promise<boolean> {
    return (await this.teamActionResult(action)).done;
  }

  /** As {@link teamAction}, with the core's answer to the action when the desktop passed it on. */
  async teamActionResult(action: TeamAction): Promise<TeamActionResult> {
    if (!this.desktop?.teamAction) throw new Error('Confirm this in the GateRook desktop app.');
    try {
      return teamActionResult(await this.desktop.teamAction(action));
    } catch (e) {
      throw new Error(desktopErrorText(e, 'GateRook could not do this. Try again.'));
    }
  }

  async revealInFolder(kind: 'backups' | 'logs'): Promise<void> {
    await this.desktop?.revealInFolder(kind);
  }

  /** Open config on a client card; outside Electron the card shows the action as unavailable. */
  async openClientConfig(client: string): Promise<void> {
    await this.desktop?.openClientConfig(client);
  }

  onDeepLink(cb: (route: string) => void): () => void {
    return this.desktop?.onDeepLink(cb) ?? NOOP;
  }

  onCoreState(cb: (state: DesktopCoreState) => void): () => void {
    return this.desktop?.onCoreState(cb) ?? NOOP;
  }

  /** Events relayed by main over IPC (the fallback when streaming through `app://` doesn't work). */
  onEvent(cb: (type: string, data: unknown, id: string | null) => void): (() => void) | null {
    return this.desktop ? this.desktop.onEvent(cb) : null;
  }

  async applyGeneral(settings: { readonly openAtLogin?: boolean; readonly startHidden?: boolean }): Promise<void> {
    await this.desktop?.applyGeneral(settings);
  }

  async restartCore(): Promise<void> {
    await this.desktop?.restartCore();
  }

  async resetApplication(confirmation: string): Promise<void> {
    if (!this.desktop) throw new Error('Reset is available only in the desktop app.');
    if (confirmation !== 'RESET') throw new Error('Type RESET exactly to confirm.');
    await this.desktop.resetApplication(confirmation);
  }

  async createFullBackup(passphrase: string): Promise<FullBackupResult> {
    if (!this.fullBackupAvailable) throw new Error('Full backup is available in an up-to-date GateRook desktop app.');
    return this.desktop!.createFullBackup(passphrase);
  }

  async restoreFullBackup(passphrase: string, confirmation: string): Promise<FullBackupResult> {
    if (!this.fullBackupAvailable) throw new Error('Full restore is available in an up-to-date GateRook desktop app.');
    if (confirmation !== 'RESTORE') throw new Error('Type RESTORE exactly to confirm.');
    return this.desktop!.restoreFullBackup(passphrase, confirmation);
  }

  async unlock(): Promise<void> {
    await this.desktop?.unlock();
  }

  async createEndpointShare(options: EndpointShareExport, passphrase: string): Promise<FullBackupResult> {
    if (!this.endpointShareAvailable) throw new Error('Sharing endpoints requires an up-to-date GateRook desktop app.');
    return this.desktop!.createEndpointShare!(options, passphrase);
  }

  async chooseEndpointShare(): Promise<{ readonly fileName: string } | null> {
    if (!this.endpointShareAvailable) throw new Error('Importing shared endpoints requires an up-to-date GateRook desktop app.');
    return this.desktop!.chooseEndpointShare!();
  }

  async previewEndpointShare(passphrase: string): Promise<EndpointShareReview> {
    if (!this.endpointShareAvailable) throw new Error('Importing shared endpoints requires an up-to-date GateRook desktop app.');
    return this.desktop!.previewEndpointShare!(passphrase);
  }

  async importEndpointShare(options: EndpointShareImport): Promise<EndpointShareImportOutcome> {
    if (!this.endpointShareAvailable) throw new Error('Importing shared endpoints requires an up-to-date GateRook desktop app.');
    return this.desktop!.importEndpointShare!(options);
  }

  async discardEndpointShare(handle?: string): Promise<void> {
    await this.desktop?.discardEndpointShare?.(handle);
  }

  onEndpointShareFile(cb: (file: { readonly fileName: string }) => void): () => void {
    return this.desktop?.onEndpointShareFile?.(cb) ?? NOOP;
  }

  async usePort(port: number | DesktopPorts): Promise<void> {
    await this.desktop?.usePort(port);
  }

  /** A free port main checked; null outside Electron (nothing can check it there). */
  async findFreePort(from: number): Promise<number | null> {
    return this.desktop ? this.desktop.findFreePort(from) : null;
  }

  quit(): void {
    this.desktop?.quit();
  }

  async checkForUpdates(): Promise<void> {
    await this.desktop?.checkForUpdates();
  }

  async installUpdate(): Promise<void> {
    if (typeof this.desktop?.installUpdate !== 'function') throw new Error('Installing updates requires a supported desktop app.');
    await this.desktop.installUpdate();
  }

  onUpdateState(cb: (state: UpdateState) => void): () => void {
    return this.desktop?.onUpdateState(cb) ?? NOOP;
  }
}
