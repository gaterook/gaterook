/** Main keeps the mapping from these opaque tokens to signed apps and running processes. */
interface App {
  readonly name: string;
  readonly bundleId: string;
}
export interface ComputerAppGrant extends App {
  readonly token: string;
}
interface ComputerAppChoice extends App {
  readonly id: string;
  readonly canRemember: boolean;
}
export interface ComputerAppRequest {
  readonly token: string;
  readonly action: string;
  readonly choices: readonly ComputerAppChoice[];
}
export interface ComputerAppState {
  readonly pending: ComputerAppRequest | null;
  readonly active: readonly ComputerAppGrant[];
}
export type ComputerAppDecision =
  | [action: 'allow' | 'always', runId: string, token: string, choice: string]
  | [action: 'deny' | 'stop', runId: string, token: string]
  | [action: 'remove', runId: undefined, token: string];

export function appToken(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function plainText(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function app(value: unknown): value is App {
  return !!value && typeof value === 'object' && 'name' in value && plainText(value.name, 100)
    && 'bundleId' in value && typeof value.bundleId === 'string' && /^[a-zA-Z0-9._-]{1,255}$/.test(value.bundleId);
}

export function appGrants(value: unknown): readonly ComputerAppGrant[] {
  if (!Array.isArray(value) || !value.every(item => app(item) && 'token' in item && appToken(item.token))
    || new Set(value.map(item => item.token)).size !== value.length) {
    throw new Error('GateRook could not check app access.');
  }
  return value.map(({ name, bundleId, token }) => ({ name, bundleId, token }));
}

export function appState(value: unknown): ComputerAppState {
  if (value && typeof value === 'object' && 'active' in value && 'pending' in value) {
    const active = appGrants(value.active);
    const p = value.pending;
    if (p === null) return { pending: null, active };
    if (p && typeof p === 'object' && 'token' in p && appToken(p.token) && 'action' in p && plainText(p.action, 1000)
      && 'choices' in p && Array.isArray(p.choices) && p.choices.length > 0
      && p.choices.every(c => app(c) && 'id' in c && appToken(c.id) && 'canRemember' in c && typeof c.canRemember === 'boolean')
      && new Set(p.choices.map(c => c.id)).size === p.choices.length) {
      const choices = p.choices.map(({ id, name, bundleId, canRemember }) => ({ id, name, bundleId, canRemember }));
      return { pending: { token: p.token, action: p.action, choices }, active };
    }
  }
  throw new Error('GateRook could not check this task’s app access.');
}
