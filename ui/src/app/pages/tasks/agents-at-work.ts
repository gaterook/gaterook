import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DevelopmentAgent, Run, RunPipeline } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { agentName } from '../agents/agents.data';
import { closeWaitLine } from '../task/close-stage';
import { skippedLine, stageRows } from '../task/run-stages';
import {
  RunStatus, accountOf, closeWait, inProgress, byUrgency, mergedHere, needsYou, pullNumber, pullRequests, reviewing,
  runPosition, runStatus, stageWait,
} from '../task/task.data';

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

const ACTIONS: Readonly<Record<NonNullable<RunStatus['fragment']>, (key: string, agent: string, run: Run) => { label: string; sr: string }>> = {
  'tk-waiting': (key) => ({ label: 'Review requests', sr: ` of ${key}` }),
  'tk-reply': (key, agent) => ({ label: 'Answer', sr: ` ${agent} on ${key}` }),
  'tk-evidence-title': (key) => ({ label: 'Review verification', sr: ` of ${key}` }),
  // The task page's alert has the one click: Approve plan, Send back to Plan after the last round, Hand off, Ask for a
  // report and Retry, or on Close the decision after a failure and the rule the retrospective suggests.
  'tk-asked': (key, _agent, run) => {
    const waits = stageWait(run);
    if (waits === 'approval') return { label: 'Review plan', sr: ` of ${key}` };
    if (waits === 'rounds') return { label: 'Review findings', sr: ` of ${key}` };
    if (waits === 'failed') return { label: 'Review failure', sr: ` of ${key}` };
    if (waits === 'rule') return { label: 'Review rule', sr: ` from ${key}` };
    if (!waits && run.pipeline?.stage === 'hand-off') return { label: 'Review changes', sr: ` of ${key}` };
    return { label: 'Open task', sr: ` ${key}` };
  },
  'tk-review': (key) => ({ label: 'Review changes', sr: ` of ${key}` }),
};

/** `runs`, every run there is, counts the issue's others; without it the card says nothing of them. */
export function runCard(run: Run, agents: readonly DevelopmentAgent[] | null, runs: readonly Run[] | null = null): RunCard {
  const known = agents?.find((x) => x.id === run.agent);
  const agent = agentName(known ?? { id: run.agent, name: run.agent });
  const status = runStatus(run);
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
      : status.fragment ? ACTIONS[status.fragment](run.key, agent, run) : null,
  };
}

/**
 * Where the run is, in the task page's words: its stage ("Writing the brief", "Implementation, step 3 of 4: Choose the
 * retry limit", "All 3 checks passed in round 2") and the stages turned off. A run started before stages says where
 * it is in its plan: "Step 2 of 3: Fix it", "All 3 steps done", or that the plan is still coming.
 */
export function planLine(run: Pick<Run, 'plan' | 'state' | 'pipeline'>): string {
  const going = run.state === 'starting' || run.state === 'working';
  const plan = run.plan;
  const steps = !plan?.total
    ? null
    : plan.done >= plan.total || !plan.current
      ? `all ${plan.total} ${plan.total === 1 ? 'step' : 'steps'} done`
      : `step ${Math.min(plan.done + 1, plan.total)} of ${plan.total}: ${plan.current}`;
  const p = run.pipeline;
  if (!p) return steps ? `${steps[0].toUpperCase()}${steps.slice(1)}` : going ? 'Making a plan' : 'No plan reported';
  const skipped = skippedLine(p);
  // Between the agent's turns sessions of their own may still be checking its plan or its work.
  const checking = reviewing(run) && (run.state === 'idle' || run.state === 'ready');
  const line = stageLine(p, going || checking, steps);
  return skipped ? `${line} · ${skipped}` : line;
}

/**
 * What a handed-off run with stages waits for, as its Stages card says it ("Waits for the merge", "Waits for the pull
 * request to be opened"), "No pull request yet" while its Hand off waits for the person, else what the hand-off
 * opened, or "Merged on this computer". Null for a run without stages or not handed off.
 */
export function handedOffNote(run: Run): string | null {
  if (run.state !== 'handed-off' || !run.pipeline) return null;
  const now = stageRows(run.pipeline, [], run).find((r) => r.state === 'current');
  if (now?.id === 'close') return now.meta;
  if (now?.id === 'hand-off') return 'No pull request yet';
  if (mergedHere(run.pipeline.stages.find((s) => s.id === 'hand-off'))) return 'Merged on this computer';
  const pulls = pullRequests(run.handoff);
  if (pulls > 1) return `${pulls} pull requests`;
  const number = pullNumber(run.handoff?.pullRequestUrl);
  return number ? `Pull request #${number}` : pulls ? 'Pull request opened' : null;
}

/**
 * The last step of a run a task's row names, with when it happened: closed once Close is done, handed off at the
 * hand-off (not at a later turn GateRook asked for on Close), finished in Review, ended, or started.
 */
