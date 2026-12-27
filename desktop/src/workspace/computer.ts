// The apps of this Mac that agents use. The core owns what the person allowed, because it knows the run, the turn and
// the account. The helper checks the app once more where an action runs. This side knows which windows are in use, and
// shows the person what happens in them.
import { ActivationGate } from '../main/activation-gate.ts';
import { HelperRefusal, type ComputerHelper, type HelperEvent, type HelperReply } from '../main/computer-helper.ts';
import type { Core } from './core.ts';

export interface AppGrant {
  readonly key: string;
  readonly name: string;
  readonly bundleId: string;
  readonly path: string;
  readonly level: string;
}
/** How this GateRook starts a second copy of itself. */
export interface Copy {
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}
interface Step {
  readonly action: string;
  readonly x?: number;
  readonly y?: number;
  readonly element?: number;
  readonly text?: string;
  readonly key?: string;
  readonly button?: string;
  readonly count?: number;
  readonly replace?: boolean;
  readonly option?: string;
  readonly menu?: readonly string[];
  readonly dx?: number;
  readonly dy?: number;
  readonly path?: readonly number[];
}
export interface AppCommand extends Step {
  readonly id: string;
  readonly run: string;
  readonly agent: string;
  readonly deadline: number;
  readonly grant?: AppGrant;
  readonly apps?: readonly string[];
  readonly window?: number;
  readonly region?: readonly number[];
  readonly role?: string;
  readonly scale?: number;
  readonly look?: boolean;
  readonly steps?: readonly Step[];
}
interface News {
  readonly version: number;
  readonly commands: readonly AppCommand[];
  readonly running: readonly string[];
  /** The runs whose turn has windows in use. */
  readonly using: readonly string[];
}
type Answer = { text?: string; jpeg?: string; error?: string; found?: unknown[]; names?: string[]; copy?: string };

/** The window that a run uses now, as the page shows it. */
export interface AppInUse {
  readonly name: string;
  readonly title: string;
  readonly window: number;
  /** The icon that macOS shows for the app, as the address of a picture. It comes a moment later. */
  readonly icon?: string;
}
/** What the page of a run hears while it is on screen. A frame is a JPEG in Base64. */
export type AppNews =
  | { readonly run: string; readonly app: AppInUse }
  /** The window was closed, but the turn of the agent goes on. Otherwise there is nothing more to show. */
  | { readonly run: string; readonly app: null; readonly closed?: true }
  | { readonly run: string; readonly pointer: { readonly x: number; readonly y: number; readonly words: string } }
  | { readonly run: string; readonly frame: string; readonly place: FramePlace };
/** The size of a picture, and where the window lies in it. A popover can make the picture larger than the window. */
export interface FramePlace {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly across: number;
  readonly down: number;
}

interface Use {
  /** The window that each app was used in last, by the key of the app. An action without a window means this one. */
  readonly windows: Map<string, number>;
  readonly grants: Map<string, AppGrant>;
  current?: AppInUse & { readonly grant: AppGrant };
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms).unref());
/** Pictures and their text go to the core in one message of limited size. */
const MAX_TEXT = 40_000;
const TOP = 1568;

function bounded(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_TEXT) return text;
  return bytes.subarray(0, MAX_TEXT).toString().replace(/\uFFFD$/, '') + '\n… Cut here.';
}

/** The place and the arguments of an action, under the names of the helper. */
function fields({ x, y, element, text, key, button, count, replace, option, menu, dx, dy, path }: Step): object {
  return { x, y, element, text, key, right: button === 'right', count, replace, option, menu, dx, dy, path };
}

export class ComputerDesk {
  private readonly core: Pick<Core, 'call'>;
  private readonly helper: Pick<ComputerHelper, 'call' | 'stop' | 'running'>;
  private readonly nameOf: (agent: string) => string;
  private readonly tell: (news: AppNews) => void;
  private readonly iconOf: (path: string) => Promise<string>;
  private readonly copy?: Copy;
  private readonly uses = new Map<string, Use>();
  /** Which run uses a window, and of which app. Two agents in one window would take it from each other. */
  private readonly holders = new Map<number, { readonly run: string; readonly key: string }>();
  /** The runs whose access the person ended while the core does not know it yet. */
  private readonly ending = new Set<string>();
  private readonly working = new Map<string, { run: string; stop: AbortController }>();
  /** The pages of this computer that an agent may use, for a minute. */
  private readonly ports = new Map<number, number>();
  private readonly questions = new Map<string, ActivationGate>();
  /** The icons of the apps that were in use, by their place. */
  private readonly icons = new Map<string, string>();
  private watching?: { readonly run: string; readonly side: number; readonly fps: number; window?: number };
  private version = 0;
  private closed = false;
  private rest?: NodeJS.Timeout;

