import { describe, expect, it } from 'vitest';
import type { Issue } from '../tickets/tickets-store';
import { needsFirst, needsYou, present, reasonOf, signOf, stageOf, type Worked } from './stages';

const run = (status: string, over: Partial<Worked> = {}): Worked => ({
  ...{ id: 'r', status, agent: 'codex', ticket: 'b.PAY-1' },
  ...over,
});
const ticket = (phase: Issue['phase'], status: string, moved?: string) => ({ phase, status, moved });
const [todo, active, closed] = [ticket('todo', 'To Do'), ticket('active', 'In Progress'), ticket('done', 'Done')];
const reviewed = ticket('active', 'In Review');
const work = { files: 2, added: 20, removed: 4 };
const tested = { environment: 'Dev', state: 'passed', done: 3, total: 3 } as const;
const checkouts = [{ id: 'api', name: 'API', base: 'main', branch: 'update/r', direct: false, merged: false, pull: 7 }];

/** The stage, and whether the task needs the person there. */
const placed = (run?: Worked, issue?: Pick<Issue, 'phase' | 'status' | 'moved'>) =>
  stageOf(run, issue) + (needsYou(run, issue) ? ', needs you' : '');

describe('The stage of a task', () => {
  it.each<[what: string, run: Worked | undefined, issue: Pick<Issue, 'phase' | 'status' | 'moved'> | undefined, place: string]>([
    // Without a run the ticket system knows best.
    ['a new ticket', undefined, todo, 'To do'],
    ['a ticket that somebody works on', undefined, active, 'In progress'],
    ['a ticket in a review of the team', undefined, ticket('active', 'Code Review'), 'In review'],
    ['a ticket that waits for a test', undefined, ticket('active', 'Ready for QA'), 'In review'],
    ['a ticket under test', undefined, ticket('active', 'Testing'), 'In review'],
    ['a ticket about something else', undefined, ticket('active', 'Latest changes'), 'In progress'],
    ['a closed ticket', undefined, closed, 'Done'],
    ['an agent at work', run('Running'), todo, 'In progress'],
    // It keeps its stage when it needs the person.
    ['a question of the agent', run('Needs you'), active, 'In progress, needs you'],
    ['a question during a review', run('Needs you'), reviewed, 'In review, needs you'],
    ['a question on a closed ticket', run('Needs you'), closed, 'In progress, needs you'],
    ['a run that failed', run('Failed'), active, 'In progress, needs you'],
    ['a run that was cut off', run('Interrupted'), active, 'In progress, needs you'],
    // The person who stopped it knows about it.
    ['a run that the person stopped', run('Stopped'), active, 'In progress'],
    ['a run that the person stopped during a review', run('Stopped'), reviewed, 'In review'],
    // Work is in progress until its test begins, and Jira says so.
    ['finished work that nobody tests yet', run('In review', { standing: work }), active, 'In progress'],
    ['finished work in a review', run('In review', { standing: work }), reviewed, 'In review'],
    ['finished work that the team tests', run('In review', { standing: work }), ticket('active', 'QA'), 'In review'],
    ['work that somebody took back from a review', run('In review', { standing: work, test: tested }), active, 'In progress'],
    ['an agent that goes on during a review', run('Running'), reviewed, 'In review'],
    ['an agent that goes on after a pull request', run('Running', { checkouts }), ticket('todo', 'Open'), 'In progress'],
    ['finished work whose test on Dev failed', run('In review', { standing: { ...work, failed: true } }), reviewed, 'In review, needs you'],
    // GitHub has no status for a review, so the run says whether one has begun.
    ['finished work on an open issue', run('In review', { standing: work }), ticket('todo', 'Open'), 'In progress'],
    ['tested work on an open issue', run('In review', { standing: work, test: tested }), ticket('todo', 'Open'), 'In review'],
    ['work with a pull request', run('In review', { standing: work, checkouts }), ticket('todo', 'Open'), 'In review'],
    ['merged work', run('Merged', { standing: { ...work, files: 0, into: ['main'] } }), active, 'Merged'],
    ['merged work of a closed ticket', run('Merged'), closed, 'Done'],
    // The team has the last word about the end of a task.
    ['finished work of a closed ticket', run('In review', { standing: work }), closed, 'Done'],
    ['a failed test of a closed ticket', run('In review', { standing: { ...work, failed: true } }), closed, 'Done'],
    ['an answer without changes, on a closed ticket', run('In review'), closed, 'Done'],
    ['a stopped run of a closed ticket', run('Stopped'), closed, 'Done'],
    ['a failed run of a closed ticket', run('Failed'), closed, 'Done'],
    ['an agent at work on a closed ticket', run('Running'), closed, 'In progress'],
    // A test asks for no new work.
    ['work under test', run('Running', { test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }), active, 'In review'],
    ['merged work under test', run('Running', { test: { environment: 'Production', state: 'running', done: 0, total: 3 } }), active, 'Merged'],
    ['a chat with its answer', run('In review', { ticket: '' }), undefined, 'Done'],
    ['a chat with changes', run('In review', { ticket: '', standing: work }), undefined, 'In progress'],
    ['a chat whose changes were tested', run('In review', { ticket: '', standing: work, test: tested }), undefined, 'In review'],
    ['a chat whose changes are merged', run('Merged', { ticket: '' }), undefined, 'Done'],
    ['an answered chat about a ticket', run('In review', { ticket: '' }), active, 'In progress'],
  ])('puts %s into its stage', (_what, run, issue, place) => {
    expect(placed(run, issue)).toBe(place);
  });

  it('follows the ticket when somebody has moved it after the work', () => {
    const [before, since, after] = ['2026-01-01T09:00:00Z', '2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'];
    const finished = run('In review', { standing: { ...work, since } });
    const merged = run('Merged', { standing: { ...work, files: 0, into: ['main'], since } });
    const failed = run('Failed', { updated: since });
    const at = (one: Worked, phase: Issue['phase'], status: string, moved: string) => placed(one, ticket(phase, status, moved));
    expect(at(finished, 'done', 'Done', after)).toBe('Done');
    // The agent has changed something in a closed task, and that has to be seen.
    expect(at(finished, 'done', 'Done', before)).toBe('In progress');
    expect(at(run('In review', { standing: { ...work, since }, test: { ...tested, ended: after } }), 'done', 'Done', before)).toBe('In review');
    expect(at(finished, 'todo', 'To Do', after)).toBe('To do');
    expect(at(finished, 'todo', 'To Do', before)).toBe('In progress');
    expect([at(failed, 'todo', 'To Do', after), at(failed, 'todo', 'To Do', before)]).toEqual(['To do', 'In progress, needs you']);
    // Only merged work can be opened again. The agent decides what is in progress before that.
    expect([at(merged, 'active', 'In Progress', after), at(merged, 'active', 'QA', after)]).toEqual(['In progress', 'In review']);
    expect(at(merged, 'active', 'In Review', before)).toBe('Merged');
    expect(at(failed, 'active', 'In Progress', after)).toBe('In progress, needs you');
    // Nobody is taken away from an agent at work or from its question.
    expect([at(run('Running'), 'done', 'Done', after), at(run('Needs you'), 'todo', 'To Do', after)]).toEqual([
      'In progress',
      'In progress, needs you',
    ]);
    // A test changes nothing, so a closed task stays closed meanwhile.
    const testing = run('Running', { standing: { ...work, since }, test: { ...tested, state: 'running' } });
    expect([at(testing, 'done', 'Done', after), at(testing, 'active', 'In Progress', before)]).toEqual(['Done', 'In review']);
    // A ticket that was made for a chat says nothing about the work before it.
    expect(at({ ...finished, ticket: '' }, 'todo', 'To Do', after)).toBe('In progress');
  });

  it('asks for another test once the agent has changed tested work', () => {
    const [ended, later] = ['2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'];
    const chat = (since: string) => run('In review', { ticket: '', standing: { ...work, since }, test: { ...tested, ended } });
    expect([placed(chat(ended)), reasonOf(chat(ended))?.change]).toEqual(['In review', { added: 20, removed: 4 }]);
    expect([placed(chat(later)), reasonOf(chat(later))?.text]).toEqual(['In progress', 'Ready to test']);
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
    // This team has no status for a review, so the ticket is in progress during the test and after it.
    expect(review(work, { test: tested }, active)).toEqual({ text: '', change: { added: 20, removed: 4 } });
    expect(review({ files: 0, added: 0, removed: 0 }, {}, active)).toEqual({ text: 'No changes' });
    expect(review(undefined, {}, active)).toEqual({ text: 'No changes' });
    const folders = checkouts?.map(({ pull, ...checkout }) => checkout);
    expect(review(undefined, { checkouts: folders }, active)).toBeUndefined();
    expect(review({ files: 0, added: 0, removed: 0 }, {}, ticket('active', 'QA'))).toEqual({ text: 'QA' });
    // Closed work that no branch has is not forgotten.
    expect(review(work, {}, closed)).toEqual(warning('Not merged', 'git-pull-request'));
    expect(review({ files: 0, added: 0, removed: 0 }, {}, closed)).toBeUndefined();
    const landed = { files: 0, added: 0, removed: 0, into: ['main', 'develop'] };
    expect(reasonOf(run('Merged', { standing: landed }), active)?.text).toBe('in main and develop');
    const again = ticket('active', 'In Progress', '2026-01-02T00:00:00Z');
    expect(reasonOf(run('Merged', { standing: { ...landed, since: '2026-01-01T00:00:00Z' } }), again)).toEqual({ text: 'Opened again' });
    // The word of the ticket system says more only when it is another one.
    expect(reasonOf(undefined, ticket('active', 'Ready for QA'))).toEqual({ text: 'Ready for QA' });
    expect(reasonOf(undefined, ticket('active', 'in review'))).toBeUndefined();
    expect(reasonOf(undefined, todo)).toBeUndefined();
  });
});
