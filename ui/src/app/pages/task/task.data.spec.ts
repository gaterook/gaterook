import { ChangedFile, DevelopmentAgent, Run, RunDiff, RunItem } from '../../core/api/development.api';
import { atWork, awaitsReview, byUrgency, chatQuestions, choiceOf, conversation, decisionLabel, diffLines, effortLabel, filesOf, folded, isStep, modelLine, needsYou, needsYouOn, nextSteps, othersStay, parseChatChoices, permissionTitle, phaseOf, planOf, usageLimit, questionMeta, runOfIssue, runPosition, runStatus, runsOfIssue, scopeOf, startChoices, subagentsOf, took, waitsForYou, workingOf } from './task.data';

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

const mergeApproval = { ...item(4, 'notice', {}), itemId: 'merge-queue-approved-example' };

describe('nonblocking chat questions', () => {
  const current = run({ agent: 'codex', agentGeneration: 2 });
  const text = 'Which scope?\n- Project\n- Repository';
  const question = { ...item(1, 'text', { text }), itemId: '2@call_test' };

  it('only offers completed questions from the current Codex generation', () => {
    expect(chatQuestions([question], [], current)?.questions[0].options).toEqual(['Project', 'Repository']);
    for (const candidate of [
      { ...question, done: false },
      { ...question, itemId: 'call_test' },
      { ...question, itemId: '2@ordinary_message' },
      { ...question, payload: { text: '> ' + text } },
      { ...question, payload: { text: 'Example:\n' + text } },
      { ...question, payload: { text: 'Code:\n\x60\x60\x60\n' + text + '\n\x60\x60\x60' } },
      { ...question, payload: { text, questions: [{ title: 'Invalid', options: [5] }] } },
    ]) expect(chatQuestions([candidate], [], current)).toBeNull();
    for (const kind of ['user', 'permission', 'question', 'agent-switch']) {
      expect(chatQuestions([question, item(2, kind, {})], [], current)).toBeNull();
    }
    expect(chatQuestions([question, mergeApproval], [], current)).toBeNull();
    expect(chatQuestions([question], [], { ...current, agent: 'claude-code' })).toBeNull();
  });

  it('clears options at a person’s queued reply while allowing background coordinator updates', () => {
    const queued = { id: 'queued', text: 'Use the project.', at: question.at, attachments: [], afterSeq: 1 };
    expect(chatQuestions([question], [queued], current)).toBeNull();
    expect(chatQuestions([question], [{ ...queued, gateRook: true }], current)?.itemId).toBe(question.itemId);
    expect(chatQuestions([question], [{ ...queued, afterSeq: 0 }], current)?.itemId).toBe(question.itemId);
  });

  it('only promotes explicit questions to a reply wait, even if the final text looks like a list of answers', () => {
    const earlier = { ...question, itemId: '2@first', payload: { text: '', questions: [{ title: 'Why?', options: [] }] } };
    expect(chatQuestions([question], [], current, true)).toBeNull();
    expect(chatQuestions([earlier, question], [], current, true)?.itemId).toBe(earlier.itemId);
    expect(chatQuestions([earlier, item(3, 'user', { text: 'Done' }), question], [], current, true)).toBeNull();
  });

  it('keeps introductory text without repeating the whole structured question group above the current step', () => {
    const questions = [{ title: 'Which scope?', options: ['Project', 'Repository'] }, { title: 'Why?', options: [] }];
    const payload = { text: 'Two decisions.\r\n\r\nWhich scope?\r\n- Project\r\n- Repository\r\n\r\nWhy?', questions };
    expect(chatQuestions([{ ...question, payload }], [], current)?.body).toBe('Two decisions.');
    for (const text of [questions[0].title, 'Which scope?\n- Project\n- Repository', 'Which scope?\nWhy?']) {
      expect(chatQuestions([{ ...question, payload: { text, questions } }], [], current)?.body).toBe('');
    }
  });

  it('offers Cursor numbered or bullet choices, including markdown-wrapped labels', () => {
    const cursor = run({ agent: 'cursor', agentGeneration: 0 });
    const text = [
      'Which local base should I use?',
      '',
      '- `develop` (recommended) — merge develop into the task worktrees.',
      '- `main` — leave the worktrees as they are.',
      '',
      'Reply with **1** or **2**.',
    ].join('\n');
    const message = item(1, 'text', { text });
    expect(chatQuestions([message], [], cursor)).toEqual({
      itemId: message.itemId,
      questions: [{
        title: 'Which local base should I use?',
        options: [
          '`develop` (recommended) — merge develop into the task worktrees.',
          '`main` — leave the worktrees as they are.',
        ],
      }],
      body: '',
    });
    expect(chatQuestions([message], [], current)).toBeNull();
    expect(parseChatChoices([
      'Pick one?',
      '1. First choice',
      '2. Second choice',
    ].join('\n'))?.questions[0].options).toEqual(['First choice', 'Second choice']);
    expect(parseChatChoices('Pick one?\n- A\n- B\n'.repeat(9))).toBeNull();
  });
});

