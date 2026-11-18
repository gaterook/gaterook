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
 * `allowed`: nothing stops incoming connections. `not-asked`: the system will ask when GateRook first accepts one.
 * `blocked`: the system recorded a refusal, or blocks everything. `unknown`: this system doesn't say.
 */
export type IncomingState = 'allowed' | 'not-asked' | 'blocked' | 'unknown';

export interface IncomingStatus {
  readonly state: IncomingState;
  /** Whose question it is: the words the page uses depend on it. */
  readonly system: 'macos' | 'windows' | 'other';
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
    const verdict = /\((Allow|Block) incoming connections\)/.exec(lines[i + 1] ?? '');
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
    // Not listed: macOS lets downloaded signed software through by itself when that option is on.
    if (signed && /downloaded signed software ENABLED/i.test(await run(SOCKETFILTERFW, ['--getallowsigned']))) return 'allowed';
    return 'not-asked';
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
  readonly run?: Run;
  /** Makes a transport page; null before the app is ready. */
  readonly openPage: () => OpenTransportPage | null;
  readonly openExternal: (url: string) => Promise<void>;
  readonly log?: (line: string) => void;
  /** How long a probe may take before it is given up. */
  readonly probeTimeoutMs?: number;
}

export class IncomingConnections {
  private readonly o: IncomingOptions;
  private probing: Promise<boolean> | null = null;

  constructor(options: IncomingOptions) {
    this.o = options;
  }

  async status(): Promise<IncomingStatus> {
    if (this.o.platform === 'darwin') {
      return { state: await macIncoming(this.o.run ?? runFile, macHelperApp(realPath(this.o.execPath)), this.o.packaged),
        system: 'macos' };
    }
    // Windows asks in its own window the first time and says nothing afterwards that a program may read without
    // more rights. Elsewhere no system asks per program.
    return this.o.platform === 'win32' ? { state: 'unknown', system: 'windows' } : { state: 'allowed', system: 'other' };
  }

  /** The person chose "Allow incoming connections". */
  async allow(): Promise<IncomingAnswer> {
    const before = await this.status();
    if (before.state === 'blocked' && before.system === 'macos') {
      // macOS asks once per program: after a refusal only its settings change the answer.
      await this.o.openExternal(MAC_FIREWALL_SETTINGS);
      return { ...before, asked: false, settings: true };
    }
    const asked = await (this.probing ??= this.probe().finally(() => (this.probing = null)));
    return { ...(await this.status()), asked, settings: false };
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
            if (typeof report === 'object' && report !== null && (report as { t?: unknown }).t === 'probed') finish(true);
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
