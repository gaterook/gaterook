import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Run, RunPipeline, RunStageId } from '../../core/api/development.api';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import {
  GwRunStages,
  STAGES,
  skippedLine,
  stageBoxes,
  stageRows,
  stagesCount,
  stagesSaved,
} from './run-stages';
import { pipeline, run } from './task.fixtures';

const ORDER = STAGES.map((s) => s.id);

const row = (rows: ReturnType<typeof stageRows>, id: RunStageId) => rows.find((r) => r.id === id)!;

describe('stageRows', () => {
  it('names the nine stages before the start, none of them started, and marks the ones turned off', () => {
    const rows = stageRows(null, ['plan-review']);
    expect(rows.map((r) => r.label)).toEqual([
      'Brief', 'Plan', 'Plan review', 'Test plan', 'Implementation', 'Checks', 'Findings', 'Hand off', 'Close',
    ]);
    expect(row(rows, 'brief')).toMatchObject({ state: 'pending', tone: '', icon: null, sr: ', not started', meta: null });
    expect(row(rows, 'plan-review')).toMatchObject({
      state: 'skipped', icon: 'skip-forward', sr: ', skipped', meta: 'Skipped by you',
    });
    // Before the start every stage but the work itself can change.
    expect(rows.filter((r) => !r.changeable).map((r) => r.id)).toEqual(['implementation']);
  });

  it('says what the agent does on the stage it is on, and marks the ones before it done', () => {
    const rows = stageRows(pipeline('brief'), [], run({ state: 'working' }), 'Claude Code');
    expect(row(rows, 'brief')).toMatchObject({
      state: 'current', tone: 'brand', icon: 'loader-circle', sr: ', in progress', meta: 'Claude Code is writing it',
    });
    expect(row(rows, 'plan')).toMatchObject({ state: 'pending', icon: null });

    const later = stageRows(pipeline('checks'), [], run({ state: 'working' }), 'Codex');
    expect(row(later, 'brief')).toMatchObject({ state: 'done', tone: 'success', icon: 'check', sr: ', done' });
    expect(row(later, 'test-plan').state).toBe('done');
    expect(row(later, 'checks').meta).toBe('Three checks at the same time');
  });

  it('says why the stage waits for the person: a question, calls in Approvals, a message', () => {
    const question = stageRows(pipeline('plan'), [], run({ state: 'working', waiting: 'question' }), 'Claude Code');
    expect(row(question, 'plan')).toMatchObject({
      tone: 'warning', icon: 'message-circle-question', sr: ', waits for your answer', meta: 'Asked you a question',
    });

    // On Implementation the step comes first, as in the kit.
    const calls = stageRows(
      pipeline('implementation'), [],
      run({ state: 'working', approvals: 2, plan: { done: 2, total: 4, current: 'Choose the retry limit' } }),
      'Claude Code',
    );
    expect(row(calls, 'implementation')).toMatchObject({
      tone: 'warning', icon: 'hourglass', sr: ', waits for your approval',
      meta: 'Step 3 of 4 · 2 calls wait for your approval',
    });

    const message = stageRows(pipeline('brief'), [], run({ state: 'idle' }), 'Claude Code');
    expect(row(message, 'brief')).toMatchObject({ tone: '', icon: 'clock', meta: 'Waits for your message' });
  });

  it('keeps the main session’s question off the test plan, which a session of its own writes', () => {
    const rows = stageRows(pipeline('implementation'), [], run({ state: 'working', waiting: 'question' }), 'Codex');
    expect(row(rows, 'implementation').tone).toBe('warning');
    expect(row(rows, 'test-plan')).toMatchObject({ tone: 'brand', meta: 'Alongside the work' });
  });

  it('says how the run stands when it isn’t working: stopped, failed, ready to hand off', () => {
    const plan = { done: 1, total: 4, current: 'Write the job' };
    expect(row(stageRows(pipeline('implementation'), [], run({ state: 'stopped', plan }), 'Codex'), 'implementation'))
      .toMatchObject({ icon: 'circle-stop', sr: ', stopped', meta: 'Stopped by you at step 2 of 4' });
    expect(row(stageRows(pipeline('plan'), [], run({ state: 'failed' }), 'Codex'), 'plan'))
      .toMatchObject({ tone: 'danger', icon: 'x', meta: 'Codex stopped with an error' });
    expect(row(stageRows(pipeline('hand-off'), [], run({ state: 'ready' }), 'Codex'), 'hand-off')).toMatchObject({
      tone: 'success', icon: 'git-pull-request', sr: ', ready for your review', meta: 'Ready for your review',
    });
  });
});

