import { Injectable, signal } from '@angular/core';
import type { AppAsked } from '../model';

/** The window that an agent uses now. */
export interface AppInUse {
  name: string;
  title: string;
  window: number;
}
/** What macOS allows GateRook. It lets no agent use anything. */
export interface Permissions {
  control: boolean;
  screen: boolean;
}
export interface AlwaysAllowed {
  id: string;
  agent: string;
  name: string;
  bundleId: string;
  level: AppAsked['level'];
}
export interface ComputerState {
  on: boolean;
  apps: AlwaysAllowed[];
  permissions: Permissions;
}
/** The size of a picture, and which part of it is the window. A popover can make the picture larger. */
interface Place {
  width: number;
  height: number;
  left: number;
  top: number;
  across: number;
  down: number;
}
interface Pointer {
  x: number;
  y: number;
  words: string;
}
type News =
  | { run: string; app: AppInUse | null }
  | { run: string; pointer: Pointer }
  | { run: string; frame: string; place: Place };
type Bridge = (action: string, payload: object) => Promise<{ error?: string; value?: unknown }>;
interface Desktop {
  workspaceComputer?: Bridge;
  onWorkspaceComputer?: (listener: (news: News) => void) => () => void;
}

export async function computer<T>(action: string, data: object = {}): Promise<T> {
  const api = (window as Window & Desktop).workspaceComputer;
  const reply = api ? await api(action, data) : { error: 'UNAVAILABLE' };
  if (reply.error) throw Object.assign(new Error(reply.error), { code: reply.error });
  return reply.value as T;
}

/** What each level lets an agent do, for the person. */
export const levelWords: Readonly<Record<AppAsked['level'], string>> = {
  view: 'Can only look at its windows',
  click: 'Can look, click and scroll',
  full: 'Can look, click and type',
};
export const missingPermissions = ({ control, screen }: Permissions) =>
  [!control && 'Window control', !screen && 'Screen Recording'].filter((name) => !!name).join(' and ');

/**
 * The app that the agent of the run on screen uses now. The desktop tells about a change, and sends pictures only while
 * one is on screen.
 */
@Injectable({ providedIn: 'root' })
export class Computer {
  private readonly run = signal('');
  private readonly now = signal<AppInUse | null>(null);
  /** The runs whose picture the person folded away. */
  private readonly folds = signal<ReadonlySet<string>>(new Set());
  /** The runs whose window the person opened beside the conversation. */
  private readonly besides = signal<ReadonlySet<string>>(new Set());
  readonly picture = signal<{ src: string; place: Place } | null>(null);
  readonly pointer = signal<Pointer | null>(null);
  /** What the person asked for and did not get. It stays until something else happens to the window. */
  readonly problem = signal('');
  private viewer?: symbol;
  private asked = 0;

  constructor() {
    (window as Window & Desktop).onWorkspaceComputer?.((news) => this.hear(news));
  }

  private hear(news: News) {
    if (news.run !== this.run()) return;
    if ('app' in news) this.use(news.app);
    else if ('pointer' in news) this.pointer.set(news.pointer);
    else this.picture.set({ src: 'data:image/jpeg;base64,' + news.frame, place: news.place });
  }
  private use(app: AppInUse | null) {
    this.asked++;
    this.problem.set('');
    if (app?.window !== this.now()?.window) {
      this.picture.set(null);
      this.pointer.set(null);
    }
    this.now.set(app);
  }

  /** The conversation of this run is on screen. */
  async follow(run: string) {
    if (run !== this.run()) {
      this.run.set(run);
      this.use(null);
    }
    const asked = ++this.asked;
    try {
      const { app } = await computer<{ app: AppInUse | null }>('state', { runId: run });
      // News from meanwhile is newer than this answer.
      if (asked === this.asked) this.use(app);
    } catch {
      // Only a Mac has windows to show.
    }
  }
  /** Nothing tells about this run while its page is closed, so nothing of it is kept. */
  forget(run: string) {
    if (run !== this.run()) return;
    this.run.set('');
    this.use(null);
  }
  app(run: string) {
    return run === this.run() ? this.now() : null;
  }

  folded(run: string) {
    return this.folds().has(run);
  }
  fold(run: string, folded: boolean) {
    this.folds.update((runs) => change(runs, run, folded));
  }
  /** The place beside the conversation shows the window for as long as there is one. */
  beside(run: string) {
    return this.besides().has(run) && !!this.app(run);
  }
  place(run: string, beside: boolean) {
    this.problem.set('');
    this.besides.update((runs) => change(runs, run, beside));
  }

  /** One picture is on screen at a time. The one that goes must not stop the pictures of the next. */
  watch(viewer: symbol, run: string, side: number) {
    this.viewer = viewer;
    void computer('watch', { runId: run, side }).catch(() => undefined);
  }
  leave(viewer: symbol, run: string) {
    if (this.viewer !== viewer) return;
    this.viewer = undefined;
    void computer('watch', { runId: run, side: 0 }).catch(() => undefined);
  }

  /** The person wants the window itself. */
  async front(run: string) {
    this.problem.set('');
    try {
      await computer('front', { runId: run });
    } catch {
      this.problem.set('GateRook could not show this window. It is closed or on another desktop.');
    }
  }
  async stop(run: string) {
    try {
      await computer('stop', { runId: run });
      if (run === this.run()) this.use(null);
    } catch {
      this.problem.set('Could not end the access. Stop the run and try again.');
    }
  }
}

function change(runs: ReadonlySet<string>, run: string, add: boolean): ReadonlySet<string> {
  if (runs.has(run) === add) return runs;
  const next = new Set(runs);
  if (add) next.add(run);
  else next.delete(run);
  return next;
}

/** Where the pointer lies in the picture, in percent. Its words stay inside at the right and at the bottom. */
export function pointerPlace(pointer: Pointer | null, place: Place | undefined) {
  if (!pointer || !place) return null;
  const at = (part: number) => Math.min(100, Math.max(0, part * 100));
  const left = at(place.left + pointer.x * place.across);
  const top = at(place.top + pointer.y * place.down);
  return { left, top, words: pointer.words, start: left > 70, above: top > 85 };
}
