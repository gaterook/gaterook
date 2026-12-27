import { describe, expect, it } from 'vitest';
import type { Issue } from '../tickets/tickets-store';
import { needsFirst, needsYou, present, reasonOf, signOf, stageOf, suggested, unclosed, type Worked } from './stages';

const run = (status: string, over: Partial<Worked> = {}): Worked => ({
  ...{ id: 'r', status, agent: 'codex', ticket: 'b.PAY-1' },
  ...over,
});
type Where = Pick<Issue, 'source' | 'phase' | 'status' | 'moved'>;
const ticket = (phase: Issue['phase'], status: string, moved?: string): Where => ({ source: 'jira', phase, status, moved });
const [todo, active, closed] = [ticket('todo', 'To Do'), ticket('active', 'In Progress'), ticket('done', 'Done')];
/** GitHub has no other status before the end. */
const open: Where = { source: 'github', phase: 'todo', status: 'Open' };
const reviewed = ticket('active', 'In Review');
const work = { files: 2, added: 20, removed: 4 };
const tested = { environment: 'Dev', state: 'passed', done: 3, total: 3 } as const;
const checkouts = [{ id: 'api', name: 'API', base: 'main', branch: 'update/r', direct: false, merged: false, pull: 7 }];

/** The stage, and whether the task needs the person there. */
const placed = (run?: Worked, issue?: Where) =>
  stageOf(run, issue) + (needsYou(run, issue) ? ', needs you' : '');

