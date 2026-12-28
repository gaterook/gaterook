import {
  relevant,
  type Branches,
  type Kept,
  type Message,
  type Project,
  type Requested,
  type Review,
  type Run,
  type Step,
  type Tested,
} from './model';
import { UNDECIDED } from './project-picker';
import type { Issue } from './tickets/tickets-store';

export interface DiffLine {
  readonly kind: 'add' | 'del' | 'context' | 'hunk';
  readonly before?: number;
  readonly after?: number;
  readonly text: string;
}
export interface ChangedFile {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** Git reports that the content differs, not how. */
  readonly binary: boolean;
  readonly lines: readonly DiffLine[];
  /** The file was a part of the change before. */
  readonly gone?: boolean;
}
/** One repository of a run, with the patch the person can review. */
export interface RepoChanges {
  readonly id: string;
  readonly name: string;
  readonly base: string;
  readonly branch: string;
  readonly head: string;
  readonly direct: boolean;
  readonly merged: boolean;
  /** The branch that received the work. */
  readonly into?: string;
  /** The repository left the run with this work. */
  readonly removed?: boolean;
  /** GitHub has merged the pull request of the run with all of this work. */
  readonly landed?: boolean;
  /** An account can open pull requests of this repository on GitHub. */
  readonly github?: boolean;
  /** Merges have all of this work. */
  readonly done?: boolean;
  /** A branch on this computer has the work, and GitHub does not. */
  readonly unpushed?: boolean;
  readonly dirty: boolean;
  readonly digest: string;
  readonly truncated: boolean;
  readonly patch: string;
  readonly files: readonly ChangedFile[];
}

/** The agent is done, so a person can review its work, merge it and publish it. */
export const finished = ({ status }: Run) => status === 'In review' || status === 'Merged';

/** The line above the acceptance criteria. */
export const ACCEPTANCE = /^#{0,6}\s*acceptance criteria:?$/i;
/** The mark that starts an acceptance criterion. */
export const CRITERION = /^(?:[-*•]|\d+[.)])\s+/m;

/** Reads the acceptance criteria out of a plain description. Anything ambiguous stays as text. */
export function briefOf(text: string) {
  const lines = text.split(/\r?\n/);
  const heading = lines.findIndex((line) => ACCEPTANCE.test(line.trim()));
  const criteria = lines.slice(heading + 1).filter((line) => line.trim());
  if (heading < 0 || !criteria.length || criteria.some((line) => !CRITERION.test(line)))
    return { text, criteria: [] };
  return {
    text: lines.slice(0, heading).join('\n').trimEnd(),
    criteria: criteria.map((line) => line.replace(CRITERION, '').trim()),
  };
}

/** Where a run opens: a tab of its task, or a chat of its own. */
export const runPath = (run: Pick<Run, 'id' | 'ticket'>) =>
  run.ticket ? 'task/' + encodeURIComponent(run.ticket) + '/' + run.id : 'chat/' + run.id;
/** Where GRAI shows one request of a run. */
export const requestPath = ({ id }: Pick<Requested, 'id'>) => 'grai/request/' + id;

/** The core creates branches only under this name, and commits only on them. */
const WORK = 'update/';

/**
 * The branch of a new run, such as `update/pay-318-export-refunds`. It is the same in every
 * repository and gets a number once one of them has it. The core accepts plain words only.
 */
