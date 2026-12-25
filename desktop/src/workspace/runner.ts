import type { Core } from './core.ts';

const apps = {
  codex: ['Codex', 'Codex app-server'],
  'claude-desktop': ['Claude Desktop', 'Claude Code'],
  cursor: ['Cursor', 'Cursor Agent CLI'],
  antigravity: ['Antigravity', 'Antigravity CLI'],
  copilot: ['GitHub Copilot', 'GitHub Copilot CLI'],
} as const;

/** What the person calls an AI app. */
export const nameOf = (id: string): string => (Object.hasOwn(apps, id) ? apps[id as keyof typeof apps][0] : 'Agent');

export function selectedApp(input: Record<string, unknown>) {
  const id = input['id'];
  if (
    Object.keys(input).length !== 1 ||
    !Object.hasOwn(input, 'id') ||
    typeof id !== 'string' ||
    !Object.hasOwn(apps, id)
  ) {
    throw new Error('INVALID_INPUT');
  }
  const [name, runner] = apps[id as keyof typeof apps];
  return { id, name, runner };
}

type CoreClient = Pick<Core, 'call'>;
type Operation =
  'agent.connect' | 'agent.switch' | 'agent.open' | 'agent.install' | 'agent.cancel' | 'agent.disconnect';
type Login = { controller: AbortController; result: Promise<unknown> };
type Profile = { row: Record<string, unknown>; kind: 'local' | 'managed' | 'extra'; account: string };
// The account of a CLI that could not be confirmed has no primary choice, only another one.
type Choices = { primary?: Profile; alternate?: Profile };

function identity(value: unknown, id: string) {
  const { name, runner } = selectedApp({ id });
  if (!value || typeof value !== 'object') throw new Error('DENIED');
  const app = value as Record<string, unknown>;
  if (
    app.id !== id ||
    app.name !== name ||
    app.runner !== runner ||
    app.installed !== true ||
    (id !== 'codex' && app.desktop !== true)
  )
    throw new Error('DENIED');
  return app;
}

function kindOf(row: Record<string, unknown>): Profile['kind'] {
  if (
    row.alternate !== undefined ||
    row.runnerIssue ||
    (row.local !== undefined && typeof row.local !== 'boolean') ||
    (row.extra !== undefined && typeof row.extra !== 'boolean') ||
    (row.local && row.extra)
  )
    throw new Error('DENIED');
  return row.local ? 'local' : row.extra ? 'extra' : 'managed';
}

function profile(row: Record<string, unknown>): Profile {
  const kind = kindOf(row);
  const value = row.account;
  if (
    kind !== 'local' &&
    row.ready === false &&
    row.canSignIn === true &&
    (value === undefined || value === '')
  )
    return { row, kind, account: '' };
  if (
    row.ready !== true ||
    row.canSignIn ||
    typeof value !== 'string' ||
    !value ||
    value.length > 320 ||
    /[\p{C}\s]/u.test(value)
  )
    throw new Error('DENIED');
  return { row, kind, account: value };
}

// Each window has its own native discovery results and independent sign-ins.
// The renderer supplies only a provider ID, never a path, URL or account.
export class RunnerActions {
  private readonly displayed = new Map<string, Choices>();
  private readonly active = new Map<string, Login>();
  private readonly scans = new Map<string, symbol>();
  private readonly started = new Set<string>();
  private generation = 0;

  async list(input: Record<string, unknown>, core: CoreClient, valid: () => boolean) {
    if (!valid()) throw new Error('DENIED');
    const id = Object.keys(input).length ? selectedApp(input).id : undefined;
    const ids = id ? [id] : Object.keys(apps);
    const scan = Symbol();
    for (const key of ids) this.scans.set(key, scan);
    // Only the first individual lookup can request startup binding. A rescan
    // or reload of this window must not undo an explicit disconnect.
    const startup = id !== undefined && !this.started.has(id);
    if (startup) this.started.add(id);
    const rows = await core.call(startup ? 'private.agent.startup' : 'agent.list', id ? { id } : {});
    if (!valid()) throw new Error('DENIED');
    // A connection or newer scan may have replaced this account while the CLI was starting.
    if (ids.some((key) => this.scans.get(key) !== scan)) throw new Error('STALE');
    if (!Array.isArray(rows) || (id && (rows.length !== 1 || rows[0]?.id !== id))) {
      this.presented([], id);
      throw new Error('DENIED');
    }
    this.presented(rows, id);
    return rows;
  }