describe('The stage of a task', () => {
  it.each<[what: string, run: Worked | undefined, issue: Where | undefined, place: string]>([
    // Without a run the ticket system knows best.
    ['a new ticket', undefined, todo, 'To do'],
    ['a ticket that somebody works on', undefined, active, 'In progress'],
    ['a ticket in a review of the team', undefined, ticket('active', 'Code Review'), 'In review'],
    ['a ticket that waits for a test', undefined, ticket('active', 'Ready for QA'), 'In review'],
    ['a ticket ready to ship', undefined, ticket('active', 'Ready for release'), 'In review'],
    ['a ticket that waits for deployment', run('Merged'), ticket('active', ' Ready  to DEPLOY '), 'In review'],
    ['a closed release', undefined, ticket('done', 'Ready for release'), 'Done'],
    ['a future release', undefined, ticket('todo', 'Ready for release'), 'To do'],
    ['a ticket under test', undefined, ticket('active', 'Testing'), 'In review'],
    ['a ticket about something else', undefined, ticket('active', 'Latest changes'), 'In progress'],
    ['a closed ticket', undefined, closed, 'Done'],
    // Jira learns a moment later that an agent has begun.
    ['an agent at work', run('Running'), todo, 'In progress'],
    ['a question of an agent that has just begun', run('Needs you'), todo, 'In progress, needs you'],
    // Assist goes on by itself until it leaves the work to the person.
    ['an app that failed under Assist', run('Failed', { assist: { going: true } }), active, 'In progress'],
    ['work that Assist has left', run('In review', { standing: work, assist: { held: 'Why' } }), active, 'In progress, needs you'],
    ['left work that somebody has closed', run('In review', { standing: work, assist: { held: 'Why' } }), closed, 'Done'],
    ['left work that is merged by now', run('Merged', { assist: { held: 'Why' } }), reviewed, 'In review'],
    ['a chat at work about a new ticket', run('Running', { ticket: '' }), todo, 'To do'],
    // It keeps its stage when it needs the person.
    ['a question of the agent', run('Needs you'), active, 'In progress, needs you'],
    ['a question during a review', run('Needs you'), reviewed, 'In review, needs you'],
    ['a question on a closed ticket', run('Needs you'), closed, 'Done, needs you'],
    ['a run that failed', run('Failed'), active, 'In progress, needs you'],
    ['a run that was cut off', run('Interrupted'), active, 'In progress, needs you'],
    ['a run that failed on a ticket that did not move', run('Failed'), todo, 'To do, needs you'],
    // The person who stopped it knows about it.
    ['a run that the person stopped', run('Stopped'), active, 'In progress'],
    ['a run that the person stopped during a review', run('Stopped'), reviewed, 'In review'],
    // The person moves the ticket, and nothing else does.
    ['finished work of a ticket that did not move', run('In review', { standing: work }), todo, 'To do'],
    ['finished work that nobody tests yet', run('In review', { standing: work }), active, 'In progress'],
    ['finished work in a review', run('In review', { standing: work }), reviewed, 'In review'],
    ['finished work that the team tests', run('In review', { standing: work }), ticket('active', 'QA'), 'In review'],
    ['work that somebody took back from a review', run('In review', { standing: work, test: tested }), active, 'In progress'],
    ['an agent that goes on during a review', run('Running'), reviewed, 'In review'],
    ['tested work', run('In review', { standing: work, test: tested }), active, 'In progress'],
    ['work with a pull request', run('In review', { standing: work, checkouts }), active, 'In progress'],
    ['finished work whose test on Dev failed', run('In review', { standing: { ...work, failed: true } }), reviewed, 'In review, needs you'],
    // GitHub has no status for a review, so the run says whether one has begun.
    ['finished work on an open issue', run('In review', { standing: work }), open, 'In progress'],
    ['tested work on an open issue', run('In review', { standing: work, test: tested }), open, 'In review'],
    ['work with a pull request on an open issue', run('In review', { standing: work, checkouts }), open, 'In review'],
    ['an agent that goes on after a pull request', run('Running', { checkouts }), open, 'In progress'],
    ['merged work on an open issue', run('Merged'), open, 'In review'],
    ['work under test on an open issue', run('Running', { test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }), open, 'In review'],
    ['an answered chat about an open issue', run('In review', { ticket: '' }), open, 'To do'],
    // A merge is no stage.
    ['merged work', run('Merged', { standing: { ...work, files: 0, into: ['main'] } }), active, 'In progress'],
    ['merged work in a review', run('Merged'), reviewed, 'In review'],
    ['merged work of a closed ticket', run('Merged'), closed, 'Done'],
    // The team has the last word about the end of a task.
    ['finished work of a closed ticket', run('In review', { standing: work }), closed, 'Done'],
    ['a failed test of a closed ticket', run('In review', { standing: { ...work, failed: true } }), closed, 'Done'],
    ['an answer without changes, on a closed ticket', run('In review'), closed, 'Done'],
    ['a stopped run of a closed ticket', run('Stopped'), closed, 'Done'],
    ['a failed run of a closed ticket', run('Failed'), closed, 'Done'],
    // At a start its ticket can still be on its way, and it may be closed. Only a question waits in any case.
    ['a failed run of a ticket that nobody knows yet', run('Failed'), undefined, 'In progress'],
    ['a run that was cut off, of such a ticket', run('Interrupted'), undefined, 'In progress'],
    ['a failed test of such a ticket', run('In review', { standing: { ...work, failed: true } }), undefined, 'In progress'],
    ['a question of such a ticket', run('Needs you'), undefined, 'In progress, needs you'],
    ['a chat that failed', run('Failed', { ticket: '', updated: new Date().toISOString() }), undefined, 'In progress, needs you'],
    ['an agent at work on a closed ticket', run('Running'), closed, 'Done'],
    // A test asks for no new work.
    ['work under test', run('Running', { test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }), active, 'In progress'],
    ['merged work under test', run('Running', { test: { environment: 'Production', state: 'running', done: 0, total: 3 } }), reviewed, 'In review'],
    ['a chat with its answer', run('In review', { ticket: '' }), undefined, 'Done'],
    ['a chat with changes', run('In review', { ticket: '', standing: work }), undefined, 'In progress'],
    ['a chat whose changes were tested', run('In review', { ticket: '', standing: work, test: tested }), undefined, 'In review'],
    ['a chat whose changes are merged', run('Merged', { ticket: '' }), undefined, 'Done'],
    ['an answered chat about a ticket', run('In review', { ticket: '' }), active, 'In progress'],
  ])('puts %s into its stage', (_what, run, issue, place) => {
    expect(placed(run, issue)).toBe(place);
  });

  it('forgets what went wrong once somebody has put the ticket back', () => {
    const [before, since, after] = ['2026-01-01T09:00:00Z', '2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'];
    const at = (status: string, moved: string) => placed(run(status, { updated: since }), ticket('todo', 'To Do', moved));
    expect([at('Failed', after), at('Failed', before)]).toEqual(['To do', 'To do, needs you']);
    expect(at('Needs you', after)).toBe('In progress, needs you');
  });

  it('asks for another test once the agent has changed tested work', () => {
    const [ended, later] = ['2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'];
    const chat = (since: string) => run('In review', { ticket: '', standing: { ...work, since }, test: { ...tested, ended } });
    expect([placed(chat(ended)), reasonOf(chat(ended))?.change]).toEqual(['In review', { added: 20, removed: 4 }]);
    expect([placed(chat(later)), reasonOf(chat(later))?.text]).toEqual(['In progress', 'Ready to test']);
    // A ticket in review stays there, and says so.
    const task = { ...chat(later), ticket: 'b.PAY-1' };
    expect([placed(task, reviewed), reasonOf(task, reviewed)?.text]).toEqual(['In review', 'Ready to test']);
    // A check of Production is about work that a merge has.
    expect(placed(run('In review', { ticket: '', standing: work, test: { ...tested, environment: 'Production' } }))).toBe('In progress');
  });

  it('lets go of a chat that ended without an answer a day ago', () => {
    const chat = (status: string, hours: number) =>
      placed(run(status, { ticket: '', updated: new Date(Date.now() - hours * 3_600_000).toISOString() }));
    expect(chat('Failed', 23)).toBe('In progress, needs you');
    expect(chat('Failed', 25)).toBe('Done');
    expect(chat('Interrupted', 25)).toBe('Done');
    expect([chat('Stopped', 1), chat('Stopped', 25)]).toEqual(['In progress', 'Done']);
    // A question and an agent at work do not get old, and neither does a task with an open ticket.
    expect([chat('Needs you', 99), chat('Running', 99)]).toEqual(['In progress, needs you', 'In progress']);
    expect(placed(run('Failed', { updated: '2026-01-01T00:00:00Z' }), active)).toBe('In progress, needs you');
  });

  it('puts what needs the person first, and says so where a row stands alone', () => {
    const rows = ['Running', 'Needs you', 'Stopped', 'Failed'].map((status) => ({ run: run(status), issue: active }));
    expect(needsFirst([...rows, { issue: todo }]).map((row) => ('run' in row ? row.run.status : 'none'))).toEqual([
      ...['Needs you', 'Failed'],
      ...['Running', 'Stopped', 'none'],
    ]);
    expect(signOf(run('Needs you'), active)).toEqual(['circle-help', 'warning', 'Needs you']);
    expect(signOf(run('Failed'), closed)).toEqual(['circle-check', 'success', 'Done']);
    expect(signOf(undefined, reviewed)).toEqual(['git-pull-request', 'brand', 'In review']);
  });

  it('takes the run that says most about its task', () => {
    const [one, two] = [run('In review', { id: 'one' }), run('In review', { id: 'two' })];
    expect(present([])).toBeUndefined();
    expect(present([one, two])?.id).toBe('two');
    expect(present([one, two], 'one')?.id).toBe('one');
    expect(present([one, run('Running', { id: 'busy' }), two], 'one')?.id).toBe('busy');
    expect(present([run('Needs you', { id: 'asks' }), run('Running')])?.id).toBe('asks');
    // An attempt that failed says nothing about work that another run has finished.
    expect(present([one, run('Failed', { id: 'late' })])?.id).toBe('one');
    expect(present([one, run('Failed', { id: 'late' })], 'late')?.id).toBe('one');
    expect(present([run('Stopped', { id: 'early' }), run('Failed', { id: 'late' })], 'early')?.id).toBe('early');
    // A linked chat counts only while the ticket has no run of its own, unless it asks something.
    const chat = run('In review', { id: 'chat', ticket: '' });
    expect(present([one, chat])?.id).toBe('one');
    expect(present([chat])?.id).toBe('chat');
    expect(present([one, { ...chat, status: 'Needs you' }])?.id).toBe('chat');
  });

  it('takes a run as the core sends it, also without its folders or its times', () => {
    const bare = { checkouts: null, standing: undefined, updated: undefined, waits: undefined } as unknown as Partial<Worked>;
    for (const status of ['Running', 'Needs you', 'In review', 'Merged', 'Stopped', 'Failed', 'Interrupted', 'Later'])
      for (const issue of [undefined, todo, active, closed])
        for (const ticket of ['', 'b.PAY-1'])
          expect(() => reasonOf(run(status, { ...bare, ticket }), issue), `${status} ${ticket}`).not.toThrow();
  });

  it('says in a few words why a task stands where it stands', () => {
    const request = { id: 'q', connection: 'orders-dev', tool: 'sql_execute' };
    const asks = (waits: Worked['waits']) => reasonOf(run('Needs you', { waits }), active);
    const warning = (text: string, icon: string, badge?: string) => ({ text, tone: 'warning', icon, badge });
    const question = ['message-circle-question', 'Needs you'] as const;
    expect(asks({ since: '', question: 'How many retries?' })).toEqual(warning('How many retries?', ...question));
    expect(asks({ since: '', request })).toEqual(warning('Change orders-dev', 'hourglass', 'Needs you'));
    expect(asks({ since: '' })).toEqual(warning('Waiting for your answer', ...question));
    expect(reasonOf(run('Failed'), active)).toEqual(warning('Failed', 'circle-alert'));
    expect(reasonOf(run('Interrupted'), active)).toEqual(warning('Interrupted', 'circle-pause'));
    const steps = { done: 2, total: 4, now: 'Run the tests' };
    expect(reasonOf(run('Running', { steps }), active)).toEqual({ text: 'Step 3 of 4' });
    expect(reasonOf(run('Running', { steps: { done: 4, total: 4 } }), active)).toEqual({ text: 'Codex' });
    expect(reasonOf(run('Running'), active)).toEqual({ text: 'Codex' });
    expect(reasonOf(run('Stopped'), active)).toEqual(warning('Stopped', 'circle-pause'));
    const review = (standing: Worked['standing'], over: Partial<Worked> = {}, issue = reviewed) =>
      reasonOf(run('In review', { standing, ...over }), issue);
    expect(review({ ...work, failed: true })).toEqual(warning('Dev test failed', 'flask-conical'));
    expect(review(work)).toEqual({ text: '', change: { added: 20, removed: 4 } });
    expect(review({ ...work, committed: true })).toEqual(warning('Not merged yet', 'git-pull-request'));
    expect(review({ files: 0, added: 0, removed: 0, unread: true })?.tone).toBe('warning');
    expect(review(work, { checkouts })).toEqual({ text: 'PR #7' });
    expect(review(work, {}, active)).toEqual({ text: 'Ready to test', tone: 'success', icon: 'flask-conical' });
    // The next step is still the person's: a review, or the end.
    const success = (text: string, icon: string, badge?: string) => ({ text, tone: 'success', icon, badge });
    expect(review(work, { test: tested }, active)).toEqual(success('Ready for review', 'git-pull-request'));
    expect(review(work, { checkouts }, active)).toEqual(success('PR #7', 'git-pull-request', 'Ready for review'));
    // The agent knows whether its work needs a test, and whether it is finished.
    expect(review(work, { fits: ['merge', 'pull_request'] }, active)).toEqual(success('Ready for review', 'git-pull-request'));
    expect(review(work, { fits: ['test_on_dev', 'merge'] }, active)).toEqual(success('Ready to test', 'flask-conical'));
    const left = warning('Not finished yet', 'list-checks', 'Not finished');
    expect([review(work, { fits: [] }, active), review(work, { fits: [] })]).toEqual([left, left]);
    // These are about merged work, so they say nothing yet.
    expect(review(work, { fits: ['push', 'check_production'] }, active)?.text).toBe('Ready to test');
    expect(review({ files: 0, added: 0, removed: 0 }, { fits: [] }, active)).toEqual({ text: 'No changes' });
    expect(review({ files: 0, added: 0, removed: 0 }, {}, active)).toEqual({ text: 'No changes' });
    expect(review(undefined, {}, active)).toEqual({ text: 'No changes' });
    const folders = checkouts?.map(({ pull, ...checkout }) => checkout);
    expect(review(undefined, { checkouts: folders }, active)).toBeUndefined();
    expect(review({ files: 0, added: 0, removed: 0 }, {}, ticket('active', 'QA'))).toEqual({ text: 'QA' });
    // Closed work that no branch has is not forgotten.
    expect(review(work, {}, closed)).toEqual(warning('Not merged', 'git-pull-request'));
    expect(review({ files: 0, added: 0, removed: 0 }, {}, closed)).toBeUndefined();
    const landed = { files: 0, added: 0, removed: 0, into: ['main', 'develop'] };
    expect(reasonOf(run('Merged', { standing: landed }), active)).toEqual(success('Merged into main and develop', 'git-merge', 'Merged'));
    expect(reasonOf(run('Merged', { standing: landed }), closed)).toBeUndefined();
    // What Assist has left to the person says why, and what it goes on with asks for nothing.
    const held = 'The test passed. This changes payments, so you merge it.';
    expect(review(work, { assist: { held, yours: true } }, active)).toEqual(success(held, 'circle-check', 'Tested'));
    expect(review(work, { assist: { held: 'The last fixes changed nothing.' } }, active)).toEqual(
      warning('The last fixes changed nothing.', 'circle-pause', 'Needs you'),
    );
    const after = new Date(2026, 0, 2, 14, 35).toISOString();
    expect(reasonOf(run('Failed', { assist: { going: true, after, waits: 'Codex stopped with an error.' } }), active)).toEqual({ text: 'Goes on at 14:35' });
    // The word of the ticket system says more only when it is another one.
    expect(reasonOf(undefined, ticket('active', 'Ready for QA'))).toEqual({ text: 'Ready for QA' });
    expect(reasonOf(undefined, ticket('active', 'in review'))).toBeUndefined();
    expect(reasonOf(undefined, todo)).toBeUndefined();
  });
});

