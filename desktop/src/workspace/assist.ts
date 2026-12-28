// What the person agrees to before Assist does more by itself, and before a release leaves. The page asks for it, and the
// question shows what the core has, never what the page says about it.
import type { MessageBoxOptions } from 'electron';
import { bypassDetail, type Consent } from './review-actions.ts';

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
  /** The kinds of ideas that it looks for, and when it does so. */
  readonly kinds: readonly string[];
  readonly times: string;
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
  /** The names of its repositories, which the steps point to. */
  readonly roots?: readonly string[];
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
  'worker',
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
const main = 'main, master or production';
const guards: Readonly<Record<string, string>> = {
  payments: 'payments and refunds',
  access: 'sign-in and permissions',
  migrations: 'the database schema',
  deleting: 'what deletes data',
  delivery: 'build and deployment',
  large: 'more than 800 lines',
};
const list = (names: readonly string[]) => new Intl.ListFormat('en').format(names);

const times: Readonly<Record<string, string>> = { work: 'After new work', daily: 'Once a day', asked: 'When you ask for it' };
/** What it does at every level, as long as it looks for something. */
const looks = ({ kinds, times: when }: AssistSettings) =>
  kinds.length
    ? [
        `${times[when] ?? times['work']}, it looks around in your projects: it starts their applications, runs their checks and reads from your services in GRAI, also on Production. It changes nothing there.`,
      ]
    : [];
const builds = 'It opens the apps that a task has built, and uses their windows without asking.';
const small = 'It also fixes up to two small things a day that it has found itself, such as a dead link.';
const works: Readonly<Record<Level, readonly [question: string, detail: (next: AssistSettings) => readonly string[]]>> = {
  ideas: ['Let Assist look around by itself?', () => []],
  review: [
    'Let Assist test by itself?',
    () => ['It tests every task in the mode Assist with another connected AI app and has problems fixed. You merge.', builds],
  ],
  merge: [
    'Let Assist merge by itself?',
    (next) => [
      'It tests every task in the mode Assist and has problems fixed. What passed is merged into the branch that the task started from.',
      builds,
      small,
      ...waits(next),
    ],
  ],
  autopilot: [
    'Let Assist take new tasks by itself?',
    (next) => [
      `It takes ${sources[next.source] ?? 'tickets in To do'} and moves them to In Progress. It builds and tests them, and what passed is merged into the base branch of the project.`,
      builds,
      ...(next.own ? ['Once To do is empty, it takes its own ideas.'] : []),
      small,
      ...waits(next),
      'It prepares releases. Only you release.',
    ],
  ],
};
function waits({ guards: kept }: AssistSettings) {
  const names = kept.flatMap((name) => guards[name] ?? []);
  return [
    kept.includes('main') ? `Only you merge into ${main}.` : `It also merges into ${main}.`,
    ...(names.length ? [`Changes to these wait for you as well: ${list(names)}.`] : []),
  ];
}

/** Whoever has turned Assist on at this level has agreed to all that it does with a task. */
export const allowsTasks = ({ ready, on, level }: Pick<AssistSettings, 'ready' | 'on' | 'level'>) => ready && on && above(level, 'ideas');

/** How far it goes in a project. */
function levelIn({ level, projects }: AssistSettings, id: unknown) {
  const own = projects[String(id)]?.level;
  return own && above(level, own) ? own : level;
}

/** What the mode Assist does with a task of a project. Until the person has chosen a level, the mode itself says that it merges. */
export function consentTo(settings: AssistSettings, project: unknown): Consent {
  const merges = !settings.ready || !above('merge', levelIn(settings, project));
  return {
    agreed: allowsTasks(settings),
    detail: [
      `After each turn another connected AI app tests the work. The agent fixes what it finds${merges ? ', and tested work is merged into the branch that the task started from.' : '. You merge.'}`,
      ...(merges ? waits(settings) : []),
      builds,
      'Nothing is pushed or released.',
      ...bypassDetail,
    ],
  };
}

