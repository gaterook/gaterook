import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client';
import { Iso } from './types';

/** What a kind of tracker can do (`development.Capabilities`): pages offer a field only when its capability says so. */
export interface TrackerCapabilities {
  readonly sprints: boolean;
  readonly components: boolean;
  readonly fixVersions: boolean;
  readonly transitions: boolean;
  readonly attachments: boolean;
  readonly inlineImages: boolean;
  readonly priority: boolean;
  readonly assignee: boolean;
  readonly labels: boolean;
  readonly milestone: boolean;
  readonly projectsAsScopes: boolean;
  readonly pullRequests: boolean;
}

/** One question of a connect form; a `secret` field is the token, written once and never read back. */
export interface ConnectField {
  readonly id: string;
  readonly label: string;
  readonly kind: 'text' | 'url' | 'secret';
  readonly hint: string | null;
  readonly required: boolean;
}

/** Connecting by signing in in the browser, for one deployment of the kind only (`cloud`: Jira Cloud, github.com). */
export interface TrackerSignIn {
  readonly available: boolean;
  readonly label: string;
  readonly deployment: string;
  readonly hint: string;
}

/** `GET /api/development/trackers`: a kind of tracker that can be connected (`jira`, `github`). */
export interface TrackerKind {
  readonly kind: string;
  readonly label: string;
  readonly capabilities: TrackerCapabilities;
  readonly connectForm: {
    readonly baseUrlHint: string;
    readonly baseUrlRequired: boolean;
    readonly fields: readonly ConnectField[];
    /** Null when the kind connects with a token only. */
    readonly signIn?: TrackerSignIn | null;
  };
}

/**
 * A connected tracker (`development.ConnectionView`). `deployment` is `cloud` or `datacenter` for Jira, null for
 * GitHub; `auth` is `oauth` for a sign-in in the browser; `state` is `changed` when its row was changed outside
 * GateRook, `needs-sign-in` when the tracker no longer accepts its sign-in.
 */
export interface TrackerConnection {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly deployment: string | null;
  readonly login: string | null;
  readonly accountName: string | null;
  readonly allowPrivate: boolean;
  readonly settings: Readonly<Record<string, string>>;
  readonly connectedAt: Iso;
  readonly version: number;
  readonly auth: 'token' | 'oauth';
  readonly state: 'connected' | 'changed' | 'needs-sign-in';
}

/** The token travels in `fields.token`; the core takes it out of the request at once. */
export interface ConnectRequest {
  readonly kind: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly allowPrivate?: boolean;
  readonly fields: Readonly<Record<string, string>>;
}

/**
 * A sign-in in the browser (`development.SignInView`), named by its id only: the desktop opens its page. `waiting` for
 * the browser; `choose-site` when the Atlassian account has several Jira sites; `done` with the `connection`; `failed`
 * with the core's `error`; or `cancelled`.
 */
export interface SignInFlow {
  readonly flowId: string;
  readonly kind: string;
  readonly state: 'waiting' | 'choose-site' | 'done' | 'failed' | 'cancelled';
  readonly sites: readonly {
    readonly cloudId: string;
    readonly name: string;
    readonly url: string;
  }[];
  readonly connection: TrackerConnection | null;
  readonly error: string | null;
  /** Who signed in, filled in choose-site and done: Jira's display name or GitHub's name or login, never an email. */
  readonly accountName?: string | null;
}

export interface ProjectFolder {
  readonly id: string;
  readonly folder: string;
  readonly folderDisplay: string;
  readonly baseBranch: string | null;
}

/** A saved folder of this project or the grant from a new desktop folder selection. */
export type ProjectFolderRef = { readonly id: string } | { readonly folderToken: string };

export interface ProjectBranches {
  readonly branches: readonly string[];
  readonly defaultBranch: string | null;
}

/** A Jira project or GitHub repository with what was set for it; `version` is null until the first save. */
export interface TrackerScope {
  readonly key: string;
  readonly name: string;
  readonly folders: readonly ProjectFolder[];
  /** The first folder its runs start in; null: none chosen yet. Shown only as `folderDisplay`. */
  readonly folder: string | null;
  /** The folder shortened for display (`~/code/api`). */
  readonly folderDisplay?: string | null;
  readonly baseBranch: string | null;
  readonly defaultAgent: string | null;
  readonly defaultAccountId: string | null;
  readonly version: number | null;
  /** Its rules for agents, in the order they were added; every new run gets them in its first message. */
  readonly rules?: readonly ProjectRule[];
}

/** A rule for agents a task's retrospective suggested (`from`, its key, or null) and the person added at `at`. */
export interface ProjectRule {
  readonly id: string;
  readonly text: string;
  readonly from: string | null;
  readonly at: Iso;
}

export interface SaveScope {
  readonly scope: string;
  readonly folders: readonly (ProjectFolderRef & { readonly baseBranch: string | null })[];
  /** The fallback branch for a GitHub repository matched by its remote. */
  readonly baseBranch: string | null;
  readonly defaultAgent: string | null;
  readonly defaultAccountId: string | null;
  readonly version: number | null;
  /** The ids of the rules for agents to keep; absent keeps them all. */
  readonly rules?: readonly string[];
}

export interface IssueSprint {
  readonly id: string;
  readonly name: string;
  readonly state: 'active' | 'future' | 'closed';
  readonly startDate: Iso | null;
  readonly endDate: Iso | null;
}

export type IssueSort = 'filter' | 'updated' | 'newest' | 'oldest';

/** An issue as a list shows it; `description` is the tracker's own text, filled only for one issue. */
export interface Issue {
  readonly connectionId: string;
  readonly key: string;
  readonly title: string;
  readonly status: string;
  readonly priority: string | null;
  readonly assignee: string | null;
  /** A local, connection-scoped raster image. Null when the tracker has no supported picture. */
  readonly assigneeAvatar?: string | null;
  readonly url: string;
  readonly updatedAt: Iso | null;
  readonly createdAt?: Iso | null;
  readonly sprints?: readonly IssueSprint[];
  readonly description?: string | null;
  /** Jira's key prefix (`PAY`) or GitHub's repository (`acme/api`). */
  readonly projectKey?: string | null;
  /** Jira's project name, GitHub's repository. */
  readonly projectName?: string | null;
  /** Jira's issue type; GitHub has none. */
  readonly type?: string | null;
  /** The tracker's category of the status: GitHub's open is `new`, closed is `done`. */
  readonly statusCategory?: 'new' | 'indeterminate' | 'done' | null;
}

/** `next`: a sealed cursor to pass back unchanged; `failed`: connections a merged list couldn't read. */
export interface IssuePage {
  readonly items: readonly Issue[];
  readonly next: string | null;
  readonly failed: readonly string[];
}

/** A local list preview. A missing sync time means the database has no snapshot for this view. */
export interface CachedIssues {
  readonly items: readonly Issue[];
  readonly syncedAt: Iso | null;
}

export interface IssueTransition {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly statusCategory: NonNullable<Issue['statusCategory']> | null;
}

export interface IssueQuery {
  /** Empty: every connection, merged by time of change (no cursor then). */
  readonly connection?: string;
  readonly scope: 'mine' | 'all' | 'unassigned' | 'released';
  readonly sort?: IssueSort;
  readonly q?: string;
  readonly cursor?: string;
}

export interface MetaOption {
  readonly id: string;
  readonly name: string;
}

/** A field of an issue type: `kind` is text, select, multi, user, number or date. */
export interface MetaField {
  readonly id: string;
  readonly name: string;
  readonly required: boolean;
  readonly kind: string;
  readonly options: readonly MetaOption[];
}

/** `GET /api/development/create-meta`: what a new issue of a project or repository can have. */
export interface CreateMeta {
  readonly scope: string;
  readonly types: readonly {
    readonly id: string;
    readonly name: string;
    readonly fields: readonly MetaField[];
    readonly hierarchyLevel?: number | null;
  }[];
  readonly assignees: readonly MetaOption[];
  readonly sprints: readonly MetaOption[];
}

/** A picture as base64 of the file (PNG, JPEG, GIF or WebP). */
export interface IssueImage {
  readonly mimeType: string;
  readonly data: string;
}

