// The current managed turn and the native user decision are both required.
// The app renderer never handles pairing secrets, process handles or tool data.
import { randomBytes, randomUUID } from 'node:crypto';
import { UserTabShare } from '../main/run-user-tab.ts';
import type { RunningApp } from '../main/computer-apps.ts';
import { isWindowInput, windowAction, type WindowInput } from '../main/run-window.ts';
import type { Core } from './core.ts';

type Action = { id: string; action: string; ref?: string; button?: string; deadline: number } & Record<string, unknown>;
type Turn = { generation: string; agent: string; request?: string };
type Review = Turn & {
  id: string;
  until: number;
  choices: Map<string, RunningApp>;
  abort: AbortController;
};
type WindowTarget = { app: RunningApp; nativeId: string; windowToken: string };
type Session = {
  review: Review;
  expires: number;
  abort: AbortController;
  grant?: string;
  command?: string;
  timer?: NodeJS.Timeout;
  target?: WindowTarget;
  tab?: UserTabShare;
  origin?: string;
  clipboard?: () => void;
  nextCheck: number;
};
export type Approve = (message: string, detail: string, signal?: AbortSignal) => Promise<void>;
export interface AccessHost {
  core?: Pick<Core, 'call'>;
  allowed(id: string, tab: boolean): boolean;
  tabPairing: boolean;
  mac: boolean;
  permissions(): boolean;
  copy(link: string): Promise<() => void>;
  list(signal: AbortSignal): Promise<RunningApp[]>;
  select(instance: string, run: string, signal: AbortSignal, expires: number): Promise<string>;
  capture(target: WindowTarget, signal: AbortSignal, expires: number): Promise<string>;
  input(
    target: WindowTarget,
    command: WindowInput,
    signal: AbortSignal,
    expires: number,
    authorize: () => Promise<void>,
  ): Promise<void>;
  perform(
    target: WindowTarget,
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
export const personalActions = new Set(['access', 'pair', 'apps', 'allow', 'decline', 'shareState', 'revoke']);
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
      this.host.allowed(s.review.id, !!s.origin) &&
      (!s.target || this.host.permissions()) &&
      !s.tab?.stopped.signal.aborted
    );
  }
  private async inspect(id: string) {
    check(this.host.core && this.host.allowed(id, false));
    const r = (await this.host.core.call('private.access.inspect', { id })) as Turn;
    check(this.host.allowed(id, false) && /^[a-zA-Z0-9_-]{16,80}$/.test(r.generation) && r.agent === 'Codex');
    check(r.request === undefined || /^[a-zA-Z0-9_-]{16,80}$/.test(r.request));
    return r;
  }
  private async same(r: Review) {
    const now = await this.inspect(r.id);
    check(this.review === r && Date.now() < r.until && now.generation === r.generation &&
      now.agent === r.agent && now.request === r.request);
  }
  private identity(s: Session) {
    return { id: s.review.id, generation: s.review.generation, grant: s.grant };
  }
  private async arm(s: Session) {
    check(this.ready(s));
    const result = (await this.host.core!.call('private.access.arm', {
      ...this.identity(s),
      request: s.review.request,
      kind: s.tab ? 'tab' : 'app',
      ...(s.target ? { input: true } : {}),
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
    this.review?.abort.abort();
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
        typeof c.id === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(c.id) &&
        Number.isSafeInteger(c.deadline) &&
        c.deadline <= s.expires &&
        Date.now() < c.deadline,
    );
    const { id, deadline, ...args } = c;
    s.command = id;
    let result: { text: string } | { jpeg: string };
    if (s.tab) {
      check(s.origin && s.tab.origin === s.origin && Object.keys(args).every(key => key === 'action' || key === 'ref'));
      result = { text: await s.tab.act(c.action, c.ref) };
    } else {
      const target = s.target;
      check(target && c.ref === undefined);
      const { app } = target;
      await this.verified(app, s.abort.signal);
      check(this.ready(s));
      if (isWindowInput(args)) {
        let authorized = false;
        await this.host.input(target, args, s.abort.signal, deadline, async () => {
          check(!authorized && this.ready(s) && s.command === id && Date.now() < deadline);
          await this.verified(app, s.abort.signal);
          const decision = await this.host.core!.call('private.access.poll', { ...this.identity(s), command: id });
          check((decision as { authorized?: boolean })?.authorized === true &&
            this.ready(s) && s.command === id && Date.now() < deadline);
          authorized = true;
        });
        check(authorized);
        result = { text: 'Done.' };
      } else {
        check(!('app' in args));
        const request = windowAction(args);
        if (c.action === 'press_button') {
          await confirm(
            'Allow this button press in ' + app.name + '?',
            s.review.agent + ' · ' + app.bundleId + '\n' + request.description,
            s.abort.signal,
          );
          await this.verified(app, s.abort.signal);
          check(this.ready(s));
          await this.host.core!.call('private.access.poll', this.identity(s));
        }
        check(this.ready(s) && Date.now() < deadline);
        result = c.action === 'screenshot'
          ? { jpeg: await this.host.capture(target, s.abort.signal, deadline) }
          : { text: await this.host.perform(target, c.action, c.button, s.abort.signal, deadline) };
      }
      await this.verified(app, s.abort.signal);
    }
    check(this.ready(s) && Date.now() < c.deadline);
    await this.host.core!.call('private.access.finish', { ...this.identity(s), command: c.id, ...result });
    s.command = undefined;
    if (c.action === 'open_link') this.revoke(s);
  }
  private async poll(s: Session, confirm: Approve) {
    const watchdog = setTimeout(() => this.revoke(s), 3000);
    try {
      check(this.ready(s));
      if (s.target && Date.now() >= s.nextCheck) {
        await this.verified(s.target.app, s.abort.signal);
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
      label: s.origin ?? s.target?.app.name,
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
      if (name === 'decline') {
        const { generation, request } = await this.inspect(id);
        check(request);
        this.revoke();
        await this.host.core!.call('private.access.decline', { id, generation, request });
        return null;
      }
      if (name === 'access') {
        this.revoke();
        const current = await this.inspect(id);
        check(!input['requested'] || current.request);
        this.review = { ...current, id, choices: new Map(), until: Date.now() + 120000, abort: new AbortController() };
        return {
          agent: current.agent,
          mac: this.host.mac,
          tabPairing: !current.request && this.host.tabPairing && this.host.allowed(id, true),
          permissions: this.host.permissions(),
        };
      }
      const review = this.review;
      check(review && review.id === id);
      await this.same(review);
      let origin: string | undefined;
      let target: WindowTarget | undefined;
      if (name === 'pair') {
        origin = approvedOrigin(input['origin']);
        check(!review.request && this.host.allowed(id, true) && this.host.tabPairing && origin);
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
          const apps = await this.host.list(review.abort.signal);
          await this.same(review);
          check(this.host.permissions());
          for (const candidate of apps) if (candidate.identity) review.choices.set(randomUUID(), candidate);
          return [...review.choices].map(([id, { name, bundleId }]) => ({ id, name, bundleId }));
        }
        const app = review.choices.get(String(input['choice']));
        check(name === 'allow' && app);
        await confirm(
          'Allow ' + review.agent + ' to control ' + app.name + '?',
          app.bundleId +
            '\nRun ' +
            id +
            ' · Choose one window for up to two minutes this turn. The agent can arrange it and read button labels. Labels and approved screenshots can reach the model provider. You approve each screenshot, mouse action, button press and text insertion separately.',
        );
        await this.same(review);
        await this.verified(app, review.abort.signal);
        const nativeId = 'dr_' + randomBytes(6).toString('hex');
        const windowToken = await this.host.select(app.instance, nativeId, review.abort.signal, review.until);
        check(/^[0-9a-f]{64}$/.test(windowToken));
        await this.verified(app, review.abort.signal);
        target = { app, nativeId, windowToken };
      }
      await this.same(review);
      check(origin || target);
      this.review = undefined;
      const s: Session = {
        target,
        origin,
        review,
        abort: review.abort,
        expires: Date.now() + 120000,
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
