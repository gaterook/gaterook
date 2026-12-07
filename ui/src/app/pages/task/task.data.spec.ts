import {
  ChangedFile,
  DevelopmentAgent,
  HandOffDone,
  Run,
  RunDiff,
  RunItem,
} from '../../core/api/development.api';
import {
  byUrgency,
  checkKindOf,
  choiceOf,
  conversation,
  decisionLabel,
  diffLines,
  effortLabel,
  filesOf,
  folded,
  handOffText,
  handedOffLine,
  isStep,
  latestOf,
  modelLine,
  movedStatus,
  needsYou,
  othersStay,
  ownChecksOf,
  permissionTitle,
  phaseOf,
  planning,
  planOf,
  pullNumber,
  pullRequests,
  stageWait,
  taskClosed,
  usageLimit,
  questionMeta,
  runOfIssue,
  runPosition,
  runStatus,
  runsOfIssue,
  scopeOf,
  spent,
  startChoices,
  stepsOf,
  subagentsOf,
  took,
  withResults,
  workingOf,
} from './task.data';
import {
  HANDED_OFF, MERGED, TEST_PLAN_REPORT, afterWork, checks, closing, limitedReview, pipeline, waitingApproval, withStage,
} from './task.fixtures';

const run = (more: Partial<Run> = {}): Run =>
  ({
    id: 'run_1',
    connectionId: 'tc_1',
    key: 'PAY-311',
    state: 'working',
    waiting: null,
    baseBranch: 'main',
    createdAt: '2026-10-22T12:05:00Z',
    updatedAt: '2026-10-22T12:23:00Z',
    endedAt: null,
    ...more,
  }) as Run;

const item = (seq: number, kind: string, payload: Record<string, unknown>): RunItem => ({
  itemId: `it_${seq}`,
  seq,
  position: seq,
  kind,
  payload,
  done: true,
  at: `2026-10-22T12:${String(seq).padStart(2, '0')}:00Z`,
});

