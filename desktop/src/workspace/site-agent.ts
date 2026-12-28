// Carries out the actions of a run's agent in the tabs of that run. Every action looks at the site of its tab
// before it starts and before anything from the page leaves. The person's use of the tab ends the action.
import type { WebContents } from 'electron';
import type { RunBrowserLoad } from '../main/run-browser-load.ts';
import { ToolError } from '../main/run-browser-cdp.ts';
import { originOf, OWN_SITE, shown, SiteTab, type SiteTabOptions } from './site-tab.ts';
import type { SiteCommand, SiteDesk, SiteResult } from './sites.ts';

export type AgentTab = {
  readonly id: string;
  readonly view: { readonly webContents: WebContents };
  readonly load: RunBrowserLoad;
  /** Set for a page of this GateRook: the commit that it was built from. No other site opens in such a tab. */
  readonly build?: string;
  /** The page crashed. */
  failed: boolean;
  /** The person is selecting an element of this page now. */
  selection?: string;
  /** What the person selected last, under the reference in their message. */
  selected?: { token: string; label: string };
  site?: SiteTab;
  /** Ends the action that uses this tab now. */
  interrupt?: (reason: string) => void;
  /** When the agent's last action here ended, and when the person used the tab last. */
  led?: number;
  touched?: number;
  /** What the page did on its own, for the next result. */
  readonly notes: string[];
  /** Why the page did not go where the action would have led it. */
  refused?: string;
  busy?: Promise<unknown>;
  /** Ends once the person is asked about what the last action has begun. The core can need a moment for the question. */
  asking?: Promise<unknown>;
};
export type AgentRun = { readonly tabs: ReadonlyMap<string, AgentTab>; readonly current: string; used?: string };
export type AgentBrowser = {
  /** The person has turned off the browsers for agents. */
  off: () => boolean;
  run: (id: string) => AgentRun | undefined;
  /** Opens a browser without tabs for a run that has none. None if too many are open. */
  start: (id: string) => Promise<AgentRun | undefined>;
  /** Where agents may go, and which pages they may use. */
  rules: () => Pick<SiteDesk, 'bars' | 'refusal' | 'known'>;
  /** A new tab for this site behind the one that the person sees. None if the run has too many. */
  add: (run: string, site: string) => AgentTab | undefined;
  close: (run: string, tab: AgentTab) => void;
  /** Keeps a tab drawn that the person does not see, for as long as the agent works on it. */
  place: (tab: AgentTab) => void;
  /** The agent takes a step on this tab, has taken it, or was stopped in it. */
  step?: (run: string, tab: AgentTab, state: 'begins' | 'done' | 'stopped') => void;
  draw: SiteTabOptions['draw'];
};

/**
 * Whether what the page does now comes from the agent. A page can take a moment to follow a click, so this holds for a
 * while after an action, unless the person used the page since.
 */
export const leads = (tab: AgentTab): boolean =>
  !!tab.interrupt || ((tab.led ?? 0) > (tab.touched ?? 0) && Date.now() - tab.led! < 5000);

/** The title of a page. That of GateRook itself ends with the commit, which tells an agent what runs. */
export const titleOf = ({ view, build }: AgentTab): string =>
  [view.webContents.getTitle().slice(0, 100), build].filter(Boolean).join(' · ');

/** Keeps what the page did for the agent. */
export function note(tab: AgentTab, text: string): void {
  if (leads(tab) && tab.notes.length < 10 && !tab.notes.includes(text)) tab.notes.push(text);
}

/** The person always comes first. What the page does from now on is theirs. */
export function touch(tab: AgentTab, reason: string): void {
  tab.interrupt?.(reason);
  tab.touched = Date.now();
}

/** What the agent has not heard yet. */
function news(tab: AgentTab): string[] {
  const told = tab.notes.splice(0);
  if (tab.refused) told.push(tab.refused);
  tab.refused = undefined;
  return told;
}

const reads = ['snapshot', 'find', 'text', 'screenshot', 'console', 'requests', 'measure'];
/** These lead to a page. They need no hold on the one that is there, which may have crashed. */
const visits = ['open', 'reload', 'back', 'forward'];
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const refuse = (message: string) => new ToolError('not_found', message);