  constructor(options: {
    core: Pick<Core, 'call'>;
    helper: Pick<ComputerHelper, 'call' | 'stop' | 'running'>;
    nameOf: (agent: string) => string;
    tell: (news: AppNews) => void;
    /** Reads the icon of the app at this place. */
    iconOf?: (path: string) => Promise<string>;
    /** Without it an agent can use a second copy of GateRook only after the person has started one. */
    copy?: Copy;
  }) {
    this.core = options.core;
    this.helper = options.helper;
    this.nameOf = options.nameOf;
    this.tell = options.tell;
    this.iconOf = options.iconOf ?? (async () => '');
    this.copy = options.copy;
  }

  /** One open request to the core for as long as the application runs. Its answers bring actions and what has ended. */
  async listen(): Promise<void> {
    for (let failures = 0; !this.closed; ) {
      try {
        const news = (await this.core.call('private.computer.next', { version: this.version })) as News;
        failures = 0;
        this.version = news.version;
        for (const [id, { stop }] of this.working) if (!news.running.includes(id)) stop.abort('The action was cancelled.');
        for (const run of [...this.uses.keys()]) if (!news.using.includes(run)) this.release(run);
        for (const command of news.commands) void this.work(command);
      } catch {
        // Without the core nobody can say what is still allowed.
        if (++failures > 2) this.end('GateRook lost the connection to its core.');
        await pause(Math.min(5000, 250 * failures));
      }
    }
  }

  private end(reason: string): void {
    for (const { stop } of this.working.values()) stop.abort(reason);
    for (const run of [...this.uses.keys()]) this.release(run);
  }

  close(): void {
    this.closed = true;
    this.end('GateRook was closed.');
    clearTimeout(this.rest);
    this.helper.stop();
  }

  private async work(command: AppCommand): Promise<void> {
    const stop = new AbortController();
    this.working.set(command.id, { run: command.run, stop });
    clearTimeout(this.rest);
    const late = setTimeout(
      () => stop.abort('The app did not answer in time. Take a new screenshot before you repeat the action.'),
      Math.max(0, command.deadline - Date.now() - 2000),
    );
    const answer = await this.perform(command, stop.signal).catch((error: unknown): Answer => ({ error: this.explain(error) }));
    clearTimeout(late);
    this.working.delete(command.id);
    this.settle();
    const finish = (reply: Answer) =>
      this.core.call('private.computer.finish', { id: command.run, command: command.id, ...reply });
    // An answer that the core does not accept must not leave the agent waiting. Otherwise nobody waits any more.
    await finish(answer)
      .catch(() => finish({ error: 'GateRook could not pass on the answer. Take a new screenshot before you go on.' }))
      .catch(() => undefined);
  }

  /** The helper has nothing to do between two turns. */
  private settle(): void {
    clearTimeout(this.rest);
    if (this.working.size || this.uses.size || this.closed) return;
    this.rest = setTimeout(() => this.helper.stop(), 60_000);
    this.rest.unref();
  }

  private explain(error: unknown): string {
    if (!(error instanceof HelperRefusal)) return 'GateRook could not do this. Take a new screenshot before you try again.';
    if (error.code !== 'permission') return bounded(error.message);
    // The next request asks macOS again through a new helper.
    this.helper.stop();
    this.unwatched();
    return error.message + ' The developer can change that under Settings, Browser, Computer access. Ask them, and wait for their answer.';
  }