describe('stagesCount', () => {
  it('counts the stages that are on before the start, then the risk and what is done', () => {
    expect(stagesCount(null, [])).toBe('All 9 are on');
    expect(stagesCount(null, ['plan-review'])).toBe('8 of 9 are on');
    expect(stagesCount(pipeline('plan', [], { risk: 'medium', done: 4 }), [])).toBe('Medium risk · 4 of 9 done');
    expect(stagesCount(pipeline('hand-off', ['plan-review'], { done: 6 }), [])).toBe('6 of 8 done · 1 skipped');
  });
});

describe('skippedLine', () => {
  it('names one or two stages turned off and counts more', () => {
    expect(skippedLine(pipeline('brief'))).toBe('');
    expect(skippedLine(pipeline('brief', ['plan-review']))).toBe('Plan review skipped');
    expect(skippedLine(pipeline('brief', ['checks', 'findings']))).toBe('Checks and Findings skipped');
    expect(skippedLine(pipeline('brief', ['plan', 'plan-review', 'test-plan']))).toBe('3 stages skipped');
  });
});

describe('stageBoxes', () => {
  it('turns Plan review off with Plan and Findings with Checks, and says so', () => {
    const rows = stageRows(null, []);
    const checked = new Set(ORDER.filter((id) => id !== 'plan' && id !== 'checks'));
    const boxes = stageBoxes(rows, checked);
    const box = (id: RunStageId) => boxes.find((b) => b.id === id)!;
    expect(box('plan')).toMatchObject({ on: false, fixed: false });
    expect(box('plan-review')).toMatchObject({ on: false, fixed: true });
    expect(box('plan-review').hint).toContain('Off with Plan.');
    expect(box('findings')).toMatchObject({ on: false, fixed: true });
    expect(box('findings').hint).toContain('Off with Checks.');
    expect(box('implementation')).toMatchObject({ on: true, fixed: true, hint: 'The work itself. It can’t be skipped.' });
  });

  it('keeps a stage that has started as it is, and says why', () => {
    const rows = stageRows(pipeline('implementation'), [], run({ state: 'working' }), 'Codex');
    const boxes = stageBoxes(rows, new Set(ORDER));
    const box = (id: RunStageId) => boxes.find((b) => b.id === id)!;
    expect(box('plan')).toMatchObject({ on: true, fixed: true });
    expect(box('plan').hint).toBe('Steps, threats, rollback. It has started, so it stays as it is.');
    expect(box('test-plan').fixed).toBe(true);
    expect(box('checks')).toMatchObject({ on: true, fixed: false });
  });
});

describe('stagesSaved', () => {
  it('names what is off for the run, or that all is on', () => {
    expect(stagesSaved([], null)).toBe('All stages are on for this run.');
    expect(stagesSaved(['plan-review'], null)).toBe('Plan review is off for this run.');
    expect(stagesSaved(['checks', 'findings'], null)).toBe('Checks and Findings are off for this run.');
    expect(stagesSaved(['plan', 'plan-review', 'close'], null)).toBe('Plan, Plan review and Close are off for this run.');
  });

  it('on a run, leaves out a stage that has passed, which isn’t news', () => {
    const p = pipeline('implementation', ['plan-review']);
    expect(stagesSaved(['plan-review', 'close'], p)).toBe('Close is off for this run.');
    expect(stagesSaved(['plan-review'], p)).toBe('Every stage still ahead is on.');
  });
});

@Component({
  imports: [GwRunStages],
  template: `<section gwRunStages [pipeline]="pipeline()" [off]="off()" [run]="run()" agent="Claude Code"
    [saving]="saving()" (changed)="saved.push($event)"></section>`,
})
class Host {
  readonly pipeline = signal<RunPipeline | null>(null);
  readonly off = signal<readonly RunStageId[]>([]);
  readonly run = signal<Run | null>(null);
  readonly saving = signal(false);
  readonly saved: (readonly RunStageId[])[] = [];
}

