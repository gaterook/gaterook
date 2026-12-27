import { Injectable, computed, inject, signal } from '@angular/core';
import { request } from '../client';
import type { Choice } from '../model';
import { Notices } from '../notices';
import { TicketsStore } from '../tickets/tickets-store';

/** How far Assist goes by itself. Each level adds to the one before, and no level releases. */
export type Level = 'ideas' | 'review' | 'merge' | 'autopilot';
export const levels: Readonly<Record<Level, readonly [name: string, icon: string, hint: string]>> = {
  ideas: ['Ideas', 'lightbulb', 'Finds what to improve. You start the work.'],
  review: ['Review', 'git-pull-request', 'Builds and tests what you start. You merge.'],
  merge: ['Merge', 'git-merge', 'Merges what passed its tests. You release.'],
  autopilot: ['Autopilot', 'infinity', 'Takes new tasks by itself. You only release.'],
};
export const levelNames = Object.keys(levels) as readonly Level[];
export const includes = (level: Level, other: Level) => levelNames.indexOf(level) >= levelNames.indexOf(other);

/** Which new tasks Autopilot takes. */
export type Source = 'mine' | 'sprint' | 'label';
export const sources: Readonly<Record<Source, readonly [name: string, hint: string]>> = {
  mine: ['Assigned to me', 'Tickets in To do that are yours'],
  sprint: ['The current sprint', 'Everything in To do there, in Jira'],
  label: ['With the label autopilot', 'You mark each ticket yourself'],
};

/** What Assist looks for. */
export type Kind = 'broken' | 'slow' | 'unfinished' | 'coming' | 'better';
export const kinds: Readonly<Record<Kind, readonly [name: string, icon: string, hint: string]>> = {
  broken: ['Broken', 'bug', 'Errors, failing requests, dead links and wrong results'],
  slow: ['Slow', 'gauge', 'Pages and queries that got slower'],
  unfinished: ['Unfinished', 'list-todo', 'Missing tests, empty states, old flags and stuck tickets'],
  coming: ['Coming up', 'calendar-clock', 'Certificates, known holes and versions near their end'],
  better: ['Better', 'sparkles', 'Accessibility, search previews and ideas for features'],
};
export const kindNames = Object.keys(kinds) as readonly Kind[];

/** The changes that the person merges themselves. */
export type Guard = 'payments' | 'access' | 'migrations' | 'deleting' | 'delivery' | 'large';
export const guards: Readonly<Record<Guard, string>> = {
  payments: 'Payments and refunds',
  access: 'Sign-in and permissions',
  migrations: 'Database migrations',
  deleting: 'Deleting data',
  delivery: 'Build and deployment',
  large: 'More than 800 lines',
};
export const guardNames = Object.keys(guards) as readonly Guard[];

export interface AssistedProject {
  /** Assist goes no further than this here. */
  readonly level?: Level;
  /** How it is tested and released, in the words of the person. */
  readonly tests?: string;
  readonly release?: string;
  /** GateRook has nothing to do with its releases. */
  readonly unreleased?: boolean;
}
/** What the person has decided about Assist. */
export interface AssistSettings {
  readonly revision: number;
  /** The questions of the first start are answered. */
  readonly ready: boolean;
  readonly on: boolean;
  readonly level: Level;
  readonly projects: Readonly<Record<string, AssistedProject>>;
  readonly source: Source;
  readonly slots: number;
  /** Autopilot also takes its own ideas. */
  readonly own: boolean;
  readonly guards: readonly Guard[];
  /** The app that tests. Without one it is another app than the work was written with. */
  readonly tester: Choice;
  /** The part of a plan that stays for the person, in percent. */
  readonly keep: number;
  readonly kinds: readonly Kind[];
  readonly since?: string;
  /** When it began to build and test what the person starts. */
  readonly raised?: string;
}
/** A ticket that waits for Autopilot. */
export interface QueuedTicket {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly project: string;
  /** The person does this one themselves. */
  readonly kept?: boolean;
  readonly why?: string;
}
export interface ReleaseStep {
  readonly title: string;
  readonly root: number;
  readonly command: string;
}
export interface ReleaseCheck {
  readonly title: string;
  readonly result: string;
  readonly failed?: boolean;
}
export type ReleaseState =
  | ''
  | 'preparing'
  | 'ready'
  /** Nobody has written down how the project is released. */
  | 'asks'
  /** The merged work fails its checks. */
  | 'broken'
  | 'sending'
  | 'stopped'
  | 'out'
  /** Something got worse on Production. */
  | 'failing'
  /** The one before it runs again. */
  | 'back';
