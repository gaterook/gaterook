import type { MessageBoxOptions } from 'electron';
import type { Core } from './core.ts';

/** The core's own record of a run. The page supplies only its identifier. */
export interface KnownRun {
  id: string;
  title: string;
  mode: string;
  revision: number;
  checkouts: { id: string; name: string; base: string; branch: string; direct: boolean }[] | null;
}
/** A repository as the page selects it for a run. */
interface Selection {
  id: string;
  base: string;
  head: string;
  direct: boolean;
}
type Confirm = (options: MessageBoxOptions) => Promise<{ response: number }>;

/** The pull request as GitHub has it now. Its texts come from other people. */
interface OpenedPull {
  number: number;
  state: string;
  draft: boolean;
  scope: string;
  account: string;
  title: string;
  head: string;
  headSHA: string;
  base: string;
  method?: string;
}
/** A pull request that the core prepared from the reviewed commit. */
export interface NewPull {
  scope: string;
  account: string;
  title: string;
  body: string;
  draft: boolean;
  head: string;
  headSHA: string;
  base: string;
  baseSHA: string;
  /** The open pull request that the branch already has, or 0. */
  number: number;
  /** GitHub does not have the reviewed commit on this branch yet. */
  push?: boolean;
  /** Commits from before the reviewed ones that the base branch on GitHub does not have. */
  earlier?: number;
}
const results: Record<string, string> = {
  merge: 'GitHub adds a merge commit to that branch.',
  squash: 'GitHub squashes the commits into one on that branch.',
  rebase: 'GitHub rebases the commits onto that branch.',
};

/** The runs as the core had them last. A snapshot can arrive after a change that it does not have yet. */
export function latest(known: ReadonlyMap<string, KnownRun>, runs: KnownRun[]) {
  return new Map(
    runs.map((run) => {
      const had = known.get(run.id);
      return [run.id, had && had.revision > run.revision ? had : run];
    }),
  );
}

/**
 * The run that a question is about. The core reads JSON keys in any case, so only the exact names get
 * through. It refuses a change when the settings of the run are newer than the revision that the page
 * names. A revision from after the last answer could therefore hide what the question leaves out.
 */
function described(
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
  names: readonly string[],
) {
  const run = known.get(String(input['id']));
  const { revision } = input;
  if (!run || typeof revision !== 'number' || !Object.keys(input).every((key) => names.includes(key)))
    throw new Error('INVALID_INPUT');
  if (revision > run.revision) throw new Error('STALE');
  return run;
}

async function ask(confirm: Confirm, message: string, detail: string[], action: string) {
  const answer = await confirm({
    message,
    detail: detail.join('\n'),
    buttons: ['Cancel', action],
    defaultId: 0,
    cancelId: 0,
  });
  if (answer.response !== 1) throw new Error('CANCELLED');
}

/** Rebuilds the selected repositories. The core reads JSON keys in any case, so no other key may pass. */
export function selections(value: unknown): Selection[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('INVALID_INPUT');
  return value.map((row) => {
    if (
      !row ||
      typeof row.id !== 'string' ||
      typeof row.base !== 'string' ||
      typeof row.head !== 'string' ||
      typeof row.direct !== 'boolean'
    )
      throw new Error('INVALID_INPUT');
    return { id: row.id, base: row.base, head: row.head, direct: row.direct };
  });
}

/**
 * Whether the person has let an agent work in this mode before. No run gets the mode without the native question,
 * and the core names the runs, so the page has no say in this.
 */
function allowedBefore(mode: unknown, known: ReadonlyMap<string, KnownRun>) {
  return [...known.values()].some((run) => run.mode === mode || run.mode === 'bypass');
}

/**
 * Asks before an agent edits original folders. Whether it may edit text or run commands without asking is a question
 * of the first time only. Later runs start in the mode that the person has chosen for them.
 */
export async function confirmEdits(
  confirm: Confirm,
  direct: Selection[],
  mode: unknown,
  path: (id: string) => Promise<unknown>,
  known: ReadonlyMap<string, KnownRun>,
) {
  const first = mode !== 'manual' && !allowedBefore(mode, known);
  if (!direct.length && !first) return;
  const folders = await Promise.all(direct.map(async (c) => directFolder(await path(c.id), c.base)));
  if (first && mode === 'bypass') {
    const originals = folders.map((folder) => 'Original folder: ' + folder);
    return ask(confirm, allowCommands, [...originals, ...bypassDetail, askedOnce], 'Allow commands');
  }
  await ask(
    confirm,
    direct.length ? 'Allow direct edits in the original folders?' : 'Allow automatic text edits?',
    [
      ...folders,
      mode === 'manual'
        ? 'Each edit requires your approval.'
        : mode === 'bypass'
          ? 'The agent can edit text and run commands there without asking again.'
          : 'The agent can edit text without asking again during this run.',
      ...(first ? [askedOnce] : []),
    ],
    'Allow edits',
  );
}

