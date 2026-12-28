import { Component, computed, inject, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import type { Project, Run } from '../model';
import { runPath, workTitle } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { AssistStore, levelNames, levels, releaseName, releasePath, type Level, type Release } from './assist-store';
import { Counts, Saving } from './saving';

/** What a task on Assist does at the moment. */
export function doingOf({ status, test, standing }: Run) {
  if (status !== 'Running') return '';
  if (test?.fixing) return 'Fixing';
  if (test?.state === 'running') return 'Testing';
  return test?.state === 'passed' && standing ? 'Merging' : 'Building';
}
/** The tasks that Assist has at work, whoever has begun them. */
export const atWork = (runs: readonly Run[]) =>
  runs.filter((run) => !run.kind && run.mode === 'assist' && run.status === 'Running');

/** Where a release stands, in a word or two. A project whose release nobody has looked at has only a number. */
export function stateOfRelease({ state, tasks, out = '' }: Release) {
  const watched = Date.now() - Date.parse(out) < 31 * 60_000;
  const words: Readonly<Record<Release['state'], string>> = {
    '': tasks.length === 1 ? '1 change' : `${tasks.length} changes`,
    preparing: 'Checking',
    ready: 'Ready',
    asks: 'Has a question',
    broken: 'Fails its checks',
    sending: 'On its way',
    stopped: 'Stopped',
    out: watched ? 'Watching' : '',
    failing: 'Errors',
    back: '',
  };
  return words[state];
}

/** The one control of Assist that is always there: what happens now, and how far it goes by itself. */
@Component({
  selector: 'gw-assist-control',
  imports: [Counts, GwIcon, GwMenu, GwMenuTrigger],
  templateUrl: './assist-control.html',
  host: { class: 'gw-menu-host', id: 'assist' },
})
export class AssistControl {
  readonly runs = input.required<readonly Run[]>();
  readonly projects = input<readonly Project[]>([]);
  private readonly store = inject(AssistStore);
  private readonly tickets = inject(TicketsStore);
  protected readonly saving = new Saving();
  protected readonly view = this.store.view;
  protected readonly takes = this.store.takes;
  protected readonly levels = levels;
  protected readonly levelNames = levelNames;

  private readonly busy = computed(() => (this.store.on() ? atWork(this.runs()) : []));
  protected readonly status = computed(() => {
    const view = this.view();
    if (!view?.ready) return 'Set up Assist';
    if (!view.on) return 'Assist is off';
    const name = this.takes() ? 'Autopilot' : 'Assist';
    const { length } = this.busy();
    if (this.takes() && view.held) return 'Autopilot waits';
    return length ? `${name} works on ${length} ${length === 1 ? 'task' : 'tasks'}` : name + ' is on';
  });
  /** What is at work and what comes next. */
  protected readonly now = computed(() => {
    const view = this.view();
    if (!view?.on) return [];
    const spins = ['preparing', 'sending'];
    const releases = view.releases
      .map((release) => ({ release, state: stateOfRelease(release) }))
      .filter(({ state }) => state)
      .map(({ release, state }) => ({
        href: '#' + releasePath(release),
        icon: spins.includes(release.state) ? '' : release.state === 'failing' ? 'triangle-alert' : 'rocket',
        name: releaseName(release),
        state,
      }));
    const looks = view.rounds.map(({ project, run, phase }) => ({
      href: '#chat/' + run,
      icon: '',
      name: this.projects().find(({ id }) => id === project)?.name ?? 'Projects',
      state: phase === 'checking' ? 'Checking ideas' : 'Looking around',
    }));
    const tasks = this.busy().map((run) => ({
      href: '#' + runPath(run),
      icon: '',
      name: this.tickets.known(run.ticket)?.title ?? workTitle(run),
      state: doingOf(run),
    }));
    const waiting = view.queue.filter(({ kept }) => !kept).slice(0, 3);
    const next = waiting.map(({ id, title, why }, at) => ({
      href: '#task/' + encodeURIComponent(id),
      icon: 'circle-dashed',
      name: title,
      state: why || view.held ? 'Waits' : at ? 'Then' : 'Next',
    }));
    return [...releases, ...tasks, ...looks, ...next];
  });

  protected toggle(on: boolean) {
    void this.saving.run(() => this.store.save({ on }));
  }
  /** Full Autopilot is turned on in a window of its own, so that no arrow key here starts work by accident. */
  protected pick(level: Level) {
    if (level === 'autopilot') {
      this.saving.settle();
      return this.store.asks.set('autopilot');
    }
    void this.saving.run(() => this.store.save({ level }));
  }
  protected setUp() {
    this.store.asks.set('setup');
  }
}
