import { Component, computed, inject, input } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Project, Run } from '../model';
import { AgentMark, agentName } from '../parts';
import { runPath, workTitle } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { reasonOf } from '../work/stages';
import { doingOf, stateOfRelease } from './assist-control';
import { AssistStore, releaseName, releasePath, type Release, type Source } from './assist-store';

/** The tasks that Assist goes on with, now or later. */
export const inHand = (runs: readonly Run[]) =>
  runs.filter((run) => !run.kind && run.mode === 'assist' && (run.status === 'Running' || !!run.assist?.going));

/** What Autopilot is there for, as long as it has nothing to do. */
const takes: Readonly<Record<Source, string>> = {
  mine: 'your tickets from To do',
  sprint: 'what is in To do of the sprint',
  label: 'tickets with the label autopilot',
};

interface Row {
  readonly id: string;
  readonly href: string;
  readonly name: string;
  readonly text: string;
  readonly icon: string;
  /** The AI app that works on it. Its mark takes the place of the icon. */
  readonly agent?: string;
  /** It goes on at this moment. */
  readonly busy?: boolean;
}

/**
 * What Autopilot does at this moment, in words: which app works on which task, and what comes next. On Home it stands beside
 * what waits for the person, so the two cards say what it does and what it needs.
 */
@Component({
  selector: 'section[gwAssistNow]',
  imports: [AgentMark, GwIcon],
  templateUrl: './assist-now.html',
  host: { class: 'gw-card studio-waits', 'aria-labelledby': 'pilot-title' },
})
export class AssistNow {
  readonly runs = input.required<readonly Run[]>();
  readonly projects = input<readonly Project[]>([]);
  private readonly store = inject(AssistStore);
  private readonly tickets = inject(TicketsStore);
  protected readonly held = computed(() => this.store.view()?.held);
  /** Without a ticket system there is nothing that it could take. */
  protected readonly connected = computed(() => this.tickets.bindings().length > 0);
  protected readonly contract = computed(() => {
    const { source = 'mine', guards = ['main'] } = this.store.view() ?? {};
    return `Builds${guards.includes('main') ? ' and tests' : ', tests and merges'} ${takes[source]}.`;
  });

  protected readonly rows = computed<readonly Row[]>(() => {
    const { queue = [], releases = [], rounds = [] } = this.store.view() ?? {};
    const tasks = inHand(this.runs()).map((run) => this.task(run));
    const looks = rounds.map(({ project, run, phase }) => ({
      id: run,
      href: '#chat/' + run,
      name: this.projects().find(({ id }) => id === project)?.name ?? 'Projects',
      text: phase === 'checking' ? 'Checks its ideas' : 'Looks around for ideas',
      icon: 'radar',
      busy: true,
    }));
    const waiting = queue.filter(({ kept }) => !kept);
    // One that has to wait for another one lets the others pass.
    const next = waiting.find(({ why }) => !why) ?? waiting[0];
    const more = waiting.length > 1 ? `, then ${waiting.length - 1} more from To do` : '';
    const shipping = releases.flatMap((release) => this.release(release));
    return [
      ...tasks,
      ...shipping.filter(({ busy }) => busy),
      ...looks,
      ...(next
        ? [
            {
              id: next.id,
              href: '#task/' + encodeURIComponent(next.id),
              name: next.title,
              text: next.why || 'Comes next' + more,
              icon: 'circle-dashed',
            },
          ]
        : []),
      ...shipping.filter(({ busy }) => !busy),
    ];
  });

  private task(run: Run): Row {
    const { ticket, test, steps, checkouts = [], assist } = run;
    const issue = this.tickets.known(ticket);
    const row = { id: run.id, href: '#' + runPath(run), name: issue?.title ?? workTitle(run) };
    const doing = doingOf(run);
    if (!doing) return { ...row, text: [reasonOf(run, issue)?.text, assist?.waits].filter(Boolean).join('. '), icon: 'clock' };
    const agent = (doing === 'Testing' && test?.agent) || run.agent;
    const bases = [...new Set(checkouts.map(({ base }) => base).filter(Boolean))];
    const does: Readonly<Record<typeof doing, string>> = {
      Building: 'builds it' + (steps?.now ? `, step ${steps.done + 1} of ${steps.total}` : ''),
      Testing: 'tests it' + (test?.total ? `, ${test.done} of ${test.total} checks` : ''),
      Fixing: 'fixes what the test has found',
      Merging: 'merges it' + (bases.length ? ' into ' + bases.join(', ') : ''),
    };
    return { ...row, text: agentName(agent) + ' ' + does[doing], icon: '', agent, busy: true };
  }
  /** A release that needs the person waits for them on the other card. */
  private release(release: Release): readonly Row[] {
    const says: Partial<Record<Release['state'], string>> = {
      '': stateOfRelease(release) + ' merged for the next release',
      preparing: 'Checks the merged work and prepares the release',
      sending: 'The release is on its way',
      out: stateOfRelease(release) && 'Is out. Autopilot watches for errors.',
    };
    const text = says[release.state];
    if (!text) return [];
    const busy = release.state === 'preparing' || release.state === 'sending';
    const icon = release.state ? 'rocket' : 'git-merge';
    return [{ id: 'release/' + release.project, href: '#' + releasePath(release), name: releaseName(release), text, icon, busy }];
  }
}
