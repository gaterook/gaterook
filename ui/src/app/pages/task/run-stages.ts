import { ChangeDetectionStrategy, Component, computed, input, output, signal, viewChild } from '@angular/core';
import { Run, RunPipeline, RunStageId } from '../../core/api/development.api';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';

/** The nine stages of a run, in their order, with what each does as Stages of this run says (DESIGN.md "Agent runs"). */
export const STAGES: readonly { readonly id: RunStageId; readonly label: string; readonly hint: string }[] = [
  { id: 'brief', label: 'Brief', hint: 'Criteria, scope, risk class, questions for you' },
  { id: 'plan', label: 'Plan', hint: 'Steps, threats, rollback' },
  {
    id: 'plan-review',
    label: 'Plan review',
    hint: 'A separate session checks the plan. Off: a medium or high risk no longer waits for you.',
  },
  { id: 'test-plan', label: 'Test plan', hint: 'Written from the criteria, alongside the work' },
  { id: 'implementation', label: 'Implementation', hint: 'The work itself. It can’t be skipped.' },
  { id: 'checks', label: 'Checks', hint: 'Three independent checks, at the same time' },
  { id: 'findings', label: 'Findings', hint: 'Back to the stage that caused them, up to 3 rounds' },
  { id: 'hand-off', label: 'Hand off', hint: 'What was done and how it was checked. Sending it is your decision.' },
  { id: 'close', label: 'Close', hint: 'CI, the test environment, a rule for next time' },
];

/** A stage that works on another goes off with it: Plan review with Plan, Findings with Checks. */
export const FOLLOWS: Readonly<Partial<Record<RunStageId, RunStageId>>> = { 'plan-review': 'plan', findings: 'checks' };

export const stageLabel = (id: RunStageId): string => STAGES.find((s) => s.id === id)?.label ?? id;

/** A stage as the Stages card shows it: its marker's tone and icon, what a screen reader hears, and one line. */
export interface StageRow {
  readonly id: RunStageId;
  readonly label: string;
  readonly state: 'done' | 'current' | 'pending' | 'skipped';
  /** `gw-timeline__marker--<tone>`; empty for the neutral marker. */
  readonly tone: '' | 'brand' | 'success' | 'warning' | 'danger';
  readonly icon: string | null;
  readonly sr: string;
  readonly meta: string | null;
  readonly changeable: boolean;
}

type Look = Pick<StageRow, 'tone' | 'icon' | 'sr' | 'meta'>;

const active = (run: Pick<Run, 'state'>): boolean => run.state === 'starting' || run.state === 'working';

/** What the agent does on the stage it is on, in the page's words. */
function working(stage: RunStageId, agent: string, run: Pick<Run, 'plan'>): string {
  switch (stage) {
    case 'brief':
      return `${agent} is writing it`;
    case 'plan':
      return `${agent} is making it`;
    case 'plan-review':
      return 'A separate session is checking it';
    case 'test-plan':
      return 'Alongside the work';
    case 'implementation': {
      const plan = run.plan;
      return plan?.total ? `Step ${Math.min(plan.done + 1, plan.total)} of ${plan.total}` : `${agent} is working on it`;
    }
    case 'checks':
      return 'Three checks at the same time';
    case 'findings':
      return `${agent} is fixing what was found`;
    case 'hand-off':
      return 'Preparing what to hand off';
    case 'close':
      return 'Waits for the merge';
  }
}

const capital = (text: string): string => `${text[0].toUpperCase()}${text.slice(1)}`;

