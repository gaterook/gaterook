import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client';
import { isApiError } from './api-error';
import type { ApprovalStatus } from './approvals.api';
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
  /** An issue's fields can be changed where it is read (`GET /api/development/issue/fields`). */
  readonly editing: boolean;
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
 * GateRook, `needs-sign-in` when the tracker no longer accepts its sign-in, `token-refused` when the tracker refused
 * its token the last time it was used.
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
  readonly state: 'connected' | 'changed' | 'needs-sign-in' | 'token-refused';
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
  readonly folder: ProjectFolder;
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
  /** How agents stage and release its work. Older cores omit it. */
  readonly workflows?: DeliveryWorkflows;
}

/**
 * A project's delivery workflows in the person's words: what Request staging (`stage`) and Request production (`prod`)
 * send after GateRook's own instruction. Null where none is described yet.
 */
export interface DeliveryWorkflows {
  readonly stage: string | null;
  readonly prod: string | null;
}

/** `PUT /connections/{id}/scopes/workflow`: one workflow; a blank text removes it. `previous` is the text the page read. */
export interface SaveDeliveryWorkflow {
  readonly scope: string;
  readonly env: 'stage' | 'prod';
  readonly text: string;
  readonly previous: string | null;
}

/**
 * A repository's workflow notes: what to do when its work is ready for review (`review`), how to test it (`test`), how
 * to deploy it to staging (`stage`) and how to release it to production (`prod`).
 */
export type WorkflowNoteKind = 'review' | 'test' | 'stage' | 'prod';

/** One workflow note as an agent or the person last wrote it; an agent's names the agent and the ticket. */
export interface WorkflowNote {
  readonly kind: WorkflowNoteKind;
  readonly text: string;
  readonly author: 'agent' | 'person';
  readonly agent: string | null;
  readonly issueKey: string | null;
  readonly runId: string | null;
  readonly updatedAt: Iso;
}

/** A repository of a run with its workflow notes, in the order a task meets them. */
export interface RepositoryWorkflow {
  readonly id: string;
  /** Its worktree folder in the run. */
  readonly repository: string;
  /** The name of the repository's own folder. */
  readonly folder: string;
  readonly notes: readonly WorkflowNote[];
}

/** `PUT /runs/{id}/workflow-notes`: one note of a repository of the run; a blank text clears it. */
export interface SaveWorkflowNote {
  readonly repository: string;
  readonly kind: WorkflowNoteKind;
  readonly text: string;
  /** The text the page read; null when it read none. */
  readonly previous: string | null;
}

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
  /** Both delivery workflows as they are to be, a blank one removed; absent keeps them. */
  readonly workflows?: DeliveryWorkflows;
}

export interface IssueSprint {
  readonly id: string;
  readonly name: string;
  readonly state: 'active' | 'future' | 'closed';
  readonly startDate: Iso | null;
  readonly endDate: Iso | null;
}

/** `rank`: the ticket system's order of work (Jira's Rank); where there is none, the recently updated first. */
export type IssueSort = 'filter' | 'updated' | 'newest' | 'oldest' | 'rank';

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

/** Additional fields for the open issue. Picture data is validated raster content encoded in base64. */
export interface IssueDetails {
  readonly acceptanceCriteria: string | null;
  readonly comments: readonly {
    readonly author: string;
    readonly at: Iso | null;
    readonly body: string;
  }[];
  readonly images: readonly {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly data: string;
  }[];
  readonly leftOut: readonly string[];
}

/**
 * How a field of an issue is edited where it is read (`development.IssueFields.Field`): `text` is one line, `markup`
 * the tracker's own formatted text, `select` and `sprint` one of `options` or none, `multi` some of them, `labels`
 * words without spaces, `user` and `users` people the tracker finds, `readonly` shown only.
 */
export type IssueFieldKind =
  | 'text'
  | 'markup'
  | 'number'
  | 'date'
  | 'datetime'
  | 'select'
  | 'multi'
  | 'labels'
  | 'user'
  | 'users'
  | 'sprint'
  | 'readonly';

