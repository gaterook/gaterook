// What main shares with the interface and the preloads: the shapes of the sign-ins imported from the person's browsers,
// and the channel of a run browser's preload. Never a cookie, a stored value or an Electron object.

/** A profile of a browser on this computer whose sign-ins can be imported. */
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
 * The answer to `sites` or `import` when macOS keeps the browser's data from GateRook: an Error would reach the page as
 * its message alone, and the page says what to turn on and opens Files & Folders.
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

export const IPC = {
  /** Synchronous, from the preload of a run browser's page only: the Local Storage imported for its origin. */
  runStorageSeed: 'gw:run-storage-seed',
} as const;
