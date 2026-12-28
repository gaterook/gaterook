import { Injectable, computed, inject, signal } from '@angular/core';
import { request } from '../client';
import type { Attachment, Choice } from '../model';
import { Notices } from '../notices';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import type { Saving } from './saving';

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
/** The label that marks a ticket for Autopilot. The core looks for the same one. */
export const AUTOPILOT_LABEL = 'autopilot';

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
export type Guard = 'main' | 'payments' | 'access' | 'migrations' | 'deleting' | 'delivery' | 'large';
export const guards: Readonly<Record<Guard, string>> = {
  main: 'Into main, master or production',
  payments: 'Payments and refunds',
  access: 'Sign-in and permissions',
  migrations: 'Database migrations',
  deleting: 'Deleting data',
  delivery: 'Build and deployment',
  large: 'More than 800 lines',
};
export const guardNames = Object.keys(guards) as readonly Guard[];
/** Autopilot is there to do everything, so only what users get stays with the person until they choose otherwise. */
export const usualGuards = (level: Level): readonly Guard[] => (level === 'autopilot' ? ['main'] : guardNames);
/** Users get what is in such a branch. The core knows the same names. */
export const leads = (branch: string) => ['main', 'master', 'production', 'prod'].includes(branch.toLowerCase());
const same = (one: readonly unknown[], other: readonly unknown[]) => one.length === other.length && one.every((v) => other.includes(v));

/** When Assist looks around by itself. */
export type Times = 'work' | 'daily' | 'asked';
export const times: Readonly<Record<Times, string>> = {
  work: 'After new work, every 4 hours at most',
  daily: 'Once a day',
  asked: 'Only when I ask',
};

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
  /** The app that does the tasks which Assist begins. Without one it is the app that the person used last. */
  readonly worker: Choice;
  /** The app that tests. Without one it is another app than the work was written with. */
  readonly tester: Choice;
  /** The part of a plan that stays for the person, in percent. */
  readonly keep: number;
  readonly kinds: readonly Kind[];
  /** When it looks around by itself, and at which hour once a day. */
  readonly times: Times;
  readonly hour: number;
  readonly hooks: readonly Hook[];
  readonly since?: string;
  /** When it began to build and test what the person starts, and when they turned it off last. */
  readonly raised?: string;
  readonly rested?: string;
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
  /** What they change that a person may want to see, by the ID of the run. GateRook tells it, whatever the plan says. */
  readonly kinds?: Readonly<Record<string, readonly string[]>>;
  /** Their tickets, which are closed once it is out. */
  readonly tickets: readonly string[];
  /** What was merged since it left, and waits for another one. */
  readonly next: readonly string[];
  /** The names of its repositories, which the steps point to. */
  readonly roots: readonly string[];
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
/** A script of the person can ask Assist for a look under this name. */
export interface Hook {
  readonly name: string;
  readonly project: string;
  /** What to look at then, in the words of the person. */
  readonly look?: string;
}
/** The command for a script. Everybody who writes one has curl, and it can say what has happened. */
export const commandOf = (door: string, name: string) =>
  `curl -fsS --unix-socket "${door}" http://gaterook/${name} -d "What happened"`;
/** One thing that is worth the time of the person. Two agents have seen it. */
export interface Idea {
  readonly id: string;
  readonly project: string;
  readonly kind: Kind;
  readonly title: string;
  /** What was seen or measured. */
  readonly fact: string;
  readonly why: string;
  /** What will be true at the end. */
  readonly done: readonly string[];
  /** The page that it is about. */
  readonly url?: string;
  /** There is a picture under its ID. */
  readonly picture?: boolean;
  /** The run whose test has noticed it. */
  readonly beside?: string;
  readonly found: string;
}
/** A page of this computer had the port of an application that is gone, so only its path says where to look. */
export function placeOf({ url = '' }: Idea) {
  const page = URL.parse(url);
  return page && isLocal(page) ? page.pathname + page.search : url;
}
/** An idea in words, the way the core gives it to an agent. */
export const requestOf = (idea: Idea, { title, fact, why, url, done } = idea) =>
  `${title}\n\n${fact}. ${why}${url ? '\n' + placeOf(idea) : ''}\n\nAcceptance criteria\n${done.map((line) => '- ' + line).join('\n')}`;
/** A look around that is at work. */
export interface Round {
  readonly project: string;
  readonly run: string;
  readonly phase: 'looking' | 'checking';
}
export interface AssistView extends AssistSettings {
  /** Why Autopilot takes nothing new. */
  readonly held?: string;
  readonly queue: readonly QueuedTicket[];
  readonly releases: readonly Release[];
  /** The tickets that have got another status from Assist. */
  readonly moved: readonly { readonly id: string; readonly status: string }[];
  /** Where the hooks are heard. */
  readonly door?: string;
  /** The most useful ones first, each kind in its turn. */
  readonly ideas: readonly Idea[];
  /** The kinds that the person kept sending away. */
  readonly quiet: readonly Kind[];
  readonly rounds: readonly Round[];
}
/** What the person decides. The core takes nothing else back. */
const settingNames = [
  ...(['revision', 'ready', 'on', 'level', 'projects', 'source', 'slots', 'own', 'guards'] as const),
  ...(['worker', 'tester', 'keep', 'kinds', 'times', 'hour', 'hooks'] as const),
] satisfies readonly (keyof AssistSettings)[];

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