/** An option, a person or a label (whose id is the label itself). */
export interface IssueFieldOption {
  readonly id: string;
  readonly name: string;
}

export interface IssueField {
  readonly id: string;
  readonly name: string;
  readonly kind: IssueFieldKind;
  readonly required: boolean;
  /** The value of a text, markup, number, date (`2026-12-31`), datetime (an ISO instant) or read-only field. */
  readonly text: string | null;
  /** The chosen options, people or labels. */
  readonly values: readonly IssueFieldOption[];
  /** What a select, multi or sprint field may be set to. */
  readonly options: readonly IssueFieldOption[];
  readonly maxLength: number | null;
}

/** `GET /api/development/issue/fields`: what the person may change in an issue, with the values it has now. */
export interface IssueFields {
  readonly key: string;
  readonly fields: readonly IssueField[];
}

/** A field's value in an edit: text or null for a textual field, the ids of the choices for the others. */
export type IssueFieldValue = string | null | readonly string[];

/** `POST /api/development/issue/fields`: `from` is the value the person saw, which the core checks is still there. */
export interface IssueFieldEdit {
  readonly connection: string;
  readonly key: string;
  readonly field: string;
  readonly from: IssueFieldValue;
  /** Null when the new text comes as `toDoc`. */
  readonly to: IssueFieldValue;
  /** A formatted text from the visual editor, written as the tracker's markup by the core. */
  readonly toDoc?: IssueDescriptionNode;
  /** Pictures pasted into `toDoc`, attached to the issue; its screenshot indices refer to them. */
  readonly images?: readonly IssueImage[];
}

/**
 * The field as the tracker has it after the change (null when it couldn't be read back), the values masked and what
 * the person should check (a picture that wasn't attached).
 */
export interface IssueFieldEdited {
  readonly field: IssueField | null;
  readonly masked: number;
  readonly warnings?: readonly string[];
}