function explain(error: unknown): string {
  if (!(error instanceof ToolError)) return 'The browser could not do this. Take a new snapshot before you try again.';
  if (error.code === 'not_granted') return 'This part of the page belongs to another site, which is not available here.';
  if (error.code === 'secure_field')
    return 'This field is for a password, card details or a one-time code. Ask the developer to fill it in.';
  return bounded(error.message, 1900);
}

/** Text that the core accepts: of a limited size in any alphabet, and without the half of a character. */
function bounded(text: string, most = 64_000): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= most) return bytes.toString();
  return bytes.subarray(0, most).toString().replace(/\uFFFD$/, '') + '\n… Cut here.';
}

export class SiteAgent {
  private readonly browser: AgentBrowser;

  constructor(browser: AgentBrowser) {
    this.browser = browser;
  }

  async perform(command: SiteCommand, signal: AbortSignal): Promise<SiteResult> {
    try {
      if (this.browser.off()) throw refuse('The developer has turned off the browser for agents. Go on without it.');
      const opens = command.action === 'open';
      const why = opens && this.browser.rules().bars(command.run, originOf(command.url ?? ''));
      if (why) throw refuse(why);
      let run = this.browser.run(command.run);
      if (!run && opens && !(run = await this.browser.start(command.run)))
        throw refuse('Too many browsers are open. Ask the developer to close one in another conversation.');
      // The person can have opened a page just now.
      await this.browser.rules().known();
      if (command.action === 'tabs') return this.list(command.run, run);
      if (!run) throw refuse('No page is open in this run. Use open with an address.');
      const result =
        command.action === 'open'
          ? await this.open(command, run, signal)
          : await this.use(command, run, this.choose(command, run), signal, (site, tab) => this.act(command, site, tab));
      return { ...result, text: bounded(result.text ?? '') };
    } catch (error) {
      return { error: explain(error), origins: [] };
    }
  }

  /** Lets go of a tab. The next action takes hold of it again. */
  release(tab: AgentTab, reason: string): void {
    tab.interrupt?.(reason);
    news(tab);
    tab.site?.detach();
    tab.site = undefined;
  }

  private site(tab?: AgentTab): string {
    return !tab || tab.view.webContents.isDestroyed() ? '' : originOf(tab.view.webContents.getURL());
  }

  /** Why the agent of a run may not use the page of a tab. */
  private refusal(run: string, tab: AgentTab): string {
    return this.browser.rules().refusal(run, this.site(tab));
  }

  private list(id: string, run?: AgentRun): SiteResult {
    const tabs = [...(run?.tabs.values() ?? [])];
    const usable = tabs.filter((tab) => !this.refusal(id, tab));
    // A tab without a page is nothing to speak of.
    const others = tabs.filter((tab) => this.site(tab)).length - usable.length;
    const lines = usable.map(
      (tab) =>
        `- ${tab.id}${tab.id === run?.current ? ' (the developer sees this one)' : ''}: ` +
        `${JSON.stringify(titleOf(tab))} ${shown(tab.view.webContents.getURL())}`,
    );
    return {
      text: bounded(
        [
          lines.length ? 'Tabs:' : 'No page is open for you. Use open with an address.',
          ...lines,
          ...(others ? [`${others} more that you cannot use.`] : []),
        ].join('\n'),
      ),
      origins: [...new Set(usable.map((tab) => this.site(tab)))],
    };
  }

  private choose({ run: id, tab: named }: SiteCommand, run: AgentRun): AgentTab {
    const usable = (tab?: AgentTab) => (tab && !this.refusal(id, tab) ? tab : undefined);
    if (named) {
      const tab = run.tabs.get(named);
      if (!tab) throw refuse('There is no such tab. List them with tabs.');
      if (!usable(tab)) throw refuse(this.refusal(id, tab));
      return tab;
    }
    const tab = usable(run.tabs.get(run.used ?? '')) ?? usable(run.tabs.get(run.current)) ?? [...run.tabs.values()].find(usable);
    if (!tab) throw refuse('No page is open for you. Use open with an address.');
    return tab;
  }

