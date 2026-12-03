import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TeamsStore } from '../../core/stores/teams.store';
import { GwIcon } from '../../kit/icons';
import { active } from '../task/task.data';
import { OverviewData } from './overview.data';

/** A job's state on its card, or its first step while the job isn't set up; null while it isn't known yet. */
export type JobState =
  | { readonly tone: 'success' | 'warning' | 'danger' | 'neutral'; readonly label: string }
  | { readonly step: string; readonly route: string }
  | null;

interface Job {
  readonly id: 'tasks' | 'connections' | 'apps' | 'sharing';
  readonly title: string;
  readonly caption: string;
  readonly icon: string;
  readonly route: string;
  readonly state: JobState;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Overview's four job cards (kit overview-map-vertical `#nm-jobs`, status-tile): what GateRook is for, in the
 * sidebar's order. Each opens its section and says its state, or its first step while the job isn't set up.
 */
@Component({
  selector: 'gw-overview-jobs',
  imports: [RouterLink, GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ul class="gw-grid gw-grid--4" role="list" id="ov-jobs" aria-label="What you can do with GateRook">
      @for (job of jobs(); track job.id) {
        <li class="gw-card gw-card--interactive gw-status-tile" [attr.data-job]="job.id">
          <span class="gw-icon-tile gw-icon-tile--brand" aria-hidden="true"><svg [lucideIcon]="job.icon" class="gw-icon"></svg></span>
          <div class="gw-status-tile__main">
            <h2 class="gw-status-tile__title gw-text-ui"><a class="gw-card__link" [routerLink]="job.route">{{ job.title }}</a></h2>
            <p class="gw-text-caption gw-fg-muted">{{ job.caption }}</p>
          </div>
          @if (job.state; as state) {
            <div class="gw-status-tile__end">
              @if ('step' in state) {
                <a class="gw-btn gw-btn--sm" [routerLink]="state.route">{{ state.step }}</a>
              } @else {
                <span [class]="'gw-status gw-status--' + state.tone"><span class="gw-status__dot" aria-hidden="true"></span><span class="gw-status__label">{{ state.label }}</span></span>
              }
            </div>
          }
        </li>
      }
    </ul>
  `,
})
export class GwOverviewJobs {
  private readonly development = inject(DevelopmentStore);
  private readonly data = inject(OverviewData);
  private readonly teams = inject(TeamsStore);

  constructor() {
    // The ticket systems and the runs: Overview may be the first page that needs them.
    void this.development.load();
    void this.development.loadRuns();
  }

  private readonly tasks = computed<JobState>(() => {
    const trackers = this.development.connections();
    if (trackers === null) return null;
    if (!trackers.length) return { step: 'Connect a ticket system', route: '/tasks/trackers' };
    const waiting = this.development.attention() ?? 0;
    if (waiting) return { tone: 'warning', label: `${plural(waiting, 'run waits', 'runs wait')} for you` };
    const working = (this.development.runs() ?? []).filter(active).length;
    return working
      ? { tone: 'success', label: `${plural(working, 'agent', 'agents')} at work` }
      : { tone: 'neutral', label: 'No agents at work' };
  });

  private readonly connections = computed<JobState>(() => {
    const health = this.data.overview()?.health;
    if (!health) return null;
    if (!health.length) return { step: 'Add connection', route: '/connections/new' };
    const unreachable = health.filter((h) => h.state === 'unreachable').length;
    if (unreachable) return { tone: 'danger', label: `${unreachable} of ${health.length} unreachable` };
    const degraded = health.filter((h) => h.state === 'degraded').length;
    if (degraded) return { tone: 'warning', label: `${degraded} of ${health.length} slow` };
    return health.every((h) => h.state === 'healthy')
      ? { tone: 'success', label: `${health.length} healthy` }
      : { tone: 'neutral', label: plural(health.length, 'connection', 'connections') };
  });

  private readonly apps = computed<JobState>(() => {
    const clients = this.data.clients()?.clients;
    if (!clients) return null;
    const connected = clients.filter((c) => c.status === 'connected').length;
    return connected
      ? { tone: 'success', label: `${connected} connected` }
      : { step: 'Connect an AI app', route: '/clients' };
  });

  private readonly sharing = computed<JobState>(() => {
    if (this.teams.status() === null) return null;
    if (!this.teams.signedIn()) return { step: 'Set up sharing', route: '/teams' };
    const waiting = this.teams.waiting();
    return waiting
      ? { tone: 'warning', label: `${plural(waiting, 'request waits', 'requests wait')} for you` }
      : { tone: 'neutral', label: 'Nothing waits for you' };
  });

  protected readonly jobs = computed<readonly Job[]>(() => [
    { id: 'tasks', title: 'Tasks', caption: 'Give issues to your AI agents', icon: 'list-todo', route: '/tasks', state: this.tasks() },
    { id: 'connections', title: 'Connections', caption: 'Databases, logs and clouds', icon: 'database', route: '/connections', state: this.connections() },
    { id: 'apps', title: 'AI apps', caption: 'Use connections in your AI IDE', icon: 'app-window', route: '/clients', state: this.apps() },
    { id: 'sharing', title: 'Sharing', caption: 'Share access with teammates', icon: 'share-2', route: '/teams', state: this.sharing() },
  ]);
}
