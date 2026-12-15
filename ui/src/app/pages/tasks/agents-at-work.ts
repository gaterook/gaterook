import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DevelopmentAgent, Run } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { agentName } from '../agents/agents.data';
import { RunStatus, accountOf, atWork, byUrgency, runPosition, runStatus, waitsForYou } from '../task/task.data';

/** A run as Tasks and Overview show it: its agent and account by name, its status, and where its next step is. */
export interface RunCard {
  readonly run: Run;
  readonly agent: string;
  readonly account: string;
  readonly status: RunStatus;
  /** "1 of 2 runs" when its issue has more than this one, as `runs` told. */
  readonly of: string | null;
  /** The task page, on this run when its issue has others. */
  readonly link: { readonly connection: string; readonly key: string; readonly run?: string };
  /** The one action that moves it on: Review requests, Answer, Review changes. */
  readonly action: { readonly label: string; readonly sr: string } | null;
}

const ACTIONS: Readonly<Partial<Record<NonNullable<RunStatus['fragment']>, (key: string, agent: string) => { label: string; sr: string }>>> = {
  'tk-waiting': (key) => ({ label: 'Review requests', sr: ` of ${key}` }),
  'tk-reply': (key, agent) => ({ label: 'Answer', sr: ` ${agent} on ${key}` }),
  'tk-review': (key) => ({ label: 'Review changes', sr: ` of ${key}` }),
};

/** `runs`, every run there is, counts the issue's others; without it the card says nothing of them. */
export function runCard(run: Run, agents: readonly DevelopmentAgent[] | null, runs: readonly Run[] | null = null, issueDone = false): RunCard {
  const known = agents?.find((x) => x.id === run.agent);
  const agent = agentName(known ?? { id: run.agent, name: run.agent });
  const status = runStatus(run, issueDone);
  const of = runPosition(runs, run);
  return {
    run,
    agent,
    account: accountOf(agents, run.agent, run.accountId)?.name ?? '',
    status,
    of,
    link: of ? { connection: run.connectionId, key: run.key, run: run.id } : { connection: run.connectionId, key: run.key },
    action: status.fragment === 'tk-reply' && run.needsContext
      ? { label: 'Send a message', sr: ` to ${agent} on ${run.key}` }
      : status.fragment ? ACTIONS[status.fragment]?.(run.key, agent) ?? null : null,
  };
}

export function planLine(run: Pick<Run, 'plan'>): string | null {
  const plan = run.plan;
  if (!plan?.total) return null;
  if (plan.done >= plan.total) return plan.total === 1 ? '1 step done' : `All ${plan.total} steps done`;
  return plan.current ? `Step ${plan.done + 1} of ${plan.total}: ${plan.current}` : `${plan.done} of ${plan.total} steps done`;
}

export function runMoment(run: Run, review: boolean): { readonly verb: string; readonly at: string } {
  if (review) return { verb: 'finished', at: run.endedAt ?? run.updatedAt };
  return run.endedAt ? { verb: 'ended', at: run.endedAt } : { verb: 'started', at: run.createdAt };
}

/**
 * Agents at work (kit tasks.html): one compact row per run whose agent works or waits for the person, those that wait
 * first, each with where it is in its plan and the one action that moves it on, and their calls in Activity. Finished
 * work that waits for a review has no row: its ticket keeps track of it. A task with several runs says how many on
 * each of its rows, and each row opens its own run.
 */
@Component({
  selector: 'gw-agents-at-work',
  imports: [RouterLink, GwIcon, GwClientMark],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (working().length) {
      <section class="gw-section" [attr.aria-labelledby]="id + '-t'">
        <header class="gw-section__header">
          <h2 class="gw-section__title" [id]="id + '-t'">Agents at work @if (needYou()) {<span class="gw-counter gw-counter--attention"><span class="gw-sr-only">, </span>{{ needYou() }}<span class="gw-sr-only"> need you</span></span>}</h2>
          <p class="gw-section__description">An agent that asks something stops until you answer. Those come first; the others keep working while you're away.</p>
          <div class="gw-section__actions">
            <a class="gw-btn gw-btn--ghost gw-btn--sm" routerLink="/activity" [queryParams]="{ q: activityQuery() }"><svg lucideIcon="activity" class="gw-icon gw-icon--sm"></svg> Their calls in Activity</a>
          </div>
        </header>
        <ul class="gw-card" role="list" [attr.aria-label]="'Runs, ' + working().length + (needYou() ? ', the ' + needYou() + ' that need you first' : '')">
          @for (w of working(); track w.run.id) {
            @let at = w.run.createdAt;
            <li>
              @if (!$first) {<hr class="gw-divider" aria-hidden="true">}
              <div class="gw-client-card__row">
                <span [gwClientMark]="w.run.agent"></span>
                <div class="gw-client-card__main">
                  <div class="gw-toolbar">
                    <h3 class="gw-text-h3" [id]="id + '-r-' + $index + '-t'"><a class="gw-link gw-mono" routerLink="/tasks/task" [queryParams]="w.link">{{ w.run.key }}</a> {{ w.run.title }}</h3>
                    @if (w.status.badge) {
                      <span [class]="'gw-badge gw-badge--sm gw-badge--' + w.status.tone">@if (w.status.icon; as icon) {<svg [lucideIcon]="icon" class="gw-icon gw-badge__icon"></svg>}{{ w.status.label }}</span>
                    } @else {
                      <span [class]="'gw-status gw-status--' + w.status.tone"><span class="gw-status__dot" aria-hidden="true"></span><span class="gw-status__label">{{ w.status.label }}</span></span>
                    }
                  </div>
                  @if (plan(w.run); as step) {<p class="gw-text-small gw-fg-secondary">{{ step }}</p>}
                  <p class="gw-text-caption gw-fg-muted">{{ w.agent }}@if (w.account) { · {{ w.account }}} · here in GateRook · started <time [attr.datetime]="time.iso(at)" [attr.title]="time.absolute(at)">{{ time.relative(at) }}</time>@if (w.of) { · {{ w.of }}}</p>
                </div>
                <div class="gw-client-card__actions">
                  @if (w.action; as a) {
                    <a class="gw-btn gw-btn--sm" routerLink="/tasks/task" [queryParams]="w.link" [fragment]="w.status.fragment ?? undefined">{{ a.label }}<span class="gw-sr-only">{{ a.sr }}</span></a>
                  } @else {
                    <a class="gw-btn gw-btn--sm" routerLink="/tasks/task" [queryParams]="w.link">Open task<span class="gw-sr-only"> {{ w.run.key }}</span></a>
                  }
                </div>
              </div>
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class GwAgentsAtWork {
  private readonly store = inject(DevelopmentStore);
  protected readonly time = inject(TimeService);
  protected readonly id = 'tk-runs';
  protected readonly plan = planLine;

  protected readonly working = computed(() =>
    (this.store.runs() ?? [])
      .filter(atWork)
      .sort(byUrgency)
      .map((r) => runCard(r, this.store.agents(), this.store.runs())),
  );
  /** The counter: the runs that stop until the person answers. */
  protected readonly needYou = computed(() => this.working().filter((w) => waitsForYou(w.run)).length);
  /** Their calls in Activity: of every agent at work. */
  protected readonly activityQuery = computed(() =>
    [...new Set(this.working().map((w) => `client:${w.run.agent}`))].join(' '),
  );
}
