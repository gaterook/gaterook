// A run's worktree in another app, the page that compares a run's changes, and a tracker connection's links
// (Development › Tasks: "Open in", "Compare" and an issue's link). The renderer names the run by its id and the app by
// an id of the fixed list below; main asks its core for the worktree's folder, the page's address or the connection's
// site, checks it and opens it, so no page chooses a path, a program or another site. Programs start from argument
// arrays, never through a shell, and no error or log names the folder. Nothing here needs Electron.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, posix, resolve, win32 } from 'node:path';
import type { OpenInApp } from '../shared/contract.ts';
import { callCoreOk } from './core-client.ts';
import { plainPath } from './development-pickers.ts';
import type { CoreEndpoint } from './proxy.ts';
import { coreProblem } from './team-sign-in.ts';

/** A run id as the core makes them (`Ids.next("dr_")`), or null. */
export function developmentRunId(id: unknown): string | null {
  return typeof id === 'string' && /^dr_[a-z0-9]{12}$/.test(id) ? id : null;
}

/** The apps a worktree opens in, in the order they are offered. */
const OPEN_IN = ['cursor', 'vscode', 'windsurf', 'zed', 'terminal', 'files'] as const;
type OpenInId = (typeof OPEN_IN)[number];

/** The AI editors: their app on macOS, their folder and program on Windows, their commands on Linux. */
const EDITORS: Readonly<Record<string, { name: string; mac: string; win: readonly [string, string]; linux: readonly string[] }>> = {
  cursor: { name: 'Cursor', mac: 'Cursor.app', win: ['cursor', 'Cursor.exe'], linux: ['cursor'] },
  vscode: { name: 'VS Code', mac: 'Visual Studio Code.app', win: ['Microsoft VS Code', 'Code.exe'], linux: ['code'] },
  windsurf: { name: 'Windsurf', mac: 'Windsurf.app', win: ['Windsurf', 'Windsurf.exe'], linux: ['windsurf'] },
  zed: { name: 'Zed', mac: 'Zed.app', win: ['Zed', 'Zed.exe'], linux: ['zed', 'zeditor'] },
};

/** Linux terminals, the distribution's choice first; each starts its shell in the folder it is started in. */
const LINUX_TERMINALS = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm'];

export interface OpenInHost {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  /** Whether an app or program is there; by default `access`, which reads an app execution alias without running it. */
  readonly exists?: (file: string) => Promise<boolean>;
}

function host(h: OpenInHost): Required<OpenInHost> {
  return { platform: h.platform ?? process.platform, env: h.env ?? process.env, home: h.home ?? homedir(),
    exists: h.exists ?? ((file) => access(file, constants.X_OK).then(() => true, () => false)) };
}

function appName(id: OpenInId, platform: NodeJS.Platform): string {
  if (id === 'terminal') return 'Terminal';
  if (id === 'files') return platform === 'darwin' ? 'Finder' : platform === 'win32' ? 'File Explorer' : 'Files';
  return EDITORS[id]!.name;
}

/**
 * The program that opens a folder in app `id` on this computer, or null when it isn't here: an editor's app in
 * /Applications or ~/Applications on macOS, its per-user or all-users install on Windows, its command in an absolute
 * folder of PATH on Linux; Terminal on macOS, Windows Terminal, a Linux terminal.
 */
async function program(id: Exclude<OpenInId, 'files'>, h: Required<OpenInHost>): Promise<string | null> {
  const first = async (files: readonly string[]): Promise<string | null> => {
    for (const file of files) if (await h.exists(file)) return file;
    return null;
  };
  const onPath = (names: readonly string[]): string[] => {
    const dirs = (h.env['PATH'] ?? '').split(':').filter((d) => posix.isAbsolute(d));
    return names.flatMap((name) => dirs.map((d) => posix.join(d, name)));
  };
  const local = h.env['LOCALAPPDATA'] ?? '';
  if (id === 'terminal') {
    if (h.platform === 'darwin') return 'Terminal';
    if (h.platform === 'win32') return win32.isAbsolute(local) ? first([win32.join(local, 'Microsoft', 'WindowsApps', 'wt.exe')]) : null;
    return first(onPath(LINUX_TERMINALS));
  }
  const editor = EDITORS[id]!;
  if (h.platform === 'darwin') return first(['/Applications', posix.join(h.home, 'Applications')].map((d) => posix.join(d, editor.mac)));
  if (h.platform === 'win32') {
    const roots = [win32.join(local, 'Programs'), h.env['ProgramFiles'] ?? ''].filter((r) => win32.isAbsolute(r));
    return first(roots.map((r) => win32.join(r, ...editor.win)));
  }
  return first(onPath(editor.linux));
}