  presented(list: unknown, selected?: string) {
    for (const id of selected ? [selected] : Object.keys(apps)) {
      this.displayed.delete(id);
      if (!Array.isArray(list)) continue;
      const matches = list.filter((app) => app?.id === id);
      if (matches.length !== 1) continue;
      try {
        const { alternate, ...row } = identity(matches[0], id);
        const other = alternate === undefined ? undefined : profile(identity(alternate, id));
        if (kindOf(row) === other?.kind) continue;
        const unconfirmed = row.local === true && row.ready === false && row.canSignIn === false;
        this.displayed.set(id, { primary: unconfirmed ? undefined : profile(row), alternate: other });
      } catch {
        // Missing and unverified apps have no connectable account.
      }
    }
  }

  cancelAll() {
    this.generation++;
    for (const login of this.active.values()) login.controller.abort();
    this.scans.clear();
    this.displayed.clear();
  }

  async run(action: Operation, input: Record<string, unknown>, core: CoreClient, valid: () => boolean) {
    if (!valid()) throw new Error('DENIED');
    const { id } = selectedApp(input);
    const pending = this.active.get(id);
    if (action === 'agent.cancel') {
      if (!pending) return false;
      pending.controller.abort();
      try {
        await pending.result;
        return false;
      } catch (e) {
        if (e instanceof Error && e.message === 'CANCELLED') return true;
        throw e;
      }
    }
    if (pending) throw new Error('BUSY');
    if (action === 'agent.disconnect') return core.call(action, { id });
    if (action === 'agent.connect' || action === 'agent.switch') {
      const controller = new AbortController();
      const result = this.connect(id, action === 'agent.switch', core, valid, controller.signal);
      this.active.set(id, { controller, result });
      try {
        return await result;
      } finally {
        this.active.delete(id);
      }
    }
    if (action === 'agent.install') return this.install(id, core, valid);
    if (action !== 'agent.open' || id === 'codex') throw new Error('DENIED');
    identity(await core.call('private.agent.inspect', { id }), id);
    if (!valid()) throw new Error('DENIED');
    return core.call('private.agent.launch', { id });
  }

  /**
   * Gives GateRook its own copy of a CLI. The button names the version and the size, so its press is the answer. The
   * core knows the address and the hash, and the download goes on there, so one request never has to wait for all of it.
   */
  private async install(id: string, core: CoreClient, valid: () => boolean) {
    const app = (await core.call('private.agent.inspect', { id })) as Record<string, unknown> | null;
    if (app?.id !== id || !app.install) throw new Error('DENIED');
    for (;;) {
      if (!valid()) throw new Error('DENIED');
      const { done } = (await core.call('private.agent.install', { id })) as { done: boolean };
      if (done) return true;
    }
  }

  private async connect(
    id: string,
    switching: boolean,
    core: CoreClient,
    valid: () => boolean,
    signal: AbortSignal,
  ) {
    const generation = this.generation;
    const shown = this.displayed.get(id);
    const expected = switching ? shown?.alternate : shown?.primary;
    if (!expected) throw new Error('STALE');
    let result: unknown;
    try {
      // The core rechecks the selected profile before binding it. Only managed
      // profiles may start a browser sign-in with an empty account.
      const flags = expected.kind === 'managed' ? {} : { [expected.kind]: true };
      const input = { id, account: expected.account, ...flags };
      result = await core.call('agent.connect', input, signal);
    } catch (e) {
      if (signal.aborted && !(e instanceof Error && e.message === 'OUTCOME_UNKNOWN'))
        throw new Error('CANCELLED');
      throw e;
    }
    // A late cancel can race a committed binding. Honor the verified result in the originating window.
    if (!valid() || generation !== this.generation) throw new Error('DENIED');
    const primary = profile(identity(result, id));
    if (!primary.account || primary.row.reconnect) throw new Error('DENIED');
    if (primary.kind !== expected.kind || (expected.account && primary.account !== expected.account))
      throw new Error('STALE');
    const latest = this.displayed.get(id);
    const other = latest?.primary?.kind === primary.kind ? latest.alternate : latest?.primary;
    let alternate: Profile | undefined;
    if (other && other.account !== primary.account) {
      const { reconnect, connected, ...row } = other.row;
      if (reconnect) delete row.reason;
      alternate = { ...other, row };
    }
    this.scans.delete(id);
    this.displayed.set(id, { primary, alternate });
    return alternate ? { ...primary.row, alternate: alternate.row } : primary.row;
  }
}