beforeEach(() => {
  TestBed.configureTestingModule({ providers: [provideKitIcons()] });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(setup: (h: Host) => void = () => undefined) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  setup(fixture.componentInstance);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const change = () => el.querySelector<HTMLButtonElement>('.gw-card__actions button') ?? undefined;
  const dialog = () => el.querySelector<HTMLDialogElement>('dialog')!;
  const box = (id: RunStageId) => el.querySelector<HTMLInputElement>(`#tk-stages-${id}`)!;
  const toggle = async (id: RunStageId) => {
    box(id).click();
    await settle();
  };
  const click = async (b: Element | undefined) => {
    (b as HTMLElement).click();
    await settle();
  };
  return { el, change, dialog, box, toggle, click, host: fixture.componentInstance, settle };
}

const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

describe('GwRunStages', () => {
  it('lists the stages before the start and saves the ones turned off, with what follows them', async () => {
    const { el, change, dialog, box, toggle, click, host } = await render();
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe('All 9 are on');
    expect(el.querySelector('ol')?.getAttribute('aria-label')).toBe('Stages the run goes through, in order');
    expect(el.querySelectorAll('.gw-timeline__item')).toHaveLength(9);

    await click(change());
    expect(dialog().open).toBe(true);
    // A confirmation starts on Cancel.
    expect(dialog().querySelector('[autofocus]')?.textContent?.trim()).toBe('Cancel');
    expect(box('implementation').disabled).toBe(true);
    expect(box('implementation').checked).toBe(true);

    await toggle('plan');
    expect(box('plan-review').checked).toBe(false);
    expect(box('plan-review').disabled).toBe(true);
    expect(squash(el.querySelector('#tk-stages-plan-review-h')?.textContent)).toContain('Off with Plan.');
    // Turning Plan on again gives Plan review back as it was.
    await toggle('plan');
    expect(box('plan-review').checked).toBe(true);
    expect(box('plan-review').disabled).toBe(false);

    await toggle('checks');
    await click(dialog().querySelector('button[type="submit"]')!);
    expect(dialog().open).toBe(false);
    expect(host.saved).toEqual([['checks', 'findings']]);
  });

  it('changes nothing on Save when nothing changed, nor on Cancel', async () => {
    const { change, dialog, toggle, click, host } = await render();
    await click(change());
    await click(dialog().querySelector('button[type="submit"]')!);
    await click(change());
    await toggle('close');
    await click([...dialog().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel'));
    expect(dialog().open).toBe(false);
    expect(host.saved).toEqual([]);
  });

  it('opens with the stages the run has off, and shows them as skipped', async () => {
    const { el, change, box, click } = await render((h) => h.off.set(['plan-review']));
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe('8 of 9 are on');
    expect(squash(el.querySelector('[data-stage="plan-review"]')?.textContent)).toBe('Plan review, skipped Skipped by you');
    await click(change());
    expect(box('plan-review').checked).toBe(false);
    expect(box('plan').checked).toBe(true);
  });

  it('on a run, shows where it is and keeps what has started as it is', async () => {
    const { el, change, box, click } = await render((h) => {
      h.pipeline.set(pipeline('implementation', [], { risk: 'medium', done: 3 }));
      h.run.set(run({ state: 'working', plan: { done: 1, total: 3, current: 'Write the job' } }));
    });
    expect(squash(el.querySelector('.gw-card__description')?.textContent)).toBe('Medium risk · 3 of 9 done');
    expect(el.querySelector('ol')?.getAttribute('aria-label')).toBe('Stages of the run on PAY-311');
    const current = el.querySelector('[aria-current="step"]')!;
    expect(current.getAttribute('data-stage')).toBe('test-plan');
    expect(squash(el.querySelector('[data-stage="implementation"]')?.textContent)).toBe(
      'Implementation, in progress Step 2 of 3',
    );
    await click(change());
    expect(box('plan').disabled).toBe(true);
    expect(box('test-plan').disabled).toBe(true);
    expect(box('checks').disabled).toBe(false);
  });

  it('offers no Change on a run that is over, nor when nothing is left to change', async () => {
    const discarded = await render((h) => {
      h.pipeline.set(pipeline('brief'));
      h.run.set(run({ state: 'discarded' }));
    });
    expect(discarded.change()).toBeUndefined();
    document.body.innerHTML = '';

    const closing = await render((h) => {
      h.pipeline.set(pipeline('close'));
      h.run.set(run({ state: 'handed-off' }));
    });
    expect(closing.change()).toBeUndefined();
  });

  it('waits while a change is being saved', async () => {
    const { change, dialog, click } = await render((h) => {
      h.pipeline.set(pipeline('brief'));
      h.run.set(run({ state: 'working' }));
      h.saving.set(true);
    });
    expect(change()?.getAttribute('aria-disabled')).toBe('true');
    expect(change()?.getAttribute('aria-busy')).toBe('true');
    await click(change());
    expect(dialog().open).toBe(false);
  });
});
