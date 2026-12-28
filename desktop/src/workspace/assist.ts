// What the person agrees to before Assist does more by itself, and before a release leaves. The page asks for it, and the
// question shows what the core has, never what the page says about it.
import type { MessageBoxOptions } from 'electron';
import { bypassDetail } from './review-actions.ts';

type Confirm = (options: MessageBoxOptions) => Promise<{ response: number }>;

const levels = ['ideas', 'review', 'merge', 'autopilot'] as const;
type Level = (typeof levels)[number];
const above = (one: unknown, other: unknown) => levels.indexOf(one as Level) > levels.indexOf(other as Level);

/** The settings as the core has them. */
export interface AssistSettings {
  readonly ready: boolean;
  readonly on: boolean;
  readonly level: Level;
  readonly source: string;
  /** Autopilot also takes its own ideas. */
  readonly own?: boolean;
  readonly guards: readonly string[];
  readonly projects: Readonly<Record<string, { readonly level?: Level }>>;
}
interface Step {
  readonly title: string;
  readonly root: number;
  readonly command: string;
}
export interface KnownRelease {
  readonly project: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly before: string;
  readonly state: string;
  readonly step?: number;
  readonly returning?: boolean;
  readonly steps: readonly Step[];
  readonly back: readonly Step[];
  /** The tickets that are closed once it is out. */
  readonly tickets?: readonly string[];
}

/** The core reads names in any case, so only the exact ones get through. */
const fields: ReadonlySet<string> = new Set([
  'revision',
  'ready',
  'on',
  'level',
  'projects',
  'source',
  'slots',
  'own',
  'guards',
  'tester',
  'keep',
  'kinds',
  'times',
  'hour',
  'hooks',
]);
/** What the person has decided, out of all that the core tells about Assist. It takes nothing else back. */
export const decided = (view: Record<string, unknown>) => Object.fromEntries(Object.entries(view).filter(([name]) => fields.has(name)));
const projectFields: ReadonlySet<string> = new Set(['level', 'tests', 'release', 'unreleased']);

const sources: Readonly<Record<string, string>> = {
  mine: 'tickets in To do that are assigned to you',
  sprint: 'every ticket in To do of the current sprint',
  label: 'tickets in To do with the label autopilot',
};
const guards: Readonly<Record<string, string>> = {
  payments: 'payments and refunds',
  access: 'sign-in and permissions',
  migrations: 'the database schema',
  deleting: 'what deletes data',
  delivery: 'build and deployment',
  large: 'more than 800 lines',
};
const list = (names: readonly string[]) => new Intl.ListFormat('en').format(names);

const small = 'It also fixes up to two small things a day that it has found itself, such as a dead link.';
const works: Readonly<Record<Level, readonly [question: string, detail: (next: AssistSettings) => readonly string[]]>> = {
  ideas: [
    'Let Assist look around by itself?',
    () => [
      'It reads your projects, starts their applications and runs their checks. It changes no files of them.',
      'It reads from your services in GRAI, also on Production, and changes nothing there.',
    ],
  ],
  review: [
    'Let Assist test by itself?',
    () => ['It tests every task in the mode Assist with another connected AI app and has problems fixed. You merge.'],
  ],
  merge: [
    'Let Assist merge by itself?',
    (next) => [
      'It tests every task in the mode Assist and has problems fixed. What passed is merged into the branch that the task started from.',
      small,
      ...waits(next),
    ],
  ],
  autopilot: [
    'Let Assist take new tasks by itself?',
    (next) => [
      `It takes ${sources[next.source] ?? 'tickets in To do'} and moves them to In Progress. It builds and tests them, and what passed is merged into the base branch of the project.`,
      ...(next.own ? ['Once To do is empty, it takes its own ideas.'] : []),
      small,
      ...waits(next),
      'It prepares releases. Only you release.',
    ],
  ],
};
function waits({ guards: kept }: AssistSettings) {
  const names = kept.flatMap((name) => guards[name] ?? []);
  return names.length ? [`Changes to these wait for you: ${list(names)}.`] : ['No kind of change waits for you.'];
}

/** Whoever has turned Assist on at this level has agreed to all that it does with a task. */
export const allowsTasks = ({ ready, on, level }: Pick<AssistSettings, 'ready' | 'on' | 'level'>) => ready && on && above(level, 'ideas');