/** The rich-text nodes accepted by issue creation. Screenshot indices refer to the request's images. */
export interface IssueDescriptionNode {
  readonly type: 'doc' | 'paragraph' | 'heading' | 'blockquote' | 'bullet_list' | 'ordered_list' | 'list_item' | 'code_block'
    | 'text' | 'hard_break' | 'screenshot';
  readonly content?: readonly IssueDescriptionNode[];
  readonly text?: string;
  readonly marks?: readonly { readonly type: 'em' | 'strong' | 'code' }[];
  readonly attrs?: { readonly index?: number; readonly order?: number; readonly level?: number };
}

export interface CreateIssue {
  readonly connection: string;
  readonly scope: string;
  readonly type: string;
  readonly summary: string;
  readonly description: string;
  readonly descriptionDoc?: IssueDescriptionNode;
  readonly images: readonly IssueImage[];
  readonly fields: Readonly<Record<string, string | readonly string[]>>;
}

export interface IssueDraftRequest {
  readonly agent: string;
  readonly accountId: string;
  readonly prompt: string;
  readonly images: readonly IssueImage[];
  readonly clarifications: readonly { readonly question: string; readonly answer: string }[];
}

export type IssueDraftReply = { readonly question: string } | { readonly summary: string; readonly description: string };

/** What the tracker made, how many values the masker replaced, and what it didn't do. */
export interface CreatedIssue {
  readonly ref: { readonly connectionId: string; readonly key: string };
  readonly url: string;
  readonly masked: number;
  readonly warnings: readonly string[];
  /** Positions in the submitted images whose tracker uploads could not be confirmed. */
  readonly unconfirmedImageIndexes?: readonly number[];
}

/**
 * An account of an agent; `folder` is where its program keeps the sign-in (null: the system's keyring), shown only as
 * `folderDisplay`. `signIn` is what the agent's own status command said: `unknown` when it has none (or until the next
 * scan or sign-in), and then `signedInAs` is the stored name, not checked.
 */
export interface AgentAccount {
  readonly id: string;
  readonly name: string;
  readonly folder: string | null;
  readonly folderDisplay?: string | null;
  readonly signIn?: 'signedIn' | 'notSignedIn' | 'unknown';
  readonly signInCheckedAt?: Iso | null;
  readonly usual: boolean;
  readonly isDefault: boolean;
  readonly signedInAs: string | null;
  readonly signedInAsVerified: boolean;
  readonly plan: string | null;
  readonly limitedUntil: Iso | null;
  readonly createdAt: Iso;
  readonly version: number;
  readonly verified: boolean;
}

export interface AgentModelOption {
  readonly id: string;
  readonly label: string;
  /** Absent or null when the provider supplies no shortlist. */
  readonly favorite?: boolean | null;
}

export interface AgentModelList {
  readonly models: readonly AgentModelOption[];
  readonly message: string | null;
  /** Most recently used first. An empty ID means the agent's Default. */
  readonly recentModelIds?: readonly string[];
}

/** A coding agent of the core's catalog: `state` is ready, tooOld, missing or unknown; `methods`: install, update. */
export interface DevelopmentAgent {
  readonly id: string;
  readonly name: string;
  readonly programs: readonly string[];
  readonly protocol: string;
  readonly accountEnv: string | null;
  readonly loginCommand: string | null;
  readonly interactiveLogin: boolean;
  readonly maxAccounts: number;
  readonly state: 'ready' | 'tooOld' | 'missing' | 'unknown';
  readonly program: string | null;
  /** The program's path shortened for display (`~/.local/bin/claude`). */
  readonly programDisplay?: string | null;
  readonly version: string | null;
  readonly minimum: string | null;
  readonly methods: readonly string[];
  readonly accounts: readonly AgentAccount[];
}

/**
 * What the person reviews before an installer runs. A `script` plan runs GateRook's copy of the maker's script:
 * where it came from, its SHA-256 and size. A package manager's plan (winget) has none of those, and `command` is what
 * runs. `confirmDigest` goes back with Install, never `sha256`; `installsTo` is already shortened (`~`,
 * `%USERPROFILE%`); `accepts` names the terms installing accepts, if any.
 */
export interface InstallPlan {
  readonly agent: string;
  readonly methodId: string;
  readonly command: string;
  readonly script: boolean;
  readonly source: string | null;
  readonly redirects: readonly string[];
  readonly sha256: string | null;
  readonly bytes: number | null;
  readonly confirmDigest: string;
  readonly explanation: string;
  /** The maker's command as they publish it. */
  readonly vendorCommand: string;
  readonly installsTo: string;
  readonly elevation: boolean;
  readonly accepts: string | null;
  readonly osUser: string;
}

/** A job (an installer, a sign-in): `state` is running, succeeded, failed, cancelled or timedOut. */
export interface DevelopmentJob {
  readonly id: string;
  readonly kind: string;
  readonly subject: string;
  readonly state: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timedOut';
  readonly exitCode: number | null;
  readonly lines: readonly { readonly seq: number; readonly text: string }[];
  readonly last: number;
  readonly startedAt: Iso;
  readonly endedAt: Iso | null;
}

/** What a run may do without asking: Plan only, Ask me, Edit in its worktree, Bypass permissions. */
export type WorkProfile = 'quick' | 'standard' | 'tdd';

export interface WorkPolicy {
  readonly revision: number;
  readonly workProfile: WorkProfile;
  readonly version: number;
  readonly stages: readonly RunStageId[];
  readonly requiredStages: readonly RunStageId[];
  readonly reviewers: readonly string[];
  readonly requirements: readonly string[];
}

export type CheckRecipe = 'node-test' | 'npm-test' | 'npm-build' | 'maven-test' | 'maven-verify' | 'markdown-links' | 'manual-content' | 'agent-content';
export type VerificationPhase = 'check' | 'baseline' | 'red' | 'green' | 'refactor';

export interface CheckRequest {
  readonly tree: string;
  readonly repository: string;
  readonly criterion: string;
  readonly recipe: CheckRecipe;
  readonly selector: string;
  readonly phase: VerificationPhase;
  readonly expectedFailure?: string;
  readonly testFile?: string;
}