/** The stage the run is on: why it stands when it waits for the person, else that it is under way. */
function now(stage: RunStageId, run: Run | null, agent: string): Look {
  const going: Look = { tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: null };
  if (!run) return going;
  const plan = stage === 'implementation' ? run.plan : null;
  const step = plan?.total ? `step ${Math.min(plan.done + 1, plan.total)} of ${plan.total}` : null;
  // On Implementation the step comes first: "Step 3 of 4 · asked you a question".
  const at = (why: string): string => (step ? `${capital(step)} · ${why}` : capital(why));
  // The test plan is written by a session of its own: the main session's questions and requests aren't its.
  const own = stage !== 'test-plan';
  if (own && active(run) && (run.waiting === 'permission' || (!run.waiting && run.approvals > 0))) {
    const calls = run.approvals;
    return {
      tone: 'warning',
      icon: 'hourglass',
      sr: ', waits for your approval',
      meta: at(calls > 1 ? `${calls} calls wait for your approval` : 'waits for your approval'),
    };
  }
  if (own && active(run) && run.waiting === 'question')
    return { tone: 'warning', icon: 'message-circle-question', sr: ', waits for your answer', meta: at('asked you a question') };
  switch (run.state) {
    case 'starting':
    case 'working':
      return { ...going, meta: working(stage, agent, run) };
    case 'idle':
    case 'ready':
      return stage === 'hand-off'
        ? { tone: 'success', icon: 'git-pull-request', sr: ', ready for your review', meta: 'Ready for your review' }
        : { tone: '', icon: 'clock', sr: ', waits for your message', meta: at('waits for your message') };
    case 'stopped':
      return { tone: '', icon: 'circle-stop', sr: ', stopped', meta: step ? `Stopped by you at ${step}` : 'Stopped by you' };
    case 'interrupted':
      return { tone: '', icon: 'circle-stop', sr: ', stopped', meta: 'Stopped when GateRook closed' };
    case 'failed':
      return { tone: 'danger', icon: 'x', sr: ', stopped with an error', meta: `${agent} stopped with an error` };
    case 'discarded':
      return { tone: '', icon: 'circle-stop', sr: ', discarded', meta: 'The run was discarded' };
    default:
      // Handed off: what is left waits for the merge.
      return { tone: '', icon: 'clock', sr: ', waiting', meta: 'Waits for the merge' };
  }
}

/**
 * The nine rows of the Stages card: from where the run is, or before the start from the stages the person turned
 * off. A stage that is off says so; one ahead has an empty marker.
 */
export function stageRows(
  pipeline: RunPipeline | null,
  off: readonly RunStageId[],
  run: Run | null = null,
  agent = '',
): readonly StageRow[] {
  return STAGES.map(({ id, label }): StageRow => {
    const stage = pipeline?.stages.find((s) => s.id === id);
    const state = pipeline ? stage?.state ?? 'pending' : off.includes(id) ? 'skipped' : 'pending';
    const changeable = pipeline ? !!stage?.changeable : id !== 'implementation';
    const base = { id, label, state, changeable };
    switch (state) {
      case 'done':
        return { ...base, tone: 'success', icon: 'check', sr: ', done', meta: null };
      case 'skipped':
        return { ...base, tone: '', icon: 'skip-forward', sr: ', skipped', meta: 'Skipped by you' };
      case 'current':
        return { ...base, ...now(id, run, agent) };
      default:
        return { ...base, tone: '', icon: null, sr: ', not started', meta: null };
    }
  });
}

/** The card's count: "All 9 are on" before the start, then "Medium risk · 4 of 8 done · 1 skipped". */
export function stagesCount(pipeline: RunPipeline | null, off: readonly RunStageId[]): string {
  if (!pipeline) {
    const on = STAGES.length - off.length;
    return off.length ? `${on} of ${STAGES.length} are on` : `All ${STAGES.length} are on`;
  }
  const risk = pipeline.risk ? `${pipeline.risk[0].toUpperCase()}${pipeline.risk.slice(1)} risk · ` : '';
  const skipped = pipeline.skipped ? ` · ${pipeline.skipped} skipped` : '';
  return `${risk}${pipeline.done} of ${pipeline.total} done${skipped}`;
}

/** "Plan review skipped", "Checks and Findings skipped", "3 stages skipped", or empty when none is. */
export function skippedLine(pipeline: Pick<RunPipeline, 'stages'>): string {
  const names = pipeline.stages.filter((s) => s.state === 'skipped').map((s) => stageLabel(s.id));
  if (!names.length) return '';
  return names.length > 2 ? `${names.length} stages skipped` : `${names.join(' and ')} skipped`;
}