describe('The next status of a ticket', () => {
  const [before, since, after] = ['2026-01-01T09:00:00Z', '2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'];
  const step = (name: string, phase: Issue['phase'] = 'active') => ({ id: name, name, phase });
  const steps = [step('To Do', 'todo'), step('In Progress'), step('In Review'), step('Done', 'done')];
  const issue = (status: string, phase: Issue['phase'] = 'active', over: Partial<Issue> = {}) =>
    ({ source: 'jira', id: 'b.PAY-1', status, phase, revision: after, transitions: steps, ...over }) as Issue;
  const finished = run('In review', { standing: { ...work, since } });
  const next = (one: Worked, at: Issue) => {
    const found = suggested(one, at);
    return found && (found.back ? 'back to ' : '') + found.name;
  };

  it('leads finished work to its review, before and after its test', () => {
    const at = issue('In Progress');
    expect([next(finished, at), next({ ...finished, test: tested }, at), next({ ...finished, checkouts }, at)]).toEqual(Array(3).fill('In Review'));
    expect(next(run('Merged'), at)).toBe('In Review');
    // The ticket did not move at the start.
    expect([next(finished, issue('To Do', 'todo')), next(run('Merged'), issue('To Do', 'todo'))]).toEqual(['In Progress', 'In Review']);
  });
  it('asks nobody to review what the agent has not finished', () => {
    const left = { ...finished, fits: [] };
    expect(next(left, issue('In Progress'))).toBeUndefined();
    expect(next(left, issue('To Do', 'todo'))).toBe('In Progress');
    expect(next(left, issue('In Review', 'active', { revision: before }))).toBe('back to In Progress');
    expect(next({ ...finished, fits: ['merge'] }, issue('In Progress'))).toBe('In Review');
    // Somebody has merged it all the same.
    expect(next({ ...left, status: 'Merged' }, issue('In Progress'))).toBe('In Review');
  });
  it('leads back only what the agent has changed since', () => {
    expect(next(finished, issue('In Review'))).toBeUndefined();
    expect(next(finished, issue('In Review', 'active', { revision: before }))).toBe('back to In Progress');
    // It was tested again, and a merge has the last change.
    expect(next({ ...finished, test: { ...tested, ended: after } }, issue('In Review', 'active', { revision: before }))).toBeUndefined();
    expect(next({ ...run('Merged'), standing: { ...work, since } }, issue('In Review', 'active', { revision: before }))).toBeUndefined();
    // A comment on a closed ticket says nothing about when it was closed.
    expect(next(finished, issue('Done', 'done', { moved: before }))).toBe('back to In Progress');
    expect(next(finished, issue('Done', 'done', { moved: after }))).toBeUndefined();
  });
  it('names a status of the team, and guesses none', () => {
    const at = (names: string[], status = 'In Progress') => next(finished, issue(status, 'active', { transitions: names.map((name) => step(name)) }));
    expect(at(['Testing', 'Code Review'])).toBe('Code Review');
    expect(at(['Blocked', 'Ready for QA'])).toBe('Ready for QA');
    expect(at(['Blocked'])).toBeUndefined();
    expect(at(['Ready for release'])).toBeUndefined();
    expect(at(['Ready for release', 'Ready for QA'])).toBe('Ready for QA');
    expect(at(['In Review'], 'Ready for release')).toBeUndefined();
    const workflow = new Map([['control', 'review'], ['salida', 'release']] as const);
    const mapped = issue('In Progress', 'active', { workflow, transitions: [step('Salida'), step('Control')] });
    expect(next(finished, mapped)).toBe('Control');
    expect(next(finished, { ...mapped, status: 'Control' })).toBeUndefined();
    const late = (names: string[]) => next(finished, issue('QA', 'active', { revision: before, transitions: names.map((name) => step(name)) }));
    expect([late(['In Development']), late(['In Development', 'Blocked'])]).toEqual(['back to In Development', undefined]);
  });
  it('says nothing while nothing is finished, and nothing about an issue on GitHub', () => {
    const at = issue('In Progress');
    for (const status of ['Running', 'Needs you', 'Failed', 'Stopped']) expect(next({ ...finished, status }, at), status).toBeUndefined();
    expect(next(run('In review', { standing: { files: 0, added: 0, removed: 0 } }), at)).toBeUndefined();
    expect(next(finished, issue('Open', 'todo', { source: 'github' }))).toBeUndefined();
  });
  it('knows the open tickets of merged work', () => {
    const [one, two] = [issue('In Review'), issue('Done', 'done')];
    expect(unclosed([{ run: run('Merged'), issue: one }, { run: run('Merged'), issue: two }, { run: finished, issue: one }, { issue: one }])).toEqual([one]);
  });
});
