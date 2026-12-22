export interface Project {
  id: string;
  name: string;
  folders: string[];
  /** Jira projects such as `jira:PAY` and repositories such as `github:acme/web` whose tasks to suggest. */
  sources: string[];
  /** These narrow down the Jira tasks. An empty value takes any. */
  assignee: string;
  status: string;
  keyword: string;
  memory: string;
  revision: number;
}
export interface Draft {
  text: string;
  project: string;
  ticket: string;
  agent: string;
  model: string;
  effort: string;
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
export interface Run {
  appAccessRequested?: boolean;
  accountMismatch?: boolean;
  checkouts?: Checkout[];
  queued?: { id: string; text: string }[];
  /** The split of `tokens`. Input includes cache reads and writes. */
  counts?: { input: number; output: number; cacheReads: number; cacheWrites?: number };
  cost?: Cost;
  /** The last context reading that the agent reported for this model. */
  usage?: { contextLeft: number; contextSize: number };
  /** The model of the last report, after the person has chosen another one. */
  previous?: { model: string };
  /** The id of the account that runs it. */
  account?: string;
  id: string;
  title: string;
  ticket: string;
  linked: string;
  project: string;
  agent: string;
  model: string;
  effort: string;
  mode: string;
  status: string;
  revision: number;
  branch: string;
  base: string;
  repository: string;
  tokens: number;
  updated: string;
  /** When the person started it, or last wrote or answered in it. */
  asked?: string;
  /** How many messages the person and the agent wrote. */
  messages?: number;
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
  /** Who works here, as the connected ticket system names them. */
  identity?: { name: string; workspace: string; account: string };
  started: boolean;
  projects: Project[];
  assignments: Record<string, string>;
  folders: Record<string, string>;
  drafts: Record<string, Draft>;
  connected: Record<string, boolean>;
  /** The effort last chosen on each connected account, by app and model. */
  savedEfforts?: Record<string, Record<string, string>>;
  runs: Run[];
  accounts?: Account[];
  migration: Migration;
}
export interface Agent {
  id: string;
  name: string;
  models?: string[];
  modelsCheckedAt?: number;
  modelLabels?: Record<string, string>;
  efforts?: string[];
  modelEfforts?: Record<string, string[]>;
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
export interface Thread {
  run: Run;
  messages: Message[];
  questions: Question[] | null;
  plan?: PlanStep[] | null;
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
