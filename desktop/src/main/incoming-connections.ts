// Whether this computer lets GateRook accept incoming connections, and asking for it again (docs/teams.md §10).
//
// A team session connects two computers directly when it can. An operating system's firewall may ask the first time
// a program accepts incoming connections; a person who didn't allow it then needs a way back to that question. Main
// reads what the system recorded (macOS: the application firewall's list, readable without privileges), and "allow"
// either gives the system its occasion to ask again (the transport page opens the sockets a session would) or, when
// the system recorded a refusal and so will never ask again, opens the settings where the person changes it.
//
// Without the permission sessions still work: they go through the Team Service's relay, sealed like any other.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import type { OpenTransportPage, TransportPage } from './peer-transport.ts';

/**
 * `allowed`: nothing stops incoming connections. `not-asked`: no applicable rule was found for the helper.
 * `blocked`: the system recorded a refusal, or blocks everything. `unknown`: this system doesn't say.
 */
export type IncomingState = 'allowed' | 'not-asked' | 'blocked' | 'unknown';

export interface IncomingStatus {
  readonly state: IncomingState;
  /** Whose question it is: the words the page uses depend on it. */
  readonly system: 'macos' | 'windows' | 'other';
  /** The name under which the system's firewall lists this app ("GateRook Helper"), where it lists it by one. */
  readonly program?: string;
}

export interface IncomingAnswer extends IncomingStatus {
  /** The transport opened its sockets: the system asked if it had a question left. */
  readonly asked: boolean;
  /** The system's firewall settings were opened: only the person can change a recorded refusal. */
  readonly settings: boolean;
}

export type Run = (file: string, args: readonly string[]) => Promise<string>;

export const SOCKETFILTERFW = '/usr/libexec/ApplicationFirewall/socketfilterfw';
/** System Settings › Network › Firewall on macOS 13 and later; an older system opens its Network pane. */
export const MAC_FIREWALL_SETTINGS = 'x-apple.systempreferences:com.apple.Network-Settings.extension?Firewall';

/** `execFile` with a short timeout: stdout, or a rejection. */
export const runFile: Run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, [...args], { timeout: 4000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
    if (error) reject(error);
    else resolve(String(stdout));
  });
});

/**
 * The helper app whose process does GateRook's networking on macOS: the firewall lists that one, not the app itself.
 * `…/GateRook.app/Contents/MacOS/GateRook` → `…/GateRook.app/Contents/Frameworks/GateRook Helper.app`.
 */
export function macHelperApp(execPath: string): string | null {
  const m = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/.exec(execPath);
  return m ? `${m[1]}/Contents/Frameworks/${m[2]} Helper.app` : null;
}

/** `socketfilterfw --getglobalstate`: 0 off, 1 on, 2 blocks every incoming connection; null when it says neither. */
export function macGlobalState(text: string): number | null {
  const m = /State = (\d)/.exec(text);
  return m ? Number(m[1]) : null;
}

/** What `socketfilterfw --listapps` records for `app`: `allow`, `block`, or null when it isn't listed. */
export function macListed(text: string, app: string): 'allow' | 'block' | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(lines[i] ?? '');
    if (!m || m[1] !== app) continue;
    const verdict = /\(\s*(Allow|Block) incoming connections\s*\)/.exec(lines[i + 1] ?? '');
    return verdict ? (verdict[1] === 'Allow' ? 'allow' : 'block') : null;
  }
  return null;
}

/** macOS: what the application firewall does with connections to `helper`. `signed`: a release, signed and notarized. */
export async function macIncoming(run: Run, helper: string | null, signed: boolean): Promise<IncomingState> {
  try {
    const global = macGlobalState(await run(SOCKETFILTERFW, ['--getglobalstate']));
    if (global === 0) return 'allowed';
    if (global === 2) return 'blocked';
    if (global !== 1 || !helper) return 'unknown';
    const listed = macListed(await run(SOCKETFILTERFW, ['--listapps']), helper);
    if (listed) return listed === 'allow' ? 'allowed' : 'blocked';
    // Newer macOS releases may list a bundle identifier rather than its path. Ask about our exact helper too.
    const answer = (await run(SOCKETFILTERFW, ['--getappblocked', helper]).catch(() => '')).trim().replace(/\.$/, '');
    if (answer === `Incoming connection to ${helper} is blocked`) return 'blocked';
    // Not listed: macOS lets downloaded signed software through by itself when that option is on.
    if (/downloaded signed software ENABLED/i.test(await run(SOCKETFILTERFW, ['--getallowsigned']))) {
      if (signed) return 'allowed';
      // A development bundle may carry a Developer ID-signed networking helper.
      try {
        await run('/usr/bin/codesign', ['--verify', '-R', '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists', helper]);
        return 'allowed';
      } catch {
        // An unsigned or ad-hoc helper still needs an explicit rule.
      }
    }
    // This verdict can also be returned for an unlisted program before its first prompt. It is enough to
    // avoid prompting the person proactively, but does not establish that they granted permission.
    return answer === `Incoming connection to ${helper} is permitted` ? 'unknown' : 'not-asked';
  } catch {
    return 'unknown';
  }
}

