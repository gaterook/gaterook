import type { Core } from './core.ts';

const apps = {
  codex: ['Codex', 'Codex app-server'],
  'claude-desktop': ['Claude Desktop', 'Claude Code'],
  cursor: ['Cursor', 'Cursor Agent CLI'],
  antigravity: ['Antigravity', 'Antigravity CLI'],
  copilot: ['GitHub Copilot', 'GitHub Copilot CLI'],
} as const;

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
type Operation = 'agent.connect' | 'agent.open' | 'agent.install' | 'agent.cancel' | 'agent.disconnect';
type Login = { controller: AbortController; result: Promise<unknown> };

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

function account(app: Record<string, unknown>) {
  if (app.ready !== true && app.canSignIn === true) return '';
  const value = app.account;
  if (
    app.ready !== true ||
    typeof value !== 'string' ||
    !value ||
    value.length > 320 ||
    /[\p{C}\s]/u.test(value)
  )
    throw new Error('DENIED');
  return value;
}

// Each window has its own native discovery results and independent sign-ins.
// The renderer supplies only a provider ID, never a path, URL or account.
export class RunnerActions {
  private readonly displayed = new Map<string, string>();
  private readonly active = new Map<string, Login>();

  presented(list: unknown) {
    this.displayed.clear();
    if (!Array.isArray(list)) return;
    for (const id of Object.keys(apps)) {
      const matches = list.filter((app) => app?.id === id);
      if (matches.length !== 1) continue;
      try {
        this.displayed.set(id, account(identity(matches[0], id)));
      } catch {
        // Missing and unverified apps have no connectable account.
      }
    }
  }

  cancelAll() {
    for (const login of this.active.values()) login.controller.abort();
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
    if (action === 'agent.connect') {
      const controller = new AbortController();
      const result = this.connect(id, core, valid, controller.signal);
      this.active.set(id, { controller, result });
      try {
        return await result;
      } finally {
        this.active.delete(id);
      }
    }
    if (id === 'codex') throw new Error('DENIED');
    const app = identity(await core.call('private.agent.inspect', { id }), id);
    if (!valid()) throw new Error('DENIED');
    if (action === 'agent.open') return core.call('private.agent.launch', { id });
    if (action !== 'agent.install' || id !== 'copilot' || app.canInstall !== true || app.version || app.ready)
      throw new Error('DENIED');
    return core.call('private.agent.install', { id });
  }

  private async connect(id: string, core: CoreClient, valid: () => boolean, signal: AbortSignal) {
    const expected = this.displayed.get(id);
    if (expected === undefined) throw new Error('STALE');
    try {
      const app = identity(await core.call('private.agent.inspect', { id }, signal), id);
      if (signal.aborted) throw new Error('CANCELLED');
      if (!valid()) throw new Error('DENIED');
      if (account(app) !== expected || this.displayed.get(id) !== expected) throw new Error('STALE');
      return await core.call('agent.connect', { id, account: expected }, signal);
    } catch (e) {
      if (signal.aborted && !(e instanceof Error && e.message === 'OUTCOME_UNKNOWN'))
        throw new Error('CANCELLED');
      throw e;
    }
  }
}