describe('next steps the agent offers', () => {
  const current = run({ agent: 'claude-code', agentGeneration: 1 });
  const offered = {
    ...item(3, 'next-steps', {
      stage: 'review',
      agentGeneration: 1,
      title: 'What next?',
      actions: [{ label: 'Merge into develop', detail: 'A local merge, no push' }, { label: 'Open a pull request' }],
    }),
    itemId: 'next-steps-1-3',
  };

  it('offers the latest steps of the current agent, whichever agent it is', () => {
    expect(nextSteps([item(1, 'user', { text: 'Fix it' }), offered], [], current)).toEqual({
      itemId: offered.itemId,
      stage: 'Ready for review',
      question: 'What next?',
      steps: [
        { label: 'Merge into develop', detail: 'A local merge, no push' },
        { label: 'Open a pull request', detail: '' },
      ],
    });
    for (const agent of ['codex', 'cursor', 'copilot', 'antigravity']) {
      expect(nextSteps([offered], [], { ...current, agent })?.itemId).toBe(offered.itemId);
    }
    const later = { ...item(5, 'next-steps', { ...offered.payload, stage: 'stage', title: '' }), itemId: 'next-steps-1-5' };
    expect(nextSteps([offered, later], [], current)).toEqual(expect.objectContaining({
      itemId: later.itemId, stage: 'Ready for staging', question: '',
    }));
    // What the agent says or does after them in the same turn changes nothing.
    expect(nextSteps([offered, item(4, 'text', { text: 'Done.' }), item(5, 'usage', {}), item(6, 'plan', {})], [], current)
      ?.itemId).toBe(offered.itemId);
  });

  it('stops offering them once anything is sent after them or another agent takes over', () => {
    for (const later of [item(4, 'user', { text: 'Merge it' }), item(4, 'user', { text: 'Merge it', by: 'gaterook' }),
      item(4, 'agent-switch', {})]) {
      expect(nextSteps([offered, later], [], current)).toBeNull();
    }
    const queued = { id: 'queued', text: 'Merge it', at: offered.at, attachments: [], afterSeq: 3 };
    expect(nextSteps([offered], [queued], current)).toBeNull();
    expect(nextSteps([offered], [], { ...current, agentGeneration: 2 })).toBeNull();
    expect(nextSteps([], [], current)).toBeNull();
  });

  it('retires earlier suggestions on merge approval, even when a different task handles the merge', () => {
    const result = { ...item(6, 'notice', {}), itemId: 'merge-queue-result-example' };
    expect(nextSteps([offered, mergeApproval, result], [], current)).toBeNull();
    const later = item(5, 'next-steps', { ...offered.payload, stage: 'stage' });
    expect(nextSteps([offered, mergeApproval, later, result], [], current)?.itemId).toBe(later.itemId);
  });

  it('offers nothing it can’t show as the agent meant it', () => {
    const steps = (actions: unknown) => ({ ...offered, payload: { ...offered.payload, actions } });
    for (const malformed of [
      { ...offered, payload: { ...offered.payload, stage: 'deploy' } },
      steps([]),
      steps('Merge into develop'),
      steps([{ label: '' }, { label: 7 }, null]),
      steps(Array.from({ length: 5 }, (_, i) => ({ label: `Step ${i}` }))),
    ]) {
      expect(nextSteps([malformed], [], current)).toBeNull();
    }
    expect(nextSteps([steps([{ label: '' }, { label: 'Run the tests', detail: 3 }])], [], current)?.steps)
      .toEqual([{ label: 'Run the tests', detail: '' }]);
  });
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

  it('counts a queued merge as work until it finishes, with approvals and questions still first', () => {
    const queued = { ...run({ state: 'idle' }), mergeQueue: 'Waiting to merge into develop.' };
    for (const state of ['idle', 'ready'] as const) {
      const participant = { ...queued, state };
      expect(runStatus(participant)).toMatchObject({ label: 'In merge queue', fragment: null });
      expect(atWork(participant)).toBe(true);
      expect(needsYou(participant)).toBe(false);
    }
    expect(runStatus({ ...queued, waiting: 'permission' }).fragment).toBe('tk-waiting');
    expect(needsYou({ ...queued, waiting: 'question' })).toBe(true);
  });

  it('replaces only the finished review prompt when the issue is done', () => {
    for (const state of ['idle', 'ready'] as const) {
      const finished = run({ state });
      expect(runStatus(finished, true)).toMatchObject({ label: 'Completed', settled: true, badge: false, fragment: null });
      expect(runStatus(finished, false)).toMatchObject({ label: 'Ready for review', fragment: 'tk-review' });
    }
    for (const other of [
      run(), run({ waiting: 'question' }), run({ waiting: 'permission' }), run({ approvals: 1 }),
      run({ state: 'idle', background: 1 }), run({ state: 'idle', needsContext: true }),
      run({ state: 'ready', plan: { done: 1, total: 2, current: 'Confirm' } }),
      run({ state: 'idle', replySolved: true }), run({ state: 'failed' }), run({ state: 'stopped' }),
    ]) expect(runStatus(other, true)).toEqual(runStatus(other));
  });

  it('needs you only while one step of yours is pending, never for an issue’s status alone', () => {
    const review = run({ state: 'ready' });
    const asked = run({ waiting: 'question' });
    const calling = run({ approvals: 2 });
    // A done issue's finished work waits for no hand-off; a question or an approval still stops the run.
    expect([review, asked, calling].map((r) => needsYouOn(r, true))).toEqual([false, true, true]);
    expect([review, asked, calling].map((r) => needsYouOn(r, false))).toEqual([true, true, true]);
    // A new agent waiting for its first message waits for nothing in particular.
    expect(needsYou(run({ state: 'idle', needsContext: true }))).toBe(false);
    expect(runStatus(run({ state: 'idle', needsContext: true }))).toMatchObject({ label: 'Ready for your message' });
  });

  it('waits for you on an approval, a question or a reply, and leaves finished work to its ticket', () => {
    const plan = { done: 4, total: 5, current: 'Confirm the commit message' };
    const request = run({ approvals: 1 });
    const asked = run({ waiting: 'question' });
    // Its agent ended its turn with steps of its plan left: it waits for your reply, whether its program ended or not.
    const reply = run({ state: 'ready', plan });
    const review = run({ state: 'ready', plan: { ...plan, done: 5 } });
    const finished = run({ state: 'idle' });
    const working = run();
    const message = run({ state: 'idle', needsContext: true });
    const stopped = run({ state: 'stopped' });
    const all = [request, asked, reply, review, finished, working, message, stopped];
    expect(all.map(awaitsReview)).toEqual([false, false, false, true, true, false, false, false]);
    expect(all.map(waitsForYou)).toEqual([true, true, true, false, false, false, false, false]);
    // Agents at work lists those that wait for you and those at work, a new agent waiting for its first message too.
    expect(all.map(atWork)).toEqual([true, true, true, false, false, true, true, false]);
  });

  it('keeps new work, questions and approvals visible even with an old solved marker', () => {
    const solved = run({ state: 'idle', replySolved: true, plan: { done: 0, total: 1, current: 'Check' } });
    const question = { ...solved, waiting: 'question' as const };
    const approval = { ...solved, approvals: 1 };
    const working = { ...solved, state: 'working' as const };
    expect([solved, question, approval, working].map(atWork)).toEqual([false, true, true, true]);
    expect([solved, question, approval, working].map(waitsForYou)).toEqual([false, true, true, false]);
  });

  it('works in the background while its agent has work running there, and waits for you once it ended', () => {
    // Claude Code ended its turn with the tests it started in the background still running: it goes on by itself.
    const plan = { done: 4, total: 5, current: 'Run the core suite' };
    const background = run({ state: 'idle', background: 1, plan });
    expect(runStatus(background)).toMatchObject({ label: 'Working in the background', badge: false, fragment: null });
    expect(needsYou(background)).toBe(false);
    expect(needsYouOn(background, false)).toBe(false);
    expect(phaseOf(background)).toBe('work');
    expect(phaseOf(run({ state: 'idle', background: 1, plan: { done: 5, total: 5, current: null } }))).toBe('work');
    // A request or a question of its still waits for you.
    expect(runStatus({ ...background, waiting: 'question' })).toMatchObject({ label: 'Asked a question' });
    expect(needsYou({ ...background, waiting: 'question' })).toBe(true);
    expect(needsYou({ ...background, approvals: 1 })).toBe(true);
    // Once that work ended, or with no program left to do it, the turn it ended waits for you.
    expect(runStatus({ ...background, background: 0 })).toMatchObject({ label: 'Waiting for your reply', badge: true });
    expect(needsYou({ ...background, background: 0 })).toBe(true);
    expect(runStatus({ ...background, state: 'ready' })).toMatchObject({ label: 'Waiting for your reply' });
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
    expect(runOfIssue([stopped, failed], 'tc_1', 'PAY-311')?.id).toBe('failed');
    expect(runOfIssue([stopped], 'tc_2', 'PAY-311')).toBeNull();
    expect(runOfIssue(null, 'tc_1', 'PAY-311')).toBeNull();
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

  it('counts calls that wait in Approvals, names a discarded run, and lets a discarded one go', () => {
    const calling = run({ approvals: 1 });
    expect(runStatus(calling)).toMatchObject({
      label: 'Waiting for approval',
      fragment: 'tk-waiting',
    });
    expect(needsYou(calling)).toBe(true);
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

  it('counts busy runs per account, including separate runs on the same issue, and skips empty idle chats', () => {
    const idle = (id: string, more: Partial<Run> = {}) => run({ id, accountId: 'a1', state: 'idle', ...more });
    const message = { id: 'q1', text: 'Continue', attachments: [], at: '2026-10-22T14:00:00Z' };
    const runs = [
      run({ id: 'starting', accountId: 'a1', state: 'starting' }),
      run({ id: 'working', accountId: 'a1' }),
      idle('question', { waiting: 'question' }),
      idle('permission', { waiting: 'permission' }),
      idle('approval', { approvals: 1 }),
      idle('queued', { queue: [message] }),
      idle('background', { background: 2 }),
      idle('finished'),
      idle('empty', { queue: [], background: 0 }),
      idle('switched', { needsContext: true }),
      run({ id: 'other', accountId: 'a2', key: 'ORD-482' }),
    ];
    const choices = startChoices(agents, runs, () => '16:00', Date.parse('2026-10-22T14:00:01Z'));
    expect(choices[0].note).toBe('7 runs now');
    expect(choices[1].note).toBe('1 run now, on ORD-482');
  });

  it('shows a free account when its only chat is idle, even with unfinished plan steps', () => {
    const chat = run({ accountId: 'a1', state: 'idle', plan: { done: 2, total: 3, current: 'Review' } });
    expect(startChoices(agents, [chat], () => '16:00', 0)[0].note).toBe('Free now');
  });

  it('counts an idle run while the core reports pending work and ignores ended runs', () => {
    const chat = run({ accountId: 'a1', state: 'idle', pendingWork: true });
    const note = (r: Run) => startChoices(agents, [r], () => '16:00', 0)[0].note;
    expect(note(chat)).toBe('1 run now, on PAY-311');
    expect(note({ ...chat, pendingWork: false })).toBe('Free now');
    expect(note({ ...chat, state: 'stopped' })).toBe('Free now');
  });

  it('frees an account once its usage limit has passed', () => {
    const later = startChoices(agents, [], () => '16:00', Date.parse('2026-10-22T14:00:01Z'));
    expect(later.find((c) => c.accountId === 'a2')).toMatchObject({
      unavailable: false,
      note: 'Free now',
    });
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
    expect(now('tool', { kind: 'mcp', title: 'mcp__gaterook_tickets__wait_for_merge', status: 'in_progress' }))
      .toEqual({ text: 'Waiting for a merge update', code: '' });
    expect(now('tool', { kind: 'mcp', title: 'gaterook_tickets: wait_for_merge', status: 'completed' }))
      .toEqual({ text: 'Received a merge update', code: '' });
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

  it('shows a Claude Code workflow as one subagent whose agents are its steps', () => {
    // Claude Code reports a workflow's agents under the workflow's call: stopping the workflow stops them all.
    const items = [
      item(1, 'user', { text: 'Review the changes' }),
      item(2, 'tool', { kind: 'agent', title: 'Review changed files', status: 'pending' }),
      item(3, 'tool', { kind: 'agent', title: 'Review: API logic', status: 'in_progress', parent: 'it_2' }),
      item(4, 'tool', { kind: 'agent', title: 'Review: UI rules', status: 'completed', output: 'No findings', parent: 'it_2' }),
    ];
    const agents = subagentsOf(items);
    expect(agents.map((a) => [a.id, a.title, a.status])).toEqual([['it_2', 'Review changed files', 'pending']]);
    expect(agents[0].steps).toEqual([
      { text: 'Waiting for its subagent: Review: API logic', code: '' },
      { text: 'Heard from its subagent: Review: UI rules', code: '' },
    ]);
    const entries = conversation(items, 'edit', null);
    expect(entries.map((e) => e.kind)).toEqual(['start', 'subagent']);
    expect(entries[1]).toMatchObject({ title: 'Review changed files', status: 'pending', steps: 2 });
    expect(workingOf(items).agents.map((a) => a.id)).toEqual(['it_2']);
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

describe('text helpers', () => {

  it('names issue scopes, times and models', () => {
    expect(scopeOf('PAY-311')).toBe('PAY');
    expect(scopeOf('acme/web#412')).toBe('acme/web');
    expect(took('2026-10-22T12:00:00Z', '2026-10-22T13:05:00Z')).toBe('1 h 5 min');
    expect(took('2026-10-22T12:00:00Z', '2026-10-22T12:00:10Z')).toBe('1 min');
    expect(modelLine({ model: 'opus', effort: 'max' })).toBe('opus · Max effort');
    expect(modelLine({ agent: 'cursor', model: 'gemini-4-neon[context=300k,reasoning_effort=high]', effort: 'high' }))
      .toBe('Gemini 4 Neon · High effort');
    expect(modelLine({ model: null, effort: null })).toBe('Default model');
    expect(effortLabel('xhigh')).toBe('Extra high');
  });
});