export interface ObservedCheck extends CheckRequest {
  readonly id: string;
  readonly environment: string;
  readonly mode?: RunMode;
  readonly runState?: string;
  readonly round?: number;
  readonly attempt?: number;
  readonly command?: string;
  readonly reconstructed?: boolean;
  readonly assertionCase?: string;
  readonly baselineTree?: string;
  readonly policyVersion?: string;
  readonly recipeVersion?: string;
  readonly exitCode?: number | null;
  readonly outcome: string;
  readonly diagnostic: string;
  readonly startedAt?: string | null;
  readonly endedAt?: string | null;
  readonly discovered: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface CheckObligation {
  readonly repository: string;
  readonly criterion: string;
  readonly recipe: CheckRecipe;
  readonly selector: string;
  readonly reason: string;
}

export interface PlannedCheck {
  readonly id: string;
  readonly method: 'tdd' | 'check';
  readonly repository?: string | null;
  readonly recipe?: CheckRecipe | null;
  readonly selector?: string | null;
  readonly expected?: string | null;
  readonly procedure?: string | null;
  readonly testFile?: string | null;
  readonly expectedFailure?: string | null;
}

export interface VerificationRecord {
  readonly plannedChecks?: readonly PlannedCheck[];
  readonly obligations?: readonly CheckObligation[];
  readonly tree: string;
  readonly workProfile: WorkProfile | 'legacy' | null;
  readonly criterionLabels?: Readonly<Record<string, string>>;
  readonly round: number;
  readonly mode: RunMode;
  readonly repositories: readonly {readonly id: string}[];
  readonly criteria: readonly string[];
  readonly checks: readonly ObservedCheck[];
}

export type RunMode = 'plan' | 'ask' | 'edit' | 'bypass';

/** The confirmation a Bypass permissions run needs, on start and on a switch to it. */
export const CONFIRM_BYPASS = 'bypass-permissions';

/** An endpoint the person may give a run. */
export interface RunEndpoint {
  readonly slug: string;
  readonly description: string | null;
  readonly env: string | null;
}

/** A picture of the issue an agent may get with its first message: base64 of the file, shown before the run starts. */
export interface RunPreviewImage {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly data: string;
}

/** A workflow GateRook can include in the agent's first message. */
export interface TaskSkill {
  readonly id: string;
  readonly provider: string;
  readonly name: string;
  readonly description: string;
}

export interface SkillSet {
  readonly id: string;
  readonly name: string;
  readonly bundled: boolean;
  readonly skills: readonly TaskSkill[];
}

/**
 * `POST /runs/preview`: what a run of an issue would be, with the agent and account chosen or the defaults.
 * `folderSource` is `scope` (the project's folder in Trackers) or `remote` (a clone of the issue's repository), shown
 * only as `folderDisplay`; `message` is the first message made of the connection's template, masked; `problems` keep
 * the run from starting now; `startStatus` is the status starting moves the issue to, if any.
 */
export interface RunPreview {
  readonly workPolicy?: WorkPolicy | null;
  readonly previewId: string;
  readonly connectionId: string;
  readonly trackerKind: string;
  readonly key: string;
  readonly title: string;
  readonly url: string | null;
  readonly scope: string | null;
  readonly folder: string | null;
  readonly folderDisplay: string | null;
  readonly folders: readonly ProjectFolder[];
  readonly folderId: string | null;
  readonly folderIds: readonly string[];
  readonly remoteBranches: readonly string[];
  readonly folderSource: 'scope' | 'remote' | null;
  readonly baseBranch: string | null;
  readonly branch: string;
  readonly agent: string;
  readonly agentName: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly mode: RunMode;
  readonly model: string | null;
  readonly effort: string | null;
  readonly message: string;
  readonly masked: number;
  readonly endpoints: readonly RunEndpoint[];
  readonly problems: readonly string[];
  readonly expiresAt: Iso;
  readonly startStatus: string | null;
  readonly warnings: readonly string[];
  readonly images: readonly RunPreviewImage[];
  readonly skills: readonly TaskSkill[];
  /** How many of the project's rules for agents end `message`. */
  readonly rules?: number;
}

/** A run's plan in short (`Run.plan`). */
export interface RunPlan {
  readonly done: number;
  readonly total: number;
  readonly current: string | null;
}

/** The nine stages of a run, in their order (DESIGN.md "Agent runs"). */
export type RunStageId =
  | 'brief'
  | 'plan'
  | 'plan-review'
  | 'test-plan'
  | 'implementation'
  | 'checks'
  | 'findings'
  | 'hand-off'
  | 'close';

/** The brief an agent reported (`report_brief`), in its own words, unverified. */
export interface BriefReport {
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly outOfScope?: readonly string[];
  readonly risk: 'low' | 'medium' | 'high';
  readonly riskReason: string;
  readonly questions?: readonly string[];
}

/** The plan an agent reported (`report_plan`), in its own words, unverified. */
export interface PlanReport {
  readonly steps: readonly string[];
  readonly now: string;
  readonly alternatives?: string;
  readonly threats: string;
  readonly rollback: string;
}

/** What a separate session found in the plan (`report_plan_review`), unverified. */
export interface PlanReviewReport {
  readonly verdict: 'no-blockers' | 'blockers';
  readonly blockers?: readonly string[];
  readonly notes?: readonly string[];
}

/** A case of a test plan: what it checks, the brief's acceptance criteria it covers by number, where and of what kind. */
export interface TestPlanCase {
  readonly case: string;
  readonly criteria?: readonly number[];
  readonly where: 'local' | 'test-environment';
  readonly kind: 'main' | 'edge' | 'negative';
}

/** The test plan a separate session wrote next to the work (`report_test_plan`), unverified. */
export interface TestPlanReport {
  readonly cases: readonly TestPlanCase[];
}

/** A command the agent ran to check its own work, with its result. */
export interface WorkCheck {
  readonly command: string;
  readonly result: 'passed' | 'failed';
  readonly detail?: string;
}

/** The work an agent reported (`report_work`), in its own words, unverified. */
export interface WorkReport {
  readonly summary: string;
  readonly deviations?: readonly string[];
  readonly checks?: readonly WorkCheck[];
  readonly rollback?: string;
  readonly documents?: readonly string[];
  readonly open?: readonly string[];
}

/** Who found a finding: one of the three checks, or GateRook when files changed while they ran. */
export type FindingSource = 'tests' | 'code-review' | 'security' | 'gaterook';

/**
 * What must change before the hand-off: the stage that caused it (where it goes back), what shows it and, in a round's
 * findings, who found it.
 */
export interface CheckFinding {
  readonly id?: string;
  readonly criterion?: string;
  readonly invariant?: string;
  readonly location?: string;
  readonly resolution?: string;
  readonly severity?: 'blocking' | 'advisory';
  readonly sources?: readonly FindingSource[];
  readonly observations?: readonly CheckFinding[];
  readonly finding: string;
  readonly cause: 'brief' | 'plan' | 'test-plan' | 'implementation';
  readonly evidence?: string;
  readonly from?: FindingSource;
}

/** What a separate session found when it checked the work (`report_check`), unverified. */
export interface CheckReport {
  readonly verdict: 'passed' | 'findings';
  readonly findings?: readonly CheckFinding[];
  readonly evidence: readonly string[];
  /** The tests check only read the tests: the run's mode let it run no command without the person. */
  readonly read?: boolean;
}

/**
 * A round's findings. `back` identifies the stage responsible for fixing them. Open findings have no destination.
 */
export interface FindingsReport {
  readonly advisory?: readonly CheckFinding[];
  readonly reason?: string;
  readonly round: number;
  readonly findings: readonly CheckFinding[];
  readonly back?: RunStageId;
}

/**
 * What GateRook's hand-off did, as Hand off keeps it: the branch and commit it pushed, the pull request it opened (or
 * the compare page left to open it, or neither when the person left it out), whether it commented on the issue and
 * the move's label. GateRook's own record, not the agent's.
 */
export interface HandOffReport {
  readonly branch: string;
  readonly commitSha: string;
  readonly pullRequestUrl: string | null;
  readonly compareUrl: string | null;
  readonly via: string | null;
  readonly commented: boolean;
  readonly moved: string | null;
  /** The person marked the work merged, as GateRook can't read the pull request. */
  readonly marked?: boolean;
  /**
   * GateRook has no way to read the pull request it waits for, or its reads keep failing: the person marks the merge.
   */
  readonly unreadable?: boolean;
  /** Why the last read of the pull request failed, as the person may read it. */
  readonly problem?: string;
  /** How many reads failed in a row, up to the few after which the person marks the merge. */
  readonly failures?: number;
}

/**
 * Hand off's record when the work was merged on this computer instead of handed off (`via: 'local'`): the run's branch
 * and one merge for each changed repository, `by: 'agent'` when the agent merged it with its merge tool, not the
 * person from Hand off.
 */
export interface HandOffLocalReport {
  readonly via: 'local';
  readonly branch: string;
  readonly by?: 'agent';
  readonly merges: readonly { readonly id: string; readonly branch?: string; readonly target: string; readonly folder?: string; readonly sha?: string }[];
}

/** CI as Close reads it: on a pull request's head, or on its merge. `unknown`: GateRook couldn't tell. */
export type CloseCi = 'passed' | 'failed' | 'pending' | 'none' | 'unknown' | 'unfinished';

/**
 * A pull request Close follows: its repository, branch and folder; once read, its number and address, whether it is
 * open, merged or closed, the branch it goes into, CI on its head and, once merged, on the merge.
 */
export interface ClosePull {
  readonly id: string;
  readonly branch: string;
  readonly folder?: string;
  readonly url?: string;
  readonly number?: number;
  readonly state?: 'open' | 'merged' | 'closed';
  readonly base?: string;
  readonly ci?: CloseCi;
  readonly mainCi?: CloseCi;
  readonly mergeSha?: string;
  readonly mergedAt?: Iso;
}

/**
 * Close's merge (its `merge` part), GateRook's own record: the pull requests as last read and how (`via`), why the
 * last read failed and how many failed in a row, whether GateRook can't read them at all, the failure that waits for
 * the person; a merge the person marked (`marked`) or made on this computer (`local`, with its `merges`).
 */
export interface CloseMergeReport {
  readonly pulls: readonly ClosePull[];
  readonly via?: string;
  readonly problem?: string;
  readonly failures?: number;
  readonly unreadable?: boolean;
  readonly failure?: string;
  readonly merges?: readonly { readonly id: string; readonly branch?: string; readonly target: string; readonly folder?: string }[];
}

/** The agent's check of the merged work on the test environment (`report_environment`), unverified. */
export interface CloseEnvironmentReport {
  readonly cases: readonly { readonly case: string; readonly result: 'passed' | 'failed'; readonly evidence: string }[];
}

/** The retrospective (`report_retro`), unverified: at most one rule for the project, and why. */
export interface CloseRetroReport {
  readonly rule?: string;
  readonly why: string;
}

/** A part of Close that didn't finish (the test environment or the retrospective): why. */
export interface CloseProblem {
  readonly problem: string;
}

/**
 * How the task closed, Close's own result: with the rule added or skipped, after a failure, or without a rule.
 * `already`: the project had the rule, so adding it added nothing.
 */
export interface CloseReport {
  readonly outcome: 'added' | 'skipped' | 'anyway' | 'none';
  readonly rule?: string;
  readonly already?: boolean;
  readonly failure?: string;
}

/** A project's rules for agents as the retrospective's alert needs them (`Run.projectRules`). */
export interface ProjectRuleRoom {
  readonly count: number;
  readonly max: number;
  readonly has: boolean;
}

/** What one of Close's parts reported, by its `part`: merge, environment, retro, or main (the close). */
export type CloseReports = CloseMergeReport | CloseEnvironmentReport | CloseRetroReport | CloseProblem | CloseReport;

/** How a stage's round ended, or where it is: see `RunStage`. */
export type RunStageOutcome = 'working' | 'queued' | 'limited' | 'done' | 'ended' | 'stopped' | 'skipped' | 'waiting';

/**
 * One result of a stage that keeps one per round: the work (`main`), a check (`tests`, `code-review`, `security`) or
 * the findings (`main`), with its one line and its report.
 */
export interface RunStagePart {
  readonly round: number;
  readonly part: string;
  readonly outcome: RunStageOutcome;
  readonly summary?: string | null;
  readonly startedAt?: Iso | null;
  readonly endedAt?: Iso | null;
  readonly report?: BriefReport | PlanReviewReport | WorkReport | CheckReport | FindingsReport | CloseReports | null;
}

/**
 * A stage of a run: `skipped` is turned off by the person; `changeable` says it can still be turned on or off. What it
 * left comes from its latest report: one line of it, how many times it was reported, how that round ended and when.
 * A stage with a session of its own (Plan review, Test plan, each check) is `working`, `queued` for a place (an account
 * runs 3 such sessions at once) or `limited` by its account's usage limit, with `endedAt` when the limit resets;
 * `ended` is a round without a report, such as a review without a verdict; `stopped`: checks the person's message
 * stopped; `skipped`: the person chose to advance past the review, checks or findings; `waiting`: findings that wait for the
 * person after the last round. Plan review records when the person approved the plan. The run detail includes
 * completed briefs and plan reviews and each round of Implementation, Checks, Findings and Close in `parts`.
 */
export interface RunStage {
  readonly id: RunStageId;
  readonly state: 'done' | 'current' | 'pending' | 'skipped';
  readonly changeable: boolean;
  readonly summary?: string | null;
  readonly rounds?: number;
  readonly outcome?: RunStageOutcome | null;
  readonly endedAt?: Iso | null;
  readonly report?: BriefReport | PlanReport | PlanReviewReport | TestPlanReport | WorkReport | FindingsReport
    | HandOffReport | HandOffLocalReport | CloseReports | null;
  readonly approvedAt?: Iso | null;
  readonly parts?: readonly RunStagePart[];
}

/** What a run with stages waits for: see `RunPipeline`. */
export type RunStageWait =
  | 'permissions'
  | 'red'
  | 'verification'
  | 'profile'
  | 'test-plan'
  | 'brief'
  | 'plan'
  | 'work'
  | 'approval'
  | 'limit'
  | 'check'
  | 'rounds'
  | 'publish'
  | 'merge'
  | 'failed'
  | 'environment'
  | 'rule'
  | 'retro';

/**
 * A run's place in its stages (`Run.pipeline`): the stage it is on, the risk class its brief gave (null until then),
 * what it waits for from the person (`brief`, `plan` or `work` the agent didn't report, `approval` of the plan,
 * `limit`: a separate session stopped at its account's usage limit, `check`: a check ended without a verdict,
 * `rounds`: the checks still found something after the last round allowed; on Close, `merge`: the person's mark of a
 * merge GateRook can't read, `failed`: their decision on a failure, `environment`: their click that checks the merged
 * work on the test environment, `rule`: their decision on the rule the retrospective suggests, `retro`: a
 * retrospective that didn't finish) or, as `publish`, for the agent's turn the
 * person asked to open the pull request, which leaves the work on Hand off; the mode the person chose for the work
 * while the agent plans in Plan only, its round of checks and the last one allowed (`limit`), how many stages are done,
 * how many it goes through (nine less those turned off) and how many are off.
 */
export interface RunPipeline {
  readonly workPolicy?: WorkPolicy | null;
  readonly stage: RunStageId;
  readonly risk: 'low' | 'medium' | 'high' | null;
  readonly waiting: RunStageWait | null;
  readonly workMode?: RunMode | null;
  readonly round: number;
  readonly limit?: number;
  readonly done: number;
  readonly total: number;
  readonly skipped: number;
  readonly stages: readonly RunStage[];
}

/**
 * A run: `state` is starting, working, idle (waiting for a message), ready (the agent exited between turns), stopped, failed, interrupted,
 * handed-off, discarded, or changed when its row was changed outside GateRook; `waiting` is permission or question;
 * `approvals` counts its endpoint calls that wait in Approvals; `seq` its latest item. Paths show only as `*Display`.
 */
/** A run's browser (`GET /api/development/runs/{id}/browser`, docs/coding-agents.md §6.8). */
export interface RunBrowserView {
  /** Settings › General › Browser for task agents is on. */
  readonly enabled: boolean;
  /** The desktop app hosts the browsers now. */
  readonly available: boolean;
  /** The sites the person allowed in this run; `local` for this computer or a private network. */
  readonly sites: readonly { readonly site: string; readonly local: boolean }[];
  /** The dev servers the run started from its worktree's `.claude/launch.json`, oldest first. */
  readonly servers?: readonly RunDevServer[];
}

/** A run's dev server; `exitCode` once it ended. */
export interface RunDevServer {
  readonly id: string;
  readonly name: string;
  readonly port: number;
  readonly url: string;
  readonly state: 'starting' | 'running' | 'ended';
  readonly exitCode: number | null;
}

export interface Run {
  readonly id: string;
  readonly connectionId: string;
  readonly trackerKind: string;
  readonly key: string;
  readonly title: string;
  readonly url: string | null;
  readonly scope: string | null;
  readonly folder: string | null;
  readonly folderDisplay: string | null;
  readonly agent: string;
  readonly accountId: string;
  /** Increases when a different agent or account takes over the run. Older cores omit the initial zero. */
  readonly agentGeneration?: number;
  /** The newly selected agent still needs its first message. */
  readonly needsContext?: boolean;
  readonly state:
    | 'starting'
    | 'working'
    | 'idle'
    | 'ready'
    | 'stopped'
    | 'failed'
    | 'interrupted'
    | 'handed-off'
    | 'discarded'
    | 'changed';
  readonly waiting: 'permission' | 'question' | null;
  readonly approvals: number;
  readonly mode: RunMode;
  readonly model: string | null;
  readonly effort: string | null;
  readonly branch: string;
  readonly baseBranch: string | null;
  readonly baseSha: string | null;
  readonly worktree: string | null;
  readonly worktreeDisplay: string | null;
  readonly endpoints: readonly string[];
  readonly error: string | null;
  /** The pull request a hand-off opened. */
  readonly prUrl: string | null;
  readonly handoff: HandOffDone | null;
  /**
   * The agent's latest plan in short, as it reported it (unverified): steps done, all steps, and the step it is on
   * (null when all are done). Null until it reported one; GateRook asks every agent to plan before it changes files.
   */
  readonly plan?: RunPlan | null;
  /** The person's messages awaiting delivery to this agent, in dispatch order. */
  readonly queue?: readonly QueuedMessage[];
  /** The agent stops one of its subagents on the person's word (`stopSubagent`). */
  readonly stopsSubagents?: boolean;
  /** A run with no active agent whose hand-off is still being monitored for pull request updates. */
  readonly watchingPullRequest?: boolean;
  /** The turn in progress still runs in the mode the run had before; `applyRunMode` moves it at once. */
  readonly modePending?: boolean;
  /** The turn in progress takes the person's messages now: the agent reads them at its next step. */
  readonly takesInput?: boolean;
  /** Where the run is in its stages; null for a run started before them and for one changed outside GateRook. */
  readonly pipeline?: RunPipeline | null;
  /**
   * The rules for agents of the run's project while its retrospective's rule waits for the person, on the run's own
   * page: how many it has, how many a project keeps, and whether it has the suggested rule already.
   */
  readonly projectRules?: ProjectRuleRoom | null;
  readonly repositories?: readonly {
    readonly id: string;
    readonly folder: string;
    readonly worktree: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly baseSha: string;
  }[];
  readonly seq: number;
  readonly createdAt: Iso;
  readonly updatedAt: Iso;
  readonly endedAt: Iso | null;
  readonly version: number;
}

/** The issue behind an active run, as linked from the Tasks sidebar. */
export interface ActiveTask {
  readonly connectionId: string;
  readonly key: string;
  readonly title: string | null;
}

export interface StartRun {
  readonly workProfile?: WorkProfile;
  readonly previewId: string;
  readonly branch?: string;
  /** The first message as edited; absent sends the suggested one. */
  readonly message?: string;
  /** Local file grants and clipboard screenshots for the agent's first message. */
  readonly attachments?: readonly (string | ClipboardPng)[];
  readonly mode: RunMode;
  readonly model?: string;
  readonly effort?: string;
  readonly endpoints: readonly string[];
  /** The preview's pictures the agent gets: absent for all of them, empty for none. */
  readonly images?: readonly string[];
  /** Omit to use the preview's recommendations. An empty array starts without skills. */
  readonly skills?: readonly string[];
  /** The stages the person turned off before the start; absent for none. */
  readonly stagesOff?: readonly RunStageId[];
}

/**
 * A run started or a message sent: the run, how many secrets were masked in the text, and git's warnings. `queued`
 * says that the message was queued for delivery.
 */
export interface RunSent {
  readonly run: Run;
  readonly masked: number;
  readonly warnings: readonly string[];
  readonly queued?: boolean;
}

/** The exact conversation summary offered for the next agent and its server-issued digest. */
export interface SwitchContext {
  readonly text: string;
  readonly digest: string | null;
}

/** A waiting message's masked text and attachment names. The run list can shorten its text. */
export interface QueuedMessage {
  /** The last published conversation sequence at submission. Older cores omit the anchor. */
  readonly afterSeq?: number;
  /** A delivery is in progress and its outcome is not yet known. */
  readonly sending?: boolean;
  /** The message waits for the end of the turn in progress, which is never offered it. */
  readonly later?: boolean;
  /** GateRook's own message to the agent about its stages, not the person's. */
  readonly gateRook?: boolean;
  readonly id: string;
  readonly text: string;
  readonly truncated?: boolean;
  readonly attachments: readonly { readonly kind: string; readonly name: string; readonly preview?: boolean }[];
  readonly at: Iso;
}

/** PNG bytes from a pasted screenshot, encoded as base64 for a run message. */
export interface ClipboardPng {
  readonly clipboardPng: string;
}

function messageAttachments(items: readonly (string | ClipboardPng)[]) {
  return items.length ? {
    attachments: items.map(item => typeof item === 'string' ? { token: item } : { clipboardPng: item.clipboardPng }),
  } : {};
}

/** One item of a run's conversation as stored (masked); `position` is its place, `seq` its last change. */
export interface RunItem {
  readonly itemId: string;
  readonly seq: number;
  readonly position: number;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly done: boolean;
  readonly at: Iso;
}

/** Items changed after a sequence number; ask after `seq` next, at once when `more`. */
export interface RunItemsPage {
  readonly runId: string;
  readonly items: readonly RunItem[];
  readonly seq: number;
  readonly more: boolean;
}

/**
 * A file a run changed: `status` is added, modified, deleted, renamed, copied or type; `from` the old path of a renamed
 * or copied one.
 */
export interface ChangedFile {
  readonly path: string;
  readonly from: string | null;
  readonly status: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly binary: boolean;
  /** In a place the core treats as protected: the page marks it Protected. */
  readonly protectedPlace: boolean;
}

/**
 * `GET /runs/{id}/diff`: what the run changed since its base, committed or not; `diff` is git's unified diff of all
 * the files, masked (`masked` values), cut when `truncated`.
 */
export interface RunDiff {
  readonly runId: string;
  readonly baseSha: string | null;
  readonly headSha: string | null;
  readonly treeSha: string | null;
  readonly files: readonly ChangedFile[];
  readonly insertions: number;
  readonly deletions: number;
  readonly diff: string;
  /** Worktree name and UTF-16 range of its masked patch in a multi-repository diff. */
  readonly repositoryPatches?: readonly { prefix: string; offset: number; length: number }[];
  readonly truncated: boolean;
  readonly masked: number;
  readonly uncommitted: boolean;
  readonly commitsAhead: number;
}

/** A selected file's masked patch for the requested snapshot, with an output limit of its own. */
export interface RunFileDiff {
  readonly file: ChangedFile;
  readonly diff: string;
  readonly truncated: boolean;
  readonly masked: number;
}

/** What a finished run may do to its issue at hand-off (a Jira transition to `status`, "Close as completed"). */
export interface HandOffMove {
  readonly id: string;
  readonly label: string;
  readonly preferred: boolean;
  readonly status: string | null;
}

/**
 * `GET /runs/{id}/handoff/plan`: what the hand-off would do. `headSha` and `treeSha` go back with it (a worktree that
 * changed since gives 409). `pullRequestVia` is how the pull request opens: `connection`, `cli`, `page` (the compare
 * page the app opens), `open` (one is open already) or null; `comment` whether the connection comments, with the
 * agent's `summary`; `worklog` whether it logs the run's time, null when the tracker logs no work; `problems` keep it
 * from happening now.
 */
export interface HandOffPlan {
  readonly runId: string;
  readonly headSha: string;
  /** The reviewed source snapshot for a local merge, independent of any push destination. */
  readonly localMergeHeadSha: string;
  readonly localMergeProblems: readonly string[];
  readonly treeSha: string;
  readonly branch: string;
  readonly baseBranch: string | null;
  readonly repository: string | null;
  readonly pullRequestVia: 'connection' | 'cli' | 'page' | 'open' | null;
  readonly pullRequestUrl: string | null;
  readonly commitMessage: string;
  readonly summary: string | null;
  readonly moves: readonly HandOffMove[];
  readonly files: readonly ChangedFile[];
  readonly insertions: number;
  readonly deletions: number;
  readonly uncommitted: boolean;
  readonly commitsAhead: number;
  readonly secrets: number;
  readonly warnings: readonly string[];
  readonly problems: readonly string[];
  readonly comment: boolean;
  readonly worklog: boolean | null;
  readonly pullRequestBody: string;
  readonly repositories?: readonly {
    readonly id: string;
    readonly folderDisplay: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly repository: string | null;
    readonly pullRequestVia: HandOffPlan['pullRequestVia'];
    readonly pullRequestUrl: string | null;
    readonly changed: boolean;
    /** Includes reviewed changes already pushed by a previous hand-off. */
    readonly localMergeChanged?: boolean;
    /** A hand-off pushed the branch and left the pull request out: opening it is still to do. */
    readonly pullRequestPending?: boolean;
    readonly pushDestinations?: readonly string[];
    /** The locally known origin default when it offers another target for a new PR. */
    readonly defaultTarget?: string | null;
    readonly suggestedTargets?: readonly string[];
    readonly localTargetBranches?: Readonly<Record<string, string>>;
    readonly targetBranches?: Readonly<Record<string, string>>;
    /** Display order is explicit because JavaScript enumerates integer-like branch names first in objects. */
    readonly localTargetBranchOrder?: readonly string[];
    readonly targetBranchOrder?: readonly string[];
    /** A branch brought into the task waits for its conflicts to be resolved, or the merge to be cancelled. */
    readonly merging?: boolean;
  }[];
}

/** `POST /runs/{id}/merge`: the plan's `localMergeHeadSha` and tree, and a local branch at its tip per changed repository. */
export interface LocalMergeRequest {
  readonly headSha: string;
  readonly treeSha: string;
  readonly targets: Readonly<Record<string, { readonly branch: string; readonly sha: string }>>;
}

/** `POST /runs/{id}/agent-publication`: the plan's `headSha`; the agent opens the pull requests. */
export interface AgentPublicationRequest extends LocalMergeRequest {
  readonly action: 'pr';
  readonly agentGeneration: number;
}

/**
 * One repository's local merge: GateRook's merge commit on `target`, or the files that conflict with it (nothing
 * merged). `checkout` is the other folder whose checkout of `target` moved with it.
 */
export interface LocalMerge {
  readonly id: string;
  readonly folderDisplay: string;
  readonly branch: string;
  readonly target: string;
  readonly sha: string | null;
  readonly checkout: string | null;
  readonly conflicts: readonly string[];
}

export interface RunMerged {
  readonly run: Run;
  readonly merges: readonly LocalMerge[];
}

/**
 * `POST /runs/{id}/bring-in`: a local branch merged into one repository of the run, as Update branch does. `sha` is
 * the merge commit; `conflicts` the files left with conflict markers; neither when the task had the branch already.
 */
export interface BroughtIn {
  readonly run: Run;
  readonly id: string;
  readonly target: string;
  readonly sha: string | null;
  readonly conflicts: readonly string[];
}

export interface HandOff {
  readonly headSha: string;
  readonly treeSha: string;
  readonly commitMessage: string;
  readonly pullRequest: boolean;
  readonly draft: boolean;
  /** Absent: the plan's. */
  readonly pullRequestBody?: string;
  /** Explicit alternative targets from the plan, keyed by repository ID. */
  readonly pullRequestTargets?: Readonly<Record<string, string>>;
  /** The summary the comment on the issue carries; absent: no comment. */
  readonly comment?: string;
  readonly moveId?: string;
  /** Absent: the connection's setting. */
  readonly worklog?: boolean;
}

/** What a hand-off did: `via` and the pull request, or the compare page the app opens; what failed is in `warnings`. */
export interface HandOffDone {
  readonly commitSha: string;
  readonly branch: string;
  readonly pullRequestUrl: string | null;
  readonly compareUrl: string | null;
  readonly via: string | null;
  readonly commented: boolean;
  /** The move's label, null when the issue stayed as it was. */
  readonly moved: string | null;
  readonly warnings: readonly string[];
  readonly at: Iso;
  readonly loggedSeconds: number | null;
  readonly partial?: boolean;
  readonly repositories?: readonly {
    readonly id: string;
    readonly folderDisplay: string;
    readonly branch: string;
    readonly commitSha: string | null;
    readonly pullRequestUrl: string | null;
    readonly compareUrl: string | null;
    readonly via: string | null;
    readonly pushed: boolean;
  }[];
}

export interface HandedOff {
  readonly run: Run;
  readonly handoff: HandOffDone;
  readonly masked: number;
}

/** A call of the run's endpoints that waits in Approvals; `env` and `summary` may be missing. */
export interface RunApproval {
  readonly id: string;
  readonly tool: string;
  readonly endpoint: string;
  readonly env: string | null;
  readonly connection: string | null;
  readonly summary: string | null;
  readonly createdAt: Iso;
  readonly expiresAt: Iso;
}

/** A part of an issue an agent may get; `placeholder` is where the template puts it, null for pictures. */
export interface RunPart {
  readonly id: string;
  readonly label: string;
  readonly placeholder: string | null;
  readonly on: boolean;
}

/**
 * `GET /connections/{id}/settings`: what agents get from the connection's issues, the first message made of them, and
 * what GateRook writes back. `offers` says which updates the tracker has; `statuses` are its statuses to move to.
 */
export interface RunSettings {
  readonly connectionId: string;
  readonly kind: string;
  readonly parts: readonly RunPart[];
  readonly template: string;
  readonly defaultTemplate: string;
  readonly placeholders: readonly string[];
  readonly offers: {
    readonly statuses: boolean;
    readonly worklog: boolean;
    readonly fixes: boolean;
  };
  readonly startStatus: string | null;
  readonly handOffComment: boolean;
  readonly handOffStatus: string | null;
  readonly worklog: boolean;
  readonly fixes: boolean;
  readonly statuses: readonly string[];
}

/** What a save changes; the rest stays. A blank template is the tracker's again; a null status is no move. */
export interface SaveRunSettings {
  readonly parts?: Readonly<Record<string, boolean>>;
  readonly template?: string | null;
  readonly startStatus?: string | null;
  readonly handOffComment?: boolean;
  readonly handOffStatus?: string | null;
  readonly worklog?: boolean;
  readonly fixes?: boolean;
}

/** The host a tracker is opened at: `github.com` for GitHub's public API, without an Enterprise Server's `/api/v3`. */
export function trackerHost(baseUrl: string): string {
  try {
    const host = new URL(baseUrl).host;
    return host === 'api.github.com' ? 'github.com' : host;
  } catch {
    return baseUrl;
  }
}

/** The Development tab's admin API (`/api/development/**`): trackers, issues, agents, installers and their jobs. */
@Injectable({ providedIn: 'root' })
export class DevelopmentApi {
  private readonly api = inject(ApiClient);

