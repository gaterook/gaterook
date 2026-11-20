import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import { CompanyAuditEvent, Org, OrgHistoryEntry, TeamsApi } from '../../core/api/teams.api';
import { HistoryLine } from './org-words';
import { isApiError } from '../../core/api/api-error';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';

type Area = 'Team' | 'Endpoint sharing' | 'Settings';

function area(type: string): Area {
  if (/^(share|grant|session|proxy|transfer|copy|access|window|invitation|request|lease|receipt)(?:\.|-|$)/.test(type)) return 'Endpoint sharing';
  if (/^(member|team|invite|join|admission|org-invitation|host|device)(?:\.|-|$)/.test(type)) return 'Team';
  return 'Settings';
}

/**
 * What a Team Service event did, in the kit's words ("Shared an endpoint"): the operations of the organization's
 * signed history are worded from the history itself; these are the service's own records (spec §15.9).
 */
const CHANGES: Readonly<Record<string, string>> = {
  'share.created': 'Shared an endpoint',
  'share.updated': 'Changed who can use an endpoint',
  'share.version': 'Updated a shared endpoint',
  'share.revoked': 'Stopped sharing an endpoint',
  'share.paused': 'Paused sharing an endpoint',
  'share.resumed': 'Resumed sharing an endpoint',
  'share.active': 'Resumed sharing an endpoint',
  'share.expired': 'A shared endpoint expired',
  'share.ended': 'A shared endpoint ended',
  'share.role.requested': 'Asked to host a shared endpoint',
  'grant.revoked': 'Ended someone’s access',
  'grant.ended': 'Access ended',
  'invitation.sent': 'Invited someone to a shared endpoint',
  'invitation.accepted': 'Accepted an invitation to a shared endpoint',
  'invitation.declined': 'Declined an invitation to a shared endpoint',
  'invitation.cancelled': 'Withdrew an invitation to a shared endpoint',
  'request.approved': 'Approved a request for access',
  'request.denied': 'Declined a request for access',
  'lease.renewed': 'Renewed a copy’s lease',
  'receipt.recorded': 'Confirmed that a copy arrived',
  'org-invitation.accepted': 'Accepted the invitation to join',
  'org-invitation.declined': 'Declined the invitation to join',
  'org-invitation.cancelled': 'An invitation to join ended',
  'join.requested': 'Asked to join',
  'join.denied': 'Declined a request to join',
  'member.signed-in': 'Signed in',
  'member.account-deleted': 'Deleted their account',
  'device.enrolled': 'Added a computer',
  'device.revoked': 'Removed a computer',
  'org.abandoned': 'The company was closed',
};

