import { Component, computed, inject, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Run } from '../model';
import { runPath, workTitle } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { atWork, doingOf } from './assist-control';
import { AssistStore, releaseName, releasePath } from './assist-store';

interface Stage {
  readonly name: string;
  readonly count: number;
  readonly text: string;
  readonly href?: string;
  /** Something keeps it from going on. */
  readonly held?: boolean;
}

/** The way from a new task to its release, on one row of the start page while Autopilot is on. */
@Component({
  selector: 'nav[gwAssistFlow]',
  imports: [GwIcon],
  template: `@for (stage of stages(); track stage.name; let last = $last) {
    @if (stage.href) {
      <a [href]="stage.href" [title]="stage.text"
        ><span class="gw-text-ui"
          >{{ stage.name }} <span class="gw-counter">{{ stage.count }}</span></span
        ><span class="gw-text-caption gw-truncate" [class]="stage.held ? 'gw-fg-warning' : 'gw-fg-muted'">{{
          stage.text
        }}</span></a
      >
    } @else {
      <span
        ><span class="gw-text-ui"
          >{{ stage.name }} <span class="gw-counter">{{ stage.count }}</span></span
        ><span class="gw-text-caption gw-truncate" [class]="stage.held ? 'gw-fg-warning' : 'gw-fg-muted'">{{
          stage.text
        }}</span></span
      >
    }
    @if (!last) {
      <svg class="gw-icon gw-icon--sm gw-fg-muted" lucideIcon="chevron-right"></svg>
    }
  }`,
  host: { class: 'gw-card studio-flow', 'aria-label': 'Autopilot' },
})
export class AssistFlow {
  readonly runs = input.required<readonly Run[]>();
  private readonly store = inject(AssistStore);
  private readonly tickets = inject(TicketsStore);

  protected readonly stages = computed<readonly Stage[]>(() => {
    const { queue = [], releases = [], held = '' } = this.store.view() ?? {};
    const waiting = queue.filter(({ kept }) => !kept);
    const busy = atWork(this.runs()).map((run) => ({ run, doing: doingOf(run) }));
    const stage = (name: string, doing: (name: string) => boolean): Stage => {
      const runs = busy.filter((one) => doing(one.doing)).map(({ run }) => run);
      const [first] = runs;
      const text = first ? (this.tickets.known(first.ticket)?.title ?? workTitle(first)) : 'Nothing now';
      return { name, count: runs.length, text, href: first && '#' + runPath(first) };
    };
    const [next] = waiting;
    // The release with the most to say comes first.
    const rank = ['failing', 'stopped', 'broken', 'asks', 'ready', 'sending', 'preparing', ''];
    const open = releases
      .filter(({ state }) => rank.includes(state))
      .sort((a, b) => rank.indexOf(a.state) - rank.indexOf(b.state));
    const [release] = open;
    return [
      {
        name: 'Next',
        count: waiting.length,
        text: held || next?.why || next?.title || 'Nothing to take',
        href: next && '#task/' + encodeURIComponent(next.id),
        held: !!held,
      },
      stage('Building', (doing) => doing === 'Building' || doing === 'Fixing'),
      stage('Testing', (doing) => doing === 'Testing' || doing === 'Merging'),
      {
        name: 'Ready to release',
        count: open.reduce((sum, { tasks }) => sum + tasks.length, 0),
        text: release ? releaseName(release) : 'Nothing now',
        href: release && '#' + releasePath(release),
        held: !!release && ['failing', 'stopped', 'broken'].includes(release.state),
      },
    ];
  });
}