export interface Release {
  readonly project: string;
  readonly name: string;
  readonly id: string;
  readonly state: ReleaseState;
  /** The conversation in which it was prepared. */
  readonly run?: string;
  readonly before: string;
  readonly version: string;
  readonly changes: readonly { readonly title: string; readonly ref?: string; readonly look?: string }[];
  readonly todo: readonly { readonly title: string; readonly why: string }[];
  readonly ticked: readonly number[];
  readonly checks: readonly ReleaseCheck[];
  readonly notes: readonly string[];
  readonly steps: readonly ReleaseStep[];
  readonly back: readonly ReleaseStep[];
  readonly question: string;
  /** The runs whose work goes out. */
  readonly tasks: readonly string[];
  /** Their tickets, which are closed once it is out. */
  readonly tickets: readonly string[];
  readonly prepared?: string;
  /** The command at work, or the one that failed. The first is 1. */
  readonly step?: number;
  readonly returning?: boolean;
  readonly why?: string;
  readonly log?: string;
  readonly out?: string;
  readonly looks?: number;
  /** What Assist saw on Production since. */
  readonly seen: readonly ReleaseCheck[];
  readonly fix?: string;
}
export interface AssistView extends AssistSettings {
  /** Why Autopilot takes nothing new. */
  readonly held?: string;
  readonly queue: readonly QueuedTicket[];
  readonly releases: readonly Release[];
  /** The tickets that have got another status from Assist. */
  readonly moved: readonly { readonly id: string; readonly status: string }[];
}

/** The page of a release. */
export const releasePath = ({ project }: Pick<Release, 'project'>) => 'release/' + encodeURIComponent(project);

/** The name of a release, with its version once it has one. */
export const releaseName = ({ name, version }: Pick<Release, 'name' | 'version'>) => [name, version].filter(Boolean).join(' ');

/** What a release needs from the person: a title and why, the most urgent one first. Empty while it needs nothing. */
export function needOf(release: Release): { readonly title: string; readonly text: string } | undefined {
  const { state, name, why = '', question, changes, tasks, todo, ticked, fix } = release;
  const known = releaseName(release);
  switch (state) {
    case 'failing':
      return { title: known + ' causes errors', text: why };
    case 'stopped':
      return { title: `The release of ${name} stopped`, text: why };
    case 'asks':
      return { title: question || `How is ${name} released?`, text: `For the next release of ${name}` };
    case 'broken':
      // Autopilot has it repaired.
      return fix ? undefined : { title: name + ' fails its checks', text: why };
    case 'ready': {
      const count = changes.length || tasks.length;
      const left = todo.length - ticked.length;
      const parts = [
        `${count} ${count === 1 ? 'change' : 'changes'}, tested`,
        left > 0 ? `${left} ${left === 1 ? 'thing' : 'things'} only you can do` : '',
      ];
      return { title: 'Release ' + known, text: parts.filter(Boolean).join(' · ') };
    }
  }
  return undefined;
}

/** So long the window looks more often after the person has changed something. */
const SETTLES = 20_000;