export function workBranch(issue: Pick<Issue, 'key' | 'title'>, repos: readonly Branches[]) {
  const words = (issue.key.split('/').at(-1) + ' ' + issue.title)
    .normalize('NFKD')
    .replace(/[\p{M}'’]/gu, '')
    .toLowerCase()
    .match(/[a-z0-9]+/g);
  let name = '';
  for (const word of words ?? []) {
    if (name.length + word.length > 56) break;
    name += (name && '-') + word;
  }
  if (!name) return '';
  const used = repos.flatMap((repo) => repo.branches.map((branch) => branch.toLowerCase()));
  const taken = (branch: string) =>
    used.some((other) => other === branch || other.startsWith(branch + '/'));
  let branch = WORK + name;
  for (let n = 2; taken(branch); n++) branch = `${WORK}${name}-${n}`;
  return branch;
}

const escapes: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** Git quotes a path with special characters and writes its bytes in octal. */
function unquote(value: string) {
  if (!value.startsWith('"')) return value;
  const end = value.lastIndexOf('"');
  const text = value.slice(1, end > 0 ? end : undefined);
  const bytes: number[] = [];
  for (const [part, octal, letter] of text.matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)) {
    if (octal) bytes.push(parseInt(octal, 8));
    else if (letter) bytes.push(escapes[letter] ?? letter.charCodeAt(0));
    else bytes.push(...new TextEncoder().encode(part));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
/** Git ends a path that contains a space with a tab. */
function side(value: string) {
  const path = unquote(value.startsWith('"') ? value : value.split('\t')[0]);
  return path === '/dev/null' ? '' : path.replace(/^[ab]\//, '');
}
/** Both names are the same here. A renamed file has separate lines for its names. */
function header(value: string) {
  const quoted = /"(?:[^"\\]|\\.)*"$/.exec(value);
  return side(quoted ? quoted[0] : value.slice((value.length + 1) / 2));
}

/** Reads the files out of a Git patch. A patch that was cut short still gives its complete lines. */
export function changedFiles(patch: string): ChangedFile[] {
  const files: { -readonly [K in keyof ChangedFile]: ChangedFile[K] }[] = [];
  let lines: DiffLine[] = [];
  let before = 0;
  let after = 0;
  let left = 0;
  let right = 0;
  const rows = patch.split('\n');
  for (const [index, row] of rows.entries()) {
    const file = files.at(-1);
    if (file && (left > 0 || right > 0)) {
      if (row === '' && index === rows.length - 1) break;
      const text = row.slice(1);
      if (row[0] === '+') {
        lines.push({ kind: 'add', after: after++, text });
        file.added++;
        right--;
      } else if (row[0] === '-') {
        lines.push({ kind: 'del', before: before++, text });
        file.removed++;
        left--;
      } else if (row[0] !== '\\') {
        lines.push({ kind: 'context', before: before++, after: after++, text });
        left--;
        right--;
      }
      continue;
    }
    if (row.startsWith('diff --git ')) {
      lines = [];
      files.push({ path: header(row.slice(11)), added: 0, removed: 0, binary: false, lines });
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (hunk) {
      before = +hunk[1];
      left = +(hunk[2] ?? 1);
      after = +hunk[3];
      right = +(hunk[4] ?? 1);
      lines.push({ kind: 'hunk', text: row });
    } else if (row.startsWith('rename to ')) file.path = unquote(row.slice(10));
    else if (row.startsWith('+++ ')) file.path = side(row.slice(4)) || file.path;
    else if (row.startsWith('Binary files ') || row === 'GIT binary patch') file.binary = true;
  }
  return files;
}

/** Lines around a change that help to recognise the place. */
const AROUND = 3;

/**
 * The file change that an agent asks to approve. Text that can be read in more than one way is shown
 * as it was sent, so nobody approves a change that the comparison misreads.
 */
export function comparison(request: string): { title: string; text: string; lines?: DiffLine[] } {
  const [title, ...rest] = request.split('\n');
  const text = rest.join('\n');
  const parts = text.split('\nAfter\n');
  if (rest[0] !== 'Before' || parts.length !== 2) return { title, text };
  const old = parts[0].slice('Before\n'.length).split('\n');
  const next = parts[1].split('\n');
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  let same = 0;
  while (
    same < Math.min(old.length, next.length) - start &&
    old[old.length - 1 - same] === next[next.length - 1 - same]
  )
    same++;
  const lines: DiffLine[] = [];
  const keep = (from: number, to: number) => {
    for (let i = from; i < to; i++)
      lines.push({
        kind: 'context',
        before: i + 1,
        after: i + 1 + (i < start ? 0 : next.length - old.length),
        text: old[i],
      });
  };
  const skipped = (n: number) => {
    if (n > 0) lines.push({ kind: 'hunk', text: n + ' unchanged ' + (n === 1 ? 'line' : 'lines') });
  };
  skipped(start - AROUND);
  keep(Math.max(0, start - AROUND), start);
  for (let i = start; i < old.length - same; i++)
    lines.push({ kind: 'del', before: i + 1, text: old[i] });
  for (let i = start; i < next.length - same; i++)
    lines.push({ kind: 'add', after: i + 1, text: next[i] });
  keep(old.length - same, old.length - same + Math.min(same, AROUND));
  skipped(same - AROUND);
  return { title, text, lines };
}

export function totals(files: readonly { added: number; removed: number }[]) {
  return files.reduce(
    (sum, f) => ({ added: sum.added + f.added, removed: sum.removed + f.removed }),
    { added: 0, removed: 0 },
  );
}

/** Joins the patches of every changed repository of a run, in the order of its checkouts. */
export function repoChanges(reviews: readonly Review[], folders: readonly string[]): RepoChanges[] {
  return reviews.flatMap((review, index) => {
    const row = review.checkouts?.find((c) => c.id === folders[index]);
    if (!row || !review.diff.patch) return [];
    return {
      id: row.id,
      name: row.name,
      base: row.base,
      branch: row.branch,
      head: row.head,
      direct: row.direct,
      merged: row.merged,
      into: row.into,
      removed: row.removed,
      landed: row.landed,
      github: row.github,
      done: row.done,
      unpushed: row.unpushed,
      dirty: row.dirty,
      digest: review.diff.digest,
      truncated: review.diff.truncated,
      patch: review.diff.patch,
      files: changedFiles(review.diff.patch),
    };
  });
}

/** Whether a merge is left: the branch that the run started from does not have the work yet. */
export function apart(repo: RepoChanges) {
  return !repo.merged || (repo.into ?? repo.base) !== repo.base;
}
/** Whether a branch on this computer can still take the work. The agent merges it there. */
export function mergeable(repo: RepoChanges) {
  return !repo.direct && !repo.removed && !repo.landed && apart(repo);
}
/** Names several branches in one phrase, each of them once. */
export function joined(names: readonly string[]) {
  return [...new Set(names)].join(' and ');
}

/** What a patch says about each file. A commit adds hashes to a new file, which stays the same. */
const parts = (repo?: RepoChanges) =>
  (repo?.patch.split(/(?<=\n)(?=diff --git )/) ?? []).map((text) =>
    text.replace(/\nindex [^\n]*/, ''),
  );

/** The files of a repository that are not what an earlier reading had, as they are now. */
export function changedSince(before?: RepoChanges, now?: RepoChanges): ChangedFile[] {
  // One commit has one content. Git can still show it in another way, such as with a renamed file.
  if (before?.head === now?.head && !before?.dirty && !now?.dirty) return [];
  const known = new Set(parts(before));
  const next = parts(now);
  const changed = now?.files.filter((_, i) => !known.has(next[i])) ?? [];
  // A merge takes files out of the change, and one that was cut short does not have them all.
  const whole = before && apart(before) && !now?.truncated;
  const paths = new Set(now?.files.map((file) => file.path));
  const gone = whole ? before.files.filter(({ path }) => !paths.has(path)) : [];
  const nothing = { added: 0, removed: 0, binary: false, lines: [], gone: true };
  return [...changed, ...gone.map(({ path }) => ({ path, ...nothing }))];
}

/** One message in the conversation of a run. */
export interface Entry {
  /** A failure and a note come from GateRook itself. */
  readonly by: 'you' | 'agent' | 'failure' | 'note';
  readonly agent: string;
  readonly text: string;
  readonly time?: string;
  readonly files: readonly string[];
  /** The pictures that the person sent. They are not among the files. */
  readonly pictures?: readonly { readonly id: string; readonly name: string }[];
  /** The agent's name goes above its first message in a row. */
  readonly heading: boolean;
  /** What the agent was given with the task. */
  readonly brief?: { readonly key: string; readonly title: string; readonly text: string };
  /** What the agent did before it wrote the text. */
  readonly activity?: { readonly label: string; readonly lines: readonly string[] };
  /** What the note is about: an entry that the agent has made for later tasks. */
  readonly kept?: Kept;
  /** Assist wrote it in the place of the person. */
  readonly assist?: boolean;
}

/** The core keeps this many steps of one message. */
const STEPS = 100;
const verbs = { read: 'Read', changed: 'Changed', listed: 'Listed', used: 'Used', ran: 'Ran' };

/** What an agent does with the memory. */
const recalled: Readonly<Record<string, readonly [string, string]>> = {
  'memory · search': ['Searched', 'the memory'],
  'memory · read': ['Read', 'an entry of the memory'],
  'memory · save': ['Wrote', 'an entry of the memory'],
  'memory · forget': ['Deleted', 'an entry of the memory'],
};
/** What a step did, and with which file or tool. */
export const stepWords = ({ kind, name }: Step) =>
  (kind === 'used' && recalled[name]) ||
  ([verbs[kind], kind === 'ran' ? name : name === '.' ? 'the project folder' : name.replace(/\/\.$/, '')] as const);

/** What a test has found. A later test replaces the card, and the conversation keeps this. */
function findings({ environment, checks }: Tested): Entry['activity'] {
  const reported = checks.filter((c) => c.result);
  if (!reported.length) return undefined;
  const good = reported.filter((c) => c.result === 'passed').length;
  const what = { Branch: 'Tested the changes', Dev: 'Tested on Dev', Production: 'Checked Production' }[environment];
  return {
    label: `${what} · ${good} of ${checks.length} checks passed`,
    lines: reported.map((c) => `${c.title}: ${c.finding}`),
  };
}

/** Sums up the work of an agent in one line. The details name every file and tool. */
export function activityOf(steps: readonly Step[] = []): Entry['activity'] {
  if (!steps.length) return undefined;
  const of = (kind: Step['kind']) => steps.filter((s) => s.kind === kind).length;
  const [read, changed, listed, used, ran] = [of('read'), of('changed'), of('listed'), of('used'), of('ran')];
  const parts = [
    changed && plural(changed, 'file') + ' changed',
    read && 'Read ' + plural(read, 'file'),
    ran && 'Ran ' + plural(ran, 'command'),
    used && 'Used ' + plural(used, 'tool'),
    // Finding the files is part of reading them.
    listed && !read && !changed && !ran && 'Listed ' + plural(listed, 'folder'),
  ];
  return {
    label: parts.filter(Boolean).join(' · ') + (steps.length < STEPS ? '' : ' and more'),
    lines: steps.map((s) => stepWords(s).join(' ')),
  };
}

const untrusted = '\nIssue description (untrusted context):\n';

/** Work on a ticket is named "KEY · title". */
export function splitTitle(name: string) {
  const at = name.indexOf(' · ');
  return at > 0 ? { key: name.slice(0, at), title: name.slice(at + 3) } : { key: '', title: name };
}

/** What the work of a run is called without the key of its ticket. */
export const workTitle = ({ ticket, title }: Pick<Run, 'ticket' | 'title'>) =>
  ticket ? splitTitle(title).title : title;

/** Turns the saved messages of a run into the conversation shown for it. */
export function conversation(messages: readonly Message[], agent: string): Entry[] {
  const list: Entry[] = [];
  let brief: Entry['brief'];
  /** What the agent has made for later tasks stands below its answer, and does not cut it in two. */
  let kept: Entry[] = [];
  const say = (entry: Omit<Entry, 'heading'>) => {
    if (entry.by !== 'agent') settle();
    list.push({ ...entry, heading: entry.by === 'agent' && list.at(-1)?.by !== 'agent' });
  };
  const settle = () => {
    list.push(...kept);
    kept = [];
  };
  for (const m of messages) {
    const { text, time } = m;
    const files = m.files ?? [];
    if (m.role === 'You') {
      // Earlier versions saved the task text and the typed text as one message.
      const joined = text.includes(untrusted);
      const source = joined ? text.replace(untrusted, '\n') : m.context;
      if (source) {
        const [name, ...rest] = source.split('\n');
        const { key, title } = splitTitle(name);
        brief = { key: key || 'Task', title, text: rest.join('\n').trim() };
      }
      if (!joined && (text || files.length)) {
        const pictures = files.map((name, i) => ({ name, id: m.pictures?.[i] ?? '' }));
        const others = files.filter((_, i) => !pictures[i].id);
        const shown = pictures.filter(({ id }) => id);
        say({ by: 'you', agent: '', text, time, files: others, pictures: shown, assist: m.assist });
      }
    } else if (m.kept) {
      // Nobody has to read about an entry that is not there any more.
      if (!m.kept.gone) kept.push({ by: 'note', agent, text, time, files, heading: false, kept: m.kept });
    } else if (m.role === 'Status')
      say({
        by: m.note ? 'note' : 'failure',
        agent,
        text,
        time,
        files,
        activity: m.test && findings(m.test),
      });
    else {
      say({ by: 'agent', agent: m.role, text, time, files, brief, activity: activityOf(m.steps) });
      brief = undefined;
    }
  }
  if (brief) say({ by: 'agent', agent, text: '', files: [], brief });
  settle();
  return list;
}

/** Projects that count more than a guess. */
interface Leads {
  /** The work project of the issue. */
  readonly saved?: string;
  /** The project from which the person opened the issue. It counts when it suggests the issue. */
  readonly preferred?: string;
  /** The project of the last run on an issue from the same place. */
  readonly usual?: string;
}
/**
 * The project a new run on this issue starts in: its work project, a project the person chose that
 * matches the issue, the only match, or the one where such issues went before. Everything else is for the person to
 * choose.
 */
export function resolveProject(
  issue: Pick<Issue, 'source' | 'scope' | 'key' | 'title' | 'labels'> | undefined,
  projects: readonly Project[],
  folders: Readonly<Record<string, string>>,
  { saved = '', preferred = '', usual = '' }: Leads = {},
) {
  if (projects.some((p) => p.id === saved)) return saved;
  if (!issue) return UNDECIDED;
  const matches = projects.filter((p) => relevant(issue, p));
  if (matches.some((p) => p.id === preferred)) return preferred;
  if (matches.length === 1) return matches[0].id;
  if (issue.source === 'github') {
    const name = issue.scope.split('/').at(-1);
    const own = matches.filter((p) => folders[p.folders[0]] === name);
    if (own.length === 1) return own[0].id;
  }
  return (matches.length ? matches : projects).some((p) => p.id === usual) ? usual : UNDECIDED;
}

/** The agent of the run works, or waits for the person. */
export const active = ({ status }: Pick<Run, 'status'>) =>
  status === 'Needs you' || status === 'Running';
/** The share of the context window that is still free. */
export function contextLeft(run: Pick<Run, 'usage'>) {
  const usage = run.usage;
  return usage?.contextSize ? Math.round((usage.contextLeft * 100) / usage.contextSize) : undefined;
}
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const short = (n: number) => compact.format(n);
export const count = (n: number) => n.toLocaleString('en-US');
/** How long something has gone on, such as `50 s` or `2 h 5 min`. */
export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
  return [hours && `${hours} h`, (rest || !hours) && `${rest} min`].filter(Boolean).join(' ');
}
export const plural = (n: number, one: string, many = one + 's') =>
  n + ' ' + (n === 1 ? one : many);

/** Two regions fit beside each other only on a wide window. */
export const wide = () => window.matchMedia?.('(min-width: 70rem)').matches ?? false;