describe('a run’s status', () => {
  it('uses explicit, unexpired limit reports since the last message or switch, ordered by update sequence', () => {
    const now = 2000;
    const exhausted = item(5, 'usage', { limitReached: true, limitScope: 'account', limitResetsAt: 3 });
    expect(usageLimit([exhausted], now)).toBe('account');
    expect(usageLimit([exhausted], 3000)).toBeNull();
    expect(usageLimit([exhausted, item(6, 'notice', { text: 'quota exceeded' })], now)).toBe('account');
    expect(usageLimit([item(7, 'usage', { limit: '100%', inputTokens: 999999 })], now)).toBeNull();
    expect(usageLimit([item(8, 'usage', { limitReached: true, limitScope: 'turn' })], now)).toBe('turn');
    for (const kind of ['user', 'agent-switch']) {
      expect(usageLimit([exhausted, item(6, kind, {})], now)).toBeNull();
    }
    expect(usageLimit([item(6, 'usage', { limitReached: false }), exhausted], now)).toBeNull();
  });
  it('puts what waits for you first: a request, a question, a finished turn, then the rest', () => {
    const working = run({ id: 'w', createdAt: '2026-10-22T12:20:00Z' });
    const asked = run({ id: 'q', waiting: 'question' });
    const request = run({ id: 'p', waiting: 'permission' });
    const review = run({ id: 'i', state: 'idle' });
    expect([working, review, asked, request].sort(byUrgency).map((r) => r.id)).toEqual([
      'p',
      'q',
      'i',
      'w',
    ]);
    expect(runStatus(request)).toMatchObject({
      label: 'Waiting for approval',
      fragment: 'tk-waiting',
    });
    expect(runStatus(asked)).toMatchObject({ label: 'Asked a question', fragment: 'tk-reply' });
    expect(runStatus(review)).toMatchObject({ label: 'Ready for review', fragment: 'tk-review' });
    expect(runStatus(working)).toMatchObject({ label: 'Working', badge: false, fragment: null });
    expect([working, asked, review].map(needsYou)).toEqual([false, true, true]);
    // An ended run waits for nothing, whatever its last request was.
    expect(needsYou(run({ state: 'stopped', waiting: 'question' }))).toBe(false);
  });

  it('opens an issue on the run that waits for you, else one that works, else the newest; tabs go oldest first', () => {
    const stopped = run({ id: 'stopped', state: 'stopped', createdAt: '2026-10-22T13:00:00Z' });
    const working = run({ id: 'working', createdAt: '2026-10-22T12:30:00Z' });
    const review = run({ id: 'review', state: 'ready', createdAt: '2026-10-22T11:00:00Z' });
    const asked = run({ id: 'asked', waiting: 'question', createdAt: '2026-10-22T10:00:00Z' });
    const all = [stopped, working, review, asked, run({ id: 'other', key: 'PAY-312' })];
    expect(runsOfIssue(all, 'tc_1', 'PAY-311').map((r) => r.id)).toEqual(['asked', 'review', 'working', 'stopped']);
    // The most urgent of those that wait for you, older or not.
    expect(runOfIssue(all, 'tc_1', 'PAY-311')?.id).toBe('asked');
    expect(runOfIssue([stopped, working, review], 'tc_1', 'PAY-311')?.id).toBe('review');
    expect(runOfIssue([stopped, working], 'tc_1', 'PAY-311')?.id).toBe('working');
    // Of the runs that ended, failed or not, the newest.
    const failed = run({ id: 'failed', state: 'failed', createdAt: '2026-10-22T14:00:00Z' });
    const handedOff = run({ id: 'handed-off', state: 'handed-off', createdAt: '2026-10-22T09:00:00Z' });
    expect(runOfIssue([stopped, failed], 'tc_1', 'PAY-311')?.id).toBe('failed');
    expect(runOfIssue([handedOff, stopped], 'tc_1', 'PAY-311')?.id).toBe('stopped');
    expect(runOfIssue([stopped], 'tc_2', 'PAY-311')).toBeNull();
    expect(runOfIssue(null, 'tc_1', 'PAY-311')).toBeNull();
  });

  it('adds what the stages left from the run’s own read to the stages the list has', () => {
    const reviewed = waitingApproval();
    // The list's stages: where they are, nothing they left; and one stage moved on since the read.
    const listed = { ...pipeline('implementation', [], { risk: 'medium', done: 3 }) };
    const merged = withResults(run({ pipeline: listed }), run({ pipeline: reviewed }));
    const stage = (id: string) => merged.pipeline!.stages.find((s) => s.id === id)!;
    expect(stage('plan-review')).toMatchObject({ state: 'done', summary: 'No blockers, 1 note', rounds: 1, outcome: 'done' });
    expect(stage('brief').report).toBe(reviewed.stages[0].report);
    // Where the stages are stays the list's; the project's rules for agents come from the read, as only it has them.
    expect(merged.pipeline!.stage).toBe('implementation');
    expect(withResults(run({ pipeline: listed }), run({ pipeline: reviewed, projectRules: { count: 2, max: 30, has: false } }))
      .projectRules).toEqual({ count: 2, max: 30, has: false });
    expect(stage('implementation').state).toBe('current');
    // A read of another run, or none, adds nothing.
    const alone = run({ pipeline: listed });
    expect(withResults(alone, run({ id: 'run_2', pipeline: reviewed }))).toBe(alone);
    expect(withResults(alone, null)).toBe(alone);
    expect(withResults(run(), run({ pipeline: reviewed })).pipeline).toBeUndefined();
  });

  it('adds the parts of the stages from the run’s own read: the work and each check of each round', () => {
    // The list has no parts: only the run's own read says how far each check is.
    const listed = pipeline('checks', [], { risk: 'medium', done: 5 });
    const read = withStage(afterWork('checks'), 'checks', {
      summary: '2 of 3 in', parts: checks(1, { tests: { outcome: 'working', summary: null, endedAt: null, report: null } }),
    });
    const merged = withResults(run({ pipeline: listed }), run({ pipeline: read })).pipeline!;
    const parts = (id: string) => merged.stages.find((s) => s.id === id)!.parts!;
    expect(parts('checks').map((x) => `${x.part} ${x.outcome}`)).toEqual(['tests working', 'code-review done', 'security done']);
    expect(parts('implementation')).toHaveLength(1);
    expect(merged.stages.find((s) => s.id === 'checks')!.summary).toBe('2 of 3 in');
  });

  it('counts the test plan done once the run’s own read has it written, while the work goes on', () => {
    const listed = pipeline('implementation', [], { done: 3 });
    const read = withStage(listed, 'test-plan', {
      state: 'done', outcome: 'done', summary: '3 cases · 1 on the test environment', report: TEST_PLAN_REPORT,
    });
    const merged = withResults(run({ pipeline: listed }), run({ pipeline: read })).pipeline!;
    expect(merged.stages.find((s) => s.id === 'test-plan')).toMatchObject({ state: 'done', report: TEST_PLAN_REPORT });
    expect(merged.done).toBe(4);
    // One still written, or stopped, stays where the list has it.
    const stopped = withStage(listed, 'test-plan', { outcome: 'limited' });
    const still = withResults(run({ pipeline: listed }), run({ pipeline: stopped })).pipeline!;
    expect(still.stages.find((s) => s.id === 'test-plan')).toMatchObject({ state: 'current', outcome: 'limited' });
    expect(still.done).toBe(3);
  });

  it('keeps an unfinished test plan visible at hand-off after skipping checks in the same round', () => {
    const listed = pipeline('hand-off', [], { round: 2 });
    const read = withStage(listed, 'test-plan', { state: 'current', outcome: 'working' });
    const merged = withResults(run({ pipeline: listed }), run({ pipeline: read })).pipeline!;
    expect(merged.stages.find(s => s.id === 'test-plan')?.state).toBe('current');
    expect(merged.done).toBe(listed.done - 1);
    for (const stale of [{ ...read, round: 1 }, { ...read, stage: 'checks' as const }]) {
      const current = withResults(run({ pipeline: listed }), run({ pipeline: stale })).pipeline!;
      expect(current.stages.find(s => s.id === 'test-plan')?.state).toBe('done');
      expect(current.done).toBe(listed.done);
    }
  });

  it('counts Close done once the run’s own read has the task closed', () => {
    const listed = closing([]);
    const read = closing([MERGED], {}, { state: 'done', outcome: 'done', summary: 'Closed' });
    const merged = withResults(run({ pipeline: listed }), run({ pipeline: read })).pipeline!;
    expect(merged.stages.find((s) => s.id === 'close')).toMatchObject({ state: 'done', summary: 'Closed' });
    expect(merged.done).toBe(listed.done + 1);
  });

  it('on Close, waits for the person’s decisions after the hand-off too, and for nothing while it follows the merge', () => {
    const onClose = (p: Run['pipeline'], state: Run['state'] = 'handed-off') => run({ state, handoff: HANDED_OFF, pipeline: p });
    const decisions = (['failed', 'merge', 'environment', 'rule', 'retro'] as const).map((waiting) => {
      const r = onClose(closing([], { waiting }));
      const s = runStatus(r);
      return [stageWait(r), s.label, s.tone, s.icon, s.badge, s.fragment, needsYou(r)];
    });
    expect(decisions).toEqual([
      ['failed', 'Close failed', 'warning', 'triangle-alert', true, 'tk-asked', true],
      ['merge', 'Mark the merge', 'info', 'git-merge', true, 'tk-asked', true],
      ['environment', 'Merged · test environment next', 'info', 'flask-conical', true, 'tk-asked', true],
      ['rule', '1 rule suggested', 'brand', 'lightbulb', true, 'tk-asked', true],
      ['retro', 'Retrospective didn’t finish', 'warning', 'triangle-alert', true, 'tk-asked', true],
    ]);
    // A merge to mark can wait for the person's merge: it ranks after the decisions that close the task.
    expect(runStatus(onClose(closing([], { waiting: 'merge' }))).rank).toBe(2);
    expect(runStatus(onClose(closing([], { waiting: 'rule' }))).rank).toBe(1);
    // GateRook resumes the run for the agent's turns on Close: between them the wait is the person's all the same.
    expect(stageWait(onClose(closing([MERGED], { waiting: 'environment' }), 'idle'))).toBe('environment');
    // Following the merge, or while the agent checks the test environment, nothing is the person's.
    const following = onClose(closing([]));
    expect([stageWait(following), needsYou(following), runStatus(following).badge]).toEqual([null, false, false]);
    expect(needsYou(onClose(closing([MERGED]), 'idle'))).toBe(false);

    // Closed: its run takes nothing more, and the list says so.
    const closed = onClose(closing([MERGED], {}, { state: 'done', outcome: 'done' }));
    expect(taskClosed(closed)).toBe(true);
    expect(runStatus(closed)).toMatchObject({ label: 'Closed', tone: 'success', badge: false, rank: 5 });
    expect(taskClosed(following)).toBe(false);
    expect(taskClosed(null)).toBe(false);
  });

  it('counts an issue’s runs and names the others a dialog leaves as they are', () => {
    const first = run({ id: 'a', createdAt: '2026-10-22T10:00:00Z' });
    const second = run({ id: 'b', state: 'stopped', createdAt: '2026-10-22T11:00:00Z' });
    const gone = run({ id: 'c', state: 'discarded', createdAt: '2026-10-22T12:00:00Z' });
    const elsewhere = run({ id: 'd', key: 'PAY-312' });
    expect(runPosition([second, first, gone, elsewhere], first)).toBe('1 of 2 runs');
    expect(runPosition([second, first, gone, elsewhere], second)).toBe('2 of 2 runs');
    expect(runPosition([first, gone, elsewhere], first)).toBeNull();
    expect(runPosition(null, first)).toBeNull();
    expect(othersStay('ORD-482', ['Codex'])).toBe("Codex's run on ORD-482 stays as it is.");
    expect(othersStay('ORD-482', ['Codex', 'Cursor'])).toBe('The other 2 runs on ORD-482 stay as they are.');
    expect(othersStay('ORD-482', [])).toBe('');
  });

  it('waits for the person on a run’s stages between turns: the plan to approve, a brief or plan not reported', () => {
    const approval = run({ state: 'idle', pipeline: waitingApproval() });
    expect(stageWait(approval)).toBe('approval');
    expect(runStatus(approval)).toMatchObject({
      label: 'Plan waits for your approval',
      icon: 'user-check',
      badge: true,
      fragment: 'tk-asked',
    });
    const brief = run({ state: 'idle', pipeline: pipeline('brief', [], { waiting: 'brief' }) });
    expect(runStatus(brief)).toMatchObject({ label: 'Brief not reported', icon: 'triangle-alert', fragment: 'tk-asked' });
    const plan = run({ state: 'ready', pipeline: pipeline('plan', [], { waiting: 'plan' }) });
    expect(runStatus(plan)).toMatchObject({ label: 'Plan not reported', fragment: 'tk-asked' });
    const limited = run({ state: 'idle', pipeline: limitedReview() });
    expect(stageWait(limited)).toBe('limit');
    expect(runStatus(limited)).toMatchObject({
      label: 'Plan review at the usage limit', tone: 'warning', icon: 'gauge', badge: true, fragment: 'tk-asked',
    });
    const work = run({ state: 'idle', pipeline: pipeline('implementation', [], { waiting: 'work' }) });
    expect(runStatus(work)).toMatchObject({ label: 'Work not reported', icon: 'triangle-alert', fragment: 'tk-asked' });
    expect([approval, brief, plan, limited, work].map(needsYou)).toEqual([true, true, true, true, true]);
    // An idle run on its stages never lands on the review of the old flow: its alert is above the conversation.
    expect([approval, brief, plan, limited, work].map((r) => runStatus(r).fragment)).toEqual(Array(5).fill('tk-asked'));
    // While the agent works, and once the run ended, the stages wait for nothing.
    for (const state of ['working', 'stopped'] as const) {
      expect(stageWait(run({ state, pipeline: waitingApproval() }))).toBeNull();
    }
    // Nor while the agent's turn the person asked to open the pull request is on its way, or once GateRook looks for it.
    const publish = run({ state: 'idle', pipeline: afterWork('hand-off', [], { waiting: 'publish' }) });
    expect(stageWait(publish)).toBeNull();
    expect(needsYou(publish)).toBe(false);
    expect(runStatus(publish)).toMatchObject({ label: 'Waits for the pull request', tone: 'neutral', badge: false, fragment: null });
    expect(needsYou(run({ state: 'stopped', pipeline: waitingApproval() }))).toBe(false);
  });

  it('waits for the person after the work: what stopped the checks, the findings after the last round', () => {
    // The usage limit stopped the test plan the checks wait for, or the checks themselves.
    const testPlan = run({
      state: 'idle',
      pipeline: withStage(afterWork('checks', [], { waiting: 'limit' }), 'test-plan', { state: 'current', outcome: 'limited' }),
    });
    expect(runStatus(testPlan)).toMatchObject({ label: 'Test plan at the usage limit', icon: 'gauge', fragment: 'tk-asked' });
    const limited = { outcome: 'limited', report: null } as const;
    const stopped = run({
      state: 'idle',
      pipeline: withStage(afterWork('checks', [], { waiting: 'limit' }), 'checks', { parts: checks(1, { security: limited }) }),
    });
    expect(runStatus(stopped)).toMatchObject({ label: 'Checks at the usage limit', icon: 'gauge', fragment: 'tk-asked' });
    const check = run({ state: 'idle', pipeline: afterWork('checks', [], { waiting: 'check' }) });
    expect(stageWait(check)).toBe('check');
    expect(runStatus(check)).toMatchObject({
      label: 'A check ended without a verdict', tone: 'warning', icon: 'triangle-alert', badge: true, fragment: 'tk-asked',
    });
    const rounds = run({ state: 'idle', pipeline: afterWork('findings', [], { waiting: 'rounds', round: 3 }) });
    expect(runStatus(rounds)).toMatchObject({ label: 'Stopped after 3 rounds', tone: 'warning', fragment: 'tk-asked' });
    expect([testPlan, stopped, check, rounds].map(needsYou)).toEqual([true, true, true, true]);
    expect([testPlan, stopped, check, rounds].map(phaseOf)).toEqual(['work', 'work', 'work', 'work']);

    // The checks run on sessions of their own between the agent's turns: the run is at work, not waiting.
    const checking = run({ state: 'idle', pipeline: withStage(afterWork('checks'), 'checks', { parts: checks(1) }) });
    expect(runStatus(checking)).toMatchObject({ label: 'Working', badge: false, fragment: null });
    expect(needsYou(checking)).toBe(false);

    // At the hand-off the work is ready for the person's review, from the alert of the task page.
    const ready = run({ state: 'idle', pipeline: afterWork('hand-off') });
    expect(runStatus(ready)).toMatchObject({
      label: 'Ready for review', tone: 'success', icon: 'circle-check', badge: true, fragment: 'tk-asked',
    });
    expect(needsYou(ready)).toBe(true);
    expect(phaseOf(ready)).toBe('review');
    // Handed off, what is left waits for the merge.
    expect(phaseOf(run({ state: 'idle', pipeline: afterWork('close') }))).toBe('review');
  });

  it('before the hand-off, a turn that ended waits for a message, and a plan under review is still work', () => {
    const reviewing = run({ state: 'idle', pipeline: pipeline('plan-review') });
    expect(runStatus(reviewing)).toMatchObject({ label: 'Working', badge: false, fragment: null });
    expect(needsYou(reviewing)).toBe(false);
    // An interrupted brief or plan waits for the person's message: there is no result to review yet.
    const interrupted = run({ state: 'idle', pipeline: pipeline('plan') });
    expect(runStatus(interrupted)).toMatchObject({ label: 'Ready for your message', fragment: 'tk-reply' });
    expect(needsYou(interrupted)).toBe(true);
    expect([reviewing, interrupted].map(phaseOf)).toEqual(['work', 'work']);
    // The work is reviewed at the hand-off, after its checks: a turn that ended on Implementation another way (the
    // person interrupted it) waits for a message.
    const implementing = run({ state: 'idle', pipeline: pipeline('implementation') });
    expect(phaseOf(implementing)).toBe('work');
    expect(runStatus(implementing)).toMatchObject({ label: 'Ready for your message', fragment: 'tk-reply' });
    // A run started before stages is reviewed when its turn ends.
    expect(phaseOf(run({ state: 'idle' }))).toBe('review');
    expect(runStatus(run({ state: 'idle' }))).toMatchObject({ label: 'Ready for review', fragment: 'tk-review' });
    expect((['brief', 'plan', 'plan-review', 'test-plan', 'implementation'] as const).map(planning)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('counts calls that wait in Approvals, names a handed-off or discarded run, and lets a discarded one go', () => {
    const calling = run({ approvals: 1 });
    expect(runStatus(calling)).toMatchObject({
      label: 'Waiting for approval',
      fragment: 'tk-waiting',
    });
    expect(needsYou(calling)).toBe(true);
    expect(runStatus(run({ state: 'handed-off' }))).toMatchObject({
      label: 'Handed off',
      tone: 'success',
    });
    expect(runStatus(run({ state: 'discarded' }))).toMatchObject({ label: 'Discarded' });
    // Discarded, the run is gone: the issue starts again.
    expect(runOfIssue([run({ state: 'discarded' })], 'tc_1', 'PAY-311')).toBeNull();
  });
});

describe('startChoices', () => {
  const agents = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      state: 'ready',
      accounts: [
        { id: 'a1', name: 'Work', verified: true, signIn: 'signedIn', limitedUntil: null },
        {
          id: 'a2',
          name: 'Personal',
          verified: true,
          signIn: 'unknown',
          limitedUntil: '2026-10-22T14:00:00Z',
        },
        { id: 'a3', name: 'Old', verified: false, signIn: 'signedIn', limitedUntil: null },
        { id: 'a4', name: 'Home', verified: true, signIn: 'notSignedIn', limitedUntil: null },
      ],
    },
    {
      id: 'codex',
      name: 'Codex',
      state: 'missing',
      accounts: [{ id: 'c1', name: 'Work', verified: true }],
    },
  ] as unknown as DevelopmentAgent[];

  it('offers the verified accounts of ready agents, and says which are busy, limited or signed out', () => {
    const choices = startChoices(
      agents,
      [
        run({ accountId: 'a1', key: 'ORD-482' }),
        run({ accountId: 'a1', key: 'ORD-1', state: 'failed' }),
      ],
      () => '16:00',
      Date.parse('2026-10-22T12:30:00Z'),
    );
    expect(choices.map((c) => [c.accountName, c.unavailable, c.back, c.note])).toEqual([
      ['Work', false, null, '1 run now, on ORD-482'],
      ['Personal', true, '16:00', 'Usage limit reached, back at 16:00'],
      ['Home', true, null, 'Sign-in needed'],
    ]);
    expect(choices[0]).toMatchObject({
      agent: 'claude-code',
      agentName: 'Claude Code',
      accountId: 'a1',
    });
  });

  it('frees an account once its usage limit has passed', () => {
    const later = startChoices(agents, [], () => '16:00', Date.parse('2026-10-22T14:00:01Z'));
    expect(later.find((c) => c.accountId === 'a2')).toMatchObject({
      unavailable: false,
      note: 'Free now',
    });
  });
});

describe('the stepper', () => {
  const states = (...args: Parameters<typeof stepsOf>) => stepsOf(...args).map((s) => s.state);

  it('follows a run from Prepare to Review', () => {
    expect(stepsOf(null).map((s) => [s.label, s.state])).toEqual([
      ['Prepare', 'current'],
      ['Work', 'upcoming'],
      ['Review', 'upcoming'],
      ['Hand off', 'upcoming'],
    ]);
    expect(states(run({ waiting: 'permission' }))).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(states(run({ state: 'idle' }))).toEqual(['complete', 'complete', 'current', 'upcoming']);
    // A run that waits for a message, such as another agent's first one, is back on Work.
    expect(states(run({ state: 'idle' }), true)).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(phaseOf(run({ state: 'idle' }))).toBe('review');
  });

  it('marks a failed or changed run as an error, and a stopped one as where it stays', () => {
    expect(states(run({ state: 'failed' }))).toEqual(['complete', 'error', 'upcoming', 'upcoming']);
    expect(states(run({ state: 'changed' }))).toEqual(['complete', 'error', 'upcoming', 'upcoming']);
    expect(states(run({ state: 'stopped' }))).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(states(run({ state: 'interrupted' }))).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(phaseOf(run({ state: 'interrupted' }))).toBe('ended');
  });

  it('completes every step of a handed-off run', () => {
    const done = run({
      state: 'handed-off',
      endedAt: '2026-10-22T12:40:00Z',
      handoff: { at: '2026-10-22T12:41:00Z' } as HandOffDone,
    });
    expect(states(done)).toEqual(['complete', 'complete', 'complete', 'complete']);
    expect(phaseOf(done)).toBe('ended');
  });
});

describe('the conversation', () => {
  it('keeps a follow-up between the same tool calls before and after delivery', () => {
    const history = [
      item(1, 'user', { text: 'Review the changes' }),
      item(2, 'tool', { kind: 'read', paths: ['first.txt'] }),
      item(4, 'tool', { kind: 'read', paths: ['second.txt'] }),
    ];
    const message = { id: 'user-3', afterSeq: 2, at: item(3, 'user', {}).at, text: 'Check the tests too', attachments: [] };
    const delivered = { ...item(5, 'user', { text: message.text, afterSeq: message.afterSeq, submittedAt: message.at }), itemId: message.id };
    const before = conversation(history, 'edit', null, [], [message]);
    const streamed = history.map(row => row.position === 2 ? { ...row, seq: 6, at: delivered.at } : row);
    const after = conversation([...streamed, delivered], 'edit', null, [], [message]);
    expect(before.map(e => e.kind)).toEqual(['start', 'read', 'you', 'read']);
    expect(after.map(e => e.id)).toEqual(before.map(e => e.id));
    expect(after[2].at).toBe(message.at);
    expect(after[2]).toMatchObject({ kind: 'you', text: message.text, delivery: undefined });
  });

  it('starts with the first message, groups reads and changes, and leaves the plan out', () => {
    const items = [
      item(1, 'user', { text: 'Work on PAY-311' }),
      item(2, 'tool', { kind: 'read', paths: ['src/refunds/webhook.ts'] }),
      item(3, 'tool', { kind: 'read', paths: ['src/refunds/retry.ts', 'src/refunds/webhook.ts'] }),
      item(4, 'plan', { steps: [{ text: 'Read', status: 'completed' }] }),
      item(5, 'tool', { kind: 'edit', paths: ['C:\\code\\api\\retry.ts'] }),
      item(6, 'tool', { kind: 'execute', command: 'npm test', status: 'completed' }),
      item(7, 'tool', { kind: 'other', title: '' }),
      item(8, 'text', { text: 'Done.' }),
      item(9, 'user', { text: 'Thanks' }),
      item(10, 'notice', { level: 'warning', text: 'Low on usage' }),
    ];
    const entries = conversation(items, 'edit', '2026-10-22T12:30:00Z');
    expect(entries.map((e) => e.kind)).toEqual([
      'start',
      'read',
      'changed',
      'command',
      'tool',
      'agent',
      'you',
      'notice',
      'finished',
    ]);
    expect(entries[1]).toMatchObject({
      files: ['webhook.ts', 'retry.ts'],
      at: '2026-10-22T12:03:00Z',
    });
    expect(entries[2]).toMatchObject({ files: ['retry.ts'] });
    expect(entries[3]).toMatchObject({ command: 'npm test', status: 'completed' });
    expect(entries[4]).toMatchObject({ title: 'A tool call' });
    expect(entries[5]).toMatchObject({ kind: 'agent', text: 'Done.' });
  });

  it('has each stage’s event, and GateRook’s messages to the agent as steps, never as the person’s', () => {
    const queued = {
      id: 'user-6',
      afterSeq: 5,
      at: '2026-10-22T12:06:00Z',
      text: 'Start the work.',
      attachments: [],
      gateRook: true,
      later: true,
    };
    const entries = conversation(
      [
        item(1, 'user', { text: 'GateRook: write the brief first', by: 'gaterook' }),
        item(2, 'user', { text: 'Work on PAY-311' }),
        item(3, 'stage', { stage: 'brief', text: 'Brief written', summary: '2 criteria · medium risk', tone: 'success' }),
        item(4, 'stage', { stage: 'plan-review', text: 'Plan reviewed', summary: '1 blocker', tone: 'warning' }),
        item(5, 'stage', { stage: 'plan', text: 'Back to Plan with your message', tone: 'other' }),
      ],
      'plan',
      null,
      [],
      [queued, { ...queued, id: 'user-7', later: false, sending: true }],
    );
    expect(entries.map((e) => e.kind)).toEqual(['gaterook', 'start', 'stage', 'stage', 'stage', 'gaterook', 'gaterook']);
    expect(entries[0]).toMatchObject({ text: 'GateRook: write the brief first', delivery: undefined });
    expect(entries[2]).toMatchObject({ text: 'Brief written', summary: '2 criteria · medium risk', tone: 'success' });
    expect(entries[3]).toMatchObject({ tone: 'warning' });
    // A tone GateRook doesn't know reads as done.
    expect(entries[4]).toMatchObject({ summary: '', tone: 'success' });
    expect(entries.slice(5).map((e) => (e.kind === 'gaterook' ? e.delivery : null))).toEqual(['later', 'sending']);
    // Messages only leaves GateRook's word to the agent out: the stage's own entry says what happened.
    expect(entries.map(isStep)).toEqual([true, false, false, false, false, true, true]);
  });

  it('folds tool calls in a row into one row that says what they were', () => {
    const rows = folded(
      conversation(
        [
          item(1, 'user', { text: 'Work on PAY-311' }),
          item(2, 'tool', { kind: 'other', title: 'ToolSearch' }),
          item(3, 'tool', { kind: 'read', paths: ['a.ts', 'b.ts'] }),
          item(4, 'tool', { kind: 'execute', command: 'npm test', status: 'failed' }),
          item(5, 'tool', { kind: 'read', paths: ['b.ts', 'c.ts'] }),
          item(6, 'tool', { kind: 'other', title: 'WebFetch', status: 'failed' }),
          item(7, 'text', { text: 'Found it.' }),
          item(8, 'tool', { kind: 'edit', paths: ['a.ts'] }),
          item(9, 'permission', { kind: 'execute', state: 'denied', by: 'mode' }),
          item(10, 'tool', { kind: 'execute', command: 'npm test', status: 'completed' }),
        ],
        'edit',
        null,
      ),
    );
    expect(rows.map((r) => r.kind)).toEqual(['start', 'tools', 'agent', 'tools', 'permission', 'tools']);
    expect(rows[1]).toMatchObject({
      id: 'tools-it_2',
      at: '2026-10-22T12:06:00Z',
      title: 'Read 3 files, ran a command and used 2 tools',
      failed: 2,
    });
    expect(rows[1].kind === 'tools' && rows[1].steps.map((s) => s.kind)).toEqual(['tool', 'read', 'command', 'read', 'tool']);
    expect(rows[3]).toMatchObject({ id: 'tools-it_8', title: 'Changed a file', failed: 0 });
    expect(rows[5]).toMatchObject({ title: 'Ran a command' });
    expect(folded([])).toEqual([]);
  });

  it('counts a change that failed, as one a hook refused, as a call that failed rather than a changed file', () => {
    const rows = folded(
      conversation(
        [
          item(1, 'user', { text: 'Work on PAY-322' }),
          item(2, 'tool', { kind: 'edit', title: 'Write plan.md', paths: ['/home/a/.claude/plans/plan.md'], status: 'failed' }),
          item(3, 'tool', { kind: 'edit', title: 'Edit amount.js', paths: ['src/amount.js'], status: 'completed' }),
        ],
        'edit',
        null,
      ),
    );
    expect(rows[1]).toMatchObject({ title: 'Changed a file and used a tool', failed: 1 });
    expect(rows[1].kind === 'tools' && rows[1].steps.map((s) => s.kind)).toEqual(['tool', 'changed']);
    expect(latestOf(conversation([item(1, 'tool', { kind: 'edit', paths: ['a.md'], status: 'failed' })], 'edit', null), 'Claude Code', null))
      .toMatchObject({ text: 'used a tool' });
  });

  it('shows the answer an agent recommends with a mark, and other answers as they are', () => {
    expect(choiceOf('A to D (Recommended)')).toEqual({ label: 'A to D', recommended: true });
    expect(choiceOf('Use it (recommended) ')).toEqual({ label: 'Use it', recommended: true });
    expect(choiceOf('Not (Recommended) here')).toEqual({ label: 'Not (Recommended) here', recommended: false });
    expect(choiceOf('(Recommended)')).toEqual({ label: '(Recommended)', recommended: false });
  });

  it('shows a subagent as one step that counts its own, and leaves it out of Messages only', () => {
    const entries = conversation(
      [
        item(1, 'user', { text: 'Work on PAY-311' }),
        item(2, 'tool', { kind: 'agent', title: 'Find the tests', status: 'completed' }),
        item(3, 'tool', { kind: 'read', paths: ['src/refunds/retry.test.ts'], parent: 'it_2', status: 'completed' }),
        item(4, 'tool', { kind: 'execute', command: 'npm test', parent: 'it_2', status: 'failed' }),
        item(5, 'tool', { kind: 'read', paths: ['README.md'], parent: 'it_unknown' }),
        item(6, 'text', { text: 'The tests are in retry.test.ts.' }),
      ],
      'edit',
      null,
    );
    expect(entries.map((e) => e.kind)).toEqual(['start', 'subagent', 'read', 'agent']);
    expect(entries[1]).toMatchObject({
      title: 'Find the tests',
      status: 'completed',
      steps: 2,
      last: { text: 'Ran', code: 'npm test', isCommand: true },
    });
    expect(isStep(entries[1])).toBe(true);
    // A step whose subagent the run doesn't know is the agent's own.
    expect(entries[2]).toMatchObject({ files: ['README.md'] });
  });

  it('says what a working agent does now: its latest step, or that it thinks or writes', () => {
    const turn = [item(1, 'user', { text: 'Work on PAY-311' }), item(2, 'tool', { kind: 'execute', command: 'ls', status: 'completed' }), item(3, 'user', { text: 'Go on' })];
    expect(workingOf(turn)).toEqual({ now: null, agents: [] });
    const now = (kind: string, payload: Record<string, unknown>, done = true) =>
      workingOf([...turn, { ...item(4, kind, payload), done }]).now;

    expect(now('tool', { kind: 'execute', command: 'npm test', status: 'in_progress' })).toEqual({ text: 'Running', code: 'npm test', isCommand: true });
    expect(now('tool', { kind: 'execute', command: 'npm test', status: 'failed' })).toEqual({ text: 'Ran', code: 'npm test', isCommand: true });
    expect(now('tool', { kind: 'read', paths: ['src/a.ts', 'src/b.ts', 'c.ts'], status: 'pending' })).toEqual({ text: 'Reading', code: 'a.ts and 2 more' });
    expect(now('tool', { kind: 'edit', paths: ['src/a.ts'], status: 'completed' })).toEqual({ text: 'Changed', code: 'a.ts' });
    expect(now('tool', { kind: 'delete', paths: ['old.ts'], status: 'in_progress' })).toEqual({ text: 'Deleting', code: 'old.ts' });
    expect(now('tool', { kind: 'move', paths: ['old.ts'], status: 'completed' })).toEqual({ text: 'Moved', code: 'old.ts' });
    expect(now('tool', { kind: 'search', title: 'Search for retry', status: 'completed' })).toEqual({ text: 'Search for retry', code: '', isCommand: false });
    expect(now('tool', { kind: 'read', status: 'completed' })).toEqual({ text: 'A tool call', code: '', isCommand: false });
    expect(now('thinking', { text: 'Hm' }, false)).toEqual({ text: 'Thinking', code: '' });
    expect(now('text', { text: 'I will' }, false)).toEqual({ text: 'Writing a message', code: '' });
    // What it finished saying leaves the last step in place.
    expect(workingOf([...turn, item(4, 'tool', { kind: 'execute', command: 'npm test', status: 'completed' }), item(5, 'text', { text: 'Passed.' })]).now).toEqual({ text: 'Ran', code: 'npm test', isCommand: true });
  });

  it('lists the subagents that still work, each with its own latest step', () => {
    const working = workingOf([
      item(1, 'user', { text: 'Work on PAY-311' }),
      item(2, 'tool', { kind: 'read', paths: ['a.ts'], status: 'completed' }),
      item(3, 'tool', { kind: 'agent', title: 'Find the tests', status: 'in_progress' }),
      item(4, 'tool', { kind: 'agent', title: 'Read the docs', status: 'completed' }),
      item(5, 'tool', { kind: 'execute', command: 'rg retry', parent: 'it_3', status: 'in_progress' }),
      item(6, 'tool', { kind: 'read', paths: ['docs/a.md'], parent: 'it_4', status: 'completed' }),
      item(7, 'tool', { kind: 'agent', status: 'pending' }),
    ]);
    expect(working.agents).toEqual([
      { id: 'it_3', title: 'Find the tests', now: { text: 'Running', code: 'rg retry', isCommand: true } },
      { id: 'it_7', title: 'A task', now: null },
    ]);
    // Its own line is empty while the latest thing it did was to start a subagent that still works.
    expect(working.now).toBeNull();
    expect(
      workingOf([item(1, 'user', { text: 'Go' }), item(2, 'tool', { kind: 'agent', title: 'Read the docs', status: 'completed' })]).now,
    ).toEqual({ text: 'Heard from its subagent: Read the docs', code: '' });
  });

  it('lists every subagent with its own steps and its answer', () => {
    const agents = subagentsOf([
      item(1, 'user', { text: 'Work on PAY-311' }),
      item(2, 'tool', { kind: 'agent', title: 'Find the tests', status: 'in_progress' }),
      item(3, 'tool', { kind: 'read', paths: ['src/a.ts', 'src/b.ts'], parent: 'it_2', status: 'completed' }),
      item(4, 'tool', { kind: 'execute', command: 'rg retry', parent: 'it_2', status: 'in_progress' }),
      item(5, 'tool', { kind: 'execute', command: 'npm test', status: 'completed' }),
      item(6, 'tool', { kind: 'agent', status: 'stopped', output: 'Stopped early.' }),
      item(7, 'tool', { kind: 'read', paths: ['x.ts'], parent: 'it_9', status: 'completed' }),
    ]);
    expect(agents.map((a) => [a.id, a.title, a.status, a.output])).toEqual([
      ['it_2', 'Find the tests', 'in_progress', ''],
      ['it_6', 'A task', 'stopped', 'Stopped early.'],
    ]);
    expect(agents[0].steps).toEqual([
      { text: 'Read', code: 'a.ts and 1 more' },
      { text: 'Running', code: 'rg retry', isCommand: true },
    ]);
    expect(agents[1].steps).toEqual([]);
  });

  it('shows fresh activity from an earlier subagent under its task in the new turn', () => {
    const agent = (id: number, title: string) =>
      item(id, 'tool', { kind: 'agent', title, status: 'in_progress' });
    const items = [
      item(1, 'user', { text: 'Review the changes' }),
      agent(2, 'Read the docs'),
      agent(3, 'Find the tests'),
      { ...agent(4, 'Check the API'), seq: 8 },
      item(5, 'user', { text: 'Continue the review' }),
      item(6, 'tool', { kind: 'execute', command: 'git status', status: 'completed' }),
      item(7, 'tool', { kind: 'read', paths: ['retry.spec.ts'], parent: 'it_3', status: 'in_progress' }),
    ];
    expect(workingOf(items)).toEqual({
      now: { text: 'Ran', code: 'git status', isCommand: true },
      agents: [
        { id: 'it_3', title: 'Find the tests', now: { text: 'Reading', code: 'retry.spec.ts' } },
        { id: 'it_4', title: 'Check the API', now: null },
      ],
    });
  });

  it('keeps the current work visible when a follow-up is delivered in the same turn', () => {
    const items = [
      item(1, 'user', { text: 'Review the changes' }),
      item(2, 'tool', { kind: 'agent', title: 'Read the docs', status: 'in_progress' }),
      item(3, 'tool', { kind: 'execute', command: 'git status', status: 'completed' }),
    ];
    const followup = { text: 'Check the examples too', afterSeq: 3 };
    expect(workingOf([...items, item(4, 'user', { ...followup, steered: true })])).toEqual({
      now: { text: 'Ran', code: 'git status', isCommand: true },
      agents: [{ id: 'it_2', title: 'Read the docs', now: null }],
    });
    expect(workingOf([...items, item(4, 'user', followup)])).toEqual({ now: null, agents: [] });
  });

  it('takes a request’s options, a question’s choices and what they mean as text, and drops malformed ones', () => {
    const [perm, question, described, uneven] = conversation(
      [
        item(1, 'permission', {
          kind: 'execute',
          state: 'waiting',
          command: 'curl https://example.com',
          options: [
            { id: 'allow_once', label: 'Allow once', kind: 'allow_once' },
            { id: '', label: 'x' },
            'junk',
          ],
        }),
        item(2, 'question', { text: 'Three or five?', choices: ['3', 5, '5'], state: 'waiting' }),
        item(3, 'question', { text: 'Now?', choices: ['Yes', 'No'], descriptions: ['Starts today', ''], state: 'waiting' }),
        item(4, 'question', { text: 'Now?', choices: ['Yes', 'No'], descriptions: ['Only one'], state: 'waiting' }),
      ],
      'edit',
      null,
    );
    expect(perm).toMatchObject({
      kind: 'permission',
      itemId: 'it_1',
      title: 'Asks to run a command outside its worktree',
      options: [{ id: 'allow_once', label: 'Allow once', kind: 'allow_once' }],
    });
    expect(question).toMatchObject({
      kind: 'question',
      itemId: 'it_2',
      options: [
        { label: '3', description: '' },
        { label: '5', description: '' },
      ],
      header: '',
      multiple: false,
    });
    expect(described).toMatchObject({ options: [{ label: 'Yes', description: 'Starts today' }, { label: 'No', description: '' }] });
    expect(uneven).toMatchObject({ options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] });
  });

  it('marks the requests and questions of the run’s browser, and shows a page it opened as a message', () => {
    const entries = conversation(
      [
        item(1, 'browser', { url: 'https://docs.example.com/a', title: 'Docs', tabId: 't1' }),
        item(2, 'permission', { kind: 'mcp', state: 'waiting', title: 'Click button "Save"', toolItemId: 'browser-2' }),
        item(3, 'permission', { kind: 'mcp', state: 'waiting', title: 'Run a tool', toolItemId: '2@browser_like-3' }),
        { ...item(4, 'question', { text: 'Take over.', choices: ['I’m done'], state: 'waiting' }), itemId: '2@question:browser-takeover-4' },
        item(5, 'question', { text: 'Which?', choices: ['A'], state: 'waiting' }),
      ],
      'edit',
      null,
    );
    expect(entries[0]).toMatchObject({ kind: 'browser', url: 'https://docs.example.com/a', title: 'Docs', tabId: 't1' });
    expect(entries.slice(1).map((e) => (e.kind === 'permission' || e.kind === 'question' ? e.browser : null)))
      .toEqual([true, false, true, false]);
  });

  it('shows the change a request would make, the note you gave with a refusal, and a plan to approve', () => {
    const [edit, plan] = conversation(
      [
        item(1, 'permission', {
          kind: 'edit',
          state: 'denied',
          by: 'person',
          answer: 'Deny',
          paths: ['src/retry.ts'],
          detail: '@@ -1,2 +1,2 @@\n const tries = 3;\n-retry(tries);\n+retry(tries, backoff);',
          message: 'Keep the old call',
          options: [{ id: 'deny', label: 'Deny', kind: 'reject_once' }],
        }),
        item(2, 'permission', {
          kind: 'switch_mode',
          state: 'waiting',
          options: [
            { id: 'approve-edit', label: 'Approve, edit in its worktree', kind: 'allow_once' },
            { id: 'keep-planning', label: 'Keep planning', kind: 'reject_once' },
          ],
        }),
      ],
      'plan',
      null,
    );
    expect(edit).toMatchObject({
      action: 'edit',
      message: 'Keep the old call',
      change: { path: 'src/retry.ts', insertions: 1, deletions: 1, status: 'modified' },
    });
    expect(edit.kind === 'permission' && edit.change?.patch).toContain('+retry(tries, backoff);');
    expect(plan).toMatchObject({
      action: 'switch_mode',
      title: 'Asks you to approve its plan',
      change: null,
    });
    expect(permissionTitle('switch_mode', false, 'plan')).toBe('Asked you to approve its plan');
    expect(
      decisionLabel({
        action: 'switch_mode',
        options: [],
        answer: 'Keep planning',
        state: 'denied',
      }),
    ).toBe('Sent back');
    expect(
      decisionLabel({
        action: 'switch_mode',
        options: [],
        answer: 'Approve, ask me first',
        state: 'allowed',
      }),
    ).toBe('Approved');
  });

  it('keeps a question’s header, what each choice means, whether several go together, and its place', () => {
    const [question] = conversation(
      [
        item(1, 'question', {
          text: 'Which checks?',
          header: 'Checks',
          choices: ['Lint', 7, 'Tests'],
          descriptions: ['Style only', 'x', 'Unit and integration'],
          multiple: true,
          position: 2,
          count: 3,
          state: 'waiting',
        }),
      ],
      'edit',
      null,
    );
    expect(question).toMatchObject({
      header: 'Checks',
      multiple: true,
      position: 2,
      count: 3,
      options: [
        { label: 'Lint', description: 'Style only' },
        { label: 'Tests', description: 'Unit and integration' },
      ],
    });
    expect(questionMeta({ header: 'Checks', position: 2, count: 3 })).toBe(
      'Checks · Question 2 of 3',
    );
    expect(questionMeta({ header: '', position: 2, count: 3 })).toBe('Question 2 of 3');
    expect(questionMeta({ header: 'Checks', position: 0, count: 0 })).toBe('Checks');
  });

  it('lists what went with your message by kind and name, and drops malformed ones', () => {
    const [, you] = conversation(
      [
        item(1, 'user', { text: 'Work on PAY-311' }),
        item(2, 'user', {
          text: 'See the log',
          attachments: [
            { kind: 'file', name: 'error.log' },
            { kind: 'folder', name: 'shared' },
            { kind: 'image', name: 'checkout.png' },
            { kind: 'unheard-of', name: 'x.bin' },
            { kind: 'file' },
            'junk',
          ],
        }),
      ],
      'edit',
      null,
    );
    expect(you).toMatchObject({
      kind: 'you',
      attachments: [
        { kind: 'file', name: 'error.log' },
        { kind: 'folder', name: 'shared' },
        { kind: 'image', name: 'checkout.png' },
        { kind: 'file', name: 'x.bin' },
      ],
    });
  });

  it('names a request and its decision', () => {
    expect(permissionTitle('edit', false, 'ask')).toBe('Asked to change files');
    expect(permissionTitle('unheard-of', true, 'ask')).toBe('Asks for your permission');
    const options = [
      { id: 'o1', label: 'Allow', kind: 'allow_once' },
      { id: 'o2', label: 'Never', kind: 'reject_always' },
    ];
    expect(decisionLabel({ options, answer: 'Never', state: 'denied' })).toBe('Always denied');
    expect(decisionLabel({ options, answer: 'Something else', state: 'allowed' })).toBe(
      'Something else',
    );
    expect(decisionLabel({ options: [], answer: '', state: 'allowed' })).toBe('Allowed');
  });
});

