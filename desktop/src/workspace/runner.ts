import type { MessageBoxOptions } from 'electron';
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

// Runner choice, identity and installation source come from native discovery.
// Only a provider ID crosses the renderer boundary.
export async function runnerAction(
  action: 'agent.connect' | 'agent.open' | 'agent.install',
  input: Record<string, unknown>,
  core: Pick<Core, 'call'>,
  valid: () => boolean,
  confirm: (options: MessageBoxOptions) => Promise<{ response: number }>,
) {
  if (!valid()) throw new Error('DENIED');
  const { id, name, runner } = selectedApp(input);
  const apps = await core.call('agent.list', {});
  const matches = Array.isArray(apps) ? apps.filter((entry) => entry?.id === id) : [];
  const app = matches[0];
  const desktop = id !== 'codex';
  if (
    !valid() ||
    matches.length !== 1 ||
    app.name !== name ||
    app.runner !== runner ||
    app.installed !== true ||
    (desktop && app.desktop !== true)
  ) {
    throw new Error('DENIED');
  }
  async function approve(message: string, detail: string, button: string) {
    const choice = await confirm({
      message,
      detail,
      buttons: ['Cancel', button],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response !== 1) throw new Error('CANCELLED');
    if (!valid()) throw new Error('DENIED');
  }
  if (action === 'agent.open') {
    if (!desktop) throw new Error('DENIED');
    await approve(
      'Open ' + name + '?',
      'Launch the verified application without connecting a runner or sending a message.',
      'Open application',
    );
    return core.call('private.agent.launch', { id });
  }
  if (action === 'agent.install') {
    if (id !== 'copilot' || app.canInstall !== true || app.version || app.ready) throw new Error('DENIED');
    await approve(
      'Install GitHub Copilot CLI 1.0.129?',
      'Download @github/copilot-darwin-arm64 from npm (174 MB). GateRook will verify the archive, executable and GitHub signature before installing it in the private workspace. Your system PATH stays unchanged.',
      'Download and install',
    );
    return core.call('private.agent.install', { id });
  }
  if (action !== 'agent.connect' || (app.ready !== true && app.canSignIn !== true)) throw new Error('DENIED');
  const account = app.ready === true ? app.account : '';
  if (
    app.ready === true &&
    (typeof account !== 'string' || !account || account.length > 320 || /[\p{C}\s]/u.test(account))
  ) {
    throw new Error('DENIED');
  }
  await approve(
    desktop ? 'Use ' + runner + ' with ' + name + '?' : 'Connect Codex?',
    [
      desktop
        ? 'GateRook opens ' +
          name +
          ' and sends your messages to ' +
          runner +
          ' in a separate managed profile. The app may use a different account.'
        : 'GateRook sends your messages to the managed Codex app-server profile.',
      account
        ? 'Runner account: ' + account
        : 'Sign in to ' + runner + ' in your browser to connect the chosen account.',
      'The runner can discover enabled services under your GRAI policies.',
    ].join('\n\n'),
    'Use ' + runner,
  );
  if (desktop && (await core.call('private.agent.launch', { id })) !== true) throw new Error('DENIED');
  if (!valid()) throw new Error('DENIED');
  return core.call('agent.connect', { id, account });
}
