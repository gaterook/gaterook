import { Component, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Run, RunPipeline, RunStage } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { GwRunTaskFile, GwStageReport } from './stage-report';
import {
  LEFT_OUT, PLAN_REPORT, TEST_PLAN_REPORT, WORK_REPORT, afterWork, checks, mergedLocally, pipeline, run, waitingApproval,
  withStage,
} from './task.fixtures';

const time: Partial<TimeService> = {
  iso: (t) => t ?? '',
  absolute: (t) => t ?? '',
  clock: (t) => t?.slice(11, 16) ?? '',
  date: (t) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 21'),
};

@Component({
  imports: [GwStageReport],
  template: `<gw-stage-report [stage]="stage()" [risk]="risk()" [planned]="planned()" />`,
})
class ReportHost {
  readonly stage = signal<RunStage>(waitingApproval().stages[0]);
  readonly risk = signal<RunPipeline['risk']>(null);
  readonly planned = signal(true);
}

@Component({
  imports: [GwRunTaskFile],
  template: `<button type="button" id="opener">Brief</button><gw-run-task-file [run]="run()" agent="Claude Code" />`,
})
class FileHost {
  readonly run = signal<Run>(run({ state: 'idle', pipeline: waitingApproval() }));
  readonly file = viewChild.required(GwRunTaskFile);
}

beforeEach(() => {
  TestBed.configureTestingModule({ providers: [provideKitIcons(), { provide: TimeService, useValue: time }] });
});
afterEach(() => (document.body.innerHTML = ''));

const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
const kv = (el: ParentNode) =>
  Object.fromEntries(
    [...el.querySelectorAll('.gw-kv__row')].map((r) => [squash(r.querySelector('dt')?.textContent), squash(r.querySelector('dd')?.textContent)]),
  );

async function report(stage: RunStage, risk: RunPipeline['risk'] = null, planned = true) {
  const fixture = TestBed.createComponent(ReportHost);
  fixture.componentInstance.stage.set(stage);
  fixture.componentInstance.risk.set(risk);
  fixture.componentInstance.planned.set(planned);
  await fixture.whenStable();
  return fixture.nativeElement as HTMLElement;
}

