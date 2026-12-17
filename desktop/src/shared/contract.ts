// What main and preload share: the renderer-facing types of `window.gwDesktop` and the IPC channel names.
//
// The types mirror ui/src/app/core/desktop/desktop-bridge.ts (the UI's contract, ARCHITECTURE.md §7.1 "Preload"):
// the renderer gets exactly these shapes, never a secret or an Electron object. The private-key picker returns the
// explicitly chosen path for connection settings; no desktop method accepts it back to read or open the file.

/** Campaign content for display. The main process retains its destination and eligibility rules. */
export interface Promotion {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly icon: 'star' | 'messages-square' | 'book-open';
  readonly illustration?: string;
  readonly startsAt: string;
  readonly endsAt: string;
}

/** A progress line of the core's start, plus the `runtime` step main adds itself. */
export interface CoreStep {
  readonly step: string;
  readonly state: 'running' | 'done' | 'failed';
  /** Main's measure between the step's running and done lines; absent while it runs. */
  readonly ms?: number | null;
}

export type CoreLock = 'MASTER_KEY_MISSING' | 'MASTER_KEY_INVALID';

export type DesktopCoreState =
  | {
      readonly kind: 'unlock-required';
      readonly unlocking: boolean;
      readonly error: string | null;
      readonly authentication?: 'touch-id' | 'mac-password' | 'windows-hello' | 'windows-password' | 'system';
      /** The compatibility name shown by macOS in its access dialog. */
      readonly keychainService?: string;
    }
  | {
      readonly kind: 'starting';
      readonly steps: readonly CoreStep[];
      readonly port?: number;
      readonly publicPort?: number;
      readonly version?: string;
    }
  | {
      readonly kind: 'ready';
      readonly firstRun: boolean;
      readonly locked: CoreLock | null;
      readonly version: string;
      readonly ports: { readonly local: number; readonly public: number };
      readonly runtime: 'native' | 'jvm';
    }
  | {
      readonly kind: 'failed';
      readonly reason: string;
      readonly detail: string | null;
      readonly portOwner: { readonly pid: number; readonly user: string } | null;
      readonly log: string | null;
      readonly logTail?: string | null;
      readonly exitCode?: number | null;
      readonly port?: number;
      readonly publicPort?: number;
      readonly version?: string;
    }
  | {
      readonly kind: 'stopped';
      readonly exitCode: number | null;
      readonly reason: string | null;
      readonly uptimeMs: number | null;
      readonly at?: string | null;
      readonly log: string | null;
      readonly logTail?: string | null;
      readonly port?: number;
    };

/** `beta` marks an offered `version` that only the beta channel has: a pre-release, not yet a stable release. */
export type UpdateState =
  | {
      readonly state: 'checking' | 'available' | 'downloaded' | 'installing' | 'up-to-date';
      readonly version?: string;
      readonly beta?: boolean;
      readonly lastCheckedAt?: string;
    }
  | {
      readonly state: 'downloading';
      readonly version?: string;
      readonly beta?: boolean;
      readonly percent?: number;
      readonly lastCheckedAt?: string;
    }
  | {
      readonly state: 'error';
      readonly message: string;
      readonly version?: string;
      readonly beta?: boolean;
      readonly lastCheckedAt?: string;
    };

/** One server-sent event of the core, relayed to the renderer when it asked for the IPC fallback. */
export interface RelayedEvent {
  readonly type: string;
  readonly data: unknown;
  readonly id: string | null;
}

/** The settings of General that main applies itself (`applyGeneral`). */
export interface GeneralSettings {
  readonly openAtLogin?: boolean;
  readonly startHidden?: boolean;
}

/** A path the person chose in main's dialog and main granted to the core: the one-time token, and the path to show. */
export interface GrantedPath {
  readonly token: string;
  readonly display: string;
  /** A bounded raster image for the draft, from an explicitly selected agent file. */
  readonly preview?: { readonly mimeType: string; readonly data: string };
}

/** An app a run's worktree opens in: the id main takes, and the name to show. */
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

