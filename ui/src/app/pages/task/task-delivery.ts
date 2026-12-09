import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, resource, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ApprovalStatus } from '../../core/api/approvals.api';
import { DevelopmentApi, Run, RunItem } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { active, resumable } from './task.data';

const requestStatus: Record<ApprovalStatus, string> = {
  pending: 'Awaiting approval', running: 'Service call running', completed: 'Service call completed',
  rejected: 'Request rejected', expired: 'Request expired', failed: 'Service call failed', cancelled: 'Request cancelled',
};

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
  imports: [GwIcon, RouterLink],
  template: `
    <section aria-labelledby="tk-delivery-title">
      <header class="work-between">
        <h3 id="tk-delivery-title">Delivery</h3>
        <button type="button" class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
          aria-label="Refresh delivery records" title="Refresh delivery records" (click)="refresh()">
          <svg lucideIcon="refresh-cw" class="gw-icon gw-icon--sm"></svg>
        </button>
      </header>
      <div class="work-details-stack">
        <ol class="delivery-path">
          <li class="work-milestone"><svg lucideIcon="git-pull-request" class="gw-icon gw-icon--sm gw-fg-secondary"></svg>
            <div><p class="gw-text-small"><strong>Code review</strong></p>
              @for (link of links(); track link.href) {
                <p class="gw-text-caption">{{ link.source }} · <a class="gw-link" [href]="link.href" target="_blank" rel="noopener noreferrer"
                  (click)="openLink($event, link.href)" (auxclick)="openLink($event, link.href)">{{ link.label }}</a></p>
              } @empty {
                <p class="gw-text-caption gw-fg-secondary">{{ review() }}</p>
              }
            </div>
          </li>
          @for (environment of environments; track environment.id) {
            <li class="work-milestone"><svg [lucideIcon]="environment.icon" class="gw-icon gw-icon--sm gw-fg-secondary"></svg>
              <div><p class="gw-text-small"><strong>{{ environment.name }}</strong></p>
                @if (records.error()) {
                  <p class="gw-text-caption gw-fg-secondary">Service records unavailable.</p>
                } @else if (!records.hasValue()) {
                  <p class="gw-text-caption gw-fg-secondary">Reading service records…</p>
                } @else {
                  @for (request of requests()[environment.id]; track request.id) {
                    <div class="request">
                      <p class="gw-text-caption">{{ statuses[request.status] }} · {{ request.endpoint }}</p>
                      <p class="gw-text-small">{{ request.summary || request.tool }}</p>
                      @if (request.outcome) {
                        <p class="gw-text-caption gw-fg-secondary"><strong>Recorded outcome</strong> · {{ request.outcome }}</p>
                      }
                      <a [class]="request.status === 'pending' ? 'gw-btn gw-btn--sm gw-btn--primary' : 'gw-link gw-text-small'"
                        [routerLink]="['/approvals', request.id]">
                        {{ request.status === 'pending' ? 'Review request' : 'View service record' }}
                        <span class="gw-sr-only"> for {{ request.summary || request.tool }}</span>
                        @if (request.status === 'pending') {<svg lucideIcon="arrow-up-right" class="gw-icon gw-icon--sm"></svg>}
                      </a>
                    </div>
                  } @empty {
                    <p class="gw-text-caption gw-fg-secondary">No request recorded this session.</p>
                  }
                  @if (requests()[environment.id].length === 5) {
                    <p class="gw-text-caption gw-fg-secondary">Showing the five most recent requests.</p>
                  }
                  @if (environment.id === 'prod' && requests().prod.length && !hasProductionOutcome()) {
                    <p class="gw-text-caption gw-fg-secondary">Deployment outcome unconfirmed.</p>
                  }
                }
              </div>
            </li>
          }
        </ol>
        @if (canAsk()) {
          <div><button type="button" class="gw-btn gw-btn--sm" (click)="askInChat.emit()">
            <svg lucideIcon="message-square" class="gw-icon gw-icon--sm"></svg>{{ run().waiting ? 'Open conversation' : 'Ask about deployment' }}
          </button></div>
        }
      </div>
    </section>
  `,
  styles: `
    :host { display: block; min-width: 0; }
    :host:not(:last-child) { border-block-end: var(--gw-border-width-default) solid var(--gw-color-border-default); }
    .delivery-path { list-style: none; margin: 0; padding: 0; }
    .delivery-path p { margin: 0; }
    .request { display: grid; gap: var(--gw-space-1); margin-block-start: var(--gw-space-1); overflow-wrap: anywhere; }
    .request + .request { margin-block-start: var(--gw-space-2); }
  `,
})
export class GwTaskDelivery {
  readonly run = input.required<Run>();
  readonly items = input.required<readonly RunItem[]>();
  readonly askInChat = output<void>();
  private readonly api = inject(DevelopmentApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly revision = signal(0);
  protected readonly records = resource({
    params: () => ({ id: this.run().id, generation: this.run().agentGeneration ?? 0, revision: this.revision() }),
    loader: ({ params }) => this.api.runDelivery(params.id),
  });
  protected readonly statuses = requestStatus;
  protected readonly environments = [
    { id: 'stage', name: 'Staging', icon: 'layers' }, { id: 'prod', name: 'Production', icon: 'server' },
  ] as const;
  protected readonly requests = computed(() => {
    const rows = this.records.hasValue() ? this.records.value().requests : [];
    return { stage: rows.filter(r => r.env === 'stage'), prod: rows.filter(r => r.env === 'prod') };
  });
  protected readonly hasProductionOutcome = computed(() => this.requests().prod.some(r => !!r.outcome));
  protected readonly canAsk = computed(() => active(this.run()) || resumable(this.run()));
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
    if (this.records.error()) return 'Handoff records unavailable.';
    return this.records.hasValue() ? 'No pull request recorded.' : 'Reading handoff records…';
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
    inject(DestroyRef).onDestroy(() => offs.forEach(off => off()));
  }

  protected refresh(): void {
    this.revision.update(n => n + 1);
  }

  protected openLink(event: MouseEvent, href: string): void {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault();
    void this.desktop.openChatLink(href).catch((e: unknown) =>
      this.toasts.show({ tone: 'danger', title: 'The pull request didn’t open', body: e instanceof Error ? e.message : String(e) }));
  }
}
