export interface Project {
  id: string;
  name: string;
  folders: string[];
  sources: string[];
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
}
export interface Run extends Choice {
  appAccessRequested?: boolean;
  /** The app is connected with another account than the run goes on with. */
  accountMismatch?: boolean;
  /** Another app or account gets the next message. The current one finishes its turn first. */
  next?: Choice;
  /** Tokens of the apps that worked on the run before the current one. */
  earlier?: Record<string, number>;
  checkouts?: Checkout[];
  queued?: { id: string; text: string }[];
  /** The split of `tokens`. Input includes cache reads and writes. */
  counts?: { input: number; output: number; cacheReads: number; cacheWrites?: number };
  /** The last context reading that the agent reported. */
  usage?: { contextLeft: number; contextSize: number };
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
  tokens: number;
  updated: string;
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
  indexed?: Record<string, boolean>;
  capabilities?: { browserAuth?: boolean; simulated?: boolean; serviceCount?: number };
  identity?: { name: string; initials: string; workspace: string; account?: string };
  started: boolean;
  projects: Project[];
  assignments: Record<string, string>;
  folders: Record<string, string>;
  drafts: Record<string, Draft>;
  connected: Record<string, boolean>;
  /** The effort last chosen on each connected account, by app and model. */
  savedEfforts?: Record<string, Record<string, string>>;
  runs: Run[];
  migration: Migration;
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
  canInstall?: boolean;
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
  /** What the agent says about each option, in the same order. */
  details?: string[];
  /** The title of the subagent that asks. Missing when the agent itself does. */
  by?: string;
}
export interface PlanStep {
  text: string;
  state: 'pending' | 'current' | 'done';
}
/** Something an agent did with a tool that GateRook runs for it. */
export interface Step {
  kind: 'read' | 'changed' | 'listed' | 'used';
  /** A path in the project, or the name of a tool. */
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
  /** What the agent did before it wrote the text. */
  steps?: Step[];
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
  plan?: PlanStep[] | null;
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
}
export interface Review {
  checkouts?: (Checkout & { head: string; changed: boolean; dirty: boolean })[];
  diff: { digest: string; patch: string; truncated: boolean };
  /** The other changed repositories that fit into the same answer, by folder. */
  others?: Record<string, Review['diff']>;
  head: string;
  branch: string;
  dirty: boolean;
  saved: Record<string, { steps: string[]; verified: boolean; revision: number }>;
  outdated: boolean;
}
export interface Attachment {
  id: string;
  name: string;
  size: number;
}
export const steps = ['revision', 'behavior', 'regression'];
export const guides = {
  Dev: [
    'Confirm the Dev build includes the reviewed changes.',
    'Follow the main workflow in the ticket. Confirm each expected result.',
    'Repeat the edge case with isolated inputs. Check for duplicate effects and regressions.',
  ],
  Production: [
    'Confirm the approved release contains the reviewed changes.',
    'Check existing records for the expected outcome. Do not modify live data.',
    'Compare error rates and duplicate events with the previous release.',
  ],
};
export const navigation = [
  ['new', 'New chat', 'square-pen'],
  ['home', 'Home', 'house'],
  ['tasks', 'Tasks', 'list-checks'],
  ['chats', 'Chats', 'messages-square'],
];
export const settings = [
  ['settings', 'Ticket systems', 'blocks'],
  ['settings/apps', 'AI apps', 'bot'],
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
export function relevant(
  issue: { source: string; scope: string; key: string; title: string; labels?: string[] },
  project: Project,
) {
  return (
    project.sources.includes(issue.source + ':' + issue.scope) &&
    [issue.key, issue.title, ...(issue.labels ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(project.keyword.trim().toLowerCase())
  );
}