/** "Org invitation accepted" for a type this version doesn't word. */
function fallback(type: string): string {
  const words = type.replace(/[.-]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Changed something';
}

/** A history sentence without the actor the Actor column already names: "Added Bob to the team Platform". */
function withoutActor(text: string, actor: string): string {
  if (!actor || !text.toLowerCase().startsWith(actor.toLowerCase() + ' ')) return text;
  const rest = text.slice(actor.length + 1);
  return rest ? rest[0].toUpperCase() + rest.slice(1) : text;
}

interface Row {
  readonly id: string;
  readonly at: string;
  readonly area: Area;
  readonly change: string;
  readonly target: string | null;
  readonly actor: string;
  readonly mine: boolean;
  readonly words: string;
}

@Component({
  selector: 'gw-company-activity',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="gw-card gw-card--flush" aria-label="Company activity">
      <div class="gw-card__header gw-toolbar">
        <div class="gw-toolbar__start">
          <div class="gw-search"><svg lucideIcon="search" class="gw-icon gw-search__icon"></svg>
            <input type="search" class="gw-search__input" #query aria-label="Search company activity" placeholder="Search activity" autocomplete="off" [value]="search()" (input)="search.set(query.value)">
            @if (search()) {<button class="gw-search__clear" type="button" aria-label="Clear search" (click)="search.set(''); query.focus()"><svg lucideIcon="x" class="gw-icon gw-icon--sm"></svg></button>}
          </div>
          <select class="gw-select" #category aria-label="Filter by activity type" [value]="filter()" (change)="filter.set(category.value)">
            <option value="">All activity</option><option>Team</option><option>Endpoint sharing</option><option>Settings</option>
          </select>
        </div>
      </div>
      @if (error(); as error) {
        <div class="gw-card__body">
          <div class="gw-alert gw-alert--warning gw-alert--compact" role="status">
            <svg lucideIcon="triangle-alert" class="gw-icon gw-alert__icon"></svg>
            <div class="gw-alert__content"><p class="gw-alert__body">{{ error }}</p></div>
            <div class="gw-alert__actions"><button type="button" class="gw-btn gw-btn--sm" (click)="retry.set(retry() + 1)">Try again</button></div>
          </div>
        </div>
      }
      <div class="gw-card__body">
        @if (visible().length) {
          <div class="gw-table-wrap" tabindex="0" role="region" aria-label="Company events"><table class="gw-table">
            <caption class="gw-sr-only">Company activity, newest first</caption>
            <thead><tr><th scope="col">Change</th><th scope="col">Actor</th><th scope="col">Time</th></tr></thead>
            <tbody>@for (e of visible(); track e.id) {<tr>
              <th scope="row" class="gw-table__cell--wrap"><span>{{ e.change }}</span>&ngsp;<p class="gw-text-caption gw-fg-muted">{{ e.area }}@if (e.target) { · {{ e.target }}}</p></th>
              <td class="gw-table__cell--wrap">{{ e.actor }}@if (e.mine) {&ngsp;<span class="gw-badge gw-badge--sm gw-badge--info">You</span>}</td>
              <td class="gw-text-caption"><time [attr.datetime]="e.at" [title]="time.absolute(e.at)">{{ time.date(e.at) }}, {{ time.clock(e.at) }}</time></td>
            </tr>}</tbody>
          </table></div>
        } @else if (loading()) {
          <div class="gw-empty gw-empty--compact" role="status"><span class="gw-spinner" aria-hidden="true"></span><p class="gw-empty__text">Reading company activity</p></div>
        } @else if (!error()) {
          <div class="gw-empty">
            <span class="gw-empty__icon"><svg lucideIcon="history" class="gw-icon"></svg></span>
            <h2 class="gw-empty__title">{{ search() || filter() ? 'No matching activity' : 'No activity yet' }}</h2>
            <p class="gw-empty__text">{{ search() || filter() ? 'Try another search or activity type.' : 'Changes to ' + company().name + ' will appear here.' }}</p>
            @if (search() || filter()) {<div class="gw-empty__actions"><button type="button" class="gw-btn gw-btn--sm" (click)="search.set(''); filter.set(''); query.focus()">Clear filters</button></div>}
          </div>
        }
      </div>
      <p class="gw-sr-only" role="status">{{ loading() ? '' : visible().length + (visible().length === 1 ? ' event' : ' events') }}</p>
    </section>`
})
export class CompanyActivity {
  readonly company = input.required<Org>();
  readonly history = input<readonly OrgHistoryEntry[]>([]);
  readonly lines = input<readonly HistoryLine[]>([]);
  readonly shares = input<readonly { id: string; title: string }[]>([]);
  /** The person's own member id: their rows say You. */
  readonly me = input<string | null>(null);
  protected readonly time = inject(TimeService);
  private readonly api = inject(TeamsApi);
  protected readonly retry = signal(0);
  private readonly companyId = computed(() => this.company().id);
  private readonly directoryVersion = computed(() => this.company().version);
  protected readonly search = linkedSignal({ source: this.companyId, computation: () => '' });
  protected readonly filter = linkedSignal({ source: this.companyId, computation: () => '' });
  private readonly events = signal<CompanyAuditEvent[]>([]);
  protected readonly error = signal('');
  protected readonly loading = signal(true);
  private readonly rows = computed<Row[]>(() => {
    const org = this.company();
    const member = (id: string | null) => id ? org.members.find(m => m.person.id === id || m.person.email.toLowerCase() === id.toLowerCase()) : undefined;
    const name = (id: string | null) => {
      const m = member(id);
      return m ? m.person.name || m.person.email : null;
    };
    const target = (id: string | null) => name(id) || org.teams.find(t => t.id === id)?.name || this.shares().find(s => s.id === id)?.title || null;
    const history = new Map(this.history().map(h => [h.seq, h]));
    const lines = new Map(this.lines().map(line => [line.seq, line]));
    return this.events().map(e => {
      const seq = e.data?.['seq'];
      const entry = typeof seq === 'number' ? history.get(seq) : null;
      const match = entry?.op === e.type && (entry.operationId ? entry.operationId === e.data?.['op'] : entry.at === e.at) ? entry : null;
      const line = match && lines.get(match.seq);
      const actorId = match?.signedBy[0] || e.actor;
      const actor = name(actorId) || (actorId ? 'A former member' : 'GateRook Teams');
      const address = typeof e.data?.['address'] === 'string' ? e.data['address'] : null;
      const change = line ? withoutActor(line.text, actor) : e.type === 'invitation.sent' && address ? `Invited ${address} to a shared endpoint` : CHANGES[e.type] ?? fallback(e.type);
      // A computer or an invitation is named by an id nobody reads: those rows name only what they changed.
      const named = line?.target || target(e.target) || (e.team ? target(e.team) : null);
      const mine = !!actorId && !!this.me() && member(actorId)?.person.id === this.me();
      const row = { id: e.id, at: e.at, area: area(e.type), change, target: named && named !== actor ? named : null, actor, mine };
      return { ...row, words: [e.type, change, actor, named, row.area].filter(Boolean).join(' ').toLowerCase() };
    });
  });
  protected readonly visible = computed(() => {
    const query = this.search().trim().toLowerCase();
    return this.rows().filter(e => (!this.filter() || this.filter() === e.area) && (!query || e.words.includes(query)));
  });

  constructor() {
    effect(cleanup => {
      const id = this.companyId();
      this.directoryVersion();
      this.retry();
      let current = true;
      cleanup(() => { current = false; });
      this.events.set([]);
      this.error.set('');
      this.loading.set(true);
      void this.read(id, () => current);
    });
  }

  private async read(org: string, current: () => boolean): Promise<void> {
    const rows = new Map<string, CompanyAuditEvent>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        const page = await this.api.audit(org, cursor);
        if (!current()) return;
        page.items.forEach(row => rows.set(row.id, row));
        this.events.set([...rows.values()].sort((a, b) => b.at.localeCompare(a.at)));
        cursor = page.next ?? undefined;
        if (cursor && cursors.has(cursor)) throw new Error('Some activity could not be loaded. Try again.');
        if (cursor) cursors.add(cursor);
      } while (cursor);
    } catch (e) {
      if (current()) this.error.set(isApiError(e) ? e.detail : e instanceof Error ? e.message : 'Company activity is unavailable.');
    } finally {
      if (current()) this.loading.set(false);
    }
  }
}