/** A task run's browser as the task page shows it. */
export interface RunBrowserState {
  readonly runId: string;
  readonly tabs: readonly RunBrowserTab[];
  readonly current: string | null;
  /** Who uses the page the pane shows: the agent, or the person, who took it over or opened it. */
  readonly owner: 'agent' | 'person';
  /** A page's dialog that waits for an answer: its kind and message. */
  readonly dialog: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** The person is picking an element of the page (Select element). */
  readonly selecting: boolean;
}

/** An element the person picked in a run's page, for their next message: the agent's reference to it in that tab. */
export interface RunBrowserPick {
  readonly runId: string;
  readonly tabId: string;
  readonly ref: string;
  /** Its role and name, as the agent's snapshot shows it. */
  readonly label: string;
  /** The page's address. */
  readonly url: string;
}

/** A profile of a browser on this computer whose sign-ins can be imported (docs/coding-agents.md §6.8). */
export interface BrowserProfile {
  /** Main's own name for it: main finds the profile again by it, never by a path from the page. */
  readonly id: string;
  readonly browser: string;
  readonly profile: string;
}

/** A site whose sign-in cookies the browsers of task runs start with. */
export interface ImportedSite {
  /** Its registrable domain: `google.com` also covers `mail.google.com`. */
  readonly site: string;
  readonly cookies: number;
  /** Its Local Storage keys, in all its origins. */
  readonly storage: number;
  /** The browser and profile it came from. */
  readonly from: string;
  readonly importedAt: string;
}

/** Sign-ins from the person's browsers: what can be imported, what is, and the domains never imported. */
export interface BrowserSignIns {
  /** Why nothing can be imported on this computer, or null. */
  readonly unavailable: string | null;
  readonly profiles: readonly BrowserProfile[];
  readonly sites: readonly ImportedSite[];
  readonly excluded: readonly string[];
}

/** A site of a profile's cookies or Local Storage, before the person imports it. Counts only: never a name or value. */
export interface ProfileSite {
  readonly site: string;
  readonly cookies: number;
  /** Its Local Storage keys, in all its origins. */
  readonly storage: number;
  readonly imported: boolean;
  /** Under a domain the person never imports. */
  readonly excluded: boolean;
}

export interface CookieImportResult {
  readonly sites: number;
  readonly cookies: number;
  /** Local Storage items. */
  readonly storage: number;
  /** Why the profile's Local Storage didn't come, or null; its cookies did. */
  readonly storageError: string | null;
  /** Cookies the browser protects so that no other program can read them. */
  readonly unreadable: number;
  readonly state: BrowserSignIns;
}

/**
 * The answer to `sites` or `import` when macOS keeps the browser's data from GateRook (docs/coding-agents.md §6.8): an
 * Error would reach the page as its message alone, and the page says what to turn on and opens Files & Folders.
 */
export interface BrowserReadRefused {
  readonly refused: {
    /** What to tell the person, in words. */
    readonly message: string;
    /** The browser's app, as Files & Folders names its switch. */
    readonly browser: string;
    /** The app Files & Folders lists the switch under: GateRook, or null in a development run (the app that started it). */
    readonly app: string | null;
  };
}

/** `settings` opens Files & Folders in macOS's System Settings. */
export type BrowserSignInsAction = 'state' | 'sites' | 'import' | 'remove' | 'exclude' | 'include' | 'settings';

/** The pane's place in the window, in CSS pixels of the page. */
export interface PaneRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface EndpointShareFile { readonly fileName: string }
export interface EndpointShareExport {
  readonly endpointSlug: string;
  readonly connectionNames: readonly string[];
  readonly includeSecrets: boolean;
}
export interface EndpointShareImport {
  readonly handle: string;
  readonly connectionIds: readonly string[];
  readonly includeEndpoint: boolean;
  readonly includeSecrets: boolean;
  readonly endpointSlug?: string;
  readonly reason?: string;
  readonly confirm?: 'danger';
}
export interface EndpointShareConfirmation {
  readonly confirm: 'danger';
  readonly status: 409;
  readonly title: string;
  readonly detail: string;
  readonly errors: readonly { readonly field: string; readonly message: string }[];
}

