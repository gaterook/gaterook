import type { Issue } from './tickets/tickets-store';
export interface Project {
  id: string;
  name: string;
  folders: string[];
  /** Local base branches by folder ID. An unset folder follows its checkout. */
  defaultBranches?: Readonly<Record<string, string>>;
  /** Jira projects such as `jira:PAY` and repositories such as `github:acme/web` whose tasks to suggest. */
  sources: string[];
  /** These narrow down the Jira tasks. An empty value takes any. */
  assignee: string;
  status: string;
  keyword: string;
  memory: string;
  revision: number;
}
/** The app that answers and how. An empty model or effort is the app's default. */
export interface Choice {
  agent: string;
  model: string;
  effort: string;
  /** Answers faster. */
  fast?: boolean;
  /** The mode above the effort levels. */
  ultra?: boolean;
}
export interface Draft extends Choice {
  text: string;
  project: string;
  ticket: string;
  mode: string;
  revision: number;
}
export interface Checkout {
  id: string;
  name: string;
  base: string;
  branch: string;
  direct: boolean;
  merged: boolean;
  /** The branch that received the work. */
  into?: string;
  /** The number of the pull request that the run opened. */
  pull?: number;
}
export interface Selection {
  id: string;
  name: string;
  repo: Branches;
  base: string;
  direct: boolean;
  included: boolean;
  /** Added for this run. The project does not have it. */
  extra?: boolean;
  /** The run has worked in it. Its base and its place of work stay. */
  fixed?: boolean;
}
/** What a run was charged for, in millionths of a US dollar. */
export interface Cost {
  micros: number;
  /** Worked out from a price list. It is no bill. */
  estimated?: boolean;
  /** Some of the reported tokens have no price. */
  partial?: boolean;
}
/** What a plan had left in one of its windows when the account reported it, in percent. */
export interface PlanLimit {
  left: number;
  /** The provider does not always say when the window ends. */
  reset?: string;
  checked: string;
}
/** An AI account that a run used or that is connected now. Only a connected one has limits. */
export interface Account {
  id: string;
  agent: string;
  name?: string;
  connected?: boolean;
  limits: { fiveHour?: PlanLimit; weekly?: PlanLimit };
}
/** What was used up to its last report. */
export interface Used {
  tokens: number;
  /** The split of `tokens`. Input includes cache reads and writes. */
  counts?: { input: number; output: number; cacheReads: number; cacheWrites?: number };
  cost?: Cost;
  updated: string;
}
/** What one account used in a run. */
export interface Share extends Used {
  agent: string;
  /** The id of the account. */
  account?: string;
  model: string;
  /** What it used from each of the last days on, once there were several. The longest time comes first. */
  since?: Used[];
}
export interface Run extends Choice, Share {
  /** The app is connected with another account than the run goes on with. */
  accountMismatch?: boolean;
  /** Another app or account gets the next message. The current one finishes its turn first. */
  next?: Choice;
  /** The id of the account that gets the next message, once another one is picked. */
  nextAccount?: string;
  /** The accounts that worked on the run, once there can be several. The totals of the run cover all of them. */
  shares?: Share[];
  checkouts?: Checkout[];
  /** The repositories that left the run. They can come back. */
  removed?: Checkout[];
  /** The messages that wait for the end of the turn, with the names of their files. */
  queued?: { id: string; text: string; files?: string[] }[];
  /** When the agent last reported its usage. Other changes of the run move only `updated`. */
  used?: string;
  /** The last context reading that the agent reported for this model. */
  usage?: { contextLeft: number; contextSize: number };
  /** The app, account or model that goes on has reported nothing yet. */
  unmeasured?: boolean;
  /** The model of the last report, after the person has chosen another one. */
  previous?: { model: string };
  id: string;
  title: string;
  ticket: string;
  linked: string;
  project: string;
  mode: string;
  status: string;
  revision: number;
  branch: string;
  base: string;
  repository: string;
  /** When the person started it, or last wrote or answered in it. */
  asked?: string;
  /** What the run needs from the person before it can go on. */
  waits?: Waits;
  /** The last test of its finished work. The conversation has the checks. */
  test?: LastTest;
  /** How many messages the person and the agent wrote. */
  messages?: number;
  /** How the finished work stands, as Git said it last. */
  standing?: Standing;
  /** How far the plan of its agent is, once there is one. */
  steps?: Progress;
  /**
   * What fits the finished work next, as its agent sees it, the most useful first. There is nothing in it while the agent has
   * something left to do, and it is missing when the agent has not said anything about the work as it is.
   */
  fits?: readonly Fitting[];
  /** How Assist goes on with it. Only a run in this mode has it. */
  assist?: Assisted;
  /** Autopilot has begun it. */
  taken?: boolean;
  /** A conversation of Assist itself, such as the one that prepares a release. No list shows it. */
  kind?: string;
}
/** What Assist does with a run between two turns. */
export interface Assisted {
  /** It decides what comes next, or goes on later. */
  readonly going?: boolean;
  /** When it goes on, and what it waits for until then. */
  readonly after?: string;
  readonly waits?: string;
  /** Why the person has to go on. */
  readonly held?: string;
  /** The work is ready, and only its merge is left to them. */
  readonly yours?: boolean;
  /** The agent merges, or did so last. */
  readonly merging?: boolean;
}
/** What GateRook can do with finished work, by the names that an agent uses. A name grants nothing. */
export type Fitting = 'test_on_dev' | 'merge' | 'pull_request' | 'code_review' | 'push' | 'check_production';
/** What Git says about finished work, without the changes themselves. */
export interface Standing {
  readonly files: number;
  readonly added: number;
  readonly removed: number;
  /** The change is larger than what was counted. */
  readonly partial?: boolean;
  /** Everything is committed, and no merge has it. */
  readonly committed?: boolean;
  /** Merged on this computer, and GitHub does not have it. */
  readonly unpushed?: boolean;
  /** The branches that have the work. */
  readonly into?: readonly string[];
  /** The changes cannot be read. */
  readonly unread?: boolean;
  /** The last test on Dev was about exactly this work, and it failed. */
  readonly failed?: boolean;
  /** When the agent last changed this work, or a merge took it. It is unknown for older runs. */
  readonly since?: string;
}
export interface Progress {
  readonly done: number;
  readonly total: number;
  /** The step at hand, while the agent has one. */
  readonly now?: string;
}
/** What an agent offers at the end of its turn. A press sends the label to it. */
export interface NextOffer {
  readonly label: string;
  readonly detail?: string;
}
/** The conversation has the question in full. */
export interface Waits {
  readonly since: string;
  /** The first line of what the agent asks. */
  readonly question?: string;
  /** What the person has to decide first in GRAI. */
  readonly request?: Requested;
}
/** One fact that an agent or the person has written down for later: in a task for its other runs, in a project for its later tasks. */
export interface MemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly text?: string;
  /** What else somebody might search for. */
  readonly words?: readonly string[];
  /** The id of an AI app, or "developer". */
  readonly by: string;
  /** Where it comes from, with the name of that for the person, such as PAY-318. */
  readonly run?: string;
  readonly source?: string;
  readonly updated: string;
  readonly revision: number;
  /** The text goes on. */
  readonly more?: boolean;
  /** The project whose memory has it now. */
  readonly project?: string;
}
export interface MemoryList {
  readonly entries: readonly MemoryEntry[];
  /** All entries of the memory, and those that the search has found. */
  readonly total: number;
  readonly found: number;
  /** Agents only read it. */
  readonly closed: boolean;
}
/** What the conversation says about an entry for a project. */
export interface Kept {
  readonly project: string;
  readonly name: string;
  readonly id: string;
  readonly title: string;
  /** Somebody has deleted the entry since. */
  readonly gone?: boolean;
}
/**
 * Where an agent tests finished work: on Dev before the merge, on Production after it. Assist has it tested where it is, on
 * its branch.
 */
