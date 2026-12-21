import type { MessageBoxOptions } from 'electron';
import type { Core } from './core.ts';

let pending = false;
type Inventory = {
  services: number;
  trackers: number;
  accounts: number;
  runs: number;
  code: string;
  schema: number;
};

// Only main may turn a selection into a reviewed transfer. The core owns
// source discovery, verified artifacts, plan checks and both vault channels.
export async function requestTransfer(
  confirm: (options: MessageBoxOptions) => Promise<{ response: number }>,
  input: object,
  valid: () => boolean,
  core: Pick<Core, 'call'>,
) {
  const scope = (input as { scope?: unknown }).scope;
  if (
    Object.keys(input).length !== 1 ||
    !Object.hasOwn(input, 'scope') ||
    typeof scope !== 'string' ||
    !['all', 'services', 'trackers', 'history'].includes(scope)
  )
    throw new Error('INVALID_INPUT');
  if (!valid() || pending) throw new Error('DENIED');
  pending = true;
  try {
    const { services, trackers, accounts, runs, code, schema } = (await core.call(
      'migration.inspect',
      {},
    )) as Inventory;
    if (code === 'SOURCE_BUSY') throw new Error('SOURCE_BUSY');
    if (
      !valid() ||
      code !== 'EXPORTER_REQUIRED' ||
      schema !== 132 ||
      ![services, trackers, accounts, runs].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      throw new Error('UNAVAILABLE');
    const sections: string[] = [];
    if (scope === 'services' || scope === 'all')
      sections.push(
        `GRAI will store up to ${services} services and their stored credentials with access disabled. Close active GRAI sessions first. Review imported services in GRAI under Connections.`,
      );
    if (scope === 'trackers' || scope === 'all')
      sections.push(
        `GateRook will store up to ${trackers} ticket systems and their stored tokens for account verification.`,
      );
    if (scope === 'history' || scope === 'all')
      sections.push(
        `GateRook will archive up to ${runs} runs, ${accounts} profile preferences, project settings and workflows.`,
      );
    const choice = await confirm({
      message: 'Transfer verified data from GateRook 2?',
      detail: [
        ...sections,
        'This requires a one-time system unlock. The old database will stay in place. No AI app receives a grant.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Transfer'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response !== 1) throw new Error('CANCELLED');
    if (!valid()) throw new Error('DENIED');
    return await core.call('private.migration.transfer', { scope, services, trackers, accounts, runs });
  } finally {
    pending = false;
  }
}

// The imported token never leaves the core. Only a local record identifier
// and the user's selected projects or repositories may enter from the page.
export async function verifyImportedTracker(
  confirm: (options: MessageBoxOptions) => Promise<{ response: number }>,
  input: Record<string, unknown>,
  valid: () => boolean,
  core: Pick<Core, 'call'>,
) {
  const { id, scope } = input;
  if (
    Object.keys(input).length !== 2 ||
    !Object.hasOwn(input, 'id') ||
    !Object.hasOwn(input, 'scope') ||
    typeof id !== 'string' ||
    !/^[A-Z2-7]{26,64}$/.test(id) ||
    typeof scope !== 'string' ||
    !/^[\w., /-]{1,512}$/.test(scope)
  )
    throw new Error('INVALID_INPUT');
  if (!valid() || pending) throw new Error('DENIED');
  pending = true;
  try {
    const rows = await core.call('migration.trackers', {});
    const matches = Array.isArray(rows) ? rows.filter((entry) => entry?.id === id) : [];
    if (!valid() || matches.length !== 1 || matches[0].reason !== 'verify') throw new Error('STALE');
    const { provider, host, account } = matches[0];
    const jira = provider === 'jira';
    if (
      typeof account !== 'string' ||
      !/^…[A-Za-z0-9][A-Za-z0-9._-]{0,3}$/u.test(account) ||
      typeof host !== 'string' ||
      !(jira
        ? /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.atlassian\.net$/.test(host)
        : provider === 'github' && host === 'github.com')
    ) {
      throw new Error('DENIED');
    }
    const values = scope.split(',').map((value) => (jira ? value.trim() : value.trim().toLowerCase()));
    const pattern = jira ? /^[A-Z][A-Z0-9_]{1,63}$/ : /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/;
    if (
      values.length > 20 ||
      new Set(values).size !== values.length ||
      values.some((value) => !pattern.test(value) || /\/\.{1,2}$/.test(value))
    ) {
      throw new Error('INVALID_INPUT');
    }
    const destination = jira ? host : 'api.github.com';
    const choice = await confirm({
      message: jira ? 'Verify the imported Jira account?' : 'Verify the imported GitHub account?',
      detail: [
        'Account ' + account + ' · ' + host,
        (jira ? 'Projects: ' : 'Repositories: ') + values.join(', '),
        'GateRook will send the stored token to ' +
          destination +
          ' to check the original account and enable access to the selected scopes.',
      ].join('\n\n'),
      buttons: ['Cancel', 'Verify and connect'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response !== 1) throw new Error('CANCELLED');
    if (!valid()) throw new Error('DENIED');
    return await core.call('private.migration.verify', { id, scope: values.join(',') });
  } finally {
    pending = false;
  }
}