  private async perform(command: AppCommand, signal: AbortSignal): Promise<Answer> {
    const { action, grant, run } = command;
    const { copy } = this;
    if (action === 'request') {
      const { found } = await this.helper.call('resolve', { names: command.apps, copy }, signal);
      return { found: found as unknown[] };
    }
    if (action === 'apps') {
      const reply = await this.helper.call('apps', { copy }, signal);
      return { names: reply['names'] as string[], copy: reply['copy'] as string | undefined };
    }
    if (!grant) throw new HelperRefusal('invalid', 'Nothing was done.');
    if (this.ending.has(run)) throw new HelperRefusal('cancelled', 'The developer ended the access to this app. Nothing was done.');
    const use = this.uses.get(run) ?? { windows: new Map(), grants: new Map() };
    this.uses.set(run, use);
    use.grants.set(grant.key, grant);
    const app = { key: grant.key, bundleId: grant.bundleId, path: grant.path, level: grant.level };
    if (action === 'release') {
      this.free(run, grant, command.window);
      return { text: `GateRook let go of ${grant.name}. It stays allowed.` };
    }
    if (action === 'open' || action === 'windows') {
      const reply = await this.helper.call(action === 'open' ? 'launch' : 'windows', { app, copy }, signal);
      return { text: bounded(String(reply['text'])) };
    }
    const window = command.window ?? use.windows.get(grant.key);
    const taken = [...this.holders].filter(([, holder]) => holder.run !== run).map(([held]) => held);
    if (window !== undefined && taken.includes(window))
      throw new HelperRefusal('busy', 'Another run of GateRook uses this window now. Nothing was done. Wait, or use another window.');
    const own = { app, window, taken, by: this.nameOf(command.agent) };
    const seen = (reply: HelperReply) => this.hold(run, use, grant, reply);
    if (action === 'screenshot') return this.picture(seen(await this.act('capture', { ...own, scale: command.scale, side: TOP }, signal)));
    if (action === 'zoom') {
      const reply = seen(await this.act('zoom', { ...own, region: command.region }, signal));
      return { text: 'The region in full detail. Coordinates still mean the last screenshot.', jpeg: reply.picture!.toString('base64') };
    }
    if (action === 'find') return { text: bounded(String(seen(await this.act('find', { ...own, text: command.text, role: command.role }, signal))['text'])) };
    const steps = action === 'batch' ? command.steps! : [command];
    const done: string[] = [];
    for (const [index, step] of steps.entries()) {
      try {
        const reply = seen(await this.act(step.action, { ...fields(step), ...own, window: window ?? use.windows.get(grant.key) }, signal));
        done.push((steps.length > 1 ? index + 1 + '. ' : '') + String(reply['text']));
      } catch (error) {
        if (steps.length < 2 || !(error instanceof HelperRefusal)) throw error;
        throw new HelperRefusal(error.code, [...done, `Step ${index + 1} failed, and nothing after it was done. ${error.message}`].join('\n'));
      }
    }
    const text = bounded(done.join('\n'));
    if (!command.look) return { text };
    try {
      const look = this.picture(seen(await this.act('capture', { ...own, window: window ?? use.windows.get(grant.key), side: TOP, settle: true }, signal)));
      return { ...look, text: bounded(text + '\n' + look.text) };
    } catch (error) {
      // The action itself was done, for example one that closed the window.
      return { text: bounded(text + '\nThere is no screenshot after it. ' + this.explain(error)) };
    }
  }

  private picture(reply: HelperReply): Answer {
    return { text: bounded(String(reply['text'])), jpeg: reply.picture!.toString('base64') };
  }

  /** Repeats an action on a page of this computer once the core says that the page is not the one for approvals. */
  private async act(op: string, args: object, signal: AbortSignal): Promise<HelperReply> {
    for (;;) {
      const now = Date.now();
      for (const [port, until] of this.ports) if (until < now) this.ports.delete(port);
      try {
        return await this.helper.call(op, { ...args, ports: [...this.ports.keys()] }, signal);
      } catch (error) {
        if (!(error instanceof HelperRefusal) || error.code !== 'port') throw error;
        const port = Number(error.message);
        const { own } = (await this.core.call('private.computer.page', { port })) as { own: boolean };
        if (own || this.ports.has(port))
          throw new HelperRefusal('denied', 'On this page the developer decides about the requests of agents, so no agent can use it. Nothing was done.');
        this.ports.set(port, Date.now() + 60_000);
      }
    }
  }

  // Windows in use

  private hold(run: string, use: Use, grant: AppGrant, reply: HelperReply): HelperReply {
    const window = reply['window'];
    if (typeof window !== 'number' || !this.uses.has(run)) return reply;
    use.windows.set(grant.key, window);
    this.holders.set(window, { run, key: grant.key });
    const title = String(reply['title'] ?? '');
    if (use.current?.window !== window || use.current.title !== title) {
      use.current = { name: grant.name, title, window, grant };
      this.present(run);
      void this.dress(grant);
    }
    this.follow();
    return reply;
  }

  private present(run: string): void {
    const app = this.inUse(run);
    if (app) this.tell({ run, app });
  }

  /** Reads the icon of an app once, and shows it wherever the app is in use by then. */
  private async dress({ path }: AppGrant): Promise<void> {
    if (this.icons.has(path)) return;
    this.icons.set(path, '');
    const icon = await this.iconOf(path).catch(() => '');
    if (!icon) return;
    this.icons.set(path, icon);
    for (const [run, { current }] of this.uses) if (current?.grant.path === path) this.present(run);
  }

  /** Takes windows away from a run and returns them. */
  private let(run: string, which: (key: string, window: number) => boolean, closed = false): number[] {
    const use = this.uses.get(run);
    const freed = [...this.holders].filter(([window, holder]) => holder.run === run && which(holder.key, window));
    for (const [window, { key }] of freed) {
      this.holders.delete(window);
      if (use?.windows.get(key) === window) use.windows.delete(key);
      if (use?.current?.window !== window) continue;
      use.current = undefined;
      this.tell({ run, app: null, ...(closed && { closed }) });
    }
    this.follow();
    return freed.map(([window]) => window);
  }

