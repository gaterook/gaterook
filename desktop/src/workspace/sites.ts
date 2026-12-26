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
type Question = { place: Place; answer: Promise<Answer> };

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms).unref());
const same = (a: Place, b?: Place) => !!b && a.run === b.run && a.tab === b.tab && a.origin === b.origin;

export class SiteDesk {
  private readonly core: Pick<Core, 'call'>;
  private readonly perform: (command: SiteCommand, signal: AbortSignal) => Promise<SiteResult>;
  /** Tells the browser that a run lost sites. */
  private readonly ended: (run: string) => void;
  private grants = new Map<string, readonly string[]>();
  /** Revoked here. It stays so until the core agrees or the person allows the site again. */
  private readonly revoked = new Map<string, object>();
  private readonly working = new Map<string, AbortController>();
  private version = 0;
  private watching = false;
  /** Whether agents can ask for a page of GateRook now. Without such pages the core is asked only while there is a grant. */
  private page?: () => boolean;
  private asked?: Question;
  /** The question whose approval is on its way to the core. */
  private answering?: Question;

  constructor(
    core: Pick<Core, 'call'>,
    perform: (command: SiteCommand, signal: AbortSignal) => Promise<SiteResult>,
    ended: (run: string) => void,
  ) {
    this.core = core;
    this.perform = perform;
    this.ended = ended;
  }

  /** From now on agents can ask for a page of GateRook at any time. The function ends that with the window. */
  offer(page: () => boolean): () => void {
    this.page = page;
    void this.watch();
    return () => (this.page = undefined);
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
    this.answering = asked;
    // Neither another page nor a revocation came in between.
    const valid = () => this.answering === asked && same(asked.place, now());
    const { generation } = await asked.answer;
    if (!generation || !valid()) throw new Error('STALE');
    this.revoked.delete(run + ' ' + origin);
    try {
      this.apply(run, (await this.core.call('private.sites.allow', { id: run, generation, origin })) as Reply);
    } catch (error) {
      // The core can have agreed although its answer got lost.
      this.end(run, origin);
      throw error;
    }
    void this.watch();
    if (valid()) return;
    this.end(run, origin);
    throw new Error('STALE');
  }

  /** Ends access here at once. Without an origin it ends for the whole run. The core hears of it as soon as it can. */
  revoke(run: string, origin?: string): void {
    if (this.asked?.place.run === run) this.asked = undefined;
    if (this.answering?.place.run === run) this.answering = undefined;
    for (const site of origin ? [origin] : this.of(run)) this.end(run, site);
  }

  private end(run: string, origin: string): void {
    const mark = {};
    this.revoked.set(run + ' ' + origin, mark);
    this.keep(this.grants);
    void this.tell(run, origin, mark);
  }

  /** Repeats a revocation until the core knows, another one takes over or the person allows the site again. */
  private async tell(run: string, origin: string, mark: object): Promise<void> {
    const key = run + ' ' + origin;
    for (let wait = 300; this.revoked.get(key) === mark; wait = Math.min(wait * 2, 10_000)) {
      try {
        const reply = (await this.core.call('private.sites.revoke', { id: run, origin })) as Reply;
        if (this.revoked.get(key) === mark) this.revoked.delete(key);
        return this.apply(run, reply);
      } catch {
        await pause(wait);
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

  /** One open question to the core while there is a grant or an offer. Its answers bring actions and what has ended. */
  private async watch(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    for (let failures = 0; this.grants.size || this.page; ) {
      try {
        const news = (await this.core.call('private.sites.next', { version: this.version, page: !!this.page?.() })) as News;
        failures = 0;
        if (news.version >= this.version) {
          this.version = news.version;
          this.keep(new Map(Object.entries(news.grants)));
        } else await pause(100); // An approval overtook this answer.
        for (const [id, work] of this.working) if (!news.running.includes(id)) work.abort('The action was cancelled.');
        for (const command of news.commands) void this.work(command);
      } catch {
        // Without the core nobody can say who may still act.
        if (++failures > 2) for (const run of [...this.grants.keys()]) this.revoke(run);
        if (failures < 3 || this.page) await pause(failures < 3 ? 300 : 5000);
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
    const lost: SiteResult = { error: 'The browser could not do this. Take a new snapshot before you try again.', origins: [] };
    const result = await this.perform(command, stop.signal).catch(() => lost);
    clearTimeout(late);
    this.working.delete(command.id);
    const finish = (answer: SiteResult) =>
      this.core.call('private.sites.finish', { id: command.run, command: command.id, ...answer });
    // An answer that the core does not accept must not leave the agent waiting. Otherwise nobody waits any more.
    await finish(result).catch(() => finish(lost)).catch(() => undefined);
  }
}
