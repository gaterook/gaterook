import type { MessageBoxOptions } from 'electron';
import type { Core } from './core.ts';

/** The core's own record of a run. The page supplies only its identifier. */
export interface KnownRun {
  id: string;
  title: string;
  checkouts: { id: string; name: string; base: string; branch: string; direct: boolean }[] | null;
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
  /** Commits from before the reviewed ones that the base branch on GitHub does not have. */
  earlier?: number;
}
const results: Record<string, string> = {
  merge: 'GitHub adds a merge commit to that branch.',
  squash: 'GitHub squashes the commits into one on that branch.',
  rebase: 'GitHub rebases the commits onto that branch.',
};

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

const settings = ['id', 'revision', 'agent', 'model', 'effort', 'fast', 'ultra', 'mode'];

/** What an agent may do without a review: nothing, edit text, or also run commands. */
export const modes: readonly unknown[] = ['manual', 'auto', 'bypass'];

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
 * Checks a change of a run's settings. Automatic edits and commands need the same consent as at the start
 * of a run. The core reads JSON keys in any case, so only the exact names get through.
 */
export async function confirmSettings(
  confirm: Confirm,
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
) {
  const run = known.get(String(input['id']));
  const mode = input['mode'];
  if (
    !run ||
    !Object.keys(input).every((key) => settings.includes(key)) ||
    (mode !== undefined && !modes.includes(mode))
  )
    throw new Error('INVALID_INPUT');
  if (mode === undefined || mode === 'manual') return;
  const bypass = mode === 'bypass';
  await ask(
    confirm,
    bypass ? 'Allow commands without approval for this run?' : 'Allow automatic text edits for this run?',
    [
      run.title,
      ...(run.checkouts ?? [])
        .filter((c) => c.direct)
        .map((c) => 'Original folder: ' + directFolder(c.name, c.base)),
      ...(bypass ? bypassDetail : ['From now on the agent can edit text in this run without asking again.']),
    ],
    bypass ? 'Allow commands' : 'Allow edits',
  );
}

/** Asks before a run's reviewed commits go into a local branch. */
export async function confirmMerge(
  confirm: Confirm,
  input: Record<string, unknown>,
  known: ReadonlyMap<string, KnownRun>,
) {
  const run = known.get(String(input['id']));
  const checkout = run?.checkouts?.find((c) => c.id === input['folder']);
  const target = input['target'];
  if (!run || !checkout || typeof target !== 'string' || !target || target.length > 250)
    throw new Error('INVALID_INPUT');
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
}

/** Asks before a pull request appears on GitHub. The review does not show its earlier commits. */
export async function confirmNewPull(confirm: Confirm, pull: NewPull) {
  const { earlier } = pull;
  await ask(
    confirm,
    'Open a ' + (pull.draft ? 'draft ' : '') + 'pull request as ' + pull.account + '?',
    [
      pull.scope,
      pull.head + ' (' + pull.headSHA + ') → ' + pull.base + ' (' + pull.baseSHA + ')',
      ...(earlier
        ? [
            'It also has ' +
              (earlier === 1 ? '1 earlier commit' : earlier + ' earlier commits') +
              ' that ' +
              JSON.stringify(pull.base) +
              ' on GitHub does not have.',
          ]
        : []),
      pull.title,
      pull.body,
    ],
    'Create pull request',
  );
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