  trackers(): Promise<TrackerKind[]> {
    return this.api.get('/api/development/trackers');
  }

  connections(): Promise<TrackerConnection[]> {
    return this.api.get('/api/development/connections');
  }

  connect(request: ConnectRequest): Promise<TrackerConnection> {
    return this.api.post('/api/development/connections', request);
  }

  replaceToken(id: string, token: string): Promise<TrackerConnection> {
    return this.api.put(ApiClient.path`/api/development/connections/${id}/credential`, { token });
  }

  disconnect(id: string): Promise<void> {
    return this.api.delete(ApiClient.path`/api/development/connections/${id}`);
  }

  /** Starts a sign-in in the browser that connects a new tracker of `kind`. */
  startSignIn(kind: string): Promise<SignInFlow> {
    return this.api.post('/api/development/connections/sign-in', { kind });
  }

  /** Signs a connection in again: the same account and site keep it. */
  signInAgain(id: string): Promise<SignInFlow> {
    return this.api.post(ApiClient.path`/api/development/connections/${id}/sign-in`);
  }

  signInFlow(flowId: string): Promise<SignInFlow> {
    return this.api.get(ApiClient.path`/api/development/sign-ins/${flowId}`);
  }

  /** The Jira site to connect, one of those the flow listed. */
  chooseSite(flowId: string, cloudId: string): Promise<SignInFlow> {
    return this.api.post(ApiClient.path`/api/development/sign-ins/${flowId}/site`, { cloudId });
  }