const repositories = ['id', 'revision', 'checkouts'];

/** What an agent may do without a review: nothing, edit text, or also run commands. */
export const modes: readonly unknown[] = ['manual', 'auto', 'bypass'];

const allowCommands = 'Allow commands without approval?';
const askedOnce = 'GateRook asks this once. Later runs in this mode start without this question.';

/** What Bypass opens, for the native question. */
export const bypassDetail = [
  'The agent can edit text and run shell commands without asking again.',
  'Commands run with your user rights, also outside the working folder and on the network. They can change or delete your files and read keys and sign-ins of other tools.',
  'The private data of GateRook and GRAI stays closed to them. Services still follow their approvals in GRAI.',
];

/** A folder that an agent changes directly, for a native question. Without Git there is no way back. */
export function directFolder(name: unknown, base: string) {
  return JSON.stringify(name) + ' · ' + (base ? JSON.stringify(base) : 'no Git, so changes cannot be undone');
}

/**
 * Checks a change of a run's repositories. An original folder that the run does not have yet
 * needs the same consent as at its start. The core takes it only for the folders named here.
 */
export async function confirmRepositories(
  confirm: Confirm,
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
  path: (id: string) => Promise<unknown>,
) {
  const run = described(input, known, repositories);
  const checkouts = selections(input['checkouts']);
  const added = checkouts.filter((c) => c.direct && !run.checkouts?.some((own) => own.id === c.id));
  if (added.length) await confirmEdits(confirm, added, run.mode, path, known);
  return { ...input, checkouts, confirmed: added.map((c) => c.id) };
}

const settings = ['id', 'revision', 'agent', 'model', 'effort', 'fast', 'ultra', 'mode'];

/**
 * Checks a change of a run's settings. Automatic edits and commands need the same consent as at the start of a run.
 * An original folder has no worktree around it, so a run with one asks each time.
 */
export async function confirmSettings(
  confirm: Confirm,
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
) {
  const run = described(input, known, settings);
  const mode = input['mode'];
  if (mode !== undefined && !modes.includes(mode)) throw new Error('INVALID_INPUT');
  if (mode === undefined || mode === 'manual') return;
  const bypass = mode === 'bypass';
  const originals = (run.checkouts ?? []).filter((c) => c.direct);
  const first = !allowedBefore(mode, known);
  if (!originals.length && !first) return;
  await ask(
    confirm,
    bypass ? allowCommands : 'Allow automatic text edits?',
    [
      run.title,
      ...originals.map((c) => 'Original folder: ' + directFolder(c.name, c.base)),
      ...(bypass ? bypassDetail : ['From now on the agent can edit text in this run without asking again.']),
      ...(first ? [askedOnce] : []),
    ],
    bypass ? 'Allow commands' : 'Allow edits',
  );
}

/**
 * A deleted run cannot come back. The person confirms it with a press in the window that names the run and the work that
 * is lost with it. The preload tells whether it saw this press. Without one the question comes from here.
 */
export async function confirmDeletion(
  confirm: Confirm,
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
  pressed: boolean,
) {
  const run = described(input, known, ['id', 'revision', 'unsaved']);
  const { revision, unsaved = false } = input;
  if (typeof unsaved !== 'boolean') throw new Error('INVALID_INPUT');
  if (!pressed)
    await ask(
      confirm,
      'Delete this conversation?',
      [
        run.title,
        'It is deleted for good.',
        ...(run.checkouts?.some((c) => !c.direct) ? ['Its worktrees go with it. Commits stay on their branches.'] : []),
        ...(unsaved ? ['Work that is not committed is lost.'] : []),
      ],
      'Delete',
    );
  return { id: run.id, revision, unsaved };
}

/**
 * The merges that the person has just confirmed in the window of the app. The preload saw the press of the button and
 * what the window named then. Each of them counts once and for a few minutes, because GateRook commits and checks the
 * work first. The next press takes the place of the last one.
 */
export class MergePermit {
  private run = '';
  private targets = new Map<unknown, unknown>();
  private until = 0;
  grant({ id, targets }: { id?: unknown; targets?: unknown }, now = Date.now()) {
    if (typeof id !== 'string' || !targets || typeof targets !== 'object') throw new Error('INVALID_INPUT');
    this.run = id;
    this.targets = new Map(Object.entries(targets));
    this.until = now + 5 * 60_000;
  }
  spend(run: string, folder: string, target: string, now = Date.now()) {
    if (now > this.until || run !== this.run || this.targets.get(folder) !== target) return false;
    return this.targets.delete(folder);
  }
}

