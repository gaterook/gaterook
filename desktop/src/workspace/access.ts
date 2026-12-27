// The current managed turn and the native user decision are both required.
// The app renderer never handles pairing secrets or tool data.
import { UserTabShare } from '../main/run-user-tab.ts';
import type { Core } from './core.ts';

type Action = { id: string; action: string; ref?: string; deadline: number } & Record<string, unknown>;
type Turn = { generation: string; agent: string };
type Review = Turn & { id: string; until: number; abort: AbortController };
type Session = {
  review: Review;
  expires: number;
  abort: AbortController;
  origin: string;
  tab: UserTabShare;
  grant?: string;
  command?: string;
  timer?: NodeJS.Timeout;
  clipboard?: () => void;
};
export type Approve = (message: string, detail: string, signal?: AbortSignal) => Promise<void>;
export interface AccessHost {
  core?: Pick<Core, 'call'>;
  allowed(id: string): boolean;
  tabPairing: boolean;
  copy(link: string): Promise<() => void>;
  /** The agent of a run has got a tab of the person's own browser, or has lost it. */
  changed?(id: string): void;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('STALE');
}
export function approvedOrigin(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048 || value.trim() !== value) return;
  const parsed = URL.parse(value);
  if (
    parsed?.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    (value === parsed.origin || value === parsed.origin + '/')
  )
    return parsed.origin;
  return;
}
export const personalActions = new Set(['access', 'pair', 'shareState', 'revoke']);
export class PersonalAccess {
  private readonly host: AccessHost;
  private active?: Session;
  private review?: Review;
  private busy = false;
  constructor(host: AccessHost) {
    this.host = host;
  }