/** What Assist may do from now on that it could not do before. */
function more(before: AssistSettings, next: AssistSettings) {
  const everywhere = (next.ready && !before.ready) || above(next.level, before.level);
  const raised = Object.keys({ ...before.projects, ...next.projects }).filter((id) => above(levelIn(next, id), levelIn(before, id)));
  const first = raised.map((id) => levelIn(next, id)).reduce<Level>((one, other) => (above(other, one) ? other : one), 'ideas');
  return {
    works: everywhere || raised.length > 0,
    level: everywhere || !raised.length ? next.level : first,
    // Those that the person had held back, or the only ones that it is about.
    raised: raised.filter((id) => !everywhere || levelIn(before, id) !== before.level),
    everywhere,
    takes: next.level === 'autopilot' && (next.source !== before.source || (!!next.own && !before.own)),
    looks: next.kinds.length > 0 && (!before.kinds.length || (before.times === 'asked' && next.times !== 'asked')),
    less: before.guards.filter((name) => !next.guards.includes(name)),
  };
}

/**
 * Checks new settings of Assist. Whatever lets it do more needs a click of the person in the window, and their yes to a
 * question of the system. Turning it on again needs the click. Anything else counts at once.
 */
export async function confirmAssist(
  confirm: Confirm,
  attended: () => boolean,
  before: AssistSettings,
  sent: Record<string, unknown>,
  /** The names of the projects, by their ID. */
  names: () => Promise<ReadonlyMap<string, string>> = async () => new Map(),
) {
  // The core gets JSON. What the question is about has to be the same, and an object can turn into a word on the way.
  const input = JSON.parse(JSON.stringify(sent)) as Record<string, unknown>;
  const projects = input['projects'];
  if (
    !Object.keys(input).every((name) => fields.has(name)) ||
    !levels.includes(input['level'] as Level) ||
    !Array.isArray(input['guards']) ||
    !Array.isArray(input['kinds']) ||
    !Object.hasOwn(times, String(input['times'])) ||
    !projects ||
    typeof projects !== 'object' ||
    Array.isArray(projects) ||
    !Object.values(projects).every(
      (one) =>
        one &&
        typeof one === 'object' &&
        Object.keys(one).every((name) => projectFields.has(name)) &&
        (!one.level || levels.includes(one.level)),
    )
  )
    throw new Error('INVALID_INPUT');
  const next = input as unknown as AssistSettings;
  const { works: asks, level, raised, everywhere, takes, looks: sees, less } = more(before, next);
  const news = asks || takes || sees || less.length > 0;
  if ((news || (next.on && !before.on)) && !attended()) throw new Error('DENIED');
  if (!news) return input;
  const kinds = less.filter((name) => name !== 'main').map((name) => guards[name] ?? name);
  const detail: string[] = kinds.length ? [`From now on it also merges changes to ${list(kinds)}.`] : [];
  if (less.includes('main')) detail.push(`From now on it also merges into ${main}.`);
  if (raised.length) {
    const known = await names();
    const those = list(raised.map((id) => JSON.stringify(known.get(id) ?? id)));
    detail.push(everywhere ? `It goes further in ${those} as well, where you had held it back.` : `This is about ${those}.`);
  }
  const [question, work] = works[asks || takes || less.length ? level : 'ideas'];
  detail.push(...work(next), ...looks(next));
  if (asks || sees) detail.push(...bypassDetail);
  const turnsOn = asks || takes || sees;
  const { response } = await confirm({
    message: turnsOn ? question : 'Let Assist merge these changes as well?',
    detail: detail.join('\n'),
    buttons: ['Cancel', turnsOn ? 'Turn on' : 'Allow'],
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
  const { name, version, before, state, step = 0, returning = false, tickets = [], roots = [] } = release;
  const after = tickets.length
    ? 'Afterwards its tickets move to Done, and Assist looks at Production for 30 minutes and changes nothing there.'
    : 'Afterwards Assist looks at Production for 30 minutes and changes nothing there.';
  const from = state === 'stopped' && step && returning === back ? step - 1 : 0;
  const steps = (back ? release.back : release.steps).slice(from);
  if (!steps.length) throw new Error('STALE');
  // The same command can stand there for two repositories.
  const place = (root: number) => (roots.length > 1 ? `In ${JSON.stringify(roots[root] ?? '')}: ` : '');
  const { response } = await confirm({
    message: back ? `Roll back ${name}${before ? ' to ' + before : ''}?` : `Release ${name} ${version} to Production?`,
    detail: [
      'GateRook runs these commands with your user rights, one after the other, in a clean checkout of the commit that was checked:',
      ...steps.map(({ command, root }, at) => `${from + at + 1}. ${place(root)}${command}`),
      back ? 'What the release has changed in databases stays.' : after,
    ].join('\n'),
    buttons: ['Cancel', back ? 'Roll back' : 'Release'],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) throw new Error('CANCELLED');
  return input;
}
