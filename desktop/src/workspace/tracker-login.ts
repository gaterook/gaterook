import type { Core } from './core.ts';

type Input = Record<string, unknown>;
type Call = Pick<Core, 'call'>;

function providerOf(input: Input, ...others: string[]) {
  const provider = input['provider'];
  if (
    !Object.hasOwn(input, 'provider') ||
    (provider !== 'jira' && provider !== 'github') ||
    !Object.keys(input).every((key) => key === 'provider' || others.includes(key))
  )
    throw new Error('INVALID_INPUT');
  return provider;
}

// Per-window ownership keeps callbacks tied to the page where the user
// started the flow. The core constructs both URLs and owns all credentials.
export class TrackerLogins {
  private readonly active = new Map<string, { stop: AbortController; done: Promise<unknown> }>();

  cancelAll() {
    for (const item of this.active.values()) item.stop.abort();
  }

  async begin(input: Input, core: Call, valid: () => boolean, revoke: () => void | Promise<void>) {
    const provider = providerOf(input, 'method', 'id');
    // The account that the person signs in to again. Without it, they add one.
    const { method, id } = input;
    if (method !== 'signin' || (id !== undefined && (typeof id !== 'string' || !id))) throw new Error('INVALID_INPUT');
    if (this.active.has(provider)) throw new Error('BUSY');
    const stop = new AbortController();
    const done = (async () => {
      await revoke();
      if (stop.signal.aborted || !valid()) throw new Error('CANCELLED');
      const result = await core.call('private.integration.signin', id ? { provider, id } : { provider }, stop.signal);
      if (stop.signal.aborted || !valid()) throw new Error('CANCELLED');
      return result;
    })();
    this.active.set(provider, { stop, done });
    try {
      return await done;
    } finally {
      this.active.delete(provider);
    }
  }

  async cancel(input: Input, core: Call) {
    const provider = providerOf(input);
    const pending = this.active.get(provider);
    if (pending) {
      pending.stop.abort();
      await pending.done.catch(() => undefined);
    }
    return core.call('integration.cancel', { provider });
  }
}
