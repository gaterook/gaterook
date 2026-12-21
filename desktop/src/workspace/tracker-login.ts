import type { Core } from './core.ts';

type Input = Record<string, unknown>;
type Call = Pick<Core, 'call'>;

function providerOf(input: Input, begin: boolean) {
  const provider = input['provider'];
  if (
    !Object.hasOwn(input, 'provider') ||
    (provider !== 'jira' && provider !== 'github') ||
    Object.keys(input).length !== (begin ? 2 : 1) ||
    (begin && (!Object.hasOwn(input, 'method') || input['method'] !== 'signin'))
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
    const provider = providerOf(input, true);
    if (this.active.has(provider)) throw new Error('BUSY');
    const stop = new AbortController();
    const done = (async () => {
      await revoke();
      if (stop.signal.aborted || !valid()) throw new Error('CANCELLED');
      const result = await core.call('private.integration.signin', { provider }, stop.signal);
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
    const provider = providerOf(input, false);
    const pending = this.active.get(provider);
    if (pending) {
      pending.stop.abort();
      await pending.done.catch(() => undefined);
    }
    return core.call('integration.cancel', { provider });
  }
}
