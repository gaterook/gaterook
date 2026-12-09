import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, linkedSignal, output, resource, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import type { ApprovalStatus } from '../../core/api/approvals.api';
import { DeliveryRequest, DevelopmentApi, Run, RunItem } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { RunMessageDraft, RunMessageDrafts } from './run-message-drafts';
import { active, resumable } from './task.data';

const requestStatus: Record<ApprovalStatus, string> = {
  pending: 'Awaiting approval', running: 'Service call running', completed: 'Service call completed',
  rejected: 'Request rejected', expired: 'Request expired', failed: 'Service call failed', cancelled: 'Request cancelled',
};

const stages = [
  { id: 'review', name: 'Code review', icon: 'git-pull-request', label: 'Start code review',
    instruction: 'Review the changes for this task. Check for regressions and missing tests, then report findings with file and line references. Leave the worktree unchanged.' },
  { id: 'stage', name: 'Staging', icon: 'layers', label: 'Request staging',
    instruction: 'Run the configured staging workflow for the reviewed revision of this task. Verify the repository, commit and staging destination first. Follow the project’s approval policy. Report the provider job and its result, or the missing prerequisite.' },
  { id: 'prod', name: 'Production', icon: 'server', label: 'Request production',
    instruction: 'Submit a production deployment request for this task through the project’s approval workflow. Verify the staging result for the exact commit. Include the repository, revision, destination and job. Let the configured workflow start production after the release owner approves that exact deployment. If the revision, staging result or approval workflow is unavailable, report what is missing.' },
] as const;
type Stage = typeof stages[number];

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
  imports: [GwIcon, RouterLink, NgTemplateOutlet],
  templateUrl: './task-delivery.html',
  styles: `
    :host { display: block; min-width: 0; }
    .delivery-path { list-style: none; margin: 0; padding: 0; }
    .delivery-path p { margin: 0; }
    .request { display: grid; gap: var(--gw-space-1); margin-block-start: var(--gw-space-1); overflow-wrap: anywhere; }
    .request + .request { margin-block-start: var(--gw-space-2); }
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
  private readonly recipient = computed<Recipient>(() => {
    const run = this.run();
    return { id: run.id, generation: run.agentGeneration ?? 0, draft: this.drafts.for(run) };
  }, { equal: (a, b) => a.draft === b.draft });
  private readonly feedback = linkedSignal<Recipient, ActionFeedback | null>({
    source: this.recipient, computation: () => null,
  });
  private readonly revision = signal(0);
  protected readonly records = resource({
    params: () => ({ recipient: this.recipient(), revision: this.revision() }),
    loader: ({ params }) => this.api.runDelivery(params.recipient.id),
  });
  protected readonly canAsk = computed(() => active(this.run()) || resumable(this.run()));
  protected readonly waiting = computed(() => !!this.run().waiting || !!this.run().approvals || this.pendingReply());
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
    return stages.map(stage => {
      const requests = records.filter(request => request.env === stage.id);
      const active = requests.find(request => request.status === 'pending') ?? requests.find(request => request.status === 'running');
      const latest = active ?? requests[0];
      const queued = run.queue?.some(message => message.text === stage.instruction);
      const processing = run.state === 'working' && this.latestInstruction() === stage.instruction;
      // Queue-only changes can have the same version and sequence. A fresh snapshot owns its queue.
      const recent = feedback?.stage === stage.id && (feedback.state === 'sending' || feedback.state === 'error'
        || feedback.source === run || feedback.accepted === run) ? feedback : null;
      const note = queued ? 'Queued for the agent' : processing ? 'Sent to the agent' : recent?.text;
      return {
        stage, recipient, active, latest, other: requests.filter(request => request !== latest),
        offer: !active && this.canAsk() && !this.waiting() && (stage.id === 'review' || this.records.hasValue()),
        disabled: this.busy() || recipient.draft.sending() || queued || processing || recent?.state === 'sent' || recent?.state === 'queued',
        sending: recent?.state === 'sending', note, error: recent?.state === 'error' && !queued && !processing,
      };
    });
  });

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
      for (const m of text.matchAll(/https:\/\/[^\s<>"'()`\[\]]+/gi)) add(m[0].replace(/[.,;!]+$/, ''), 'Mentioned in chat');
    }
    return [...links.values()];
  });
  protected readonly review = computed(() => {
    for (const item of this.items().slice().reverse()) {
      const text = item.payload['text'];
      if (typeof text !== 'string') continue;
      if (item.kind === 'notice' && /^Merged \S+ into \S+\.$/.test(text)) return 'Run notice · ' + text;
      if (item.kind !== 'user') continue;
      if (text.startsWith('Create a pull request into each selected target branch. I selected this action for ')) return 'Pull request requested in chat.';
      if (text.startsWith('Merge the reviewed work for ') && text.includes(' locally using Git.')) return 'Local merge requested in chat.';
    }
    return null;
  });

  constructor() {
    const events = inject(EventStream);
    const offs = [
      events.on('approval.requested', e => {
        if (e.env !== 'dev' && this.run().endpoints.includes(e.endpoint)) this.refresh();
      }),
      events.on('approval.resolved', e => {
        if (this.records.hasValue() && this.records.value().requests.some(row => row.id === e.id)) this.refresh();
      }),
      events.on('audit.call', e => {
        if (e.approvalId && e.phase === 'completed' && this.run().endpoints.includes(e.endpoint)) this.refresh();
      }),
    ];
    this.owner.onDestroy(() => offs.forEach(off => off()));
  }

  protected refresh(): void {
    this.revision.update(n => n + 1);
  }

  protected async requestAction(stage: Stage, recipient: Recipient): Promise<void> {
    const row = this.rows().find(value => value.stage === stage);
    if (recipient !== this.recipient() || !row?.offer || row.disabled) return;
    const run = this.run();
    const current = () => !this.owner.destroyed && this.recipient() === recipient;
    const feedback = { stage: stage.id, source: run };
    recipient.draft.sending.set(true);
    this.feedback.set({ ...feedback, state: 'sending', text: 'Sending to the agent…' });
    try {
      const sent = await this.api.sendMessage(recipient.id, stage.instruction, [], recipient.generation, {
        resumeIfNeeded: resumable(run), later: true,
      });
      this.store.setRun(sent.run);
      if (!current()) return;
      this.feedback.set({ ...feedback, accepted: sent.run,
        state: sent.queued ? 'queued' : 'sent', text: sent.queued ? 'Queued for the agent' : 'Sent to the agent' });
      this.sent.emit();
    } catch (error) {
      if (!current()) return;
      const message = problem(error, 'The request could not be sent');
      this.feedback.set({ ...feedback, state: 'error', text: message.title + '. ' + message.detail });
      if (isApiError(error) && error.status === 409) void this.store.refreshRuns();
    } finally {
      recipient.draft.sending.set(false);
    }
  }

  protected openLink(event: MouseEvent, href: string): void {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault();
    void this.desktop.openChatLink(href).catch((e: unknown) =>
      this.toasts.show({ tone: 'danger', title: 'The pull request didn’t open', body: e instanceof Error ? e.message : String(e) }));
  }
}