/** "Plan", "Plan and Plan review", "Plan, Plan review and Checks". */
const listed = (names: readonly string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');

/**
 * What Save says: the stages that are off among those that could still change (on a run, a stage that has started
 * stays as it was and isn't news), or that every stage, or every one still ahead, is on.
 */
export function stagesSaved(off: readonly RunStageId[], pipeline: RunPipeline | null): string {
  const ahead = pipeline ? off.filter((id) => pipeline.stages.find((s) => s.id === id)?.changeable) : off;
  if (ahead.length)
    return `${listed(ahead.map(stageLabel))} ${ahead.length === 1 ? 'is' : 'are'} off for this run.`;
  return off.length ? 'Every stage still ahead is on.' : 'All stages are on for this run.';
}

/** A box of Stages of this run: on unless off, fixed where the stage can't change or follows one that is off. */
export interface StageBox {
  readonly id: RunStageId;
  readonly label: string;
  readonly hint: string;
  readonly on: boolean;
  readonly fixed: boolean;
}

export function stageBoxes(rows: readonly StageRow[], checked: ReadonlySet<RunStageId>): readonly StageBox[] {
  return rows.map((row) => {
    const lead = FOLLOWS[row.id];
    const leadOff = !!lead && !checked.has(lead);
    const hint = STAGES.find((s) => s.id === row.id)!.hint;
    const started = !row.changeable && row.id !== 'implementation';
    return {
      id: row.id,
      label: row.label,
      hint: started ? `${hint}. It has started, so it stays as it is.` : leadOff ? `${hint}. Off with ${stageLabel(lead)}.` : hint,
      on: checked.has(row.id) && !leadOff,
      fixed: !row.changeable || leadOff,
    };
  });
}

/**
 * The Stages card (kit task.html): a timeline of the nine stages with a marker for each one's state, the risk class
 * and the count, and Change, which opens Stages of this run, a checkbox for each stage. Before the start it shows the
 * stages the run will go through; the page saves a change (with the start, or on the run).
 */
@Component({
  selector: 'section[gwRunStages]',
  imports: [GwIcon, GwDialog, GwDialogClose],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', '[attr.aria-labelledby]': 'id() + "-t"' },
  templateUrl: './run-stages.html',
})
export class GwRunStages {
  /** Where the run is; null before the start, when `off` says which stages the person turned off. */
  readonly pipeline = input<RunPipeline | null>(null);
  readonly off = input<readonly RunStageId[]>([]);
  readonly run = input<Run | null>(null);
  readonly agent = input('');
  /** The ids' prefix, unique on the page. */
  readonly id = input('tk-stages');
  /** A change is being saved: Change waits. */
  readonly saving = input(false);
  /** Every stage the person wants off, after Save in Stages of this run. */
  readonly changed = output<readonly RunStageId[]>();

  private readonly dialog = viewChild.required<GwDialog>('dlg');

  protected readonly rows = computed(() => stageRows(this.pipeline(), this.off(), this.run(), this.agent()));
  protected readonly count = computed(() => stagesCount(this.pipeline(), this.off()));
  /** Change only while a stage can still change, and never on a run that is over or not to be acted on. */
  protected readonly changeable = computed(() => {
    const r = this.run();
    if (r && (r.state === 'discarded' || r.state === 'changed' || r.state === 'handed-off')) return false;
    return this.rows().some((row) => row.changeable);
  });
  protected readonly label = computed(() => {
    const r = this.run();
    return r ? `Stages of the run on ${r.key}` : 'Stages the run goes through, in order';
  });

  /** The dialog's boxes that are checked. */
  protected readonly checked = signal<ReadonlySet<RunStageId>>(new Set());
  protected readonly boxes = computed(() => stageBoxes(this.rows(), this.checked()));

  protected open(opener: HTMLElement): void {
    if (this.saving()) return;
    this.checked.set(new Set(this.rows().filter((r) => r.state !== 'skipped').map((r) => r.id)));
    this.dialog().open(opener);
  }

  protected toggle(id: RunStageId, on: boolean): void {
    this.checked.update((now) => {
      const next = new Set(now);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  protected save(e: Event): void {
    e.preventDefault();
    const off = this.boxes().filter((b) => !b.on).map((b) => b.id);
    const before = this.rows().filter((r) => r.state === 'skipped').map((r) => r.id);
    this.dialog().close('saved');
    if (off.length !== before.length || off.some((id) => !before.includes(id))) this.changed.emit(off);
  }
}