  cancelSignIn(flowId: string): Promise<void> {
    return this.api.delete(ApiClient.path`/api/development/sign-ins/${flowId}`);
  }

  scopes(id: string): Promise<TrackerScope[]> {
    return this.api.get(ApiClient.path`/api/development/connections/${id}/scopes`);
  }

  scopeBranches(id: string, scope: string, folder: ProjectFolderRef): Promise<ProjectBranches> {
    return this.api.post(ApiClient.path`/api/development/connections/${id}/scopes/branches`, { scope, ...folder });
  }

  saveIssueFilter(id: string, jql: string | null, version: number): Promise<TrackerConnection> {
    return this.api.put(ApiClient.path`/api/development/connections/${id}/issue-filter`, { jql, version });
  }

  saveScope(id: string, scope: SaveScope): Promise<TrackerScope> {
    return this.api.put(ApiClient.path`/api/development/connections/${id}/scopes`, scope);
  }

  /** The connection's settings for runs, with its tracker's statuses unless `statuses` is false. */
  runSettings(id: string, statuses = true): Promise<RunSettings> {
    const path = ApiClient.path`/api/development/connections/${id}/settings`;
    return statuses ? this.api.get(path) : this.api.get(path, { statuses });
  }

  saveRunSettings(id: string, change: SaveRunSettings): Promise<RunSettings> {
    return this.api.put(ApiClient.path`/api/development/connections/${id}/settings`, change);
  }

