// What agents may use in the browsers of their runs. Every site is open to them, except the ones that the person has
// blocked and the page on which the person decides about the requests of agents. The page of GateRook itself needs a
// consent in the conversation. The core keeps the list and the consents, because it knows the runs, their turns and
// their accounts. This side adds what only the window knows: who serves a page, and the end of a browser.
import { underDomain } from '../main/browser-cookies.ts';
import type { Core } from './core.ts';
import { originOf, OWN_SITE } from './site-tab.ts';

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
  size?: string;
};
export type SiteResult = { text?: string; jpeg?: string; error?: string; origins: string[] };
type Settings = { version: number; blocked: string[] };
type News = Settings & { pages: string[]; commands: SiteCommand[]; running: string[] };

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms).unref());

/** What an agent reads about a site that it cannot use. */
export const closed = {
  blocked: 'The developer has blocked this site for agents. Go on without it and do not look for another way to it.',
  decides: 'The developer decides about the requests of agents on this page, so no agent can use it.',
  unsure: 'GateRook could not check which program serves this page. Open it again.',
  own: 'The developer has not allowed the page of GateRook in this run. Open app://gw/ to ask them.',
  empty: 'This tab shows no page of a site. Use open with an address.',
};

/**
 * The host that the person means by a domain or an address. A word that has neither a scheme nor a dot is a slip more
 * often than a host, and it would seem to block something.
 */
