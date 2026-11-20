import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import { CompanyAuditEvent, Org, OrgHistoryEntry, TeamsApi } from '../../core/api/teams.api';
import { HistoryLine } from './org-words';
import { isApiError } from '../../core/api/api-error';
import { TimeService } from '../../core/time/time.service';

type Area = 'Team' | 'Endpoint sharing' | 'Settings';

function area(type: string): Area {
  if (/^(share|grant|session|proxy|transfer|copy|access|window)(?:\.|-|$)/.test(type)) return 'Endpoint sharing';
  if (/^(member|team|invite|join|admission|org-invitation)(?:\.|-|$)/.test(type)) return 'Team';
  return 'Settings';
}

@Component({
  selector: 'gw-company-activity',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="gw-card gw-card--flush" aria-label="Company activity">
      <div class="gw-card__body gw-stack">
        <div class="gw-toolbar"><div class="gw-toolbar__start">
          <input class="gw-input" type="search" #query aria-label="Search company activity" placeholder="Search activity" [value]="search()" (input)="search.set(query.value)">
          <select class="gw-select" #category aria-label="Filter company activity" [value]="filter()" (change)="filter.set(category.value)">
            <option value="">All activity</option><option>Team</option><option>Endpoint sharing</option><option>Settings</option>
          </select>
        </div></div>
        @if (error(); as error) {<div class="gw-alert gw-alert--warning" role="status"><p>{{ error }}</p><button class="gw-btn gw-btn--sm" (click)="retry.set(retry()+1)">Try again</button></div>}
        @if (visible().length) {
          <div class="gw-table-wrap" tabindex="0" role="region" aria-label="Activity, newest first"><table class="gw-table">
            <thead><tr><th scope="col">Time</th><th scope="col">Actor</th><th scope="col">Action</th><th scope="col">Target</th></tr></thead>
            <tbody>@for (e of visible(); track e.id) {<tr><td><time [attr.datetime]="e.at" [title]="time.absolute(e.at)">{{ time.date(e.at) }}, {{ time.clock(e.at) }}</time></td>
              <td>{{ e.actorLabel }}</td><th scope="row">{{ e.action }}</th><td>{{ e.targetLabel }}</td></tr>}</tbody>
          </table></div>
        } @else if (!loading() && !error()) {<div class="gw-empty"><h2 class="gw-empty__title">{{ search() || filter() ? 'No matching activity' : 'No activity yet' }}</h2>
          @if (search() || filter()) {<button type="button" class="gw-btn gw-btn--sm" (click)="search.set(''); filter.set(''); query.focus()">Clear filters</button>}
          @else {<p class="gw-empty__text">Activity for {{ company().name }} will appear here.</p>}</div>}
        @if (loading()) {<p class="gw-text-small" role="status">Reading company activity…</p>}
      </div>
    </section>`
})
export class CompanyActivity {
  readonly company = input.required<Org>();
  readonly history = input<readonly OrgHistoryEntry[]>([]);
  readonly lines = input<readonly HistoryLine[]>([]);
  readonly shares = input<readonly { id: string; title: string }[]>([]);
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
  protected readonly visible = computed(() => {
    const org = this.company(), query = this.search().trim().toLowerCase();
    const label = (id: string | null) => org.members.find(m => m.person.id === id || m.person.email === id)?.person.name
      || org.teams.find(t => t.id === id)?.name || this.shares().find(s => s.id === id)?.title || id || '—';
    const history = new Map(this.history().map(h => [h.seq, h]));
    const lines = new Map(this.lines().map(line => [line.seq, line]));
    return this.events().filter(e => !this.filter() || this.filter() === area(e.type))
      .map(e => {
        const seq = e.data?.['seq'];
        const entry = typeof seq === 'number' ? history.get(seq) : null;
        const match = entry?.op === e.type && (entry.operationId ? entry.operationId === e.data?.['op'] : entry.at === e.at) ? entry : null;
        const line = match && lines.get(match.seq);
        return { ...e, actorLabel: label(match?.signedBy[0] || e.actor), targetLabel: line?.target || label(e.target || e.team),
          action: line?.text || e.type.replace(/[.-]/g, ' ') };
      }).filter(e => [e.type, e.action, e.actorLabel, e.targetLabel, e.actor, e.target].some(v => v?.toLowerCase().includes(query)));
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