  issues(query: IssueQuery): Promise<IssuePage> {
    return this.api.get('/api/development/issues', {
      connection: query.connection,
      scope: query.scope,
      sort: query.sort,
      q: query.q,
      cursor: query.cursor,
    });
  }

  cachedIssues(query: IssueQuery): Promise<CachedIssues> {
    return this.api.get('/api/development/issues/cached', {
      connection: query.connection,
      scope: query.scope,
      sort: query.sort,
      q: query.q,
    });
  }

  /** One issue with its description, as its tracker has it. */
  issue(connection: string, key: string): Promise<Issue> {
    return this.api.get('/api/development/issue', { connection, key });
  }

  issueTransitions(connection: string, key: string): Promise<readonly IssueTransition[]> {
    return this.api.get('/api/development/issue/transitions', { connection, key });
  }

  transitionIssue(connection: string, key: string, id: string, fromStatus: string, toStatus: string): Promise<IssueTransition> {
    return this.api.post('/api/development/issue/transitions', { connection, key, id, fromStatus, toStatus });
  }

  createMeta(connection: string, scope: string): Promise<CreateMeta> {
    return this.api.get('/api/development/create-meta', { connection, scope });
  }

  createIssue(request: CreateIssue): Promise<CreatedIssue> {
    return this.api.post('/api/development/issues', request);
  }