  private async open(command: SiteCommand, run: AgentRun, signal: AbortSignal): Promise<SiteResult> {
    const url = command.url ?? '';
    const to = originOf(url);
    const named = command.tab ? this.choose(command, run) : undefined;
    if (named && (named.build !== undefined) !== (to === OWN_SITE))
      throw refuse('Pages of GateRook and other sites never share a tab. Use open without tab.');
    // One page of GateRook is enough for an agent, and each one keeps asking the core for news.
    const kept = named ?? (to === OWN_SITE ? [...run.tabs.values()].find(({ build }) => build !== undefined) : undefined);
    const tab = kept ?? this.browser.add(command.run, to);
    if (!tab) throw refuse('This run has the most tabs that it can have. Give the tab to use.');
    try {
      return await this.use(command, run, tab, signal, async () => {
        tab.failed = false;
        tab.load.error = undefined;
        const late = Promise.withResolvers<string>();
        const timer = setTimeout(late.resolve, 20_000, '');
        const loaded = tab.load.open(url).then(
          () => '',
          (error: { code?: string }) => error.code ?? 'an unknown error',
        );
        const failure = await Promise.race([loaded, late.promise]);
        clearTimeout(timer);
        const refused = tab.refused;
        if (failure && refused) {
          tab.refused = undefined;
          throw refuse(refused);
        }
        // A page can go on to another one before it has loaded.
        if (failure && failure !== 'ERR_ABORTED') throw refuse(`The page did not load: ${failure}.`);
        return { text: 'Opened the page.' };
      });
    } catch (error) {
      // The person may have started to use it.
      if (!kept && run.current !== tab.id && !tab.touched) this.browser.close(command.run, tab);
      throw error;
    }
  }

  /** Runs one action on one tab, and checks the site around it. */
  private async use(
    command: SiteCommand,
    run: AgentRun,
    tab: AgentTab,
    signal: AbortSignal,
    action: (site: SiteTab | undefined, tab: AgentTab) => Promise<{ text: string; jpeg?: string }>,
  ): Promise<SiteResult> {
    const contents = tab.view.webContents;
    const { action: name } = command;
    const reading = reads.includes(name);
    const own = new AbortController();
    const stop = AbortSignal.any([signal, own.signal]);
    const live = () => {
      if (stop.aborted) throw new ToolError('cancelled', String(stop.reason));
    };
    const over = () => {
      if (tab.interrupt !== interrupt) return;
      tab.interrupt = undefined;
      if (!reading) tab.led = Date.now();
    };
    const interrupt = (reason: string) => {
      over();
      own.abort(reason);
    };
    let leaving = false;
    const started = (e: { isMainFrame: boolean; isSameDocument: boolean }) => {
      leaving ||= !reading && e.isMainFrame && !e.isSameDocument;
    };
    const stopped = new Promise<never>((_, reject) => {
      const end = () => {
        // The page that the action was on its way to stays away too.
        if (leaving && !contents.isDestroyed() && contents.isWaitingForResponse()) contents.stop();
        reject(new ToolError('cancelled', String(stop.reason)));
      };
      if (stop.aborted) end();
      else stop.addEventListener('abort', end, { once: true });
    });
    stopped.catch(() => undefined);
    // A cancelled action can still be finishing its last step.
    await Promise.race([tab.busy, stopped]);
    live();
    contents.on('did-start-navigation', started);
    tab.interrupt = interrupt;
    tab.notes.push(...news(tab));
    run.used = tab.id;
    this.browser.step?.(command.run, tab, 'begins');
    const from = this.site(tab);
    const work = (async (): Promise<SiteResult> => {
      this.browser.place(tab);
      if (tab.failed && !visits.includes(name)) throw refuse('The page crashed. Use reload.');
      if (tab.selection && !reading)
        throw refuse('The developer is selecting an element on this page. Wait a moment, then try again.');
      if (name !== 'open') {
        await this.settled(contents, stop);
        live();
        const why = this.refusal(command.run, tab);
        if (why) throw refuse(why);
      }
      const missing = this.missing(tab);
      if (missing && !visits.includes(name)) throw refuse(missing + ' Use open or reload.');
      const site = visits.includes(name) ? undefined : await this.hold(command.run, tab);
      const pages = site?.pages;
      const result = await (site ? site.during(stop, () => action(site, tab)) : action(undefined, tab));
      if (!reading) {
        await pause(150); // What a click starts comes a moment later.
        await tab.asking;
        await this.settled(contents, stop);
      }
      // The page may have gone somewhere else in the meantime. Then nothing of it leaves.
      live();
      if (!this.site(tab)) throw refuse('This address does not open as a page.');
      const why = this.refusal(command.run, tab);
      if (why) throw refuse('The tab now shows another page. ' + why);
      if (reading) {
        if (site?.pages !== pages) throw refuse('The page changed during this action. Try again.');
        return { ...result, text: [...news(tab), result.text].join('\n'), origins: [this.site(tab)] };
      }
      const status = tab.load.error;
      return {
        text: [
          result.text,
          ...news(tab),
          this.missing(tab) ||
            `The tab ${tab.id} shows ${JSON.stringify(titleOf(tab))} ${shown(contents.getURL())}` +
              (status ? ` (HTTP ${status})` : '') +
              (contents.isLoadingMainFrame() ? ', still loading' : ''),
        ].join('\n'),
        origins: [...new Set([from || this.site(tab), this.site(tab)])],
      };
    })();
    tab.busy = work.catch(() => undefined);
    try {
      return await Promise.race([work, stopped]);
    } finally {
      over();
      contents.off('did-start-navigation', started);
      this.browser.step?.(command.run, tab, stop.aborted ? 'stopped' : 'done');
    }
  }