const isLocal = ({ hostname }: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
/** The same page on this computer can have another port with each start. */
function pageOf(address = '') {
  const url = URL.parse(address);
  if (!url || !/^https?:$/.test(url.protocol)) return '';
  return (isLocal(url) ? 'here' : url.host) + url.pathname.replace(/\/$/, '');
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
  private taken = 0;
  /** When the person last changed something here. */
  private touched = 0;
  readonly on = computed(() => !!this.view()?.on);
  /** Autopilot takes new tasks. */
  readonly takes = computed(() => this.on() && this.view()?.level === 'autopilot');
  /** The person marks the tickets for Autopilot, also while Assist is off for a moment. */
  readonly marks = computed(() => {
    const { ready, level, source } = this.view() ?? {};
    return !!ready && level === 'autopilot' && source === 'label';
  });

  /** How far Assist goes in a project, or in general. */
  levelOf(project = ''): Level {
    const { level = 'ideas', projects } = this.view() ?? {};
    const own = projects?.[project]?.level;
    return own && !includes(own, level) ? own : level;
  }
  reaches(level: Level, project = '') {
    return this.on() && includes(this.levelOf(project), level);
  }
  /** Whether tested work is merged by itself. Until the person has chosen a level, the mode of a task says so. */
  merges(project = '') {
    return !this.view()?.ready || includes(this.levelOf(project), 'merge');
  }
  /** The releases that need the person. One that went wrong comes first, and it needs them while Assist is off as well. */
  readonly waiting = computed(() => {
    const urgent = ({ state, step }: Release) => state === 'failing' || (state === 'stopped' && !!step);
    const rows = (this.view()?.releases ?? []).filter((release) => this.on() || urgent(release)).flatMap((release) => {
      const need = needOf(release);
      return need ? [{ release, ...need, failing: release.state === 'failing' }] : [];
    });
    return rows.sort((a, b) => Number(b.failing) - Number(a.failing));
  });
  /** The ideas whose tickets are on their way. Nobody has to decide about them any more. */
  private readonly filing = signal<readonly string[]>([]);
  readonly ideas = computed(() => (this.view()?.ideas ?? []).filter(({ id }) => !this.filing().includes(id)));
  /** What the person can decide about where work begins. Autopilot takes its own ideas once it may. */
  readonly proposed = computed(() => (this.takes() && this.view()?.own ? [] : this.ideas()));
  readonly rounds = computed(() => this.view()?.rounds ?? []);
  /** What the test of a run has noticed beside its task. */
  besideOf(run?: { readonly id?: string }) {
    return run?.id ? this.ideas().filter(({ beside }) => beside === run.id) : [];
  }
  /** The ideas about a page, whatever part of it is on screen. */
  ideasAbout(address = '') {
    const page = pageOf(address);
    return page ? this.ideas().filter(({ url }) => pageOf(url) === page) : [];
  }
  /** The release that takes merged work to Production, as long as it is not there. */
  releaseOf(run?: { readonly id?: string }) {
    const id = run?.id;
    if (!id || !this.on()) return undefined;
    return this.view()!.releases.find(
      ({ state, tasks, next }) => next.includes(id) || (!['out', 'failing', 'back'].includes(state) && tasks.includes(id)),
    );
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
  async read(): Promise<void> {
    const [asked, taken] = [++this.asked, this.taken];
    const view = await request<AssistView>('assist.get');
    // A later one is on its way.
    if (asked !== this.asked) return;
    // The person has changed something meanwhile, and nobody knows whether this answer has it already.
    if (taken !== this.taken) return this.read();
    this.show(view);
  }
  /** The system asks the person before anything that lets Assist do more. */
  async save(change: Partial<AssistSettings>) {
    const view = this.view()!;
    const settings = Object.fromEntries(settingNames.map((name) => [name, view[name]]));
    const { level = view.level } = change;
    const guards = level !== view.level && same(view.guards, usualGuards(view.level)) ? { guards: usualGuards(level) } : {};
    this.take(await request<AssistView>('assist.save', { ...settings, ...guards, ...change }));
  }
  /** Full Autopilot is turned on in a window of its own, so that no arrow key starts work by accident. */
  reach(level: Level, saving: Saving) {
    if (level !== 'autopilot') return void saving.run(() => this.save({ level }));
    saving.settle();
    this.asks.set('autopilot');
  }
  /** Puts a ticket first, keeps it for the person, or gives it back to Autopilot. */
  async place(ticket: string, place: 'first' | 'keep' | 'let') {
    this.take(await request<AssistView>('assist.take', { ticket, place }));
  }
  async act(release: Release, action: 'prepare' | 'tick' | 'answer' | 'start' | 'back', more: object = {}) {
    const { project, id } = release;
    this.take(await request<AssistView>('assist.release', { project, id, action, ...more }));
  }
  /** Sends an idea away or brings it back, says that somebody works on it, or looks around now. */
  async actOnIdea(action: 'drop' | 'undo' | 'begin' | 'look', id = '') {
    this.take(await request<AssistView>('assist.idea', { action, ...(id ? { id } : {}) }));
  }
  /** A yes to an idea. An app writes its ticket, and the core creates it where the tickets of the project are. */
  async file({ id }: Idea, agent: string, text = '') {
    this.filing.update((ids) => [...ids, id]);
    try {
      const issue = await request<Issue>('assist.file', { id, agent, text });
      await this.read().catch(() => undefined);
      return issue;
    } finally {
      this.filing.update((ids) => ids.filter((other) => other !== id));
    }
  }
  /** Its picture as a file, which a new ticket takes along unless the person removes it there. */
  pictureOf({ id }: Idea) {
    return request<Attachment>('assist.idea', { action: 'picture', id });
  }
  private take(view: AssistView) {
    this.taken++;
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