/** How `app` opens `dir`: `open -a` on macOS; elsewhere an editor takes the folder and a terminal starts in it. */
function command(id: OpenInId, app: string, dir: string, platform: NodeJS.Platform): { file: string; args: string[]; cwd?: string } {
  if (platform === 'darwin') return { file: '/usr/bin/open', args: ['-a', app, dir] };
  if (id !== 'terminal') return { file: app, args: [dir] };
  // The folder stays off a terminal's command line: Windows Terminal's `-d .` and Linux shells start in the current one.
  return { file: app, args: platform === 'win32' ? ['-d', '.'] : [], cwd: dir };
}

/** Starts `file` without a shell, detached so that it outlives GateRook, with its window shown; true once it runs. */
export function start(file: string, args: readonly string[], cwd?: string): Promise<boolean> {
  return new Promise((done) => {
    try {
      const child = spawn(file, [...args], { cwd, detached: true, stdio: 'ignore', shell: false, windowsHide: false });
      child.once('error', () => done(false));
      child.once('spawn', () => {
        child.unref();
        done(true);
      });
    } catch {
      done(false);
    }
  });
}

/** The apps a run's worktree opens in here: the editors found, a terminal when there is one, the file manager. */
export async function openInApps(h: OpenInHost = {}): Promise<OpenInApp[]> {
  const here = host(h);
  const apps: OpenInApp[] = [];
  for (const id of OPEN_IN) {
    if (id === 'files' || (await program(id, here))) apps.push({ id, name: appName(id, here.platform) });
  }
  return apps;
}

/** GET `path` of the core: its body, or its problem as the error. */
async function ask<T>(core: CoreEndpoint | null, path: string): Promise<T | null> {
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  try {
    return await callCoreOk<T | null>(core, 'GET', path);
  } catch (e) {
    throw new Error(coreProblem(e, 'GateRook’s core didn’t answer. Try again.'));
  }
}

/**
 * Run `run`'s worktree as the core names it, if it is one: a folder in a `.worktrees` folder, with no link anywhere on
 * the way (a repository can track `.worktrees` as a link to any folder). The core names worktrees by their real path.
 */
async function worktreeOf(core: CoreEndpoint | null, run: string): Promise<string> {
  const dir = (await ask<{ path?: unknown }>(core, `/internal/development-runs/${run}/worktree`))?.path;
  // Normalized, so that no `..` leaves the `.worktrees` folder.
  if (typeof dir !== 'string' || !plainPath(dir) || resolve(dir) !== dir || basename(dirname(dir)) !== '.worktrees') {
    throw new Error('GateRook opens only a run’s own worktree.');
  }
  const stat = await lstat(dir).catch(() => null);
  if (!stat) throw new Error('This run’s worktree isn’t there any more.');
  const real = await realpath(dir).catch(() => null);
  // Case aside on the systems whose file names ignore it: a link changes more than case.
  const same = process.platform === 'linux' ? real === dir : real?.toLowerCase() === dir.toLowerCase();
  if (!stat.isDirectory() || !same) throw new Error('GateRook opens only a run’s own worktree.');
  return dir;
}

export interface OpenWorktreeDeps extends OpenInHost {
  /** Opens a folder in the file manager: Electron's `shell.openPath`, '' when it did. */
  readonly openPath: (dir: string) => Promise<string>;
  readonly start?: (file: string, args: readonly string[], cwd?: string) => Promise<boolean>;
}

