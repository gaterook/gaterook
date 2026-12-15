import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { ConnectionsStore } from '../../core/stores/connections.store';
import { EndpointsStore } from '../../core/stores/endpoints.store';
import { GwIcon } from '../../kit/icons';
import { TasksPage } from '../tasks/tasks.page';
import { connectionBadges } from './overview-view';

/** Connections the block names before "+N more". */
const CONNECTION_PREVIEW_SIZE = 3;

/**
 * Overview, the start page: Tasks as it is, with a block of its own above it. That block pairs each connection agents
 * can use with its current status and, while requests wait in Approvals, says how many. Everything else, from Sync now
 * and New ticket to Agents at work, the tickets and Start agent, is Tasks' own and behaves as it does there.
 */
@Component({
  selector: 'gw-overview-page',
  imports: [RouterLink, GwIcon, TasksPage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Tasks' host is the page: this one adds no box of its own around it.
  host: { style: 'display: contents' },
  templateUrl: './overview.page.html',
})
export class OverviewPage {
  /** `?dialog=new-issue` (with `&where=`) opens New ticket here as it does on Tasks. */
  readonly dialog = input<string>();
  readonly where = input<string>();

  protected readonly connections = inject(ConnectionsStore);
  private readonly endpoints = inject(EndpointsStore);
  protected readonly pending = inject(ApprovalsStore).pendingCount;

  protected readonly connectionCount = computed(() => this.connections.list()?.total ?? null);
  protected readonly endpointCount = computed(() => this.endpoints.list()?.length ?? null);
  private readonly badges = computed(() => connectionBadges(this.connections.list()?.items ?? [], this.endpoints.list()));
  protected readonly unreachable = computed(() => this.badges().filter(c => c.state.tone === 'danger').length);
  protected readonly connectionsExpanded = signal(false);
  protected readonly moreConnections = computed(() => Math.max(0, this.badges().length - CONNECTION_PREVIEW_SIZE));
  protected readonly visibleConnections = computed(() =>
    this.connectionsExpanded() ? this.badges() : this.badges().slice(0, CONNECTION_PREVIEW_SIZE));

  constructor() {
    void this.connections.load();
    void this.endpoints.load();
  }
}
