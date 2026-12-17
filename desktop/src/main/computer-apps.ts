import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ActivationGate } from './activation-gate.ts';
import { writeFileAtomic } from './atomic-file.ts';
import { developmentRunId } from './development-runs.ts';
import type { SafeStorageLike } from './file-key.ts';
import { ToolError } from './run-browser-cdp.ts';

type App = { name: string; bundleId: string };
export type RunningApp = App & { instance: string; identity: string | null };
type Saved = App & { identity: string; token: string };
type Storage = { home: string; safe: SafeStorageLike };
type Access = { instance: string; signal: AbortSignal };
type Grant = { app: RunningApp; token: string; controller: AbortController };
type Pending = {
  token: string; action: string; choices: Map<string, RunningApp>; gate: ActivationGate;
  accept: (app: RunningApp) => void; deny: () => void;
};
type Session = {
  scope: string; controller: AbortController; active: Map<string, Grant>;
  pending?: Pending; last?: string;
};

const MAX_SAVED = 128;
const validHash = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const validApp = (app: App) => app && typeof app.name === 'string' && app.name.trim() === app.name
  && app.name.length > 0 && app.name.length <= 100 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(app.name)
  && typeof app.bundleId === 'string' && /^[a-zA-Z0-9._-]{1,255}$/.test(app.bundleId);

export function readApps(data: string): RunningApp[] {
  try {
    const apps = JSON.parse(data);
    if (Array.isArray(apps) && apps.length <= 256 && apps.every(a => validApp(a)
        && Object.keys(a).length === 4 && validHash(a.instance) && (a.identity === null || validHash(a.identity)))
        && new Set(apps.map(a => a.instance)).size === apps.length
        && new Set(apps.map(a => a.bundleId.toLowerCase())).size === apps.length) return apps;
  } catch { /* Keep the native reply out of logs and the tool result. */ }
  throw new ToolError('unavailable', 'Could not verify the available applications.');
}

/** No app inventory, signature or process handle is ever returned to the agent. */
export function runningApps(helper: string, signal: AbortSignal): Promise<RunningApp[]> {
  return new Promise((resolve, reject) => {
    execFile(helper, ['--apps', String(process.pid)], { signal, timeout: 8000, maxBuffer: 192 * 1024 },
      (error, data) => {
        if (signal.aborted) return reject(cancelled());
        if (error) return reject(new ToolError('unavailable', 'Could not check the running applications.'));
        try { resolve(readApps(data)); } catch (e) { reject(e); }
      });
  });
}

const cancelled = () => new ToolError('cancelled', 'The task request ended.');
const stale = () => new Error('This app access request has changed. Check the task again.');
const summary = ({ name, bundleId }: App, token: string) => ({ name, bundleId, token });

/** Main owns the mapping from short-lived chat choices to verified native targets. */
export class ComputerApps {
  private readonly sessions = new Map<string, Session>();
  // A lock, reconnect or policy change can drop grants but cannot undo Stop for this task.
  private readonly stopped = new Map<string, Set<string>>();
  private readonly revoked = new Set<string>();
  private readonly changed: (runId: string) => void;
  private readonly now: () => number;
  private readonly storage?: Storage;
  private remembered: Saved[] = [];
  private writable = false;
  private loading?: Promise<void>;

  constructor(changed: (runId: string) => void, storage?: Storage, now = () => performance.now()) {
    this.changed = changed;
    this.storage = storage;
    this.now = now;
  }

  // Avoid initializing the Keychain at startup for people who never use this feature.
  get ready(): Promise<void> {
    return this.loading ??= this.storage ? this.load(this.storage) : Promise.resolve();
  }

  private async load({ home, safe }: Storage): Promise<void> {
    try {
      if (!await safe.isAsyncEncryptionAvailable()) return;
      const file = join(home, 'computer-use-apps.bin');
      if (existsSync(file)) {
        const info = lstatSync(file);
        if (!info.isFile() || info.size > 256 * 1024) return;
        const { result } = await safe.decryptStringAsync(readFileSync(file));
        const data = JSON.parse(result);
        if (data.home !== home || data.version !== 1 || !Array.isArray(data.apps) || data.apps.length > MAX_SAVED
            || !data.apps.every((a: Saved) => validApp(a) && validHash(a.identity))
            || new Set(data.apps.map((a: Saved) => a.identity)).size !== data.apps.length) return;
        this.remembered = data.apps.map(({ name, bundleId, identity }: Saved) =>
          ({ name, bundleId, identity, token: randomUUID() }));
      }
      this.writable = true;
    } catch { /* Fail closed. Task-only access is still available without the Keychain. */ }
  }

  private async persist(next: Saved[], current: () => boolean): Promise<void> {
    if (!this.writable || !this.storage || next.length > MAX_SAVED) throw stale();
    const { home, safe } = this.storage;
    const before = this.remembered;
    const apps = next.map(({ name, bundleId, identity }) => ({ name, bundleId, identity }));
    try {
      const data = await safe.encryptStringAsync(JSON.stringify({ home, version: 1, apps }));
      // The task may have stopped, or a different choice may have been saved while the Keychain was busy.
      if (!current() || this.remembered !== before) throw stale();
      writeFileAtomic(join(home, 'computer-use-apps.bin'), data);
      this.remembered = next;
    } catch {
      throw new Error('Could not save Computer Use permissions. Check your settings and try again.');
    }
    this.changed('*');
  }

  saved() {
    return this.remembered.map(app => summary(app, app.token));
  }