/**
 * IPC channels. `invoke` ones answer; `send` ones are fire-and-forget; `push` ones go from main to the renderer.
 * Main handles a fixed list (ipc.ts) and checks every sender (ipc-guard.ts).
 */
export const IPC = {
  // invoke
  /** The states to replay to a new subscriber, oldest first: the last `starting` (its steps) and the current one. */
  coreState: 'gw:core-state',
  pendingDeepLink: 'gw:pending-deep-link',
  updateState: 'gw:update-state',
  openExternal: 'gw:open-external',
  getPromotions: 'gw:get-promotions',
  openPromotion: 'gw:open-promotion',
  openAiPrompt: 'gw:open-ai-prompt',
  saveFile: 'gw:save-file',
  openFile: 'gw:open-file',
  choosePrivateKeyFile: 'gw:choose-private-key-file',
  chooseDatabaseFile: 'gw:choose-database-file',
  chooseRepository: 'gw:choose-repository',
  chooseVaultTokenFile: 'gw:choose-vault-token-file',
  chooseProjectFolder: 'gw:choose-project-folder',
  chooseAgentFiles: 'gw:choose-agent-files',
  pasteAgentFiles: 'gw:paste-agent-files',
  chooseAgentFolder: 'gw:choose-agent-folder',
  signInToGoogle: 'gw:sign-in-to-google',
  openMcpb: 'gw:open-mcpb',
  openMcpSignIn: 'gw:open-mcp-sign-in',
  openTeamSignIn: 'gw:open-team-sign-in',
  openDevelopmentSignIn: 'gw:open-development-sign-in',
  listOpenInApps: 'gw:list-open-in-apps',
  openWorktree: 'gw:open-worktree',
  openTrackerLink: 'gw:open-tracker-link',
  openChatLink: 'gw:open-chat-link',
  showRunBrowser: 'gw:show-run-browser',
  runBrowserPreview: 'gw:run-browser-preview',
  runBrowserAction: 'gw:run-browser-action',
  computerUse: 'gw:computer-use',
  computerApps: 'gw:computer-apps',
  computerUseAccessChanged: 'gw:computer-use-access-changed',
  browserSignIns: 'gw:browser-sign-ins',
  /** Synchronous, from the preload of a run browser's page only: the Local Storage imported for its origin. */
  runStorageSeed: 'gw:run-storage-seed',
  teamAction: 'gw:team-action',
  incomingConnections: 'gw:incoming-connections',
  incomingChanged: 'gw:incoming-changed',
  allowIncomingConnections: 'gw:allow-incoming-connections',
  openClientConfig: 'gw:open-client-config',
  reveal: 'gw:reveal',
  applyGeneral: 'gw:apply-general',
  unlock: 'gw:unlock',
  restartCore: 'gw:restart-core',
  resetApplication: 'gw:reset-application',
  createEndpointShare: 'gw:create-endpoint-share',
  chooseEndpointShare: 'gw:choose-endpoint-share',
  previewEndpointShare: 'gw:preview-endpoint-share',
  importEndpointShare: 'gw:import-endpoint-share',
  discardEndpointShare: 'gw:discard-endpoint-share',
  pendingEndpointShare: 'gw:pending-endpoint-share',
  createFullBackup: 'gw:create-full-backup',
  restoreFullBackup: 'gw:restore-full-backup',
  usePort: 'gw:use-port',
  findFreePort: 'gw:find-free-port',
  checkForUpdates: 'gw:check-for-updates',
  installUpdate: 'gw:install-update',
  // send
  setNativeTheme: 'gw:set-native-theme',
  quit: 'gw:quit',
  relayEvents: 'gw:relay-events',
  // push
  coreStatePush: 'gw:core-state-push',
  deepLinkPush: 'gw:deep-link-push',
  endpointSharePush: 'gw:endpoint-share-push',
  eventPush: 'gw:event-push',
  updateStatePush: 'gw:update-state-push',
  runBrowserStatePush: 'gw:run-browser-state-push',
  runBrowserPickPush: 'gw:run-browser-pick-push',
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];
