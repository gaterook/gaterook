import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import type { ApprovalStatus } from '../../core/api/approvals.api';
import {
  DeliveryRequest,
  DeliveryWorkflows,
  DevelopmentApi,
  Run,
  RunDelivery,
  RunItem,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { RunMessageDraft, RunMessageDrafts } from './run-message-drafts';
import { active, resumable } from './task.data';

const requestStatus: Record<ApprovalStatus, string> = {
  pending: 'Awaiting approval',
  running: 'Service call running',
  completed: 'Service call completed',
  rejected: 'Request rejected',
  expired: 'Request expired',
  failed: 'Service call failed',
  cancelled: 'Request cancelled',
};

/** The longest workflow the core keeps (`TrackerScopes.MAX_WORKFLOW`). */
const MAX_WORKFLOW = 4000;

/**
 * How a project's agent stages or releases its work, in the person's words. GateRook's own instruction (`lead`) comes
 * first and keeps its checks, and production keeps its approval, whatever the workflow says.
 */
interface Workflow {
  readonly title: string;
  readonly lead: (scope: string) => string;
  /** What the dialog asks the first time. */
  readonly ask: (scope: string) => string;
  readonly placeholder: string;
}

interface Stage {
  readonly id: 'review' | 'stage' | 'prod';
  readonly name: string;
  readonly icon: string;
  readonly label: string;
  /** What the button sends without a project workflow. */
  readonly instruction: string;
  readonly workflow?: Workflow;
}

const stages: readonly Stage[] = [
  {
    id: 'review',
    name: 'Code review',
    icon: 'git-pull-request',
    label: 'Start code review',
    instruction:
      'Review the changes for this task. Check for regressions and missing tests, then report findings with file and line references. Leave the worktree unchanged.',
  },
  {
    id: 'stage',
    name: 'Staging',
    icon: 'layers',
    label: 'Request staging',
    instruction:
      'Run the configured staging workflow for the reviewed revision of this task. Verify the repository, commit and staging destination first. Follow the project’s approval policy. Report the provider job and its result, or the missing prerequisite.',
    workflow: {
      title: 'Staging workflow',
      lead: (scope) =>
        `Run the staging workflow of ${scope} below for the reviewed revision of this task. Verify the repository, commit and staging destination first. Follow the project’s approval policy. Report the provider job and its result, or the missing prerequisite.`,
      ask: (scope) =>
        `Describe how an agent stages a reviewed revision of ${scope}: the script or CI job it runs, where it deploys and how it checks the result. GateRook keeps it for every task of ${scope} and sends it with each staging request.`,
      placeholder:
        'Push the branch, run the “Deploy staging” workflow on GitHub Actions for that commit and wait for it. Then check that https://staging.example.com/health answers.',
    },
  },
  {
    id: 'prod',
    name: 'Production',
    icon: 'server',
    label: 'Request production',
    instruction:
      'Submit a production deployment request for this task through the project’s approval workflow. Verify the staging result for the exact commit. Include the repository, revision, destination and job. Let the configured workflow start production after the release owner approves that exact deployment. If the revision, staging result or approval workflow is unavailable, report what is missing.',
    workflow: {
      title: 'Production workflow',
      lead: (scope) =>
        `Submit a production deployment request for this task through the project’s approval workflow, following the production workflow of ${scope} below. Verify the staging result for the exact commit. Include the repository, revision, destination and job. Let the configured workflow start production after the release owner approves that exact deployment. If the revision, staging result or approval workflow is unavailable, report what is missing.`,
      ask: (scope) =>
        `Describe how an agent asks to release a staged revision of ${scope}: the release job or script, who approves it and how it checks the result. GateRook keeps it for every task of ${scope} and sends it with each production request. Production still waits for the approval it requires.`,
      placeholder:
        'Open a release request for the staged commit in the deployments repository and wait for the release owner’s approval. Then run the “Deploy production” workflow and check the error rate on the dashboard.',
    },
  },
];

/** The workflow as a Markdown quote: every line stays inside it, so none of its words read as GateRook's own. */
function quoted(text: string): string {
  return text
    .split('\n')
    .map((line) => (line ? '> ' + line : '>'))
    .join('\n');
}

/**
 * What a button sends: GateRook's instruction, then the project's workflow as the person described it, quoted, and a
 * last line that keeps the instruction's checks and approval whatever the workflow says.
 */
function instructionFor(
  stage: Stage,
  scope: string | null,
  workflow: string | null | undefined,
): string {
  if (!stage.workflow || !scope || !workflow) return stage.instruction;
  return (
    requestStart(stage.workflow, scope) +
    `${quoted(workflow)}\n\nThe workflow says how to do this. It doesn’t replace the checks or the approval asked for above.`
  );
}

/** How a request with the project's workflow always begins, whatever the workflow says. */
function requestStart(workflow: Workflow, scope: string): string {
  return `${workflow.lead(scope)}\n\n${workflow.title} of ${scope}, as described in GateRook:\n\n`;
}

/**
 * Whether a message the person sent, or one that waits, is the stage's request: GateRook's own instruction, or one
 * with the project's workflow by the start it always has. So a request sent before the workflow changed still counts,
 * and so does a run list's preview of a long one, which keeps that start.
 */
function isRequest(text: unknown, stage: Stage, scope: string | null): boolean {
  if (typeof text !== 'string') return false;
  if (text === stage.instruction) return true;
  return !!stage.workflow && !!scope && text.startsWith(requestStart(stage.workflow, scope));
}

interface Recipient {
  readonly id: string;
  readonly generation: number;
  readonly draft: RunMessageDraft;
}

interface ActionFeedback {
  readonly stage: Stage['id'];
  readonly state: 'sending' | 'queued' | 'sent' | 'error';
  readonly text: string;
  readonly source: Run;
  readonly accepted?: Run;
}

/** The workflow dialog: asked before the first request (`ask`) or opened from its settings button (`edit`). */
interface WorkflowEdit {
  readonly stage: Stage & { readonly id: 'stage' | 'prod'; readonly workflow: Workflow };
  readonly mode: 'ask' | 'edit';
  readonly recipient: Recipient;
  readonly connectionId: string;
  readonly scope: string;
  /** The workflow the page read: the core changes it only from this text. */
  readonly previous: string | null;
}

/** A host link can identify a PR. Its presence in a conversation says nothing about its merge or checks. */
function pullLink(value: string) {
  if (!URL.canParse(value) || /[\s\\]/.test(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const path = /^\/(.+)\/(?:pull|(?:-\/)?merge_requests)\/(\d+)\/?$/.exec(url.pathname);
  if (!path) return null;
  return { href: url.origin + url.pathname, label: path[1] + ' #' + path[2] };
}

@Component({
  selector: 'gw-task-delivery',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [GwIcon, RouterLink, NgTemplateOutlet, GwDialog, GwDialogClose],
  templateUrl: './task-delivery.html',
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .delivery-path {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .delivery-path p {
      margin: 0;
    }
    .request {
      display: grid;
      gap: var(--gw-space-1);
      margin-block-start: var(--gw-space-1);
      overflow-wrap: anywhere;
    }
    .request + .request {
      margin-block-start: var(--gw-space-2);
    }
  `,
})
export class GwTaskDelivery {
  readonly run = input.required<Run>();
  readonly items = input.required<readonly RunItem[]>();
  readonly busy = input(false);
  readonly pendingReply = input(false);
  readonly askInChat = output<void>();
  readonly sent = output<void>();
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly drafts = inject(RunMessageDrafts);
  private readonly owner = inject(DestroyRef);
  private readonly recipient = computed<Recipient>(
    () => {
      const run = this.run();
      return { id: run.id, generation: run.agentGeneration ?? 0, draft: this.drafts.for(run) };
    },
    { equal: (a, b) => a.draft === b.draft },
  );
  private readonly feedback = linkedSignal<Recipient, ActionFeedback | null>({
    source: this.recipient,
    computation: () => null,
  });
  private readonly revision = signal(0);
  protected readonly records = resource({
    params: () => ({ recipient: this.recipient(), revision: this.revision() }),
    loader: ({ params }) => this.api.runDelivery(params.recipient.id),
  });
  /**
   * The workflows of the run's project as the records say, or as this page has just saved them until the records are
   * read again; `undefined` until they are read, `null` when the project has none to offer (no project, an older core,
   * or settings changed outside GateRook).
   */
  private readonly workflows = linkedSignal<
    RunDelivery | undefined,
    DeliveryWorkflows | null | undefined
  >({
    source: () => (this.records.hasValue() ? this.records.value() : undefined),
    computation: (delivery) => (delivery === undefined ? undefined : (delivery.workflows ?? null)),
  });
  protected readonly canAsk = computed(() => active(this.run()) || resumable(this.run()));
  protected readonly waiting = computed(
    () => !!this.run().waiting || !!this.run().approvals || this.pendingReply(),
  );
  private readonly latestInstruction = computed(() => {
    const items = this.items();
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === 'agent-switch') break;
      if (items[i].kind === 'user') return items[i].payload['text'];
    }
    return null;
  });
  protected readonly rows = computed(() => {
    const run = this.run();
    const recipient = this.recipient();
    const feedback = this.feedback();
    const records = this.records.hasValue() ? this.records.value().requests : [];
    const workflows = this.workflows();
    return stages.map((stage) => {
      const requests = records.filter((request) => request.env === stage.id);
      const active =
        requests.find((request) => request.status === 'pending') ??
        requests.find((request) => request.status === 'running');
      const latest = active ?? requests[0];
      // A project workflow of its own needs the project and a core that reads its workflows.
      const configurable = !!stage.workflow && !!run.scope && !!workflows;
      const workflow =
        configurable && workflows && stage.id !== 'review' ? workflows[stage.id] : null;
      const instruction = instructionFor(stage, run.scope, workflow);
      // By the request's fixed start, not its whole text: editing the workflow mustn't free a second request.
      const queued = run.queue?.some((message) => isRequest(message.text, stage, run.scope));
      const processing =
        run.state === 'working' && isRequest(this.latestInstruction(), stage, run.scope);
      // Queue-only changes can have the same version and sequence. A fresh snapshot owns its queue.
      const recent =
        feedback?.stage === stage.id &&
        (feedback.state === 'sending' ||
          feedback.state === 'error' ||
          feedback.source === run ||
          feedback.accepted === run)
          ? feedback
          : null;
      const note = queued
        ? 'Queued for the agent'
        : processing
          ? 'Sent to the agent'
          : recent?.text;
      return {
        stage,
        recipient,
        active,
        latest,
        other: requests.filter((request) => request !== latest),
        configurable,
        workflow,
        instruction,
        offer:
          !active &&
          this.canAsk() &&
          !this.waiting() &&
          (stage.id === 'review' || this.records.hasValue()),
        disabled:
          this.busy() ||
          recipient.draft.sending() ||
          queued ||
          processing ||
          recent?.state === 'sent' ||
          recent?.state === 'queued',
        sending: recent?.state === 'sending',
        note,
        error: recent?.state === 'error' && !queued && !processing,
      };
    });
  });

  private readonly workflowDialog = viewChild.required<GwDialog>('workflowDlg');
  protected readonly editing = signal<WorkflowEdit | null>(null);
  protected readonly draft = signal('');
  protected readonly saving = signal(false);
  protected readonly saveError = signal<{
    readonly title: string;
    readonly detail: string;
    readonly invalid: boolean;
  } | null>(null);
  protected readonly maxWorkflow = MAX_WORKFLOW;
  /** A first workflow needs words; an edit may empty it, which makes the next request ask again. */
  protected readonly cannotSave = computed(
    () => this.saving() || (this.editing()?.mode === 'ask' && !this.draft().trim()),
  );

  protected statusLabel(request: DeliveryRequest): string {
    return requestStatus[request.status];
  }

  protected readonly links = computed(() => {
    const links = new Map<string, { href: string; label: string; source: string }>();
    const add = (value: string, source: string) => {
      const link = pullLink(value);
      if (link && !links.has(link.href)) links.set(link.href, { ...link, source });
    };
    if (this.records.hasValue()) {
      for (const url of this.records.value().pullRequests) add(url, 'Recorded handoff');
    }
    for (const item of this.items()) {
      const text = item.payload['text'];
      if (item.kind !== 'text' || !item.done || typeof text !== 'string') continue;
      for (const m of text.matchAll(/https:\/\/[^\s<>"'()`\[\]]+/gi))
        add(m[0].replace(/[.,;!]+$/, ''), 'Mentioned in chat');
    }
    return [...links.values()];
  });
  protected readonly review = computed(() => {
    for (const item of this.items().slice().reverse()) {
      const text = item.payload['text'];
      if (typeof text !== 'string') continue;
      if (item.kind === 'notice' && /^Merged \S+ into \S+\.$/.test(text))
        return 'Run notice · ' + text;
      if (item.kind !== 'user') continue;
      if (
        text.startsWith(
          'Create a pull request into each selected target branch. I selected this action for ',
        )
      )
        return 'Pull request requested in chat.';
      if (text.startsWith('Merge the reviewed work for ') && text.includes(' locally using Git.'))
        return 'Local merge requested in chat.';
    }
    return null;
  });

  constructor() {
    const events = inject(EventStream);
    const offs = [
      events.on('approval.requested', (e) => {
        if (e.env !== 'dev' && this.run().endpoints.includes(e.endpoint)) this.refresh();
      }),
      events.on('approval.resolved', (e) => {
        if (this.records.hasValue() && this.records.value().requests.some((row) => row.id === e.id))
          this.refresh();
      }),
      events.on('audit.call', (e) => {
        if (e.approvalId && e.phase === 'completed' && this.run().endpoints.includes(e.endpoint))
          this.refresh();
      }),
    ];
    this.owner.onDestroy(() => offs.forEach((off) => off()));
  }

  protected refresh(): void {
    this.revision.update((n) => n + 1);
  }

  /**
   * Sends the stage's request. A stage whose project can keep a workflow and has none asks for it first; the request
   * follows once it is saved.
   */
  protected async requestAction(
    stage: Stage,
    recipient: Recipient,
    opener?: HTMLElement,
  ): Promise<void> {
    const row = this.rows().find((value) => value.stage === stage);
    if (recipient !== this.recipient() || !row?.offer || row.disabled) return;
    if (row.configurable && !row.workflow) {
      this.openWorkflow(stage, 'ask', opener);
      return;
    }
    const run = this.run();
    const current = () => !this.owner.destroyed && this.recipient() === recipient;
    const feedback = { stage: stage.id, source: run };
    recipient.draft.sending.set(true);
    this.feedback.set({ ...feedback, state: 'sending', text: 'Sending to the agent…' });
    try {
      const sent = await this.api.sendMessage(
        recipient.id,
        row.instruction,
        [],
        recipient.generation,
        {
          resumeIfNeeded: resumable(run),
          later: true,
        },
      );
      this.store.setRun(sent.run);
      if (!current()) return;
      this.feedback.set({
        ...feedback,
        accepted: sent.run,
        state: sent.queued ? 'queued' : 'sent',
        text: sent.queued ? 'Queued for the agent' : 'Sent to the agent',
      });
      this.sent.emit();
    } catch (error) {
      if (!current()) return;
      const message = problem(error, 'The request could not be sent');
      this.feedback.set({
        ...feedback,
        state: 'error',
        text: message.title + '. ' + message.detail,
      });
      if (isApiError(error) && error.status === 409) void this.store.refreshRuns();
    } finally {
      recipient.draft.sending.set(false);
    }
  }

  /** Opens the workflow dialog of a stage: to describe it before its first request, or to change it. */
  protected openWorkflow(
    stage: Stage,
    mode: WorkflowEdit['mode'],
    opener?: HTMLElement | null,
  ): void {
    const run = this.run();
    const row = this.rows().find((value) => value.stage === stage);
    if (
      !row?.configurable ||
      !stage.workflow ||
      stage.id === 'review' ||
      !run.scope ||
      this.saving()
    )
      return;
    this.editing.set({
      stage: { ...stage, id: stage.id, workflow: stage.workflow },
      mode,
      recipient: row.recipient,
      connectionId: run.connectionId,
      scope: run.scope,
      previous: row.workflow ?? null,
    });
    this.draft.set(row.workflow ?? '');
    this.saveError.set(null);
    this.workflowDialog().openAfterRender(opener ?? null);
  }

  protected onWorkflowClosed(): void {
    this.editing.set(null);
    this.draft.set('');
    this.saveError.set(null);
  }

  /** Saves the workflow for the project; a workflow asked for before a request sends that request next. */
  protected async saveWorkflow(event: Event): Promise<void> {
    event.preventDefault();
    const edit = this.editing();
    if (!edit || this.cannotSave()) return;
    this.saving.set(true);
    this.saveError.set(null);
    try {
      const saved = await this.api.saveDeliveryWorkflow(edit.connectionId, {
        scope: edit.scope,
        env: edit.stage.id,
        text: this.draft(),
        previous: edit.previous,
      });
      if (this.owner.destroyed) return;
      this.keep(edit, saved);
      // Closed while it saved: the workflow is kept, and a request the person backed out of doesn't go.
      if (this.editing() !== edit) return;
      if (edit.mode === 'ask' && !saved[edit.stage.id]) {
        this.saveError.set({
          title: 'Describe the workflow',
          invalid: true,
          detail: 'Nothing is left of this text once invisible and control characters are removed.',
        });
        return;
      }
      this.workflowDialog().close('saved');
      if (edit.mode === 'ask') {
        // The row now has the workflow, so the request goes out with it, after the usual checks of the recipient.
        const stage = stages.find((value) => value.id === edit.stage.id)!;
        void this.requestAction(stage, edit.recipient);
      }
    } catch (error) {
      if (this.editing() !== edit) return;
      // Changed since the page read it: read it again, so the next save replaces the newer workflow knowingly.
      const conflict = isApiError(error) && error.status === 409;
      const fresh = conflict
        ? await this.api.runDelivery(edit.recipient.id).then(
            (d) => d.workflows ?? null,
            () => null,
          )
        : null;
      if (this.editing() !== edit) return;
      if (fresh) {
        this.keep(edit, fresh);
        this.editing.set({ ...edit, previous: fresh[edit.stage.id] });
        this.saveError.set({
          title: 'Changed meanwhile',
          invalid: false,
          detail:
            'This workflow was changed after you opened it. Save again to replace it with your text, or cancel to keep the new one.',
        });
        return;
      }
      this.saveError.set({
        ...problem(error, 'The workflow wasn’t saved'),
        invalid: isApiError(error) && error.status === 422,
      });
    } finally {
      this.saving.set(false);
    }
  }

  /** The project's workflows as the core just answered them, for the run in view when it is of that project. */
  private keep(edit: WorkflowEdit, workflows: DeliveryWorkflows): void {
    const run = this.run();
    if (run.connectionId === edit.connectionId && run.scope === edit.scope)
      this.workflows.set(workflows);
  }

  protected openLink(event: MouseEvent, href: string): void {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault();
    void this.desktop.openChatLink(href).catch((e: unknown) =>
      this.toasts.show({
        tone: 'danger',
        title: 'The pull request didn’t open',
        body: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}
