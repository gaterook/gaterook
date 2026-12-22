// Which sites the agent of a run may use in the browser of that run. The core owns the grants, because it
// knows the run, the turn and the account. This side adds what only the window knows: the page in front,
// the click of the person and the end of a browser.
import type { Core } from './core.ts';

export type SiteCommand = {
  id: string;
  run: string;
  deadline: number;
  action: string;
  tab?: string;
  url?: string;
  ref?: string;
  text?: string;
  key?: string;
  option?: string;
  direction?: string;
};
export type SiteResult = { text?: string; jpeg?: string; error?: string; origins: string[] };
type News = { version: number; grants: Record<string, string[]>; commands: SiteCommand[]; running: string[] };
type Reply = { version: number; origins: string[] };
type Answer = { agent: string; connected: boolean; generation?: string };
/** The page that the person looked at when they asked to allow it. */
type Place = { run: string; tab: string; origin: string };

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const same = (a: Place, b?: Place) => !!b && a.run === b.run && a.tab === b.tab && a.origin === b.origin;

export class SiteDesk {
  private readonly core: Pick<Core, 'call'>;
  private readonly perform: (command: SiteCommand, signal: AbortSignal) => Promise<SiteResult>;
  /** Tells the browser that a run lost sites. */
  private readonly ended: (run: string) => void;
  private grants = new Map<string, readonly string[]>();
  /** Revoked here. It stays so until the core agrees or the person allows the site again. */
  private readonly revoked = new Set<string>();
  private readonly working = new Map<string, AbortController>();
  private version = 0;
  private watching = false;
  private asked?: { place: Place; answer: Promise<Answer> };

  constructor(
    core: Pick<Core, 'call'>,
    perform: (command: SiteCommand, signal: AbortSignal) => Promise<SiteResult>,
    ended: (run: string) => void,
  ) {
    this.core = core;
    this.perform = perform;
    this.ended = ended;
  }

  of(run: string): readonly string[] {
    return this.grants.get(run) ?? [];
  }

  /** Prepares an approval. Another question replaces it, and it can be answered once. */
  async ask(place: Place): Promise<{ agent: string; connected: boolean }> {
    const answer = this.core.call('private.sites.inspect', { id: place.run, origin: place.origin }) as Promise<Answer>;
    this.asked = { place, answer };
    const { agent, connected } = await answer;
    return { agent, connected };
  }

  /** `now` reads the page in front of the person. It must not have changed when the core has answered. */
  async allow(origin: string, now: () => Place | undefined): Promise<void> {
    const asked = this.asked;
    this.asked = undefined;
    if (!asked || asked.place.origin !== origin || !same(asked.place, now())) throw new Error('STALE');
    const { run } = asked.place;
    const { generation } = await asked.answer;
    if (!generation || !same(asked.place, now())) throw new Error('STALE');
    const key = run + ' ' + origin;
    const before = this.revoked.delete(key);
    try {
      this.apply(run, (await this.core.call('private.sites.allow', { id: run, generation, origin })) as Reply);
    } catch (error) {
      if (before) this.revoked.add(key);
      throw error;
    }
    void this.watch();
    if (same(asked.place, now())) return;
    await this.revoke(run, origin);
    throw new Error('STALE');
  }

  /** Ends access here at once. Without an origin it ends for the whole run. */
  async revoke(run: string, origin?: string): Promise<void> {
    if (this.asked?.place.run === run) this.asked = undefined;
    const lost = this.of(run).filter((site) => !origin || site === origin);
    if (origin) this.revoked.add(run + ' ' + origin);
    for (const site of lost) this.revoked.add(run + ' ' + site);
    this.keep(new Map(this.grants).set(run, this.of(run)));
    for (let attempt = 0; ; attempt++) {
      try {
        const reply = (await this.core.call('private.sites.revoke', { id: run, ...(origin ? { origin } : {}) })) as Reply;
        for (const site of origin ? [origin] : lost) this.revoked.delete(run + ' ' + site);
        this.apply(run, reply);
        return;
      } catch (error) {
        if (attempt === 2) throw error;
        await pause(300);
      }
    }
  }

  private apply(run: string, { version, origins }: Reply): void {
    if (version < this.version) return;
    this.version = version;
    this.keep(new Map(this.grants).set(run, origins));
  }

  /** Takes over a new list of grants, less those that the person has revoked. */
  private keep(next: ReadonlyMap<string, readonly string[]>): void {
    const before = this.grants;
    this.grants = new Map();
    for (const [run, origins] of next) {
      const left = origins.filter((site) => !this.revoked.has(run + ' ' + site));
      if (left.length) this.grants.set(run, left);
    }
    for (const [run, origins] of before) if (origins.some((site) => !this.of(run).includes(site))) this.ended(run);
  }

  /** One open question to the core while there is a grant. Its answers bring actions and what has ended. */
  private async watch(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    for (let failures = 0; this.grants.size; ) {
      try {
        const news = (await this.core.call('private.sites.next', { version: this.version })) as News;
        failures = 0;
        if (news.version >= this.version) {
          this.version = news.version;
          this.keep(new Map(Object.entries(news.grants)));
        } else await pause(100); // An approval overtook this answer.
        for (const [id, work] of this.working) if (!news.running.includes(id)) work.abort('The action was cancelled.');
        for (const command of news.commands) void this.work(command);
      } catch {
        // Without the core nobody can say who may still act.
        if (++failures < 3) await pause(300);
        else for (const run of [...this.grants.keys()]) void this.revoke(run).catch(() => undefined);
      }
    }
    for (const work of this.working.values()) work.abort('Access to this site ended.');
    this.watching = false;
  }

  private async work(command: SiteCommand): Promise<void> {
    const stop = new AbortController();
    this.working.set(command.id, stop);
    const late = setTimeout(
      () => stop.abort('The page did not answer in time. Check it before you repeat the action.'),
      Math.max(0, command.deadline - Date.now() - 2000),
    );
    let result: SiteResult;
    try {
      result = await this.perform(command, stop.signal);
    } catch {
      result = { error: 'The browser could not do this. Take a new snapshot before you try again.', origins: [] };
    }
    clearTimeout(late);
    this.working.delete(command.id);
    try {
      await this.core.call('private.sites.finish', { id: command.run, command: command.id, ...result });
    } catch {
      // The agent no longer waits, or its access ended.
    }
  }
}