export type Environment = 'Branch' | 'Dev' | 'Production';
/** One thing that a test looks at. */
export interface Check {
  readonly title: string;
  /** Missing until the agent reports it. */
  readonly result?: 'passed' | 'failed';
  /** What the agent saw. */
  readonly finding?: string;
}
/** What the agent has reported about finished work. It is no proof that the work is right. */
export interface Tested {
  readonly environment: Environment;
  readonly state: 'running' | 'passed' | 'failed' | 'blocked' | 'stopped';
  readonly agent: string;
  readonly checks: readonly Check[];
  /** What kept the agent from finishing. */
  readonly why?: string;
  /** The agent works on the problem that it found. */
  readonly fixing?: boolean;
  readonly ended?: string;
}
export interface LastTest extends Pick<Tested, 'environment' | 'state' | 'fixing' | 'ended'> {
  /** The app that tests, or did so. */
  readonly agent?: string;
  readonly done: number;
  readonly total: number;
}
/** An action that GRAI holds until the person decides there. */
export interface Requested {
  readonly id: string;
  readonly connection: string;
  readonly tool: string;
  /** It changes data. */
  readonly change?: boolean;
  /** When GRAI declines it on its own. */
  readonly deadline?: string;
}
/** The same with the exact action, which only GRAI's own page can approve. */
export interface ApprovalRequest extends Requested {
  readonly environment: string;
  readonly endpoint: string;
  /** The rule that asks for the decision. */
  readonly policy?: string;
  readonly language?: string;
  readonly text?: string;
  /** GRAI shows more than this text. */
  readonly partial?: boolean;
  /** The text has characters that nobody sees or takes for others. */
  readonly unusual?: boolean;
  /** It changed after the agent asked for it. */
  readonly altered?: boolean;
  /** How many more requests of the run wait. */
  readonly more?: number;
}
export type TransferSection = 'services' | 'trackers' | 'history';
export interface TransferCounts {
  inventory: number;
  disabled: number;
  needsAction: number;
  blocked: number;
  credentials: number;
  alreadyMapped: number;
}
export interface Migration {
  imported?: Partial<Record<TransferSection, TransferCounts>>;
  present: boolean;
  code: string;
  schema: number;
  services: number;
  disabled: number;
  trackers: number;
  accounts: number;
  runs: number;
}
export interface Snapshot {
  appVersion?: string;
  cachedModels?: Agent[];
  /** What the ticket systems said last about the tickets of runs. Only the first answer has it. */
  knownTickets?: Record<string, Issue>;
  indexed?: Record<string, boolean>;
  capabilities?: { browserAuth?: boolean; simulated?: boolean; serviceCount?: number };
  /** Who works here, as the connected ticket system names them. */
  identity?: { name: string; workspace: string; account: string };
  started: boolean;
  projects: Project[];
  assignments: Record<string, string>;
  folders: Record<string, string>;
  /** The folders without branches, by id. */
  plain?: Record<string, boolean>;
  drafts: Record<string, Draft>;
  connected: Record<string, boolean>;
  /** The effort last chosen on each connected account, by app. */
  savedEfforts?: Record<string, string>;
  runs: Run[];
  /** How many entries the memory of each project has. */
  memories?: Record<string, number>;
  /** Goes up with every change of what Assist does or may do. */
  assist?: number;
  accounts?: Account[];
  migration: Migration;
}
export const MODEL_TTL_MS = 60 * 60_000;