describe('the plan and the diff', () => {
  it('reads the latest plan', () => {
    expect(planOf([])).toBeNull();
    const plan = planOf([
      item(1, 'plan', { steps: [{ text: 'Old', status: 'pending' }] }),
      item(2, 'plan', {
        steps: [
          { text: 'Read the handler', status: 'completed' },
          { text: 'Add retries', status: 'in_progress' },
          { text: 'Test', status: 'pending' },
          { status: 'pending' },
        ],
      }),
    ]);
    expect(plan).toEqual({
      steps: [
        { text: 'Read the handler', status: 'done' },
        { text: 'Add retries', status: 'current' },
        { text: 'Test', status: 'pending' },
      ],
      done: 1,
    });
  });

  it('numbers a unified diff’s lines and leaves out its headers', () => {
    const patch = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -10,3 +10,3 @@ export function x() {',
      ' keep',
      '-old',
      '+new',
      ' ',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(diffLines(patch)).toEqual([
      { kind: 'hunk', old: null, new: null, text: '@@ -10,3 +10,3 @@ export function x() {' },
      { kind: 'context', old: 10, new: 10, text: 'keep' },
      { kind: 'del', old: 11, new: null, text: 'old' },
      { kind: 'add', old: null, new: 11, text: 'new' },
      { kind: 'context', old: 12, new: 12, text: '' },
    ]);
    expect(diffLines(null)).toEqual([]);
  });

  it('starts numbering again after the second file header of a type change', () => {
    const patch = [
      'diff --git a/current b/current',
      'deleted file mode 120000',
      '--- a/current',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-previous',
      '\\ No newline at end of file',
      'diff --git a/current b/current',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/current',
      '@@ -0,0 +1,2 @@',
      '+first',
      '+second',
      '',
    ].join('\n');
    expect(diffLines(patch)).toEqual([
      { kind: 'hunk', old: null, new: null, text: '@@ -1 +0,0 @@' },
      { kind: 'del', old: 1, new: null, text: 'previous' },
      { kind: 'hunk', old: null, new: null, text: '@@ -0,0 +1,2 @@' },
      { kind: 'add', old: null, new: 1, text: 'first' },
      { kind: 'add', old: null, new: 2, text: 'second' },
    ]);
  });

  it('splits the run’s diff by file: renames, deletions, mode changes and paths with spaces', () => {
    const file = (path: string, more: Partial<ChangedFile> = {}): ChangedFile => ({
      path,
      from: null,
      status: 'modified',
      insertions: 1,
      deletions: 1,
      binary: false,
      protectedPlace: false,
      ...more,
    });
    const diff = {
      files: [
        file('docs/new name.md', { from: 'docs/old.md', status: 'renamed' }),
        file('gone.ts', { status: 'deleted', insertions: 0 }),
        file('run me.sh', { insertions: 0, deletions: 0 }),
        file('shot.png', { binary: true }),
      ],
      diff: [
        'diff --git a/docs/old.md b/docs/new name.md',
        'rename from docs/old.md',
        'rename to docs/new name.md',
        '--- a/docs/old.md',
        '+++ b/docs/new name.md\t',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        'diff --git a/gone.ts b/gone.ts',
        'deleted file mode 100644',
        '--- a/gone.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-x',
        'diff --git a/run me.sh b/run me.sh',
        'old mode 100644',
        'new mode 100755',
        '',
      ].join('\n'),
    } as unknown as RunDiff;
    expect(filesOf(diff).map((f) => [f.path, f.patch?.split('\n')[0] ?? null])).toEqual([
      ['docs/new name.md', 'diff --git a/docs/old.md b/docs/new name.md'],
      ['gone.ts', 'diff --git a/gone.ts b/gone.ts'],
      ['run me.sh', 'diff --git a/run me.sh b/run me.sh'],
      ['shot.png', null],
    ]);
    expect(filesOf(null)).toEqual([]);
  });

  it('keeps same-name files in separate repositories when patch content resembles a section header', () => {
    const header = 'diff --git a/README b/README\n--- a/README\n+++ b/README\n@@ -0,0 +1 @@\n';
    const api = header + '+Repository 2-web 🐙\n';
    const web = header + '+web only\n';
    const first = 'Repository 1-api\n';
    const second = 'Repository 2-web\n';
    const diff = {
      files: [{ path: '1-api/README' }, { path: '2-web/README' }, { path: '3-cut/README' }],
      diff: first + api + second + web,
      repositoryPatches: [
        { prefix: '1-api', offset: first.length, length: api.length },
        { prefix: '2-web', offset: first.length + api.length + second.length, length: web.length },
        { prefix: '3-cut', offset: first.length + api.length + second.length + web.length, length: 0 },
      ],
    } as unknown as RunDiff;
    expect(filesOf(diff).map((f) => f.patch)).toEqual([api, web, null]);
  });
});

describe('the hand-off toast', () => {
  const done = (more: Partial<HandOffDone> = {}): HandOffDone => ({
    commitSha: 'c0ffee',
    branch: 'gaterook/ord-482',
    pullRequestUrl: null,
    compareUrl: null,
    via: 'cli',
    commented: false,
    moved: null,
    warnings: [],
    at: '2026-10-22T12:41:00Z',
    loggedSeconds: null,
    ...more,
  });

  it('says what the hand-off did, as the kit’s toast says it', () => {
    expect(
      handOffText(
        'ORD-482',
        done({
          pullRequestUrl: 'https://github.com/acme/orders-service/pull/215',
          commented: true,
          moved: 'Move to In review',
          loggedSeconds: 4500,
        }),
        'In review',
        null,
      ),
    ).toBe(
      'Pushed gaterook/ord-482, opened pull request #215, commented on ORD-482, moved it to In review and logged 1 h 15 min of work.',
    );
    // A move that failed isn't claimed, and an open pull request only got the push.
    expect(
      handOffText(
        'acme/web#412',
        done({ pullRequestUrl: 'https://github.com/acme/web/pull/7', via: 'open' }),
        'In review',
        '#412',
      ),
    ).toBe('Pushed gaterook/ord-482.');
    expect(
      handOffText(
        'acme/web#412',
        done({ pullRequestUrl: 'https://github.com/acme/web/pull/7' }),
        null,
        '#412',
      ),
    ).toBe('Pushed gaterook/ord-482 and opened pull request #7 that fixes #412.');
    expect(spent(30)).toBe('1 min');
    expect(spent(3600)).toBe('1 h');
  });

  it('says in one line what a finished hand-off left, and what a Jira move moved the issue to', () => {
    const pr = 'https://github.com/acme/orders-service/pull/215';
    expect(handedOffLine(done({ pullRequestUrl: pr }))).toBe('By you · pull request #215');
    expect(handedOffLine(done({ pullRequestUrl: 'https://git.example.com/merge_requests/9' }))).toBe('By you · its pull request');
    expect(handedOffLine(done())).toBe('Pushed by you · no pull request yet');
    const repo = (url: string | null) => ({
      id: url ?? 'none', folderDisplay: '~/code/x', branch: 'b', commitSha: null, pullRequestUrl: url, compareUrl: null,
      via: null, pushed: true,
    });
    const two = done({ pullRequestUrl: pr, repositories: [repo(pr), repo('https://github.com/acme/web/pull/7'), repo(null)] });
    expect(pullRequests(two)).toBe(2);
    expect(handedOffLine(two)).toBe('By you · 2 pull requests');
    expect(pullRequests(done({ pullRequestUrl: pr }))).toBe(1);
    expect(pullRequests(null)).toBe(0);
    expect(pullNumber(pr)).toBe('215');
    expect(pullNumber(`${pr}/`)).toBe('215');
    expect(pullNumber(null)).toBeNull();
    // Only a Jira move to a status names it; GitHub's "Close as completed" and none name nothing.
    expect(movedStatus('Move to In Review')).toBe('In Review');
    expect(movedStatus('Close as completed')).toBeNull();
    expect(movedStatus('Move to ')).toBeNull();
    expect(movedStatus(null)).toBeNull();
  });
});

describe('text helpers', () => {
  it('names issue scopes, times and models', () => {
    expect(scopeOf('PAY-311')).toBe('PAY');
    expect(scopeOf('acme/web#412')).toBe('acme/web');
    expect(took('2026-10-22T12:00:00Z', '2026-10-22T13:05:00Z')).toBe('1 h 5 min');
    expect(took('2026-10-22T12:00:00Z', '2026-10-22T12:00:10Z')).toBe('1 min');
    expect(modelLine({ model: 'opus', effort: 'max' })).toBe('opus · Max effort');
    expect(modelLine({ model: null, effort: null })).toBe('Default model');
    expect(effortLabel('xhigh')).toBe('Extra high');
  });
});

describe('the folded conversation’s line', () => {
  const line = (items: RunItem[], callsAt: string | null = null) =>
    latestOf(conversation(items, 'edit', null), 'Claude Code', callsAt);

  it('says what the latest entry was and when, in the words after “Latest:”', () => {
    expect(line([])).toBeNull();
    const started = item(1, 'user', { text: 'Work on PAY-311.' });
    expect(line([started])).toEqual({ text: 'you started the run', at: '2026-10-22T12:01:00Z' });
    // Tool calls in a row are one entry, as in the opened conversation.
    const tools = [
      started,
      item(2, 'tool', { kind: 'read', paths: ['src/a.ts', 'src/b.ts'] }),
      item(3, 'tool', { kind: 'execute', command: 'npm test', status: 'completed' }),
    ];
    expect(line(tools)).toEqual({ text: 'read 2 files and ran a command', at: '2026-10-22T12:03:00Z' });
    expect(line([started, item(2, 'question', { text: 'Retry 3 or 5 times?', choices: ['3', '5'], state: 'waiting' })]))
      .toEqual({ text: 'Claude Code asked you a question', at: '2026-10-22T12:02:00Z' });
    expect(line([started, item(2, 'question', { text: 'How many?', state: 'answered', answer: '3' })])?.text)
      .toBe('you answered Claude Code');
    expect(line([started, item(2, 'permission', { kind: 'execute', command: 'docker ps', state: 'waiting', options: [] })])?.text)
      .toBe('Claude Code asked for your approval');
    expect(line([started, item(2, 'text', { text: 'Done with the handler.' })])?.text).toBe('Claude Code wrote');
    // A decided request says what it was for, when GateRook knows the kind.
    const decided = (state: string, more: Record<string, unknown> = {}) =>
      line([started, item(2, 'permission', { kind: 'execute', command: 'git ls-files', state, options: [], ...more })])?.text;
    expect(decided('denied', { by: 'mode' })).toBe('the mode didn’t let Claude Code run a command');
    expect(decided('allowed')).toBe('you let Claude Code run a command');
    expect(decided('denied')).toBe('you didn’t let Claude Code run a command');
    expect(decided('allowed', { kind: 'mcp', title: 'tickets › comment' })).toBe('you allowed a request of Claude Code');
  });

  it('keeps a name’s capitals in GateRook’s own lines and lowers the rest', () => {
    const stage = (text: string) => line([item(1, 'stage', { stage: 'brief', text, summary: '', tone: 'success' })])?.text;
    expect(stage('Brief written')).toBe('brief written');
    expect(stage('Plan review: no blockers')).toBe('plan review: no blockers');
    expect(stage('GitHub CI passed')).toBe('GitHub CI passed');
    expect(stage('CI failed on main')).toBe('CI failed on main');
    expect(stage('PAY-311 handed off')).toBe('PAY-311 handed off');
    expect(stage('Claude Code merged the branch')).toBe('Claude Code merged the branch');
  });

  it('says that calls wait in Approvals when they came after the latest entry', () => {
    const started = item(1, 'user', { text: 'Work on PAY-311.' });
    expect(line([started], '2026-10-22T12:28:00Z')).toEqual({ text: 'waiting for your approval', at: '2026-10-22T12:28:00Z' });
    expect(line([], '2026-10-22T12:28:00Z')?.text).toBe('waiting for your approval');
    expect(line([started, item(30, 'text', { text: 'Still on it.' })], '2026-10-22T12:28:00Z')?.text).toBe('Claude Code wrote');
  });
});

describe('the agent’s own checks', () => {
  const ran = (seq: number, command: string, status: string) => item(seq, 'tool', { kind: 'execute', command, status });

  it('knows tests, lint, types and builds by the program that runs them, and nothing else', () => {
    const kinds = (commands: readonly string[]) => commands.map(checkKindOf);
    const tests = [
      'npm test', 'npm run test:unit', 'pnpm test', 'yarn vitest run', 'npx jest src/refund', 'npx -y vitest run',
      'cd ui && npx ng test --watch=false', "./gradlew :payments:test --tests '*RefundWebhook*'",
      "mvn -B -q -Dtest='RefundIT' verify", 'go test ./...', 'cargo test', 'python -m pytest -q', 'uv run pytest',
      'bundle exec rspec', 'node --test', 'npx playwright test', './scripts/run-tests.sh', 'CI=1 npm test',
      'timeout 300 npm test -- --watch=false', 'npm run lint && npm test',
    ];
    expect(kinds(tests)).toEqual(tests.map(() => 'tests'));
    const lint = ['npm run lint', 'npx eslint .', 'ruff check .', 'cargo clippy', 'go vet ./...', 'npx prettier --check .', 'ng lint'];
    expect(kinds(lint)).toEqual(lint.map(() => 'lint'));
    const types = ['npx tsc --noEmit', 'npm run typecheck', 'mypy src', 'cargo check'];
    expect(kinds(types)).toEqual(types.map(() => 'types'));
    const build = [
      'npm run build', 'ng build', 'mvn -q -DskipTests package', 'mvn verify -DskipTests', './gradlew assemble',
      'go build ./...', 'make', 'tsc -p tsconfig.json',
    ];
    expect(kinds(build)).toEqual(build.map(() => 'build'));
    // Reading, searching, installing and the shell's own `test` check nothing.
    const other = [
      'ls tests/', 'cat src/test/RefundTest.kt', 'grep -rn test src', 'git commit -m "fix the test"', 'test -f package.json',
      'npm install', 'npx playwright install', 'echo test', "find . -name '*test*'", 'npm run dev', 'mvn dependency:tree',
      'npx prettier --write .', '',
    ];
    expect(kinds(other)).toEqual(other.map(() => null));
  });

  it('keeps each command’s latest result, says when it failed before it passed, and leaves earlier rounds out', () => {
    const test = "./gradlew :payments:test --tests '*RefundWebhook*'";
    const entries = conversation([
      ran(10, 'npm test', 'completed'),
      ran(16, test, 'failed'),
      ran(18, test, 'failed'),
      item(20, 'tool', { kind: 'edit', paths: ['webhooks/RefundWebhookJob.kt'], status: 'completed' }),
      ran(24, test, 'completed'),
      ran(25, 'ls tests/', 'completed'),
      ran(26, './gradlew ktlintCheck', 'failed'),
      ran(27, './gradlew build', 'in_progress'),
      // Waits for the person's permission: it hasn't run, and the test's last run stands.
      ran(28, test, 'pending'),
    ], 'edit', null);
    expect(ownChecksOf(entries, '2026-10-22T12:12:00Z')).toEqual([
      {
        kind: 'tests', label: 'Tests', more: 0,
        runs: [{ command: test, result: 'passed', at: '2026-10-22T12:24:00Z', failedAt: '2026-10-22T12:16:00Z' }],
      },
      {
        kind: 'lint', label: 'Lint', more: 0,
        runs: [{ command: './gradlew ktlintCheck', result: 'failed', at: '2026-10-22T12:26:00Z', failedAt: null }],
      },
      {
        kind: 'build', label: 'Build', more: 0,
        runs: [{ command: './gradlew build', result: 'running', at: '2026-10-22T12:27:00Z', failedAt: null }],
      },
    ]);
    // A pass after a pass still says the test failed first; a failure after a pass is a failure now.
    const again = conversation([ran(1, 'npm test', 'failed'), ran(2, 'npm test', 'completed'), ran(3, 'npm test', 'completed')], 'edit', null);
    expect(ownChecksOf(again)[0].runs[0]).toMatchObject({ result: 'passed', failedAt: '2026-10-22T12:01:00Z' });
    const broke = conversation([ran(1, 'npm test', 'completed'), ran(2, 'npm test', 'failed')], 'edit', null);
    expect(ownChecksOf(broke)[0].runs[0]).toMatchObject({ result: 'failed', failedAt: null });
    // Past 3 commands of a kind, the latest show and the conversation has the rest.
    const many = conversation([1, 2, 3, 4, 5].map((n) => ran(n, `npx jest case${n}`, 'completed')), 'edit', null);
    expect(ownChecksOf(many)[0].runs.map((x) => x.command)).toEqual(['npx jest case5', 'npx jest case4', 'npx jest case3']);
    expect(ownChecksOf(many)[0].more).toBe(2);
    expect(ownChecksOf(conversation([ran(1, 'git status', 'completed')], 'edit', null))).toEqual([]);
  });
});