  draftIssue(request: IssueDraftRequest): Promise<IssueDraftReply> {
    return this.api.post('/api/development/issues/draft', request);
  }

  accountModels(accountId: string): Promise<AgentModelList> {
    return this.api.get(ApiClient.path`/api/development/agents/accounts/${accountId}/models`);
  }

  agents(): Promise<DevelopmentAgent[]> {
    return this.api.get('/api/development/agents');
  }

  /** Looks for the programs again (one installed in a terminal) and answers with the list. */
  scan(): Promise<DevelopmentAgent[]> {
    return this.api.post('/api/development/agents/scan');
  }

  addAccount(agent: string, name: string): Promise<AgentAccount> {
    return this.api.post(ApiClient.path`/api/development/agents/${agent}/accounts`, { name });
  }

  renameAccount(id: string, name: string, version: number): Promise<AgentAccount> {
    return this.api.patch(ApiClient.path`/api/development/agents/accounts/${id}`, {
      name,
      version,
    });
  }

  removeAccount(id: string, version: number): Promise<void> {
    return this.api.delete(ApiClient.path`/api/development/agents/accounts/${id}`, undefined, {
      version,
    });
  }

  makeDefault(id: string): Promise<AgentAccount> {
    return this.api.post(ApiClient.path`/api/development/agents/accounts/${id}/default`);
  }

  /** Starts the agent's own sign-in for the account; its output is a job. */
  signIn(id: string): Promise<{ readonly jobId: string }> {
    return this.api.post(ApiClient.path`/api/development/agents/accounts/${id}/sign-in`);
  }

  installPlan(agent: string, method: string): Promise<InstallPlan> {
    return this.api.get(ApiClient.path`/api/development/agents/${agent}/install/plan`, { method });
  }

  /** Runs the reviewed plan: `confirmDigest` is the plan's own; a plan that changed since is refused (409). */
  install(
    agent: string,
    methodId: string,
    confirmDigest: string,
  ): Promise<{ readonly jobId: string }> {
    return this.api.post(ApiClient.path`/api/development/agents/${agent}/install`, {
      methodId,
      confirmDigest,
    });
  }

  /** The job with the output lines after `after`; ask again with the answer's `last`. */
  job(id: string, after: number): Promise<DevelopmentJob> {
    return this.api.get(ApiClient.path`/api/development/jobs/${id}`, { after });
  }

  cancelJob(id: string): Promise<void> {
    return this.api.post(ApiClient.path`/api/development/jobs/${id}/cancel`);
  }

  /** What a run of the issue would be: with `agent` and `accountId`, or the project's defaults. */
  previewRun(
    connection: string,
    key: string,
    agent?: string,
    accountId?: string,
    folderIds?: readonly string[],
    baseBranches?: Readonly<Record<string, string>>,
    workProfile: WorkProfile = 'standard',
  ): Promise<RunPreview> {
    return this.api.post('/api/development/runs/preview', {
      workProfile,
      connection,
      key,
      ...(agent ? { agent } : {}),
      ...(accountId ? { accountId } : {}),
      ...(folderIds ? { folderIds } : {}),
      ...(baseBranches ? { baseBranches } : {}),
    });
  }

  recommendSkills(previewId: string): Promise<{ readonly recommended: readonly string[] }> {
    return this.api.post(ApiClient.path`/api/development/runs/preview/${previewId}/skills`);
  }

  skillSets(): Promise<readonly SkillSet[]> {
    return this.api.get('/api/development/skill-sets');
  }

  connectSkillSet(name: string, files: readonly { path: string; content: string }[]): Promise<SkillSet> {
    return this.api.post('/api/development/skill-sets', { name, files });
  }

  connectGithubSkillSet(name: string, url: string): Promise<SkillSet> {
    return this.api.post('/api/development/skill-sets/github', { name, url });
  }

  disconnectSkillSet(id: string): Promise<void> {
    return this.api.delete(ApiClient.path`/api/development/skill-sets/${id}`);
  }

  /** Starts the previewed run; Bypass permissions goes with its confirmation. */
  startRun({ attachments = [], ...request }: StartRun): Promise<RunSent> {
    return this.api.post('/api/development/runs', {
      ...request,
      ...messageAttachments(attachments),
      ...(request.mode === 'bypass' ? { confirm: CONFIRM_BYPASS } : {}),
    });
  }

  runs(): Promise<Run[]> {
    return this.api.get('/api/development/runs');
  }