describe('GwStageReport', () => {
  const p = waitingApproval();
  const stage = (id: RunStage['id']) => p.stages.find((s) => s.id === id)!;

  it('shows the brief: the goal, numbered criteria, the scope, the risk class with its reason, the questions', async () => {
    expect(kv(await report(stage('brief')))).toEqual({
      Goal: 'A refund webhook that fails is sent again, so customers learn about their refund.',
      'Acceptance criteria':
        '1. A failed refund webhook is retried with backoff2. After the last try, the failure is logged with the refund id',
      'Out of scope': 'The payment provider’s own retries',
      'Risk class': 'Medium: it changes how refunds reach customers',
      'Questions for you': '1. How many tries before it gives up?',
    });
  });

  it('says when the brief names nothing out of scope and asks nothing', async () => {
    const plain = { ...stage('brief'), report: { ...p.stages[0].report!, outOfScope: [], questions: undefined } } as RunStage;
    const rows = kv(await report(plain));
    expect(rows['Out of scope']).toBe('Nothing named');
    expect(rows['Questions for you']).toBe('None');
  });

  it('shows the plan: its numbered steps, then how it works now, the alternatives, threats and rollback', async () => {
    const el = await report(stage('plan'));
    expect([...el.querySelectorAll('ol li')].map((li) => squash(li.textContent))).toEqual([
      '1. Add a failing test for a retry that succeeds', '2. Retry failed webhooks with backoff', '3. Log the last failure',
    ]);
    expect(Object.keys(kv(el))).toEqual(['How it works now', 'Alternatives', 'Threats', 'Rollback']);
    const none = await report({ ...stage('plan'), report: { ...PLAN_REPORT, alternatives: undefined } });
    expect(Object.keys(kv(none))).toEqual(['How it works now', 'Threats', 'Rollback']);
  });

  it('shows the review’s verdict with a badge, its blockers and its notes', async () => {
    expect(kv(await report(stage('plan-review')))).toEqual({ Verdict: 'No blockers', Notes: 'Cap the total wait.' });
    const blocked = await report({
      ...stage('plan-review'),
      report: { verdict: 'blockers', blockers: ['The retry has no limit', 'Nothing logs the refund id'] },
    });
    expect(blocked.querySelector('.gw-badge--warning')?.textContent?.trim()).toBe('2 blockers');
    expect(kv(blocked)).toEqual({
      Verdict: '2 blockers',
      Blockers: '1. The retry has no limit2. Nothing logs the refund id',
      Notes: 'None',
    });
  });

  it('says after the verdict who let the plan through: the person and when, or nobody for a low risk', async () => {
    const done = { ...stage('plan-review'), state: 'done' } as const;
    const approved = await report({ ...done, approvedAt: '2026-10-22T12:13:00Z' }, 'medium');
    expect(kv(approved)['Verdict']).toBe('No blockers Medium risk, so it waited for you: approved by you at 12:13');
    expect(approved.querySelector('dd time')?.getAttribute('datetime')).toBe('2026-10-22T12:13:00Z');

    const blocked = {
      ...done, rounds: 3, approvedAt: '2026-10-21T09:00:00Z',
      report: { verdict: 'blockers', blockers: ['The retry has no limit'] },
    } as RunStage;
    expect(kv(await report(blocked, 'low'))['Verdict'])
      .toBe('1 blocker After 3 rounds, so it waited for you: approved by you on Oct 21');
    expect(kv(await report(done, 'low'))['Verdict']).toBe('No blockers Low risk, so it was approved without you');
    // With the brief off, the risk is unknown and the plan waited as for a medium one.
    expect(kv(await report({ ...done, approvedAt: '2026-10-22T12:13:00Z' }, null))['Verdict'])
      .toBe('No blockers Unknown risk, so it waited for you: approved by you at 12:13');
    // A plan that still waits for the person says nothing more: the alert asks them.
    expect(kv(await report(stage('plan-review'), 'medium'))['Verdict']).toBe('No blockers');
  });

  it('shows the test plan’s cases: what each checks, against which criteria, where it runs and its kind', async () => {
    const el = await report({ id: 'test-plan', state: 'done', changeable: false, outcome: 'done', report: TEST_PLAN_REPORT });
    const region = el.querySelector('.gw-table-wrap')!;
    expect(region.getAttribute('role')).toBe('region');
    expect(region.getAttribute('aria-label')).toBe('Cases of the test plan');
    expect([...el.querySelectorAll('thead th')].map((th) => squash(th.textContent))).toEqual(['Case', 'Criterion', 'Where', 'Kind']);
    expect([...el.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((c) => squash(c.textContent)))).toEqual([
      ['A webhook that fails once is sent again and succeeds', '1', 'Local', 'Main'],
      ['After the last try the refund id is in the log', '2', 'Local', 'Edge'],
      ['A refund on stage reaches the customer after a failure', '1, 2', 'Test environment', 'Main'],
    ]);
    expect(el.querySelector('tbody th')?.getAttribute('scope')).toBe('row');
  });

  const cells = (el: HTMLElement) => [...el.querySelectorAll('tbody tr')].map((tr) =>
    [...tr.children].map((c) => squash([...c.childNodes].filter((n) => n.nodeType !== Node.COMMENT_NODE).map((n) => n.textContent).join(' '))));

  it('shows the work as the agent reported it: its summary, its own checks, deviations from the plan, what is open', async () => {
    const work = afterWork('checks').stages.find((x) => x.id === 'implementation')!;
    const el = await report(work);
    expect(squash(el.querySelector('p.gw-text-body')?.textContent)).toBe(WORK_REPORT.summary);
    expect(kv(el)).toEqual({
      'Its own checks': 'npm test -- refunds passed, 14 passed',
      Deviations: 'None',
      Rollback: 'Revert the commit.',
      Documents: 'docs/refunds.md',
      'Still open': 'The backoff stops at 30 s.',
    });
    // Without a plan there is nothing to deviate from; a report that says little says so.
    const bare = await report({ ...work, parts: [], report: { summary: 'Done.' } }, null, false);
    expect(kv(bare)).toEqual({
      'Its own checks': 'None reported', Rollback: 'Not given', Documents: 'None to update', 'Still open': 'Nothing named',
    });
  });

  it('shows the checks of every round side by side: passed, failed tests, a review’s findings, a limit', async () => {
    const found = { report: { verdict: 'findings', findings: [{ finding: 'Retries never stop', cause: 'implementation' }], evidence: [] } } as const;
    const stage = withStage(afterWork('hand-off', [], { round: 2 }), 'checks', {
      state: 'done',
      parts: [
        ...checks(1, { tests: found, 'code-review': found }),
        ...checks(2, { tests: { startedAt: '2026-10-22T12:40:00Z', endedAt: '2026-10-22T12:44:00Z' } }).map((x) => ({ ...x, startedAt: '2026-10-22T12:40:00Z', endedAt: '2026-10-22T12:44:00Z' })),
      ],
    }).stages.find((x) => x.id === 'checks')!;
    const el = await report(stage);
    expect(el.querySelector('.gw-table-wrap')?.getAttribute('aria-label')).toBe('Checks by round');
    expect([...el.querySelectorAll('thead th')].map((th) => squash(th.textContent))).toEqual([
      'Check', 'Round 1 · 12:30 to 12:34', 'Round 2 · 12:40 to 12:44',
    ]);
    expect(cells(el)).toEqual([
      ['Tests, by the test plan', 'Failed Retries never stop', 'Passed 3 of 3 cases passed'],
      ['Code review', '1 finding Retries never stop', 'Passed Nothing to change'],
      ['Security', 'Passed Nothing to change', 'Passed Nothing to change'],
    ]);
    expect(el.querySelector('tbody tr .gw-badge--danger')?.textContent?.trim()).toBe('Failed');
  });

  it('says a tests check that only read the tests ran none', async () => {
    const read = (verdict: 'passed' | 'findings', more = {}) =>
      ({ report: { verdict, read: true, evidence: ['3 cases have a test that covers them'], ...more } }) as const;
    const stage = withStage(afterWork('hand-off', [], { round: 2, workMode: 'ask' }), 'checks', {
      state: 'done',
      parts: [
        ...checks(1, { tests: read('findings', { findings: [{ finding: 'No test covers a timeout', cause: 'implementation' }] }) }),
        ...checks(2, { tests: read('passed') }),
      ],
    }).stages.find((x) => x.id === 'checks')!;
    expect(cells(await report(stage))[0]).toEqual([
      'Tests, by the test plan', 'Failed Read, not run: No test covers a timeout', 'Passed Read, not run: 3 cases have a test that covers them',
    ]);
  });

  it('shows every round’s findings with who found them, their cause and the stage they went back to', async () => {
    const one = { finding: 'Retries never stop', cause: 'implementation', from: 'tests' } as const;
    const two = { finding: 'The case misses a timeout', cause: 'test-plan', from: 'code-review', evidence: 'case 2' } as const;
    const el = await report({
      id: 'findings', state: 'done', changeable: false, outcome: 'done',
      parts: [
        { round: 1, part: 'main', outcome: 'done', report: { round: 1, findings: [one], back: 'implementation' } },
        { round: 2, part: 'main', outcome: 'done', report: { round: 2, findings: [two], back: 'test-plan' } },
      ],
    });
    expect(el.querySelector('.gw-table-wrap')?.getAttribute('aria-label')).toBe('Findings by round');
    expect([...el.querySelectorAll('thead th')].map((th) => squash(th.textContent))).toEqual([
      'Finding', 'From', 'Cause', 'Round', 'Went back to',
    ]);
    expect(cells(el)).toEqual([
      ['Retries never stop', 'Tests', 'The code', '1', 'Implementation'],
      ['The case misses a timeout case 2', 'Code review', 'The test plan', '2', 'Test plan'],
    ]);
  });
});

