/**
 * An organization's policy as the Teams screen edits it (docs/teams.md §6): the settings this build applies, each
 * with its values from the loosest to the strictest, whether a change loosens one, and the words the editor and its
 * card use. The core judges a change again when it is made, against the history it verified: what is decided here
 * only picks the page's route or the confirmed action, and says beforehand what a change lets in.
 */

export type PolicyEnv = 'dev' | 'stage' | 'prod';

export const POLICY_ENVS: readonly PolicyEnv[] = ['dev', 'stage', 'prod'];

export const ENV_NAMES: Readonly<Record<PolicyEnv, string>> = { dev: 'Development', stage: 'Staging', prod: 'Production' };

export type PolicyValue = boolean | number | string;

/** A policy's settings: further settings by name, or a value. */
export interface PolicyObject {
  readonly [name: string]: PolicyObject | PolicyValue;
}

interface Option {
  readonly value: string;
  readonly label: string;
}

/**
 * What a setting takes. `choice`: one of `options`, from the loosest to the strictest. `relay`: `auto` is looser than
 * either of the others, which can't be compared with each other. `number`: whole numbers from `min` to `max`; a lower
 * one is stricter. `switch`: on or off; `strict` is the stricter of the two.
 */
export type PolicyKind =
  | { readonly kind: 'choice' | 'relay'; readonly options: readonly Option[] }
  | { readonly kind: 'number'; readonly min: number; readonly max: number; readonly unit: string }
  | { readonly kind: 'switch'; readonly strict: boolean };

/** A row of the editor: one setting, for the whole organization or for each environment. */
export type PolicyRow = PolicyKind & {
  /** The row's name; for an environment's setting, the path has `{env}` where the environment goes. */
  readonly id: string;
  readonly path: string;
  readonly label: string;
};

const ALLOWED: readonly Option[] = [
  { value: 'allowed', label: 'Allowed' },
  { value: 'not-allowed', label: 'Not allowed' },
];

/** The settings that hold for the whole organization. */
export const ORG_SETTINGS: readonly PolicyRow[] = [
  // Admins share anything and hosts share with their own teams, and only admins invite (the owner's decision of
  // 2026-11-20): this switch turns sharing on or off for the whole organization.
  { id: 'sharing', path: 'sharing.enabled', label: 'Admins and hosts may share endpoints', kind: 'switch', strict: false },
];

/** The settings of each environment, in the order the editor's table has them. */
export const ENV_SETTINGS: readonly PolicyRow[] = [
  { id: 'remote', path: 'modes.remote.{env}', label: 'Remote access', kind: 'choice', options: ALLOWED },
  { id: 'copy', path: 'modes.copy.{env}', label: 'Copies', kind: 'choice', options: ALLOWED },
  { id: 'serve', path: 'proxies.serve.{env}', label: 'Hosts serve copies', kind: 'choice', options: ALLOWED },
  { id: 'external', path: 'sharing.external.{env}', label: 'People outside the organization', kind: 'choice', options: ALLOWED },
  { id: 'updates', path: 'updates.widen.{env}', label: 'Tools added later', kind: 'choice',
    options: [{ value: 'auto', label: 'Join at once' }, { value: 'confirm', label: 'Wait for host' }] },
  { id: 'share-days', path: 'share.maxDays.{env}', label: 'Longest share', kind: 'number', min: 1, max: 365, unit: 'days' },
  { id: 'reconfirm', path: 'reconfirm.days.{env}', label: 'Confirm who they are every', kind: 'number', min: 1, max: 90, unit: 'days' },
  { id: 'lease', path: 'lease.days.{env}.default', label: 'A copy’s lease', kind: 'number', min: 1, max: 30, unit: 'days' },
  { id: 'lease-max', path: 'lease.days.{env}.max', label: 'A copy’s longest lease', kind: 'number', min: 1, max: 30, unit: 'days' },
];

/** How members' computers carry each other's sessions. */
export const SESSION_SETTINGS: readonly PolicyRow[] = [
  { id: 'host-approval', path: 'hosting.approval', label: 'Who can approve new share hosts', kind: 'choice',
    options: [{ value: 'admins', label: 'Any organization administrator' }, { value: 'owner', label: 'Endpoint owner' }] },
  { id: 'relays', path: 'proxies.relay', label: 'Relays', kind: 'choice',
    options: [{ value: 'allowed', label: 'Members’ computers may relay' }, { value: 'not-allowed', label: 'No relays' }] },
  { id: 'transport', path: 'transport.relay', label: 'How sessions connect', kind: 'relay',
    options: [{ value: 'auto', label: 'Directly or through a relay' }, { value: 'relay-only', label: 'Through a relay only' },
      { value: 'direct-only', label: 'Directly only' }] },
];

/** One setting of the policy: its row, the environment it is of (null: the whole organization's), its path. */
export interface PolicySetting {
  readonly row: PolicyRow;
  readonly env: PolicyEnv | null;
  readonly path: string;
}

/** Every setting the editor shows, organization-wide first, then each environment's, then the sessions'. */
export const POLICY_SETTINGS: readonly PolicySetting[] = [
  ...ORG_SETTINGS.map((row) => ({ row, env: null, path: row.path })),
  ...ENV_SETTINGS.flatMap((row) => POLICY_ENVS.map((env) => ({ row, env, path: row.path.replace('{env}', env) }))),
  ...SESSION_SETTINGS.map((row) => ({ row, env: null, path: row.path })),
];