  run(id: string): Promise<Run> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}`);
  }

  runItems(id: string, after: number): Promise<RunItemsPage> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/items`, { after });
  }

  /** File and folder choices travel as grant tokens. A clipboard screenshot carries its PNG bytes. */
  sendMessage(
    id: string,
    text: string,
    attachments: readonly (string | ClipboardPng)[] = [],
    agentGeneration = 0,
    options: { onlyAfterSwitch?: boolean; resumeIfNeeded?: boolean; later?: boolean } = {},
  ): Promise<RunSent> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/messages`, {
      text, agentGeneration,
      ...(options.onlyAfterSwitch ? { onlyAfterSwitch: true } : {}),
      ...(options.resumeIfNeeded ? { resumeIfNeeded: true } : {}),
      ...(options.later ? { later: true } : {}),
      ...messageAttachments(attachments),
    });
  }

  /**
   * Sends a waiting message now: a turn in progress that takes messages (`takesInput`) reads it at the agent's next
   * step; any other turn in progress is interrupted for it.
   */
  sendQueuedNow(id: string, messageId: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/queue/${messageId}/send`);
  }

  /** Interrupts the turn in progress and continues it in the mode chosen during it. */
  applyRunMode(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/mode/apply`);
  }

  /** Takes a waiting message back: it is never sent. */
  removeQueued(id: string, messageId: string): Promise<Run> {
    return this.api.delete(ApiClient.path`/api/development/runs/${id}/queue/${messageId}`);
  }

  /** The run's browser: whether runs get one, whether the desktop app hosts it now, and the sites allowed so far. */
  runBrowser(id: string): Promise<RunBrowserView> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/browser`);
  }

  /** Withdraws an allowed site: the run's tabs on it close, and the agent must ask for it again. */
  revokeBrowserSite(id: string, site: string): Promise<void> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/browser/revoke`, { site });
  }

  /** Stops a dev server of the run and everything it started. */
  stopBrowserServer(id: string, serverId: string): Promise<void> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/browser/servers/stop`, { serverId });
  }

  /** Closes the run's browser: its tabs, its sign-ins, its allowed sites and its dev servers. */
  closeBrowser(id: string): Promise<void> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/browser/close`);
  }

  /** Stops one of the agent's subagents, the item of its call; the agent goes on. */
  stopSubagent(id: string, itemId: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/subagents/${itemId}/stop`);
  }

  /** The answer to the agent's question `itemId`. */
  answer(id: string, itemId: string, text: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/answers`, { itemId, text });
  }

  /**
   * The decision on the agent's request `itemId`: one of the options it offered; `message`, with a refusal only, tells
   * the agent what to do instead.
   */
  decide(id: string, itemId: string, optionId: string, message?: string): Promise<Run> {
    return this.api.post(
      ApiClient.path`/api/development/runs/${id}/permissions/${itemId}`,
      message === undefined ? { optionId } : { optionId, message },
    );
  }

  /** A new mode, model or effort; a blank model or effort is the agent's default. */
  configureRun(
    id: string,
    change: { readonly mode?: RunMode; readonly model?: string; readonly effort?: string },
    agentGeneration = 0,
  ): Promise<Run> {
    return this.api.patch(ApiClient.path`/api/development/runs/${id}`, {
      ...change, agentGeneration,
      ...(change.mode === 'bypass' ? { confirm: CONFIRM_BYPASS } : {}),
    });
  }

  /** Turns stages on or off: `stagesOff` lists every stage that is to be off, the others go on. */
  setRunStages(id: string, stagesOff: readonly RunStageId[], cursor?: Pick<RunPipeline, 'stage' | 'round' | 'workPolicy'>): Promise<Run> {
    return this.api.patch(ApiClient.path`/api/development/runs/${id}/stages`, { stagesOff, ...(cursor && {stage: cursor.stage, round: cursor.round, policyRevision: cursor.workPolicy?.revision}) });
  }

  /**
   * Approves the plan that waits for the person (`pipeline.waiting` is `approval`) in `plan`, the round of the plan
   * they read: the work starts. 409 when the agent revised the plan since.
   */
  approvePlan(id: string, plan: number): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/plan/approve`, { plan });
  }

  /** Skip the remaining review of the exact stored plan the person selected. */
  skipPlanReview(id: string, planRound: number, afterBlockers: boolean): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/skip-plan-review`, { planRound, afterBlockers });
  }

  skipVerification(id: string, stage: 'checks' | 'findings', round: number, tree?: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/skip-verification`, { stage, round, ...(tree && {tree}) });
  }

  changeWorkProfile(id: string, workProfile: WorkProfile, round: number): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/profile`, {workProfile, round});
  }

  requestWorkChanges(id: string, text: string, stage: RunStageId, round: number): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/request-changes`, {text, stage, round});
  }

  verificationRecord(id: string): Promise<VerificationRecord> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/verification`);
  }

  prepareCheck(id: string, request: CheckRequest): Promise<ObservedCheck> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/verification/prepare`, request);
  }

  executeCheck(id: string, checkId: string, tree: string): Promise<ObservedCheck> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/verification/${checkId}/execute`, {tree, background: true});
  }

  revokeCheck(id: string, checkId: string): Promise<ObservedCheck> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/verification/${checkId}/revoke`, {});
  }

  /** Asks the agent for the brief, the plan or the report of the work it ended its turn without reporting. */
  askForStage(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/ask`);
  }

  /**
   * Starts again, with the run's agent and account now, the stage sessions a usage limit stopped, a test plan whose
   * session ended without one and a check that ended without a verdict. 409 when none waits for another try.
   */
  retryStages(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/retry`);
  }

  /**
   * After the last round of checks allowed (`pipeline.waiting` is `rounds`): sends the run back to Plan with the
   * findings, and every later stage runs again. 409 while it doesn't wait, or when its plan is off.
   */
  sendBackToPlan(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/send-back`);
  }

  /** After the last round of checks allowed: the findings go back to the work for one more round. */
  allowRound(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stages/allow-round`);
  }

  /** The person marks the work merged: GateRook can't read the pull request it waits for. */
  markMerged(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/merged`);
  }

  /** After Close failed: the agent fixes it on Implementation, and the checks run again. */
  sendBackFromClose(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/back`);
  }

  /** After Close failed: the task closes as it is. */
  closeAnyway(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/anyway`);
  }

  /** After the merge: the agent checks the work on the test environment with the test plan's cases for it. */
  checkEnvironment(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/environment`);
  }

  /** A retrospective that didn't finish starts again. */
  retryRetro(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/retro/retry`);
  }

  /** A retrospective that didn't finish: the task closes without a rule. */
  closeWithoutRule(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/retro/close`);
  }

  /** The rule the retrospective suggests goes to the project's rules, and the task closes. */
  addRule(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/rule/add`);
  }

  /** The rule the retrospective suggests is skipped, and the task closes. */
  skipRule(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/close/rule/skip`);
  }

  interruptRun(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/interrupt`);
  }

  stopRun(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stop`);
  }

  resumeRun(id: string, continueStage = false): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/resume`, undefined, continueStage ? { continueStage } : undefined);
  }

  switchContext(id: string): Promise<SwitchContext> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/switch-context`);
  }

  switchAgent(
    run: Pick<Run, 'id' | 'agent' | 'accountId' | 'version'>, agent: string, accountId: string, contextDigest?: string,
    interruptActiveTurn = false,
  ): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${run.id}/switch-agent`, {
      fromAgent: run.agent, fromAccountId: run.accountId, version: run.version, agent, accountId,
      ...(contextDigest ? { contextDigest } : {}),
      ...(interruptActiveTurn ? { interruptActiveTurn } : {}),
    });
  }

  /** Reads, in the background, what was said in the conversation of a run that isn't running in another app. */
  catchUpRun(id: string): Promise<void> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/catch-up`);
  }

  /** Deletes the run's worktree and branch: `branch` is its confirmation. */
  discardRun(id: string, branch: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/discard`, { confirm: branch });
  }

  runDiff(id: string): Promise<RunDiff> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/diff`);
  }

  runFileDiff(id: string, path: string, treeSha?: string): Promise<RunFileDiff> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/diff/file`, treeSha ? { path, treeSha } : { path });
  }

  runDocument(id: string, path: string): Promise<{ readonly text: string }> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/document`, { path });
  }

  handOffPlan(id: string): Promise<HandOffPlan> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/handoff/plan`);
  }

  publishWithAgent(id: string, request: AgentPublicationRequest): Promise<RunSent> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/agent-publication`, request);
  }

  /** GateRook commits the run's work and merges it into the chosen local branches; it pushes nothing. */
  mergeLocally(id: string, request: LocalMergeRequest): Promise<RunMerged> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/merge`, request);
  }

  bringIn(id: string, request: { readonly repository: string; readonly branch: string; readonly sha: string }): Promise<BroughtIn> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/bring-in`, request);
  }

  /** Cancels the merge a bring-in left waiting for its conflicts. */
  cancelBringIn(id: string, repository: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/bring-in/cancel`, { repository });
  }

  handOff(id: string, request: HandOff): Promise<HandedOff> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/handoff`, request);
  }

  /** The run's endpoint calls that wait in Approvals, the closest to their end first. */
  runApprovals(id: string): Promise<RunApproval[]> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/approvals`);
  }

  /** The active issues in the sidebar and the number of runs waiting for the person. */
  summary(): Promise<{ readonly attention: number; readonly activeTasks?: readonly ActiveTask[] }> {
    return this.api.get('/api/development/summary');
  }
}