export function modelAge(app: ModelCatalog) {
  const now = Date.now();
  const age = now - (app.modelsCheckedAt ?? now);
  return age >= 0 ? age : Infinity;
}

/** The models that an account offers. */
export interface ModelCatalog {
  models?: string[];
  modelsCheckedAt?: number;
  modelLabels?: Record<string, string>;
  efforts?: string[];
  modelEfforts?: Record<string, string[]>;
  /** What an empty choice stands for, when the app names it. */
  defaultModel?: string;
  fastModels?: string[];
  ultraModels?: string[];
}
/** The full run catalog, in provider order, with a label for each distinct model. */
export function runModels({ models, modelLabels }: ModelCatalog) {
  return [...new Set(models)].map((id) => ({
    id,
    label: modelLabels && Object.hasOwn(modelLabels, id) ? modelLabels[id] : id,
  }));
}

export interface Agent extends ModelCatalog {
  id: string;
  name: string;
  runner?: string;
  runnerIssue?: 'missing' | 'unverified' | 'protocol';
  account?: string;
  local?: boolean;
  extra?: boolean;
  connected?: boolean;
  alternate?: Agent;
  desktop?: boolean;
  reconnect?: boolean;
  /** The build of the CLI that GateRook can download for itself. */
  install?: { version: string; source: string; size: number };
  installed: boolean;
  ready: boolean;
  canSignIn: boolean;
  reason?: string;
  version?: string;
}
export interface Status {
  state: string;
  version?: string;
  count: number;
  message: string;
}
export interface Question {
  id: string;
  title: string;
  options: string[];
  /** The person can choose several options. The answer has one on each line. */
  multiple?: boolean;
  /** What the agent says about each option, in the same order. */
  details?: string[];
  /** The title of the subagent that asks. Missing when the agent itself does. */
  by?: string;
  /** The apps of this computer that the agent wants to use. Only its own card can answer this. */
  apps?: AppAsked[];
  /** What the agent says it needs them for. */
  reason?: string;
  /** What GateRook adds to the question. */
  note?: string;
}
/** An app as the person reads about it. */
export interface AppAsked {
  name: string;
  bundleId?: string;
  /** What the agent could do there: look, click as well, or everything. */
  level: 'view' | 'click' | 'full';
  /** Why the level is lower, or what the person should know. */
  kind?: string;
  /** No known developer has signed it. */
  unsigned?: boolean;
  /** Where such an app is, or one whose name another app has too. */
  path?: string;
  running?: boolean;
  /** A second copy of this GateRook, which GateRook starts itself. */
  copy?: boolean;
  /** This GateRook itself, on a page in the browser of the run. */
  page?: boolean;
}
export interface PlanStep {
  text: string;
  state: 'pending' | 'current' | 'done';
}
/** Something an agent did with a tool that GateRook runs for it. */
export interface Step {
  kind: 'read' | 'changed' | 'listed' | 'used' | 'ran';
  /** A path in the project, the name of a tool, or a command. */
  name: string;
}
export interface Message {
  /** `You`, `Status`, or the id of the agent that wrote it. */
  role: string;
  text: string;
  time?: string;
  /** The task text sent along with the first message. */
  context?: string;
  /** Names of the attached files. */
  files?: string[];
  /** The id of each of them that is a picture, and an empty text for the others. */
  pictures?: string[];
  /** What the agent did before it wrote the text. */
  steps?: Step[];
  /** A line of GateRook itself that reports no failure. */
  note?: boolean;
  /** The entry that the agent has made for later tasks, which is what the line is about. */
  kept?: Kept;
  /** The test that ended with this line. */
  test?: Tested;
  /** Assist wrote it in the place of the person. */
  assist?: boolean;
}
/** A helper that an agent sent off, as its app reported it last. */
export interface Subagent {
  id: string;
  title: string;
  state: 'working' | 'finished' | 'failed' | 'stopped';
  /** The latest of its steps. */
  steps?: Step[];
  /** How many steps it took in all. */
  count?: number;
  answer?: string;
  started: string;
  ended?: string;
}
export interface Thread {
  run: Run;
  messages: Message[];
  questions: Question[] | null;
  /** What waits for the person in GRAI. */
  request?: ApprovalRequest | null;
  /** How the other requests of the run stand, by their ids. Only the core can tell. */
  decisions?: Readonly<Record<string, string>>;
  /** The last test of the finished work in each environment. */
  tests?: Readonly<Partial<Record<Environment, Tested>>>;
  plan?: PlanStep[] | null;
  /** Goes up with each change in the memory of the task. */
  noted?: number;
  /** What the agent offers next. The core sends it while the agent rests and nothing was said since. */
  next?: readonly NextOffer[] | null;
  subagents?: Subagent[];
  /** The app can stop one of them now and go on without it. */
  stoppable?: boolean;
}
export interface Branches {
  branch: string;
  head: string;
  heads: Record<string, string>;
  branches: string[];
  dirty: boolean;
  /** Why the folder has no branches to use. Agents then work in the folder itself. */
  plain?: string;
}
export interface Review {
  checkouts?: (Checkout & {
    head: string;
    changed: boolean;
    dirty: boolean;
    removed?: boolean;
    /** GitHub has merged the pull request of the run with all of this work. */
    landed?: boolean;
    /** An account can open pull requests of this repository on GitHub. */
    github?: boolean;
    /** Merges have all of this work. */
    done?: boolean;
    /** A branch on this computer has the work, and GitHub does not. */
    unpushed?: boolean;
  })[];
  diff: { digest: string; patch: string; truncated: boolean };
  /** The other changed repositories that fit into the same answer, by folder. */
  others?: Record<string, Review['diff']>;
  /** The names of the repositories that left the run and whose worktree cannot be read. */
  unread?: string[] | null;
  head: string;
  branch: string;
  dirty: boolean;
  /** Where the last test was about exactly this work. */
  tested: Environment[];
}
export interface Attachment {
  id: string;
  name: string;
  size: number;
  /** The page can show it as a picture. */
  picture?: boolean;
  /** No AI app can read it, so only a ticket takes it. */
  ticketOnly?: boolean;
}
export const navigation = [
  ['new', 'New chat', 'square-pen'],
  ['home', 'Home', 'house'],
  ['tasks', 'Tasks', 'list-checks'],
  ['chats', 'Chats', 'messages-square'],
];
export const settings = [
  ['settings', 'Ticket systems', 'blocks'],
  ['settings/assist', 'Assist', 'radar'],
  ['settings/apps', 'AI apps', 'bot'],
  ['settings/folders', 'Folders', 'folder-git-2'],
  ['settings/browser', 'Browser', 'globe'],
  ['settings/general', 'General', 'settings-2'],
  ['settings/grai', 'GRAI', 'database'],
];
export function blank(): Draft {
  return { text: '', project: '', ticket: '', agent: '', model: '', effort: '', mode: 'manual', revision: 0 };
}
export function nextMatch(key: string, index: number, n: number) {
  if (!n) return 0;
  return key === 'Home' ? 0 : key === 'End' ? n - 1 : (index + (key === 'ArrowUp' ? -1 : 1) + n) % n;
}
/** What follows a request like "create a ticket" at the start of a message. Any other text gives nothing. */
export function ticketCommand(text: string) {
  const command =
    /^(?:create\s+(?:an?\s+)?(?:ticket|issue)|\u0441\u043e\u0437\u0434\u0430(?:\u0439|\u0442\u044c)\s+(?:\u0442\u0438\u043a\u0435\u0442|\u0437\u0430\u0434\u0430\u0447\u0443))(?=$|[\s:,.!\u2013\u2014-])/iu;
  const input = text.trim();
  if (!command.test(input)) return undefined;
  return input.replace(command, '').replace(/^\s*[:,.!\u2013\u2014-]?\s*/, '');
}
/** Names and words are compared the way people read them. */
export const plain = (text: string) => text.trim().normalize().toLowerCase();
/** Whether the task sources of a project suggest an issue. The filters apply to Jira alone. */
export function relevant(
  issue: {
    source: string;
    scope: string;
    key: string;
    title: string;
    status?: string;
    assignees?: string[];
    labels?: string[];
    components?: string[];
  },
  project: Pick<Project, 'sources' | 'assignee' | 'status' | 'keyword'>,
) {
  if (!project.sources.includes(issue.source + ':' + issue.scope)) return false;
  if (issue.source !== 'jira') return true;
  const owners = issue.assignees?.length ? issue.assignees : ['Unassigned'];
  const word = plain(project.keyword);
  return (
    (!project.assignee || owners.includes(project.assignee)) &&
    (!project.status || project.status === issue.status) &&
    [issue.key, issue.title, ...(issue.labels ?? []), ...(issue.components ?? [])].some((text) =>
      plain(text).includes(word),
    )
  );
}