export function runMoment(run: Run, review: boolean): { readonly verb: string; readonly at: string } {
  const close = run.pipeline?.stages.find((s) => s.id === 'close');
  const last = run.endedAt ?? run.updatedAt;
  if (close?.state === 'done') return { verb: 'closed', at: close.endedAt ?? last };
  if (run.state === 'handed-off') return { verb: 'handed off', at: run.handoff?.at ?? last };
  if (review) return { verb: 'finished', at: last };
  return run.endedAt ? { verb: 'ended', at: run.endedAt } : { verb: 'started', at: run.createdAt };
}

/** What the stages wait for between the agent's turns, in the words of the task page's alert. */
function waitLine(p: RunPipeline): string {
  if (closeWait(p.waiting)) return closeWaitLine(p, p.waiting);
  switch (p.waiting) {
    case 'permissions': return 'Waiting for editing permissions';
    case 'red': return 'Expected RED required';
    case 'verification': return 'Execution evidence required';
    case 'profile': return 'Work profile needs review';
    case 'test-plan': return 'Waiting for the executable test plan';
    case 'publish':
      return 'Waits for the agent’s pull request';
    case 'approval':
      return 'The plan waits for your approval';
    case 'limit':
      if (p.stage !== 'checks') return 'The plan review waits for the usage limit';
      return p.stages.some((s) => s.id === 'test-plan' && s.state === 'current')
        ? 'The test plan waits for the usage limit'
        : 'The checks wait for the usage limit';
    case 'check':
      return 'A check ended without a verdict';
    case 'rounds':
      return `Stopped after ${p.round} rounds of checks`;
    case 'brief':
      return 'The brief wasn’t reported';
    case 'plan':
      return 'The plan wasn’t reported';
    default:
      return p.round > 1 ? `The fixes of round ${p.round} weren’t reported` : 'The work wasn’t reported';
  }
}

function stageLine(p: RunPipeline, going: boolean, steps: string | null): string {
  const round = p.round > 1 ? `, round ${p.round}` : '';
  // What the stages wait for between turns comes first: it is what the person does next.
  if (!going && p.waiting) return waitLine(p);
  switch (p.stage) {
    case 'brief':
      return going ? 'Writing the brief' : 'Brief';
    case 'plan':
      return going ? 'Making the plan' : 'Plan';
    case 'plan-review':
      return going ? 'A separate session is checking the plan' : 'Plan review';
    case 'test-plan':
    case 'implementation':
      return steps ? `Implementation${round}, ${steps}` : `Implementation${round}`;
    case 'checks':
      return going ? `Running ${p.workPolicy ? 'the required checks' : 'the 3 checks'}${round}` : `Checks${round}`;
    case 'findings':
      return going ? `Fixing what the checks found${round}` : `Findings${round}`;
    case 'hand-off': {
      // Reaching it with Checks and Findings on means all three passed, in this round. With Findings off the checks
      // may have found something: the task page says what.
      const checks = p.stages.find((s) => s.id === 'checks')?.state === 'done';
      const sorted = p.stages.find((s) => s.id === 'findings')?.state !== 'skipped';
      if (p.workPolicy) return p.stages.some(s => (s.id === 'findings' || s.id === 'checks') && s.outcome === 'skipped')
        ? 'Hand off with exceptions' : 'Ready to hand off';
      if (!checks) return 'Ready to hand off';
      const recorded = p.stages.find(s => s.id === 'checks');
      if (recorded?.summary?.includes('read without execution')
        || recorded?.parts?.some(part => part.round === p.round && part.report && 'read' in part.report && part.report.read))
        return 'Reviews complete · tests read without execution';
      return sorted ? `All 3 checks passed${p.round > 1 ? ` in round ${p.round}` : ''}` : 'Checks done · ready to hand off';
    }
    case 'close': {
      // The agent's own turns on Close check the merged work on the test environment, then look back at the task.
      const close = p.stages.find((s) => s.id === 'close');
      if (close?.state === 'done') return close.summary ?? 'Closed';
      return going ? 'Closing the task' : close?.summary ?? 'Waits for the merge';
    }
  }
}

/**
 * Agents at work (kit tasks.html): one compact row per run whose agent still runs, those that wait for the person
 * first, each with where it is in its plan and the one action that moves it on, and their calls in Activity. A task
 * with several runs says how many on each of its rows, and each row opens its own run.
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
            @let finished = w.status.fragment === 'tk-review';
            @let at = finished ? (w.run.endedAt ?? w.run.updatedAt) : w.run.createdAt;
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
                  <p class="gw-text-small gw-fg-secondary">{{ plan(w.run) }}</p>
                  <p class="gw-text-caption gw-fg-muted">{{ w.agent }}@if (w.account) { · {{ w.account }}} · here in GateRook · {{ finished ? 'finished' : 'started' }} <time [attr.datetime]="time.iso(at)" [attr.title]="time.absolute(at)">{{ time.relative(at) }}</time>@if (w.of) { · {{ w.of }}}</p>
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
      .filter(inProgress)
      .sort(byUrgency)
      .map((r) => runCard(r, this.store.agents(), this.store.runs())),
  );
  protected readonly needYou = computed(() => this.working().filter((w) => needsYou(w.run)).length);
  /** Their calls in Activity: of every agent at work. */
  protected readonly activityQuery = computed(() =>
    [...new Set(this.working().map((w) => `client:${w.run.agent}`))].join(' '),
  );
}
