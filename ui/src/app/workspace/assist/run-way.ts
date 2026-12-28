import { Component, computed, inject, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Run } from '../model';
import { agentName } from '../parts';
import { doingOf } from './assist-control';
import { AssistStore, includes, leads, needOf } from './assist-store';

interface Stop {
  readonly name: string;
  /** Who does it, or where the work goes. */
  readonly who: string;
  readonly state: 'done' | 'now' | 'yours' | 'next';
}
const words: Readonly<Record<Stop['state'], string>> = {
  done: 'done',
  now: 'in progress',
  yours: 'waiting for you',
  next: 'not done yet',
};

/** The way of a task that Assist finishes: who builds and who tests it, where it is merged, and what stays with the person. */
@Component({
  selector: 'section[gwRunWay]',
  imports: [GwIcon],
  template: `<div class="gw-toolbar">
      <h2 class="gw-text-h3 studio-meta" id="way-title"
        ><svg class="gw-icon gw-fg-brand" [lucideIcon]="takes() ? 'infinity' : 'radar'"></svg>{{ takes() ? 'Autopilot' : 'Assist' }}</h2
      >
      <div class="gw-toolbar__end"
        ><a
          class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
          href="#settings/assist"
          aria-label="Settings of Assist"
          title="Settings of Assist"
          ><svg class="gw-icon gw-icon--sm" lucideIcon="sliders-horizontal"></svg></a
      ></div>
    </div>
    <ol class="studio-plan-steps">
      @for (stop of stops(); track stop.name) {
        <li
          class="studio-plan-step"
          [attr.data-state]="stop.state === 'next' ? 'pending' : stop.state"
          [attr.aria-current]="stop.state === 'now' || stop.state === 'yours' ? 'step' : null"
        >
          @switch (stop.state) {
            @case ('done') {
              <svg class="gw-icon gw-icon--sm gw-fg-success" lucideIcon="circle-check"></svg>
            }
            @case ('now') {
              <span class="gw-spinner gw-spinner--sm gw-fg-info" aria-hidden="true"></span>
            }
            @case ('yours') {
              <svg class="gw-icon gw-icon--sm gw-fg-warning" lucideIcon="user-round"></svg>
            }
            @default {
              <svg class="gw-icon gw-icon--sm gw-fg-muted" lucideIcon="circle-dashed"></svg>
            }
          }
          <span class="gw-toolbar"
            ><span>{{ stop.name }}<span class="gw-sr-only">, {{ words[stop.state] }}</span></span
            ><span class="gw-toolbar__end gw-text-caption gw-fg-muted">{{ stop.who }}</span></span
          >
        </li>
      }
    </ol>`,
  host: { class: 'gw-section', 'aria-labelledby': 'way-title' },
})
export class RunWay {
  readonly run = input.required<Run>();
  /** Who has tested its work, or does so now. */
  readonly tester = input('');
  private readonly store = inject(AssistStore);
  protected readonly takes = this.store.takes;
  protected readonly words = words;

  protected readonly stops = computed<readonly Stop[]>(() => {
    const run = this.run();
    const { status, project, test, checkouts = [], assist: { held = '', yours = false } = {} } = run;
    const { tester, guards = ['main'], projects = {}, releases = [] } = this.store.view() ?? {};
    const doing = doingOf(run);
    const failed = test?.environment === 'Branch' && ['failed', 'blocked'].includes(test.state);
    const at =
      status === 'Merged' ? 3 : yours || doing === 'Merging' ? 2 : doing === 'Testing' || (held && failed) ? 1 : 0;
    // Finished work that nobody goes on with is done as far as it is.
    const here = doing ? 'now' : held || yours || status !== 'In review' ? 'yours' : 'done';
    const state = (n: number): Stop['state'] => (n < at ? 'done' : n > at ? 'next' : here);
    const tests = this.tester() || tester?.agent;
    const list: Stop[] = [
      { name: 'Build', who: agentName(run.agent), state: state(0) },
      { name: 'Test', who: tests ? agentName(tests) : 'Another app', state: state(1) },
    ];
    // Work in a folder of the person is where it belongs already.
    const bases = [...new Set(checkouts.filter(({ direct, base }) => !direct && base).map(({ base }) => base))];
    if (bases.length) {
      const own = guards.includes('main') ? bases.filter(leads) : [];
      const into = 'Into ' + bases.join(', ');
      const who = own.length ? 'You, into ' + own.join(', ') : this.store.merges(project) ? into : 'You';
      list.push({ name: 'Merge', who, state: state(2) });
    }
    const [next, out] = [this.store.releaseOf(run), releases.some(({ state, tasks }) => state === 'out' && tasks.includes(run.id))];
    const due = status !== 'Merged' && includes(this.store.levelOf(project), 'autopilot') && !projects[project]?.unreleased;
    // Nobody knows any more how work went out that was merged before the last release.
    if (out || next || due) {
      const waits = next && needOf(next) ? 'yours' : 'next';
      list.push({ name: 'Release', who: 'You', state: out ? 'done' : next?.state === 'sending' ? 'now' : waits });
    }
    return list;
  });
}