export interface IncomingOptions {
  readonly platform: NodeJS.Platform;
  /** `process.execPath`. */
  readonly execPath: string;
  /** A packaged app: on macOS, signed. */
  readonly packaged: boolean;
  readonly directIncoming?: () => boolean;
  readonly run?: Run;
  /** Makes a transport page; null before the app is ready. */
  readonly openPage: () => OpenTransportPage | null;
  readonly openExternal: (url: string) => Promise<void>;
  readonly log?: (line: string) => void;
  /** How long a probe may take before it is given up. */
  readonly probeTimeoutMs?: number;
}

/** How long one reading of the system's state answers the page: a page that asks in a loop starts no process each time. */
const STATUS_KEPT_MS = 1000;
/** The least time between two "allow" requests: each may open a window of the system's. */
const ALLOW_EVERY_MS = 3000;

export class IncomingConnections {
  private readonly o: IncomingOptions;
  private probing: Promise<boolean> | null = null;
  private kept: { readonly at: number; readonly status: Promise<IncomingStatus> } | null = null;
  private lastAllow: { readonly at: number; readonly answer: Promise<IncomingAnswer> } | null = null;

  constructor(options: IncomingOptions) {
    this.o = options;
  }

  invalidate(): void {
    this.kept = null;
  }

  /** What the system says now; asked again at most once a second. */
  status(): Promise<IncomingStatus> {
    const now = Date.now();
    if (!this.kept || now - this.kept.at > STATUS_KEPT_MS) this.kept = { at: now, status: this.read() };
    return this.kept.status;
  }

  private async read(): Promise<IncomingStatus> {
    if (this.o.platform === 'darwin') {
      const helper = macHelperApp(realPath(this.o.execPath));
      const program = helper ? /([^/]+)\.app$/.exec(helper)?.[1] : undefined;
      const state = this.o.directIncoming?.() ? 'allowed' : await macIncoming(this.o.run ?? runFile, helper, this.o.packaged);
      return { state, system: 'macos',
        ...(program ? { program } : {}) };
    }
    // Windows asks in its own window the first time and says nothing afterwards that a program may read without
    // more rights. Elsewhere no system asks per program.
    return this.o.platform === 'win32' ? { state: 'unknown', system: 'windows' } : { state: 'allowed', system: 'other' };
  }

  /** The person chose "Allow incoming connections". A second request within a few seconds gets the first one's answer. */
  allow(): Promise<IncomingAnswer> {
    const now = Date.now();
    if (!this.lastAllow || now - this.lastAllow.at > ALLOW_EVERY_MS) {
      this.lastAllow = { at: now, answer: this.ask() };
    }
    return this.lastAllow.answer;
  }

  private async ask(): Promise<IncomingAnswer> {
    const before = await this.read();
    if (before.state === 'allowed') return { ...before, asked: false, settings: false };
    if (before.state === 'blocked' && before.system === 'macos') {
      // macOS asks once per program: after a refusal only its settings change the answer.
      await this.o.openExternal(MAC_FIREWALL_SETTINGS);
      return { ...before, asked: false, settings: true };
    }
    const asked = await (this.probing ??= this.probe().finally(() => (this.probing = null)));
    return { ...(await this.read()), asked, settings: false };
  }

  /** A transport page opens the sockets of a session's start for a moment: the system asks now if it wants to. */
  private probe(): Promise<boolean> {
    const open = this.o.openPage();
    if (!open) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let page: TransportPage | null = null;
      let ready = false;
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          page?.destroy();
        } catch {
          // Gone already.
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), this.o.probeTimeoutMs ?? 12_000);
      try {
        page = open({
          ready: () => {
            ready = true;
            page?.send({ t: 'probe' });
          },
          report: (report) => {
            if (typeof report !== 'object' || report === null || !('t' in report) || report.t !== 'probed') return;
            finish('candidates' in report && typeof report.candidates === 'number' && report.candidates > 0);
          },
          gone: (reason) => {
            this.o.log?.(`incoming connections: the transport page stopped (${reason.slice(0, 60)})`);
            finish(false);
          },
        });
        // A page that said ready while it was being made.
        if (ready) page.send({ t: 'probe' });
      } catch (e) {
        this.o.log?.(`incoming connections: ${(e as Error).message}`);
        finish(false);
      }
    });
  }
}

/** The path as the system knows the file: the firewall lists programs by it. A file that isn't there keeps its name. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