/** The core refused a change because the field changed in the tracker after the person read it. */
export function issueFieldChanged(error: unknown): boolean {
  return (
    isApiError(error) &&
    error.status === 409 &&
    error.problem?.['type'] === 'urn:gaterook:development:issue-field-changed'
  );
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
  /** `done`: the done issues `mine` would list, by the tracker's category of their status. */
  readonly scope: 'mine' | 'done' | 'all' | 'unassigned' | 'released';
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

/**
 * The rich-text nodes accepted by issue creation and by a change of a formatted field. Screenshot indices refer to the
 * request's images. `raw` (in a line) and `raw_block` (a whole block at the top) carry Jira markup the editor kept
 * as it was, written back unchanged: only Jira takes them.
 */
export interface IssueDescriptionNode {
  readonly type:
    | 'doc'
    | 'paragraph'
    | 'heading'
    | 'blockquote'
    | 'bullet_list'
    | 'ordered_list'
    | 'list_item'
    | 'code_block'
    | 'text'
    | 'hard_break'
    | 'screenshot'
    | 'raw'
    | 'raw_block';
  readonly content?: readonly IssueDescriptionNode[];
  readonly text?: string;
  readonly marks?: readonly { readonly type: 'em' | 'strong' | 'code' }[];
  readonly attrs?: {
    readonly index?: number;
    readonly order?: number;
    readonly level?: number;
    readonly wiki?: string;
  };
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

export type IssueDraftReply =
  { readonly question: string } | { readonly summary: string; readonly description: string };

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
  /** The last account used for a task, if still available. */
  readonly lastUsed?: boolean;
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
  readonly supportsUltra?: boolean | null;
  readonly supportsFast?: boolean | null;
}

export interface AgentModelList {
  readonly models: readonly AgentModelOption[];
  readonly message: string | null;
  /** Most recently used first. An empty ID means the agent's Default. */
  readonly recentModelIds?: readonly string[];
  readonly defaultModel?: string | null;
  readonly ultraMode?: boolean | null;
  readonly fastMode?: boolean | null;
  /** When the core discovered these models from the CLI (used to compute the 12-hour TTL). */
  readonly loadedAt?: Iso | null;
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

export type RunMode = 'ask' | 'edit' | 'bypass';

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
  readonly folderSource: 'scope' | 'remote' | 'manual' | null;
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
  readonly turboCode?: boolean;
  readonly turboConcurrency?: number;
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
    | 'discarded'
    | 'changed';
  readonly waiting: 'permission' | 'question' | null;
  readonly approvals: number;
  readonly mode: RunMode;
  readonly model: string | null;
  readonly effort: string | null;
  readonly ultraMode?: boolean | null;
  readonly fastMode?: boolean | null;
  readonly branch: string;
  readonly baseBranch: string | null;
  readonly baseSha: string | null;
  readonly worktree: string | null;
  readonly worktreeDisplay: string | null;
  readonly endpoints: readonly string[];
  readonly error: string | null;
  /** The agent's latest reported progress, with its current step when one remains. */
  readonly plan?: RunPlan | null;
  /** Latest work on an unfinished plan's turn, excluding program notices and usage updates. */
  readonly replySeq?: number | null;
  /** Local to the desktop. DevelopmentStore sets this only for the reply wait the person marked solved. */
  readonly replySolved?: boolean;
  /** The person's messages awaiting delivery to this agent, in dispatch order. */
  readonly queue?: readonly QueuedMessage[];
  /** The agent stops one of its subagents on the person's word (`stopSubagent`). */
  readonly stopsSubagents?: boolean;
  /** The turn in progress still runs in the mode the run had before; `applyRunMode` moves it at once. */
  readonly modePending?: boolean;
  /** The turn in progress takes the person's messages now: the agent reads them at its next step. */
  readonly takesInput?: boolean;
  /**
   * How many tasks the agent left running in the background still run (commands, subagents, monitors). When one ends,
   * the agent goes on by itself, so an idle run with any works in the background. Older cores omit it.
   */
  readonly background?: number;
  /** Whether an idle run still has work pending, including subagents and TurboCode workers. Older cores omit it. */
  readonly pendingWork?: boolean;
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
  readonly turboCode?: boolean;
  readonly turboConcurrency?: number;
  readonly previewId: string;
  readonly branch?: string;
  /** The first message as edited; absent sends the suggested one. */
  readonly message?: string;
  /** Local file grants and clipboard screenshots for the agent's first message. */
  readonly attachments?: readonly (string | ClipboardPng)[];
  readonly mode: RunMode;
  readonly model?: string;
  readonly effort?: string;
  readonly ultraMode?: boolean;
  readonly fastMode?: boolean;
  readonly endpoints: readonly string[];
  /** The preview's pictures the agent gets: absent for all of them, empty for none. */
  readonly images?: readonly string[];
  /** Omit to use the preview's recommendations. An empty array starts without skills. */
  readonly skills?: readonly string[];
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
  readonly gateRook?: boolean;
  readonly id: string;
  readonly text: string;
  readonly truncated?: boolean;
  readonly attachments: readonly {
    readonly kind: string;
    readonly name: string;
    readonly preview?: boolean;
  }[];
  readonly at: Iso;
}

/** PNG bytes from a pasted screenshot, encoded as base64 for a run message. */
export interface ClipboardPng {
  readonly clipboardPng: string;
}

function messageAttachments(items: readonly (string | ClipboardPng)[]) {
  return items.length
    ? {
        attachments: items.map((item) =>
          typeof item === 'string' ? { token: item } : { clipboardPng: item.clipboardPng },
        ),
      }
    : {};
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

/** Git snapshots and branch tips available to the run's current agent. */
export interface RunActions {
  readonly runId: string;
  readonly headSha: string;
  readonly localMergeHeadSha: string;
  readonly treeSha: string;
  readonly problems: readonly string[];
  readonly localMergeProblems: readonly string[];
  readonly warnings: readonly string[];
  readonly repositories: readonly {
    readonly id: string;
    readonly pr?: {
      readonly headSha: string;
      readonly treeSha: string;
      readonly repository: string | null;
      readonly problem: string | null;
    };
    readonly folderDisplay: string;
    readonly branch: string;
    readonly baseBranch: string;
    readonly changed: boolean;
    readonly localMergeChanged: boolean;
    readonly pushDestinations: readonly string[];
    readonly defaultTarget: string | null;
    readonly localTargetBranches: Readonly<Record<string, string>>;
    readonly targetBranches: Readonly<Record<string, string>>;
    readonly localTargetBranchOrder: readonly string[];
    readonly targetBranchOrder: readonly string[];
  }[];
}

export interface RepositoryPull {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly additions: number;
  readonly deletions: number;
  readonly state: 'open' | 'closed' | 'merged';
  readonly draft: boolean;
  readonly base: string;
  readonly headSha: string;
}

export interface PullStatus {
  readonly repository: string;
  readonly pull: RepositoryPull | null;
  readonly otherPulls: readonly RepositoryPull[];
  readonly compareUrl: string | null;
}

type PullConfirmation = Pick<RepositoryPull, 'number' | 'url' | 'base' | 'headSha'> & { agentGeneration: number };

export type PullMode = 'regular' | 'draft' | 'manual';

export interface AgentPublicationRequest {
  /** Present only for a single repository selected in Changes. */
  readonly prMode?: PullMode;
  readonly action: 'pr' | 'merge';
  readonly agentGeneration: number;
  readonly headSha: string;
  readonly treeSha: string;
  readonly targets: Readonly<Record<string, { readonly branch: string; readonly sha: string }>>;
}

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

export interface DeliveryRequest {
  readonly id: string;
  readonly env: 'stage' | 'prod';
  readonly endpoint: string;
  readonly tool: string;
  readonly status: ApprovalStatus;
  readonly summary: string | null;
  readonly outcome: string | null;
}

export interface RunDelivery {
  readonly pullRequests: readonly string[];
  readonly requests: readonly DeliveryRequest[];
  /**
   * The workflows of the run's project; null for a run without a project or one whose settings were changed outside
   * GateRook. Older cores omit it.
   */
  readonly workflows?: DeliveryWorkflows | null;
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
  };
  readonly startStatus: string | null;

  readonly statuses: readonly string[];
}

/** What a save changes; the rest stays. A blank template is the tracker's again; a null status is no move. */
export interface SaveRunSettings {
  readonly parts?: Readonly<Record<string, boolean>>;
  readonly template?: string | null;
  readonly startStatus?: string | null;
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

  scopeBranches(id: string, scope: string | null, folder: ProjectFolderRef): Promise<ProjectBranches> {
    return this.api.post(ApiClient.path`/api/development/connections/${id}/scopes/branches`, {
      scope,
      ...folder,
    });
  }

  saveIssueFilter(id: string, jql: string | null, version: number): Promise<TrackerConnection> {
    return this.api.put(ApiClient.path`/api/development/connections/${id}/issue-filter`, {
      jql,
      version,
    });
  }

  saveScope(id: string, scope: SaveScope): Promise<TrackerScope> {
    return this.api.put(ApiClient.path`/api/development/connections/${id}/scopes`, scope);
  }

  /** Sets one delivery workflow of a project; returns both as they are now. */
  saveDeliveryWorkflow(id: string, workflow: SaveDeliveryWorkflow): Promise<DeliveryWorkflows> {
    return this.api.put(
      ApiClient.path`/api/development/connections/${id}/scopes/workflow`,
      workflow,
    );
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

  issueDetails(connection: string, key: string): Promise<IssueDetails> {
    return this.api.get('/api/development/issue/details', { connection, key });
  }

  issueTransitions(connection: string, key: string): Promise<readonly IssueTransition[]> {
    return this.api.get('/api/development/issue/transitions', { connection, key });
  }

  transitionIssue(
    connection: string,
    key: string,
    id: string,
    fromStatus: string,
    toStatus: string,
  ): Promise<IssueTransition> {
    return this.api.post('/api/development/issue/transitions', {
      connection,
      key,
      id,
      fromStatus,
      toStatus,
    });
  }

  /** What the person may change in the issue, read fresh from its tracker. */
  issueFields(connection: string, key: string): Promise<IssueFields> {
    return this.api.get('/api/development/issue/fields', { connection, key });
  }

  editIssueField(edit: IssueFieldEdit): Promise<IssueFieldEdited> {
    return this.api.post('/api/development/issue/fields', edit);
  }

  /** People a person field of the issue can be set to, narrowed by `query`. */
  issueUsers(
    connection: string,
    key: string,
    field: string,
    query: string,
  ): Promise<readonly IssueFieldOption[]> {
    return this.api.get('/api/development/issue/users', { connection, key, field, q: query });
  }

  createMeta(connection: string, scope: string): Promise<CreateMeta> {
    return this.api.get('/api/development/create-meta', { connection, scope, includeSprints: false });
  }

  createSprints(connection: string, scope: string): Promise<readonly MetaOption[]> {
    return this.api.get('/api/development/create-meta/sprints', { connection, scope });
  }

  createIssue(request: CreateIssue): Promise<CreatedIssue> {
    return this.api.post('/api/development/issues', request);
  }

  draftIssue(request: IssueDraftRequest): Promise<IssueDraftReply> {
    return this.api.post('/api/development/issues/draft', request);
  }

  accountModels(
    accountId: string,
    modelOrRefresh?: string | boolean,
    refresh = false,
  ): Promise<AgentModelList> {
    const model = typeof modelOrRefresh === 'string' ? modelOrRefresh : undefined;
    const force = typeof modelOrRefresh === 'boolean' ? modelOrRefresh : refresh;
    const params: { model?: string; refresh?: string } = {};
    if (model) params.model = model;
    if (force) params.refresh = 'true';
    return Object.keys(params).length
      ? this.api.get(ApiClient.path`/api/development/agents/accounts/${accountId}/models`, params)
      : this.api.get(ApiClient.path`/api/development/agents/accounts/${accountId}/models`);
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

  /**
   * What a run of the issue would be: with `agent` and `accountId`, or the project's defaults. `from` names the preview
   * on screen that this one replaces after another choice: the core may take the issue from it instead of reading the
   * ticket system again.
   */
  previewRun(
    connection: string,
    key: string,
    agent?: string,
    accountId?: string,
    folderIds?: readonly string[],
    baseBranches?: Readonly<Record<string, string>>,
    from?: string,
    folderTokens?: readonly string[],
  ): Promise<RunPreview> {
    return this.api.post('/api/development/runs/preview', {
      connection,
      key,
      ...(agent ? { agent } : {}),
      ...(accountId ? { accountId } : {}),
      ...(folderIds ? { folderIds } : {}),
      ...(folderTokens?.length ? { folderTokens } : {}),
      ...(baseBranches ? { baseBranches } : {}),
      ...(from ? { from } : {}),
    });
  }

  recommendSkills(previewId: string): Promise<{ readonly recommended: readonly string[] }> {
    return this.api.post(ApiClient.path`/api/development/runs/preview/${previewId}/skills`);
  }

  skillSets(): Promise<readonly SkillSet[]> {
    return this.api.get('/api/development/skill-sets');
  }

  connectSkillSet(
    name: string,
    files: readonly { path: string; content: string }[],
  ): Promise<SkillSet> {
    return this.api.post('/api/development/skill-sets', { name, files });
  }

  connectGithubSkillSet(name: string, url: string): Promise<SkillSet> {
    return this.api.post('/api/development/skill-sets/github', { name, url });
  }

  disconnectSkillSet(id: string): Promise<void> {
    return this.api.delete(ApiClient.path`/api/development/skill-sets/${id}`);
  }

  /**
   * Keeps this permission mode for every new task, whichever project or agent it uses. Bypass permissions goes with
   * its confirmation, the same one a run needs to start in it.
   */
  rememberRunMode(mode: RunMode): Promise<{ readonly mode: RunMode }> {
    return this.api.put('/api/development/runs/mode', {
      mode,
      ...(mode === 'bypass' ? { confirm: CONFIRM_BYPASS } : {}),
    });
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
      text,
      agentGeneration,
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
    return this.api.post(ApiClient.path`/api/development/runs/${id}/browser/servers/stop`, {
      serverId,
    });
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
    change: {
      readonly mode?: RunMode;
      readonly model?: string;
      readonly effort?: string;
      readonly ultraMode?: boolean;
      readonly fastMode?: boolean;
    },
    agentGeneration = 0,
  ): Promise<Run> {
    return this.api.patch(ApiClient.path`/api/development/runs/${id}`, {
      ...change,
      agentGeneration,
      ...(change.mode === 'bypass' ? { confirm: CONFIRM_BYPASS } : {}),
    });
  }

  interruptRun(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/interrupt`);
  }

  stopRun(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/stop`);
  }

  resumeRun(id: string): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/resume`);
  }

  switchContext(id: string): Promise<SwitchContext> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/switch-context`);
  }

  switchAgent(
    run: Pick<Run, 'id' | 'agent' | 'accountId' | 'version'>,
    agent: string,
    accountId: string,
    contextDigest?: string,
    interruptActiveTurn = false,
  ): Promise<Run> {
    return this.api.post(ApiClient.path`/api/development/runs/${run.id}/switch-agent`, {
      fromAgent: run.agent,
      fromAccountId: run.accountId,
      version: run.version,
      agent,
      accountId,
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
    return this.api.get(
      ApiClient.path`/api/development/runs/${id}/diff/file`,
      treeSha ? { path, treeSha } : { path },
    );
  }

  runDocument(id: string, path: string): Promise<{ readonly text: string }> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/document`, { path });
  }

  runActions(id: string): Promise<RunActions> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/actions`);
  }

  repositoryPull(id: string, repository: string, manualTree?: string): Promise<PullStatus> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/repositories/${repository}/pull-request`, { manualTree });
  }

  mergePull(id: string, repository: string, request: PullConfirmation): Promise<RepositoryPull> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/repositories/${repository}/pull-request/merge`, request);
  }

  draftPull(id: string, repository: string, request: PullConfirmation): Promise<RepositoryPull> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/repositories/${repository}/pull-request/draft`, request);
  }

  publishWithAgent(id: string, request: AgentPublicationRequest): Promise<RunSent> {
    return this.api.post(ApiClient.path`/api/development/runs/${id}/agent-publication`, request);
  }

  /** The run's endpoint calls that wait in Approvals, the closest to their end first. */
  runApprovals(id: string): Promise<RunApproval[]> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/approvals`);
  }

  runDelivery(id: string): Promise<RunDelivery> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/delivery`);
  }

  /** The workflow notes of the run's repositories. */
  runWorkflowNotes(id: string): Promise<RepositoryWorkflow[]> {
    return this.api.get(ApiClient.path`/api/development/runs/${id}/workflow-notes`);
  }

  /** Sets one note of a repository of the run as the person's; returns the notes of the run's repositories. */
  saveWorkflowNote(id: string, note: SaveWorkflowNote): Promise<RepositoryWorkflow[]> {
    return this.api.put(ApiClient.path`/api/development/runs/${id}/workflow-notes`, note);
  }

  /** The active issues in the sidebar and the number of runs waiting for the person. */
  summary(): Promise<{ readonly attention: number; readonly activeTasks?: readonly ActiveTask[] }> {
    return this.api.get('/api/development/summary');
  }
}