describe('GwRunTaskFile', () => {
  async function render(setup: (h: FileHost) => void = () => undefined) {
    const fixture = TestBed.createComponent(FileHost);
    setup(fixture.componentInstance);
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    return { el, host: fixture.componentInstance, fixture, dialog: () => el.querySelector<HTMLDialogElement>('dialog')! };
  }

  it('opens at a finished stage, which takes the keyboard, with what each finished stage left in order', async () => {
    const { el, host, dialog, fixture } = await render();
    const opener = el.querySelector<HTMLButtonElement>('#opener')!;
    opener.focus();
    host.file().open('plan', opener);
    await fixture.whenStable();
    expect(dialog().open).toBe(true);
    expect(squash(dialog().querySelector('.gw-drawer__title')?.textContent)).toBe('Task file · PAY-311');
    // The review the plan waits on is on its stage's card: the file has what is finished.
    expect([...dialog().querySelectorAll('section')].map((s) => s.id)).toEqual(['tk-file-brief', 'tk-file-plan']);
    expect(document.activeElement?.id).toBe('tk-file-plan');
    expect(squash(dialog().querySelector('#tk-file-brief .gw-text-caption')?.textContent))
      .toBe('Written by Claude Code at 12:07, from PAY-311');
    dialog().close();
    await fixture.whenStable();
    expect(document.activeElement).toBe(opener);
  });

  it('labels a skipped review and shows the blockers from a previous round under their own heading', async () => {
    const p = withStage(pipeline('implementation'), 'plan-review', {
      state: 'done', outcome: 'skipped', rounds: 2, report: null,
      parts: [{ round: 1, part: 'main', outcome: 'done', report: { verdict: 'blockers', blockers: ['Add a retry limit'] } }],
    });
    const { el, host, dialog, fixture } = await render((h) => h.run.set(run({ pipeline: p })));
    host.file().open('plan-review', el.querySelector<HTMLButtonElement>('#opener')!);
    await fixture.whenStable();
    const section = dialog().querySelector('#tk-file-plan-review')!;
    expect(squash(section.querySelector('.gw-text-caption')?.textContent)).toBe('Skipped by you');
    expect(squash(section.querySelector('h4')?.textContent)).toBe('Earlier review · Round 1');
    expect(squash(section.querySelector('gw-stage-report')?.textContent)).toContain('Add a retry limit');
  });

  it('says on which day a stage ended on another day, and that a review ended without a verdict', async () => {
    const p = withStage(
      withStage(waitingApproval(), 'brief', { endedAt: '2026-10-21T16:40:00Z' }),
      'plan-review',
      { state: 'done', summary: null, report: null, outcome: 'ended' },
    );
    const { el, host, dialog, fixture } = await render((h) => h.run.set(run({ state: 'working', pipeline: p })));
    host.file().open('plan-review', el.querySelector<HTMLButtonElement>('#opener')!);
    await fixture.whenStable();
    expect(squash(dialog().querySelector('#tk-file-brief .gw-text-caption')?.textContent))
      .toBe('Written by Claude Code on Oct 21, from PAY-311');
    expect(squash(dialog().querySelector('#tk-file-plan-review')?.textContent))
      .toBe('Plan review Ended without a verdict at 12:11 No result: the session ended without one.');

    // The person let it through all the same: the file says so, with the time.
    host.run.set(run({ state: 'working', pipeline: withStage(p, 'plan-review', { approvedAt: '2026-10-22T12:13:00Z' }) }));
    await fixture.whenStable();
    expect(squash(dialog().querySelector('#tk-file-plan-review p.gw-text-small')?.textContent)).toBe(
      'No result: the session ended without one. Medium risk, so it waited for you: approved by you at 12:13.',
    );
  });

  it('says that a separate session wrote the test plan from the acceptance criteria, or ended without one', async () => {
    const p = withStage(pipeline('implementation'), 'test-plan', {
      state: 'done', outcome: 'done', summary: '3 cases · 1 on the test environment', endedAt: '2026-10-22T12:30:00Z',
      report: TEST_PLAN_REPORT,
    });
    const { el, host, dialog, fixture } = await render((h) => h.run.set(run({ state: 'working', pipeline: p })));
    host.file().open('test-plan', el.querySelector<HTMLButtonElement>('#opener')!);
    await fixture.whenStable();
    expect(squash(dialog().querySelector('#tk-file-test-plan .gw-text-caption')?.textContent)).toBe(
      'Written by a separate session of Claude Code at 12:30 from the acceptance criteria, while the code was being written',
    );
    expect(dialog().querySelectorAll('#tk-file-test-plan tbody tr')).toHaveLength(3);

    host.run.set(run({ state: 'working', pipeline: withStage(p, 'test-plan', { report: null, summary: null, outcome: 'ended' }) }));
    await fixture.whenStable();
    expect(squash(dialog().querySelector('#tk-file-test-plan .gw-text-caption')?.textContent)).toBe(
      'Ended without a test plan at 12:30',
    );
  });

  it('says who did the work and checked it, in how many rounds, and when the findings were sorted', async () => {
    let p = withStage(afterWork('hand-off'), 'checks', { parts: checks(1), outcome: 'done', endedAt: '2026-10-22T12:34:00Z' });
    const caption = (id: string) => squash(dialog().querySelector(`#tk-file-${id} .gw-text-caption`)?.textContent);
    const { el, host, dialog, fixture } = await render((h) => h.run.set(run({ state: 'idle', pipeline: p })));
    host.file().open('implementation', el.querySelector<HTMLButtonElement>('#opener')!);
    await fixture.whenStable();
    expect(caption('implementation')).toBe('By Claude Code, 12:12 to 12:29');
    expect(caption('checks')).toBe('By three separate sessions of Claude Code, at the same time. 1 round of 3.');
    // All passed in round 1: Findings had nothing to sort, so it isn't in the file.
    expect(dialog().querySelector('#tk-file-findings')).toBeNull();

    // A second round: the work fixed what round 1 found, and the findings were sorted before it.
    const found = { report: { verdict: 'findings', findings: [{ finding: 'A', cause: 'implementation' }], evidence: [] } } as const;
    p = withStage(afterWork('hand-off', [], { round: 2 }), 'checks', {
      parts: [...checks(1, { tests: found }), ...checks(2).map((x) => ({ ...x, endedAt: '2026-10-22T12:50:00Z' }))],
      outcome: 'done', endedAt: '2026-10-22T12:50:00Z',
    });
    p = withStage(p, 'implementation', {
      parts: [
        { round: 1, part: 'main', outcome: 'done', startedAt: '2026-10-22T12:12:00Z', endedAt: '2026-10-22T12:29:00Z', report: WORK_REPORT },
        { round: 2, part: 'main', outcome: 'done', startedAt: '2026-10-22T12:36:00Z', endedAt: '2026-10-22T12:45:00Z', report: WORK_REPORT },
      ],
    });
    p = withStage(p, 'findings', {
      parts: [{ round: 1, part: 'main', outcome: 'done', startedAt: '2026-10-22T12:35:00Z', endedAt: '2026-10-22T12:35:00Z', report: { round: 1, findings: [{ finding: 'A', cause: 'implementation', from: 'tests' }], back: 'implementation' } }],
    });
    host.run.set(run({ state: 'idle', pipeline: p }));
    await fixture.whenStable();
    expect(caption('implementation')).toBe('By Claude Code in round 2, 12:36 to 12:45');
    expect(caption('checks')).toBe('By three separate sessions of Claude Code, at the same time. 2 rounds of 3.');
    expect(caption('findings')).toBe('Sorted at 12:35 · nothing left at 12:50');

    // With Findings off nothing goes back, so the rounds have no limit to count against.
    host.run.set(run({ state: 'idle', pipeline: withStage(afterWork('hand-off', ['findings']), 'checks', { parts: checks(1) }) }));
    await fixture.whenStable();
    expect(caption('checks')).toBe('By three separate sessions of Claude Code, at the same time. 1 round.');
  });

  it('says who merged the work on this computer at Hand off, and what was merged', async () => {
    const caption = () => squash(dialog().querySelector('#tk-file-hand-off .gw-text-caption')?.textContent);
    const did = () => [...dialog().querySelectorAll('#tk-file-hand-off li')].map((li) => squash(li.textContent));
    const { el, host, dialog, fixture } = await render((h) => h.run.set(run({ state: 'idle', pipeline: mergedLocally('agent') })));
    host.file().open('hand-off', el.querySelector<HTMLButtonElement>('#opener')!);
    await fixture.whenStable();
    expect(caption()).toBe('Merged by Claude Code on this computer at 12:40');
    expect(did()).toEqual(['Merged gaterook/pay-311 into main, done']);

    // The person's merge; after a push that left the pull request out, the push comes first.
    host.run.set(run({ state: 'idle', handoff: LEFT_OUT, pipeline: mergedLocally() }));
    await fixture.whenStable();
    expect(caption()).toBe('Merged by you on this computer at 12:40');
    expect(did()).toEqual(['Pushed gaterook/pay-311, done', 'Merged gaterook/pay-311 into main, done']);
  });

  it('has the earlier rounds of a stage the run is on again: the checks and findings of round 1 in round 2', async () => {
    let p = afterWork('implementation', [], { round: 2 });
    p = withStage(p, 'implementation', { state: 'current' });
    p = withStage(p, 'checks', { state: 'pending', parts: checks(1) });
    p = withStage(p, 'findings', {
      state: 'pending', parts: [{ round: 1, part: 'main', outcome: 'done', endedAt: '2026-10-22T12:35:00Z', report: { round: 1, findings: [], back: 'implementation' } }],
    });
    const { dialog } = await render((h) => h.run.set(run({ state: 'working', pipeline: p })));
    expect([...dialog().querySelectorAll('section')].map((x) => x.id)).toEqual([
      'tk-file-brief', 'tk-file-plan', 'tk-file-plan-review', 'tk-file-test-plan', 'tk-file-implementation', 'tk-file-checks',
      'tk-file-findings',
    ]);
  });
});