/**
 * Makes sure that the person wants a run's reviewed commits in a local branch. Without a press of the button that named
 * this merge the system asks. Returns the request for the core.
 */
export async function confirmMerge(
  confirm: Confirm,
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
  permit: MergePermit,
) {
  const run = known.get(String(input['id']));
  const checkout = run?.checkouts?.find((c) => c.id === input['folder']);
  const target = input['target'];
  if (!run || !checkout || typeof target !== 'string' || !target || target.length > 250)
    throw new Error('INVALID_INPUT');
  // The core reads JSON keys in any case, so nothing else from the page gets through.
  const merge = { id: run.id, folder: checkout.id, digest: input['digest'], target };
  if (permit.spend(merge.id, merge.folder, target)) return merge;
  await ask(
    confirm,
    'Merge the reviewed commits into ' + JSON.stringify(target) + '?',
    [
      run.title,
      JSON.stringify(checkout.name) + ' · ' + JSON.stringify(checkout.branch),
      'A branch with newer work gets a merge commit. Nothing is pushed.',
    ],
    'Merge',
  );
  return merge;
}

/**
 * Asks before a pull request appears on GitHub, and before GateRook pushes the branch for it. The
 * question shows what the core prepared, because the page could describe something else. Returns the
 * request for the core.
 */
export async function confirmNewPull(confirm: Confirm, input: Record<string, unknown>, pull: NewPull) {
  const { number, earlier, push = false } = pull;
  // A pull request that is open already only gets the commits. Its text stays as it is on GitHub.
  const update = push && number > 0;
  const kind = (pull.draft ? 'draft ' : '') + 'pull request';
  const action = update
    ? 'Update pull request #' + number + ' with the latest changes'
    : (push ? 'Push the branch and open a ' : 'Open a ') + kind;
  const details = [
    pull.scope,
    pull.head + ' (' + pull.headSHA + ') → ' + pull.base + ' (' + pull.baseSHA + ')',
  ];
  if (push)
    details.push(
      'GateRook pushes this commit to ' +
        JSON.stringify(pull.head) +
        ' on GitHub. Git hooks such as pre-push do not run.',
    );
  // The review does not show these.
  if (earlier)
    details.push(
      'The branch also has ' +
        (earlier === 1 ? '1 earlier commit' : earlier + ' earlier commits') +
        ' that ' +
        JSON.stringify(pull.base) +
        ' on GitHub does not have.',
    );
  details.push(pull.title);
  if (!update) details.push(pull.body);
  await ask(
    confirm,
    action + ' as ' + pull.account + '?',
    details,
    update ? 'Update' : push ? 'Push and create' : 'Create pull request',
  );
  // The core reads JSON keys in any case, so nothing else from the page gets through.
  const { id, folder, digest, preview } = input;
  return { id, folder, digest, preview, push };
}

/**
 * Asks before the pull request of a run changes on GitHub. The page names only the run and the
 * folder. The question shows what GitHub has now, and the core acts on exactly that.
 */
export async function confirmPull(
  confirm: Confirm,
  method: 'pull.merge' | 'pull.draft',
  input: Record<string, unknown>,
  core: Pick<Core, 'call'>,
) {
  const { id, folder } = input;
  if (Object.keys(input).length !== 2 || typeof id !== 'string' || typeof folder !== 'string')
    throw new Error('INVALID_INPUT');
  const pull = (await core.call('pull.read', { id, folder })) as OpenedPull;
  if (pull.state !== 'open' || pull.draft) throw new Error('STALE');
  const merge = method === 'pull.merge';
  if (merge && !Object.hasOwn(results, pull.method ?? '')) throw new Error('REFUSED');
  await ask(
    confirm,
    (merge
      ? 'Merge pull request #' + pull.number + ' into ' + JSON.stringify(pull.base)
      : 'Convert pull request #' + pull.number + ' to a draft') +
      ' as ' +
      pull.account +
      '?',
    [
      pull.scope,
      pull.head + ' (' + pull.headSHA + ') → ' + pull.base,
      pull.title,
      ...(merge ? [results[pull.method!]!] : []),
    ],
    merge ? 'Merge pull request' : 'Convert to draft',
  );
  return {
    id,
    folder,
    number: pull.number,
    headSHA: pull.headSHA,
    base: pull.base,
    ...(merge ? { method: pull.method } : {}),
  };
}