export function hostOf(text: string): string {
  const typed = text.trim();
  const address = /^[a-z][a-z\d+.-]*:\/\//i.test(typed);
  const url = /\s/.test(typed) ? null : URL.parse(address ? typed : 'https://' + typed);
  const host = url && ['http:', 'https:'].includes(url.protocol) ? url.hostname.replace(/\.$/, '') : '';
  return address || host === 'localhost' || /[.[]/.test(host) ? host : '';
}

/** GRAI takes no port that needs more rights. A name can lead to this computer as well, so the host says nothing. */
const portToCheck = (origin: string): number => {
  const port = Number(URL.parse(origin)?.port);
  return port >= 1024 ? port : 0;
};

export class SiteDesk {
  private readonly core: Pick<Core, 'call'>;
  private readonly perform: (command: SiteCommand, signal: AbortSignal) => Promise<SiteResult>;
  /** Tells the browser that agents may use something else than before. */
  private readonly changed: () => void;
  private blocked: readonly string[] = [];
  /** The runs whose agents may use the page of GateRook. */
  private pages: readonly string[] = [];
  /** Revoked here. It stays so until the core agrees. */
  private readonly revoked = new Map<string, object>();
  /** Why no agent can use the pages of an origin with a port. Empty when another program than GRAI serves them. */
  private readonly served = new Map<string, string>();
  private readonly checks = new Map<number, Promise<string>>();
  private readonly working = new Map<string, AbortController>();
  private version = 0;
  /** Whether agents can ask for a page of GateRook now. It is set for as long as the window takes their actions. */
  private page?: () => boolean;

  constructor(
    core: Pick<Core, 'call'>,
    perform: (command: SiteCommand, signal: AbortSignal) => Promise<SiteResult>,
    changed: () => void,
  ) {
    this.core = core;
    this.perform = perform;
    this.changed = changed;
  }

  /** From now on agents work in the browsers. The function ends that with the window. */
  open(page: () => boolean): () => void {
    this.page = page;
    void this.watch();
    return () => (this.page = undefined);
  }

  /** The domain on the list that covers a host, if there is one. */
  covering(host: string): string {
    const name = host.replace(/\.$/, '');
    return this.blocked.find((domain) => underDomain(name, domain)) ?? '';
  }

  /** Why the agent of a run may not go to a site. Who serves it shows only when the page is on its way. */
  bars(run: string, origin: string): string {
    if (origin === OWN_SITE) return this.pages.includes(run) ? '' : closed.own;
    if (!origin) return closed.empty;
    return this.covering(new URL(origin).hostname) ? closed.blocked : '';
  }

  /** Why the agent of a run may not use a page that is there. */
  refusal(run: string, origin: string): string {
    return this.bars(run, origin) || (this.served.get(origin) ?? (portToCheck(origin) ? closed.unsure : ''));
  }

  /** Whether this is the page on which the person decides about the requests of agents. No list has to close it. */
  decides(origin: string): boolean {
    return this.served.get(origin) === closed.decides;
  }

  /** Finds out who serves a page that is on its way, and why no agent can get there. */
  async check(url: string): Promise<string> {
    const origin = originOf(url);
    const port = portToCheck(origin);
    if (!port) return '';
    let asked = this.checks.get(port);
    if (!asked) {
      asked = this.core.call('private.computer.page', { port }).then(
        (answer) => ((answer as { own: boolean }).own ? closed.decides : ''),
        () => closed.unsure,
      );
      this.checks.set(port, asked);
      void asked.then(() => this.checks.delete(port));
    }
    const why = await asked;
    const before = this.served.get(origin);
    this.served.set(origin, why);
    if (why && before === '') this.changed();
    return why;
  }

  /** Ends once it is known who serves the pages that are on their way. */
  async known(): Promise<void> {
    while (this.checks.size) await Promise.all(this.checks.values());
  }

  /** The blocked sites, as the core has them now. */
  async list(): Promise<readonly string[]> {
    this.take((await this.core.call('private.sites.settings', {})) as Settings);
    return this.blocked;
  }

  /** Closes a site to every agent or opens it again. */
  async save(change: { block: string } | { unblock: string }): Promise<readonly string[]> {
    this.take((await this.core.call('private.sites.save', change)) as Settings);
    return this.blocked;
  }

  /** Takes the page of GateRook away from a run at once. The core hears of it as soon as it can. */
  revoke(run: string): void {
    if (!this.pages.includes(run)) return;
    const mark = {};
    this.revoked.set(run, mark);
    this.keep(this.blocked, this.pages);
    void this.tell(run, mark);
  }

  /** Repeats a revocation until the core knows or another one takes over. */
  private async tell(run: string, mark: object): Promise<void> {
    for (let wait = 300; this.revoked.get(run) === mark; wait = Math.min(wait * 2, 10_000)) {
      try {
        const { version } = (await this.core.call('private.sites.revoke', { id: run })) as { version: number };
        if (this.revoked.get(run) === mark) this.revoked.delete(run);
        // An answer that is still on its way knows nothing of this.
        this.version = Math.max(this.version, version);
      } catch {
        await pause(wait);
      }
    }
  }

  /** Takes over what the core says, unless something newer has arrived. */
  private take({ version, blocked, pages = [...this.pages] }: Settings & { pages?: string[] }): boolean {
    if (version < this.version) return false;
    this.version = version;
    this.keep(blocked, pages);
    return true;
  }

  private keep(blocked: readonly string[], pages: readonly string[]): void {
    const before = JSON.stringify([this.blocked, this.pages]);
    this.blocked = blocked;
    this.pages = pages.filter((run) => !this.revoked.has(run));
    if (JSON.stringify([this.blocked, this.pages]) !== before) this.changed();
  }

  /** One open question to the core. Its answers bring actions and what has changed for agents. */
  private async watch(): Promise<void> {
    for (let failures = 0; this.page; ) {
      try {
        const news = (await this.core.call('private.sites.next', { version: this.version, page: this.page() })) as News;
        failures = 0;
        if (!this.take(news)) await pause(100); // Another answer overtook this one.
        for (const [id, work] of this.working) if (!news.running.includes(id)) work.abort('The action was cancelled.');
        for (const command of news.commands) void this.work(command);
      } catch {
        // Without the core nobody can say who may still act.
        if (++failures > 2) {
          this.keep(this.blocked, []);
          this.stop();
        }
        await pause(failures < 3 ? 300 : 5000);
      }
    }
    this.stop();
  }

  private stop(): void {
    for (const work of this.working.values()) work.abort('The action was cancelled.');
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
