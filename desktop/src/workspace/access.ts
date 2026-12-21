// The current managed turn and the native user decision are both required.
// The app renderer never handles pairing secrets, process handles or tool data.
import { randomBytes, randomUUID } from 'node:crypto';
import { UserTabShare } from '../main/run-user-tab.ts';
import type { RunningApp } from '../main/computer-apps.ts';
import { windowAction } from '../main/run-window.ts';
import type { Core } from './core.ts';

type Action = { id: string; action: string; ref?: string; button?: string; deadline: number };
type Review = { id: string; generation: string; agent: string; until: number; choices: Map<string, RunningApp> };
type Session = {
  review: Review;
  expires: number;
  abort: AbortController;
  grant?: string;
  nativeId: string;
  command?: string;
  timer?: NodeJS.Timeout;
  app?: RunningApp;
  tab?: UserTabShare;
  origin?: string;
  clipboard?: () => void;
  nextCheck: number;
};
export type Approve = (message: string, detail: string) => Promise<void>;
export interface AccessHost {
  core?: Pick<Core, 'call'>;
  allowed(id: string): boolean;
  tabPairing: boolean;
  mac: boolean;
  permissions(): boolean;
  copy(link: string): Promise<() => void>;
  list(signal: AbortSignal): Promise<RunningApp[]>;
  perform(
    instance: string,
    run: string,
    action: string,
    button: string | undefined,
    signal: AbortSignal,
    expires: number,
  ): Promise<string>;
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
export const personalActions = new Set(['access', 'pair', 'apps', 'allow', 'shareState', 'revoke']);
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
      (!s.app || this.host.permissions()) &&
      !s.tab?.stopped.signal.aborted
    );
  }
  private async inspect(id: string) {
    check(this.host.core && this.host.allowed(id));
    const r = (await this.host.core.call('private.access.inspect', { id })) as { generation: string; agent: string };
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
    const result = (await this.host.core!.call('private.access.arm', {
      ...this.identity(s),
      kind: s.tab ? 'tab' : 'app',
      expires: s.expires,
    })) as { grant: string };
    check(/^[a-zA-Z0-9_-]{16,80}$/.test(result.grant));
    s.grant = result.grant;
    if (!this.ready(s)) {
      this.release(s);
      throw new Error('STALE');
    }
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
    this.review = undefined;
    this.active = undefined;
    if (!s) return;
    clearTimeout(s.timer);
    s.abort.abort();
    s.tab?.close();
    s.clipboard?.();
    this.release(s);
  }
  private async verified(app: RunningApp, signal: AbortSignal) {
    const list = await this.host.list(signal);
    check(
      !signal.aborted &&
        app.identity &&
        this.host.permissions() &&
        list.some(
          (a) =>
            a.identity === app.identity &&
            a.instance === app.instance &&
            a.name === app.name &&
            a.bundleId === app.bundleId,
        ),
    );
  }
  private async execute(s: Session, c: Action, confirm: Approve) {
    check(
      this.ready(s) &&
        !s.command &&
        Number.isSafeInteger(c.deadline) &&
        c.deadline <= s.expires &&
        Date.now() < c.deadline,
    );
    s.command = c.id;
    let text: string;
    if (s.tab) {
      check(s.origin && s.tab.origin === s.origin && !c.button);
      text = await s.tab.act(c.action, c.ref);
    } else {
      const app = s.app;
      check(app && !c.ref && c.action !== 'screenshot');
      const request = windowAction({ action: c.action, ...(c.button !== undefined ? { button: c.button } : {}) });
      await this.verified(app, s.abort.signal);
      check(this.ready(s));
      if (c.action === 'press_button') {
        await confirm(
          'Allow this button press in ' + app.name + '?',
          s.review.agent + ' · ' + app.bundleId + '\n' + request.description,
        );
        await this.verified(app, s.abort.signal);
      }
      check(this.ready(s) && Date.now() < c.deadline);
      text = await this.host.perform(app.instance, s.nativeId, c.action, c.button, s.abort.signal, c.deadline);
      await this.verified(app, s.abort.signal);
    }
    check(this.ready(s) && Date.now() < c.deadline);
    await this.host.core!.call('private.access.finish', { ...this.identity(s), command: c.id, text });
    s.command = undefined;
    if (c.action === 'open_link') this.revoke(s);
  }
  private async poll(s: Session, confirm: Approve) {
    const watchdog = setTimeout(() => this.revoke(s), 3000);
    try {
      check(this.ready(s));
      if (s.app && Date.now() >= s.nextCheck) {
        await this.verified(s.app, s.abort.signal);
        s.nextCheck = Date.now() + 2000;
      }
      if (s.grant) {
        const v = (await this.host.core!.call('private.access.poll', this.identity(s))) as { command?: Action };
        check(this.ready(s));
        if (v.command) void this.execute(s, v.command, confirm).catch(() => this.revoke(s));
      } else {
        check((await this.inspect(s.review.id)).generation === s.review.generation);
      }
      check(this.ready(s));
      s.timer = setTimeout(() => void this.poll(s, confirm), 400);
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
    return {
      kind: s.tab ? 'tab' : 'app',
      label: s.origin ?? s.app?.name,
      agent: s.review.agent,
      expires: s.expires,
      connected: !!s.grant,
    };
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
        this.review = undefined;
        const current = await this.inspect(id);
        this.review = { ...current, id, choices: new Map(), until: Date.now() + 120000 };
        return {
          agent: current.agent,
          mac: this.host.mac,
          tabPairing: this.host.tabPairing,
          permissions: this.host.permissions(),
        };
      }
      const review = this.review;
      check(review && review.id === id);
      await this.same(review);
      let origin: string | undefined;
      let app: RunningApp | undefined;
      if (name === 'pair') {
        origin = approvedOrigin(input['origin']);
        check(this.host.tabPairing && origin);
        await confirm(
          'Share one tab with ' + review.agent + '?',
          origin +
            '\nRun ' +
            id +
            ' · This turn only, for up to two minutes. The agent and model provider may receive visible same-origin link labels. The agent can scroll. Approve opening a link separately in the extension. Continue to copy a single-use pairing link.',
        );
      } else {
        check(this.host.mac && this.host.permissions());
        if (name === 'apps') {
          review.choices.clear();
          await confirm(
            'Select an application for ' + review.agent + '?',
            'Show eligible running applications in GateRook. No app access is granted yet.',
          );
          await this.same(review);
          const apps = await this.host.list(AbortSignal.timeout(8000));
          await this.same(review);
          check(this.host.permissions());
          for (const candidate of apps) if (candidate.identity) review.choices.set(randomUUID(), candidate);
          return [...review.choices].map(([id, { name, bundleId }]) => ({ id, name, bundleId }));
        }
        app = review.choices.get(String(input['choice']));
        check(name === 'allow' && app);
        await confirm(
          'Allow ' + review.agent + ' to control ' + app.name + '?',
          app.bundleId +
            '\nRun ' +
            id +
            ' · This turn only, for up to two minutes. The agent and model provider may receive visible button labels. The agent can arrange the window. Button presses require a separate decision. No screenshots are shared.',
        );
        await this.verified(app, AbortSignal.timeout(8000));
      }
      await this.same(review);
      this.review = undefined;
      const s: Session = {
        app,
        origin,
        review,
        abort: new AbortController(),
        expires: Date.now() + 120000,
        // Private, ephemeral adapter ID for the existing native helper protocol.
        nativeId: 'dr_' + randomBytes(6).toString('hex'),
        nextCheck: Date.now() + 2000,
      };
      this.active = s;
      if (origin) {
        const tab = new UserTabShare(
          (value) => value === s.origin && this.ready(s),
          async () => {
            throw new Error('DENIED');
          },
          s.expires,
        );
        s.tab = tab;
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
      } else {
        await this.arm(s);
      }
      void this.poll(s, confirm);
      return this.state(id);
    } catch (e) {
      this.revoke();
      throw e;
    } finally {
      this.busy = false;
    }
  }
}