  /** Why there is no page behind the address of a tab. */
  private missing({ load }: AgentTab): string {
    return (load.error ?? 0) < 0 ? `The page did not load: ${load.reason}.` : '';
  }

  private async hold(run: string, tab: AgentTab): Promise<SiteTab> {
    if (tab.site) {
      await tab.site.wake();
      return tab.site;
    }
    const contents = tab.view.webContents;
    const site = new SiteTab(contents, {
      allowed: (origin) => !this.browser.rules().refusal(run, origin),
      draw: this.browser.draw,
      note: (text) => note(tab, text),
    });
    try {
      await site.attach();
      // Access can end while the page is being taken hold of.
      const why = this.refusal(run, tab);
      if (why) throw refuse(why);
    } catch (error) {
      site.detach();
      throw error;
    }
    contents.debugger.once('detach', () => {
      if (tab.site === site) tab.site = undefined;
    });
    return (tab.site = site);
  }

  /** Waits for a page that is loading, but not for one that never stops. */
  private async settled(contents: WebContents, stop: AbortSignal): Promise<void> {
    const until = Date.now() + 10_000;
    while (!stop.aborted && !contents.isDestroyed() && contents.isLoadingMainFrame() && Date.now() < until)
      await pause(100);
  }

  private async act(c: SiteCommand, site: SiteTab | undefined, tab: AgentTab): Promise<{ text: string; jpeg?: string }> {
    if (!site) return { text: this.visit(c, tab) };
    const { ref = '' } = c;
    if (ref && tab.selected?.token === ref) await site.adopt(ref, tab.selected.label);
    switch (c.action) {
      case 'snapshot':
        return { text: await site.snapshot({ ref: c.ref }) };
      case 'find':
        return { text: await site.find({ query: c.text }) };
      case 'text':
        return { text: (await site.words(c.ref)) || '(The page has no text.)' };
      case 'screenshot':
        return site.capture(c.ref);
      case 'console':
        return { text: await site.console(c.text) };
      case 'requests':
        return { text: await site.loaded(c.text) };
      case 'measure':
        return { text: await site.timing() };
      case 'size':
        return { text: await site.resizeTo(c.size ?? '') };
      case 'click':
        return { text: await site.activate(ref) };
      case 'type':
        return { text: await site.fill(ref, c.text ?? '') };
      case 'press':
        return { text: await site.press(c.key ?? '') };
      case 'select':
        return { text: await site.choose(ref, c.option ?? '') };
      case 'scroll':
        return { text: await site.move(c.direction ?? '', c.ref) };
      case 'wait':
        return { text: await site.waitFor({ text: c.text, seconds: 20 }) };
    }
    throw refuse('Unknown action.');
  }

  private visit({ run, action }: SiteCommand, tab: AgentTab): string {
    if (action === 'reload') {
      tab.failed = false;
      tab.load.error = undefined;
      tab.load.reload();
      return 'Reloaded the page.';
    }
    const history = tab.view.webContents.navigationHistory;
    const step = action === 'back' ? -1 : 1;
    const entry = history.getEntryAtIndex(history.getActiveIndex() + step);
    if (!entry) throw refuse(`There is no page to go ${action} to.`);
    // A page from the history can come back without any request that could be refused.
    const why = this.browser.rules().refusal(run, originOf(entry.url));
    if (why) throw refuse(why);
    tab.load.error = undefined;
    history.goToOffset(step);
    return `Went ${action}.`;
  }
}