/** What Assist may do from now on that it could not do before. */
function more(before: AssistSettings, next: AssistSettings) {
  const own = (settings: AssistSettings, id: string) => {
    const level = settings.projects[id]?.level;
    return level && above(settings.level, level) ? level : settings.level;
  };
  const raised = Object.keys({ ...before.projects, ...next.projects }).some((id) => above(own(next, id), own(before, id)));
  const less = before.guards.filter((name) => !next.guards.includes(name));
  return {
    works: (next.ready && !before.ready) || above(next.level, before.level) || raised,
    takes: next.level === 'autopilot' && (next.source !== before.source || (!!next.own && !before.own)),
    less,
  };
}

/**
 * Checks new settings of Assist. Whatever lets it do more needs a click of the person in the window, and their yes to a
 * question of the system. Anything else counts at once.
 */
export async function confirmAssist(
  confirm: Confirm,
  attended: () => boolean,
  before: AssistSettings,
  input: Record<string, unknown>,
) {
  const projects = input['projects'];
  if (
    !Object.keys(input).every((name) => fields.has(name)) ||
    !levels.includes(input['level'] as Level) ||
    !Array.isArray(input['guards']) ||
    !projects ||
    typeof projects !== 'object' ||
    Array.isArray(projects) ||
    !Object.values(projects).every(
      (one) => one && typeof one === 'object' && Object.keys(one).every((name) => projectFields.has(name)),
    )
  )
    throw new Error('INVALID_INPUT');
  const next = input as unknown as AssistSettings;
  const { works: asks, takes, less } = more(before, next);
  if (!asks && !takes && !less.length) return input;
  if (!attended()) throw new Error('DENIED');
  const [question, detail] = works[next.level];
  const removed = less.length ? [`From now on it also merges changes to ${list(less.map((name) => guards[name] ?? name))}.`] : [];
  const { response } = await confirm({
    message: asks || takes ? question : 'Let Assist merge these changes as well?',
    detail: [...removed, ...detail(next), ...(asks ? bypassDetail : [])].join('\n'),
    buttons: ['Cancel', asks || takes ? 'Turn on' : 'Allow'],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) throw new Error('CANCELLED');
  return input;
}

const actions: ReadonlySet<string> = new Set(['prepare', 'tick', 'answer', 'start', 'back']);
const actionFields: ReadonlySet<string> = new Set(['project', 'id', 'action', 'row', 'done', 'text']);

/**
 * Checks what the person does on the page of a release. The commands that release it, or take it back, stand word for
 * word in a question of the system, and they come from the core.
 */
export async function confirmRelease(
  confirm: Confirm,
  attended: () => boolean,
  releases: () => Promise<readonly KnownRelease[]>,
  input: Record<string, unknown>,
) {
  const { action, project, id } = input;
  if (!Object.keys(input).every((name) => actionFields.has(name)) || typeof action !== 'string' || !actions.has(action))
    throw new Error('INVALID_INPUT');
  if (action !== 'start' && action !== 'back') return input;
  if (!attended()) throw new Error('DENIED');
  const release = (await releases()).find((one) => one.project === project && one.id === id && !!id);
  if (!release) throw new Error('STALE');
  const back = action === 'back';
  const { name, version, before, state, step = 0, returning = false, tickets = [] } = release;
  const after = tickets.length
    ? 'Afterwards its tickets move to Done, and Assist looks at Production for 30 minutes and changes nothing there.'
    : 'Afterwards Assist looks at Production for 30 minutes and changes nothing there.';
  const from = state === 'stopped' && step && returning === back ? step - 1 : 0;
  const steps = (back ? release.back : release.steps).slice(from);
  if (!steps.length) throw new Error('STALE');
  const { response } = await confirm({
    message: back ? `Roll back ${name}${before ? ' to ' + before : ''}?` : `Release ${name} ${version} to Production?`,
    detail: [
      'GateRook runs these commands with your user rights, one after the other, in a clean checkout of the commit that was checked:',
      ...steps.map(({ command }, at) => `${from + at + 1}. ${command}`),
      back ? 'What the release has changed in databases stays.' : after,
    ].join('\n'),
    buttons: ['Cancel', back ? 'Roll back' : 'Release'],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) throw new Error('CANCELLED');
  return input;
}