  private ready(s: Session) {
    return (
      this.active === s &&
      Date.now() < s.expires &&
      !s.abort.signal.aborted &&
      this.host.allowed(s.review.id) &&
      !s.tab.stopped.signal.aborted
    );
  }
  private async inspect(id: string) {
    check(this.host.core && this.host.allowed(id));
    const r = (await this.host.core.call('private.access.inspect', { id })) as Turn;
    check(this.host.allowed(id) && /^[a-zA-Z0-9_-]{16,80}$/.test(r.generation) && r.agent === 'Codex');
    return r;
  }
  private async same(r: Review) {
    const now = await this.inspect(r.id);
    check(this.review === r && Date.now() < r.until && now.generation === r.generation && now.agent === r.agent);
  }
  private identity(s: Session) {
    return { id: s.review.id, generation: s.review.generation, grant: s.grant };
  }
  private async arm(s: Session) {
    check(this.ready(s));
    const result = (await this.host.core!.call('private.access.arm', { ...this.identity(s), expires: s.expires })) as {
      grant: string;
    };
    check(/^[a-zA-Z0-9_-]{16,80}$/.test(result.grant));
    s.grant = result.grant;
    if (!this.ready(s)) {
      this.release(s);
      throw new Error('STALE');
    }
    this.host.changed?.(s.review.id);
  }
  /** The tab of the person's own browser that the agent of this run has now. */
  tab(id: string) {
    const s = this.active;
    return s?.grant && s.review.id === id && this.ready(s) ? { origin: s.origin, browser: s.tab.browser } : undefined;
  }
  private release(s: Session) {
    if (s.grant) {
      try {
        void this.host.core?.call('private.access.stop', this.identity(s)).catch(() => undefined);
      } catch {
        /* Closed channel. */
      }
      s.grant = undefined;
    }
  }
  revoke(s = this.active) {
    if (s && this.active !== s) return;
    this.review?.abort.abort();
    this.review = undefined;
    this.active = undefined;
    if (!s) return;
    clearTimeout(s.timer);
    s.abort.abort();
    s.tab.close();
    s.clipboard?.();
    this.release(s);
    this.host.changed?.(s.review.id);
  }
  private async execute(s: Session, c: Action) {
    check(
      this.ready(s) &&
        !s.command &&
        typeof c.id === 'string' &&
        /^[a-zA-Z0-9_-]{16,80}$/.test(c.id) &&
        Number.isSafeInteger(c.deadline) &&
        c.deadline <= s.expires &&
        Date.now() < c.deadline,
    );
    const { id, deadline, ...args } = c;
    s.command = id;
    check(s.tab.origin === s.origin && Object.keys(args).every((key) => key === 'action' || key === 'ref'));
    const text = await s.tab.act(c.action, c.ref);
    check(this.ready(s) && Date.now() < deadline);
    await this.host.core!.call('private.access.finish', { ...this.identity(s), command: id, text });
    s.command = undefined;
    if (c.action === 'open_link') this.revoke(s);
  }
  private async poll(s: Session) {
    const watchdog = setTimeout(() => this.revoke(s), 3000);
    try {
      check(this.ready(s));
      if (s.grant) {
        const v = (await this.host.core!.call('private.access.poll', this.identity(s))) as { command?: Action };
        check(this.ready(s));
        if (v.command) void this.execute(s, v.command).catch(() => this.revoke(s));
      } else {
        check((await this.inspect(s.review.id)).generation === s.review.generation);
      }
      check(this.ready(s));
      s.timer = setTimeout(() => void this.poll(s), 400);
      s.timer.unref();
    } catch {
      this.revoke(s);
    } finally {
      clearTimeout(watchdog);
    }
  }
  private state(id: string) {
    const s = this.active;
    if (!s || s.review.id !== id) return null;
    if (!this.ready(s)) {
      this.revoke(s);
      return null;
    }
    return { label: s.origin, agent: s.review.agent, expires: s.expires, connected: !!s.grant };
  }
  async handle(id: string, name: string, input: Record<string, unknown>, confirm: Approve) {
    if (name === 'revoke') {
      if (this.active?.review.id === id || this.review?.id === id) this.revoke();
      return null;
    }
    if (name === 'shareState') return this.state(id);
    if (this.busy || this.active) throw new Error('BUSY');
    this.busy = true;
    try {
      if (name === 'access') {
        this.revoke();
        const current = await this.inspect(id);
        this.review = { ...current, id, until: Date.now() + 120000, abort: new AbortController() };
        return { agent: current.agent, tabPairing: this.host.tabPairing };
      }
      const review = this.review;
      check(name === 'pair' && review && review.id === id);
      await this.same(review);
      const origin = approvedOrigin(input['origin']);
      check(this.host.tabPairing && origin);
      await confirm(
        'Share one tab with ' + review.agent + '?',
        origin +
          '\nRun ' +
          id +
          ' · This turn only, for up to two minutes. The agent and model provider may receive visible same-origin link labels. The agent can scroll. Approve opening a link separately in the extension. Continue to copy a single-use pairing link.',
      );
      await this.same(review);
      this.review = undefined;
      const expires = Date.now() + 120000;
      const tab = new UserTabShare(
        (value) => value === origin && this.ready(s),
        async () => {
          throw new Error('DENIED');
        },
        expires,
      );
      const s: Session = { origin, review, abort: review.abort, expires, tab };
      this.active = s;
      tab.stopped.signal.addEventListener('abort', () => this.revoke(s), { once: true });
      const copied = Promise.withResolvers<void>();
      void tab
        .pair(async (link) => {
          check(this.ready(s));
          s.clipboard = await this.host.copy(link);
          if (!this.ready(s)) {
            s.clipboard();
            throw new Error('STALE');
          }
          copied.resolve();
        })
        .then(async () => {
          s.clipboard?.();
          s.clipboard = undefined;
          check(this.ready(s) && tab.origin === origin);
          await this.arm(s);
        })
        .catch(() => {
          copied.reject(new Error('STALE'));
          this.revoke(s);
        });
      await copied.promise;
      void this.poll(s);
      return this.state(id);
    } catch (e) {
      this.revoke();
      throw e;
    } finally {
      this.busy = false;
    }
  }
}