  state(runId: string) {
    const session = this.sessions.get(runId);
    const p = session?.pending;
    return {
      pending: p ? { token: p.token, action: p.action, choices: [...p.choices].map(([id, app]) => ({
        id, name: app.name, bundleId: app.bundleId,
        canRemember: this.writable && !!app.identity && this.remembered.length < MAX_SAVED,
      })) } : null,
      active: session ? [...session.active.values()].map(g => summary(g.app, g.token)) : [],
    };
  }

  begin(runId: string, scope: string): AbortSignal {
    const existing = this.sessions.get(runId);
    if (existing?.scope === scope) return existing.controller.signal;
    this.release(runId);
    const controller = new AbortController();
    this.sessions.set(runId, { scope, controller, active: new Map() });
    return controller.signal;
  }

  release(runId: string, scope?: string): void {
    const session = this.sessions.get(runId);
    if (!session || (scope !== undefined && scope !== session.scope)) return;
    this.sessions.delete(runId);
    session.controller.abort();
    if (session.active.size) this.changed(runId);
  }

  clear(): void {
    for (const id of this.sessions.keys()) this.release(id);
  }

  private stop(id: string, session: Session, grant: Grant): void {
    session.active.delete(grant.app.instance);
    if (grant.app.identity) {
      const stopped = this.stopped.get(id) ?? new Set<string>();
      stopped.add(grant.app.identity);
      this.stopped.set(id, stopped);
    }
    grant.controller.abort();
    this.changed(id);
  }

  private async remove(token: unknown): Promise<void> {
    const entry = this.remembered.find(a => a.token === token);
    if (!entry) throw stale();
    // Stop in-flight work before awaiting the Keychain, even when the write subsequently fails.
    this.revoked.add(entry.identity);
    for (const [id, session] of this.sessions) {
      for (const grant of session.active.values()) {
        if (grant.app.identity === entry.identity) this.stop(id, session, grant);
      }
      const pending = session.pending;
      if (pending && [...pending.choices.values()].some(app => app.identity === entry.identity)) pending.deny();
    }
    await this.persist(this.remembered.filter(a => a !== entry), () => true);
    this.revoked.delete(entry.identity);
  }

  respond(action: unknown, id: unknown, token: unknown, choice?: unknown): void | Promise<void> {
    if (action === 'remove' && id === undefined && choice === undefined) return this.remove(token);
    const runId = developmentRunId(id);
    const session = runId && this.sessions.get(runId);
    if (!runId || !session) throw stale();
    if (action === 'stop' && choice === undefined) {
      const grant = [...session.active.values()].find(g => g.token === token);
      if (!grant) throw stale();
      return this.stop(runId, session, grant);
    }
    const p = session.pending;
    if (!p || p.token !== token) throw stale();
    if (action === 'deny' && choice === undefined) return p.deny();
    const app = typeof choice === 'string' && p.choices.get(choice);
    if (!app || !p.gate.ready()) throw stale();
    if (action === 'allow') return p.accept(app);
    if (action !== 'always' || !app.identity || !this.writable) throw stale();
    const next = this.remembered.filter(a => a.identity !== app.identity);
    next.push({ ...summary(app, randomUUID()), identity: app.identity });
    const identity = app.identity;
    return this.persist(next, () => session.pending === p).then(() => {
      this.stopped.get(runId)?.delete(identity);
      this.revoked.delete(identity);
      p.accept(app);
    });
  }

  async authorize(runId: string, apps: RunningApp[], target: string | undefined,
                  action: string, signal: AbortSignal, useSaved = true): Promise<Access> {
    const session = this.sessions.get(runId);
    if (!session || signal.aborted) throw cancelled();
    if (session.pending) throw new ToolError('busy', 'Finish the current app request first.');
    for (const [key, grant] of session.active) {
      if (!apps.some(a => a.instance === key && a.identity === grant.app.identity && a.bundleId === grant.app.bundleId)) {
        grant.controller.abort();
        session.active.delete(key);
        this.changed(runId);
      }
    }
    const matches = target ? apps.filter(a => a.bundleId.toLowerCase() === target.toLowerCase()
      || a.name.toLowerCase() === target.toLowerCase()) : apps.filter(a => a.instance === session.last);
    if (!apps.length || (target && matches.length !== 1)) {
      throw new ToolError('unavailable', 'No unique eligible application matches. Ask the person to check the app.');
    }
    const selected = matches[0];
    const activate = (app: RunningApp): Access => {
      let grant = session.active.get(app.instance);
      if (!grant) {
        grant = { app, token: randomUUID(), controller: new AbortController() };
        session.active.set(app.instance, grant);
        this.changed(runId);
      }
      session.last = app.instance;
      return { instance: app.instance, signal: AbortSignal.any([signal, grant.controller.signal]) };
    };
    if (selected && (session.active.has(selected.instance) || (useSaved && selected.identity
        && !this.revoked.has(selected.identity) && !this.stopped.get(runId)?.has(selected.identity)
        && this.remembered.some(a => a.identity === selected.identity && a.bundleId === selected.bundleId)))) {
      return activate(selected);
    }
    const choices = new Map<string, RunningApp>();
    for (const app of selected ? [selected] : apps) choices.set(randomUUID(), app);
    return new Promise<Access>((resolve, reject) => {
      const finish = () => {
        if (session.pending !== p) throw stale();
        session.pending = undefined;
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        this.changed(runId);
        reject(cancelled());
      };
      const p: Pending = {
        token: randomUUID(), action, choices, gate: new ActivationGate(this.now),
        accept: app => {
          finish();
          resolve(activate(app));
        },
        deny: () => {
          finish();
          this.changed(runId);
          reject(new ToolError('denied', 'The person declined app access. Do not retry without their request.'));
        },
      };
      session.pending = p;
      signal.addEventListener('abort', abort, { once: true });
      this.changed(runId);
    });
  }
}