/** What Assist does and what the person has decided about it. The core keeps all of it. */
@Injectable({ providedIn: 'root' })
export class AssistStore {
  readonly view = signal<AssistView | undefined>(undefined);
  /** The window with the questions of the first start, or the one that turns on Autopilot, has to open. */
  readonly asks = signal<'setup' | 'autopilot' | undefined>(undefined);
  private readonly tickets = inject(TicketsStore);
  private readonly notices = inject(Notices);
  private version = 0;
  private asked = 0;
  /** When the person last changed something here. */
  private touched = 0;
  readonly on = computed(() => !!this.view()?.on);
  /** Autopilot takes new tasks. */
  readonly takes = computed(() => this.on() && this.view()?.level === 'autopilot');

  /** How far Assist goes in a project, or in general. */
  levelOf(project = ''): Level {
    const { level = 'ideas', projects } = this.view() ?? {};
    const own = projects?.[project]?.level;
    return own && !includes(own, level) ? own : level;
  }
  reaches(level: Level, project = '') {
    return this.on() && includes(this.levelOf(project), level);
  }
  /** The releases that need the person. One that went wrong comes first. */
  readonly waiting = computed(() => {
    const rows = (this.on() ? this.view()!.releases : []).flatMap((release) => {
      const need = needOf(release);
      return need ? [{ release, ...need, failing: release.state === 'failing' }] : [];
    });
    return rows.sort((a, b) => Number(b.failing) - Number(a.failing));
  });
  /** The release that takes merged work to Production, as long as it is not there. */
  releaseOf(run?: { readonly id?: string }) {
    const id = run?.id;
    if (!id || !this.on()) return undefined;
    return this.view()!.releases.find(({ state, tasks }) => !['out', 'failing', 'back'].includes(state) && tasks.includes(id));
  }
  /** How many tickets Autopilot takes before this one. Nothing for one that it does not take. */
  turnOf(ticket: string) {
    if (!this.takes()) return undefined;
    const at = this.view()!.queue.filter(({ kept }) => !kept).findIndex(({ id }) => id === ticket);
    return at < 0 ? undefined : at;
  }

  /** The core has just heard something from the person, so more can happen at any moment. */
  stirs() {
    return this.on() && Date.now() - this.touched < SETTLES;
  }
  /** Reads everything again when the core says that something is new. */
  async follow(version = 0) {
    if (version === this.version) return;
    this.version = version;
    await this.read();
  }
  async read() {
    const asked = ++this.asked;
    const view = await request<AssistView>('assist.get');
    // An older answer that comes late would bring back what has changed since.
    if (asked === this.asked) this.show(view);
  }
  /** The system asks the person before anything that lets Assist do more. */
  async save(change: Partial<AssistSettings>) {
    const { held: _held, queue: _queue, releases: _releases, moved: _moved, since: _since, raised: _raised, ...settings } = this.view()!;
    this.take(await request<AssistView>('assist.save', { ...settings, ...change }));
  }
  /** Puts a ticket first, keeps it for the person, or gives it back to Autopilot. */
  async place(ticket: string, place: 'first' | 'keep' | 'let') {
    this.take(await request<AssistView>('assist.take', { ticket, place }));
  }
  async act(release: Release, action: 'prepare' | 'tick' | 'answer' | 'start' | 'back', more: object = {}) {
    const { project, id } = release;
    this.take(await request<AssistView>('assist.release', { project, id, action, ...more }));
  }
  private take(view: AssistView) {
    this.asked++;
    this.touched = Date.now();
    this.show(view);
  }
  private show(view: AssistView) {
    const before = this.view();
    this.view.set(view);
    if (!before) return;
    // The lists have an older status of these.
    const known = new Set(before.moved.map(({ id, status }) => id + status));
    void this.tickets.follow(view.moved.filter(({ id, status }) => !known.has(id + status)).map(({ id }) => id));
    // Each state of a release is told once, and only while the window is not in front.
    for (const { release, title, text } of this.waiting()) {
      const { id, run, state } = release;
      if (run && !before.releases.some((old) => old.id === id && old.state === state)) this.notices.show({ id: run }, title, text);
    }
  }
}