/** The setting of `row` for `env`. */
export function settingOf(row: PolicyRow, env: PolicyEnv | null): PolicySetting {
  return { row, env, path: env ? row.path.replace('{env}', env) : row.path };
}

/** The value at a dotted path of a policy, or undefined. */
export function valueAt(policy: PolicyObject | null | undefined, path: string): PolicyValue | PolicyObject | undefined {
  let node: PolicyObject | PolicyValue | undefined = policy ?? undefined;
  for (const part of path.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = node[part];
  }
  return node;
}

/** `policy` with `value` at a dotted path; the objects on the way are copied, nothing else is. */
export function withValue(policy: PolicyObject, path: string, value: PolicyValue): PolicyObject {
  const [head, ...rest] = path.split('.');
  if (rest.length === 0) return { ...policy, [head]: value };
  const inner = policy[head];
  return { ...policy, [head]: withValue(typeof inner === 'object' && inner !== null ? inner : {}, rest.join('.'), value) };
}

/** Whether `next` is a value of `kind` that is at least as strict as `now`. */
function asStrict(kind: PolicyKind, now: PolicyValue | PolicyObject | undefined, next: PolicyValue | PolicyObject | undefined): boolean {
  switch (kind.kind) {
    case 'switch':
      return typeof next === 'boolean' && (next === now || next === kind.strict);
    case 'number':
      return typeof next === 'number' && typeof now === 'number' && next <= now;
    case 'choice': {
      const values = kind.options.map((o) => o.value);
      return typeof next === 'string' && typeof now === 'string' && values.indexOf(next) >= values.indexOf(now) && values.includes(next);
    }
    case 'relay':
      return typeof next === 'string' && (next === now || now === 'auto');
  }
}

/** The settings `next` loosens against `now`, both whole policies, in the editor's order. */
export function loosened(now: PolicyObject, next: PolicyObject): PolicySetting[] {
  return POLICY_SETTINGS.filter((s) => {
    const was = valueAt(now, s.path);
    const is = valueAt(next, s.path);
    return was !== is && !asStrict(s.row, was, is);
  });
}

/** Whether a setting of `next` differs from `now`. */
export function changed(now: PolicyObject, next: PolicyObject): boolean {
  return POLICY_SETTINGS.some((s) => valueAt(now, s.path) !== valueAt(next, s.path));
}

/** A row's name, with the organization's name where the row is about it: "People outside Acme". */
export function rowLabel(row: PolicyRow, org?: string | null): string {
  return row.id === 'external' && org ? `People outside ${org}` : row.label;
}

/** A setting by name in a sentence: "Copies (production)". */
export function settingWords(s: PolicySetting, org?: string | null): string {
  const label = rowLabel(s.row, org);
  return s.env ? `${label} (${ENV_NAMES[s.env].toLowerCase()})` : label;
}

/**
 * What is wrong with the number typed for each number setting, by path: a whole number within the setting's bounds,
 * and a copy's lease no longer than its longest lease. `typed` holds what each field shows now.
 */
export function numberErrors(typed: Readonly<Record<string, string>>): Record<string, string> {
  const errors: Record<string, string> = {};
  const numbers: Record<string, number> = {};
  for (const s of POLICY_SETTINGS) {
    if (s.row.kind !== 'number') continue;
    const text = typed[s.path];
    if (text === undefined) continue;
    const t = text.trim();
    const n = /^\d{1,7}$/.test(t) ? Number(t) : NaN;
    if (!Number.isInteger(n) || n < s.row.min || n > s.row.max) {
      errors[s.path] = `A whole number of ${s.row.unit} from ${s.row.min} to ${s.row.max}.`;
    } else {
      numbers[s.path] = n;
    }
  }
  for (const env of POLICY_ENVS) {
    const lease = `lease.days.${env}.default`;
    const max = `lease.days.${env}.max`;
    if (numbers[lease] !== undefined && numbers[max] !== undefined && numbers[lease] > numbers[max]) {
      errors[lease] = `No longer than the longest lease, ${days(numbers[max])}.`;
    }
  }
  return errors;
}

/** `n` days in words. */
export function days(n: number): string {
  return n === 1 ? '1 day' : `${n} days`;
}

/** The environments where a choice setting of `row` is `allowed`, in words: "Development and staging". */
export function allowedIn(policy: PolicyObject, row: PolicyRow): string {
  const envs = POLICY_ENVS.filter((env) => valueAt(policy, row.path.replace('{env}', env)) === 'allowed');
  if (envs.length === POLICY_ENVS.length) return 'Every environment';
  if (envs.length === 0) return 'Not allowed';
  if (envs.length === 1) return `${ENV_NAMES[envs[0]]} only`;
  return `${ENV_NAMES[envs[0]]} and ${ENV_NAMES[envs[1]].toLowerCase()}`;
}

/** A number setting of each environment in words: "365 days; production 30", or one number when they agree. */
export function daysIn(policy: PolicyObject, row: PolicyRow): string {
  const [dev, stage, prod] = POLICY_ENVS.map((env) => valueAt(policy, row.path.replace('{env}', env)));
  if (typeof dev !== 'number' || typeof stage !== 'number' || typeof prod !== 'number') return 'Not set';
  if (dev === stage && stage === prod) return days(dev);
  if (dev === stage) return `${days(dev)}; production ${prod}`;
  return `Development ${dev}, staging ${stage}, production ${days(prod)}`;
}