/** Opens run `runId`'s worktree in app `appId`, an id of {@link openInApps}. */
export async function openWorktree(core: CoreEndpoint | null, runId: unknown, appId: unknown, deps: OpenWorktreeDeps): Promise<void> {
  const run = developmentRunId(runId);
  if (!run) throw new Error('Unknown run');
  const id = OPEN_IN.find((a) => a === appId);
  if (!id) throw new Error('Unknown app');
  const h = host(deps);
  const name = appName(id, h.platform);
  if (id === 'files') {
    if (await deps.openPath(await worktreeOf(core, run))) throw new Error(`${name} couldn’t open the worktree.`);
    return;
  }
  const app = await program(id, h);
  if (!app) throw new Error(`${name} isn’t installed on this computer.`);
  const c = command(id, app, await worktreeOf(core, run), h.platform);
  if (!(await (deps.start ?? start)(c.file, c.args, c.cwd))) throw new Error(`${name} didn’t start. Try again.`);
}

/**
 * An https page, normalized, or null: without credentials or a fragment, at most 8 KB. A run's compare page needs
 * nothing more: the core builds it only for a host known to be GitHub's (github.com or a connected GitHub Enterprise
 * Server), from the repository's origin and the run's checked branches, and the renderer never chooses it. A tracker
 * link must also be at its connection's site.
 */
export function httpsPage(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') return null;
  return url.toString();
}

/**
 * A web page a run's conversation links to, normalized, or null: http or https, without credentials, at most 8 KB.
 * `http` stays: agents link to the servers they start on this computer (`http://localhost:4200`).
 */
export function chatLinkPage(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return null;
  return url.toString();
}

export interface ChatLinkDeps {
  /** Main's own dialog naming the page; true when the person chose to open it. */
  readonly confirm: (page: string) => Promise<boolean>;
  readonly open: (page: string) => Promise<void>;
}

/**
 * Opens a link of a run's conversation in the browser once the person confirms the address in main's dialog, since
 * the agent wrote it and its text can name another page; false when they don't.
 */
export async function openChatLink(raw: unknown, deps: ChatLinkDeps): Promise<boolean> {
  const page = chatLinkPage(raw);
  if (!page) throw new Error('GateRook opens only http and https links from a conversation.');
  if (!(await deps.confirm(page))) return false;
  await deps.open(page);
  return true;
}

/** The page comparing run `runId`'s changes, as the core names it and as {@link httpsPage} allows it. */
export async function developmentCompareUrl(core: CoreEndpoint | null, runId: unknown,
    folderId?: unknown, kind: unknown = 'compare'): Promise<string> {
  const run = developmentRunId(runId);
  if (!run) throw new Error('Unknown run');
  if (folderId !== undefined && (typeof folderId !== 'string' || !/^[a-f0-9]{64}$/.test(folderId))) {
    throw new Error('Unknown project folder');
  }
  if (kind !== 'compare' && kind !== 'pull-request') throw new Error('Unknown run page');
  const query = folderId === undefined ? '' : `?folderId=${folderId}`;
  const page = httpsPage((await ask<{ url?: unknown }>(core, `/internal/development-runs/${run}/${kind}-url${query}`))?.url);
  if (!page) throw new Error('GateRook opens only an https page to compare a run’s changes.');
  return page;
}

/** A tracker connection id as the core makes them (`tk_`), or null. */
export function trackerConnectionId(id: unknown): string | null {
  return typeof id === 'string' && /^tk_[a-z0-9]{12}$/.test(id) ? id : null;
}

/**
 * Link `url` of tracker connection `connectionId`, normalized: an issue on Jira Cloud or Data Center, GitHub or GitHub
 * Enterprise Server. Main opens it only at the origin the core keeps for that connection, exactly, and no error
 * repeats it.
 */
export async function developmentTrackerLink(core: CoreEndpoint | null, connectionId: unknown, url: unknown): Promise<string> {
  const connection = trackerConnectionId(connectionId);
  if (!connection) throw new Error('Unknown connection');
  const refused = 'GateRook opens only links of this connection’s site.';
  const page = httpsPage(url);
  if (!page) throw new Error(refused);
  const site = await ask<{ origin?: unknown }>(core, `/internal/development-connections/${connection}/web-origin`);
  if (new URL(page).origin !== site?.origin) throw new Error(refused);
  return page;
}