  /** Lets go of the windows of one app, or of one of them. Another run can go on in its own window of the app. */
  private free(run: string, grant: AppGrant, only?: number): void {
    const windows = this.let(run, (key, window) => key === grant.key && (only === undefined || window === only));
    if (!this.helper.running) return;
    const last = ![...this.holders.values()].some(({ key }) => key === grant.key);
    void this.helper.call('release', { app: this.plain(grant), windows, last }).catch(() => undefined);
  }

  /** The turn of a run is over or its access ended, so its windows are free again. */
  private release(run: string): void {
    const use = this.uses.get(run);
    if (!use) return;
    for (const work of this.working.values()) if (work.run === run) work.stop.abort('Access to this app ended.');
    // The page still has the last window on its card when that one was closed before.
    if (!use.current) this.tell({ run, app: null });
    for (const grant of use.grants.values()) this.free(run, grant);
    this.uses.delete(run);
    this.settle();
  }

  inUse(run: string): AppInUse | null {
    const now = this.uses.get(run)?.current;
    if (!now) return null;
    const icon = this.icons.get(now.grant.path);
    return { name: now.name, title: now.title, window: now.window, ...(icon && { icon }) };
  }

  // What the person sees

  hear(event: HelperEvent): void {
    // A new helper knows nothing of the picture that the page still waits for.
    if (event.event === 'ended') return this.unwatched();
    const run = this.holders.get(event.window)?.run;
    if (!run) return;
    if (event.event === 'gone') return void this.let(run, (_key, window) => window === event.window, true);
    if (event.event === 'pointer')
      return this.tell({ run, pointer: { x: Number(event['x']), y: Number(event['y']), words: String(event['words']).slice(0, 40) } });
    if (event.event !== 'frame' || !event.picture || this.watching?.run !== run || this.watching.window !== event.window) return;
    const number = (name: string) => Number(event[name]);
    this.tell({
      run,
      frame: event.picture.toString('base64'),
      place: {
        width: number('width'),
        height: number('height'),
        left: number('left'),
        top: number('top'),
        across: number('across'),
        down: number('down'),
      },
    });
  }

  /**
   * The page shows the window of a run, at most so many pixels wide and so many times a second. Nothing is sent for a
   * page that shows none.
   */
  watch(run: string | undefined, side = 900, fps = 4): void {
    const { watching } = this;
    if (watching && watching.run === run && watching.side === side && watching.fps === fps) return;
    this.unfollow();
    this.watching = run ? { run, side, fps } : undefined;
    this.follow();
  }

  private unwatched(): void {
    if (this.watching) this.watching.window = undefined;
  }

  private unfollow(): void {
    const window = this.watching?.window;
    if (window === undefined) return;
    this.watching!.window = undefined;
    if (this.helper.running) void this.helper.call('unwatch', { window }).catch(() => undefined);
  }

  private follow(): void {
    const { watching } = this;
    const now = watching && this.uses.get(watching.run)?.current;
    if (!watching || watching.window === now?.window) return;
    this.unfollow();
    if (!now) return;
    watching.window = now.window;
    void this.helper
      .call('watch', { app: this.plain(now.grant), window: now.window, fps: watching.fps, side: watching.side })
      .catch(() => {
        if (watching.window === now.window) watching.window = undefined;
      });
  }

  private plain({ key, bundleId, path, level }: AppGrant) {
    return { key, bundleId, path, level };
  }

  /** Brings the window itself to the front for the person. */
  async front(run: string): Promise<void> {
    const now = this.uses.get(run)?.current;
    if (!now) throw new Error('STALE');
    await this.helper.call('front', { app: this.plain(now.grant), window: now.window });
  }

  // Decisions of the person

  /** The page shows this question now. */
  show(run: string, question: string): void {
    const key = run + ' ' + question;
    if (this.questions.has(key)) return;
    if (this.questions.size > 50) this.questions.clear();
    this.questions.set(key, new ActivationGate());
  }

  /** A click in the first moment can come from another program that watches the screen, or be meant for what was there. */
  async answer(run: string, question: string, choice: string): Promise<void> {
    const key = run + ' ' + question;
    if (!this.questions.get(key)?.ready()) throw new Error('STALE');
    await this.core.call('private.computer.answer', { id: run, question, choice });
    this.questions.delete(key);
  }

  /** Ends the access of a run to every app, at once here and then in the core, which hears of it until it answers. */
  async stop(run: string): Promise<void> {
    this.ending.add(run);
    this.release(run);
    for (let wait = 300; !this.closed; wait = Math.min(wait * 2, 10_000)) {
      try {
        await this.core.call('private.computer.revoke', { id: run });
        break;
      } catch {
        await pause(wait);
      }
    }
    this.ending.delete(run);
  }
}
