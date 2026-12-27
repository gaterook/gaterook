import { describe, expect, it } from 'vitest';
import type { Issue } from '../tickets/tickets-store';
import { groupOf, needsYou, present, reasonOf, stageOf, type Worked } from './stages';

const run = (status: string, over: Partial<Worked> = {}): Worked => ({
  ...{ id: 'r', status, agent: 'codex', ticket: 'b.PAY-1' },
  ...over,
});
const ticket = (phase: Issue['phase'], status: string) => ({ phase, status });
const [todo, active, closed] = [ticket('todo', 'To Do'), ticket('active', 'In Progress'), ticket('done', 'Done')];
const work = { files: 2, added: 20, removed: 4 };

describe('The stage of a task', () => {
  it.each<[what: string, run: Worked | undefined, issue: Pick<Issue, 'phase' | 'status'> | undefined, group: string]>([
    // Without a run the ticket system knows best.
    ['a new ticket', undefined, todo, 'To do'],
    ['a ticket that somebody works on', undefined, active, 'In progress'],
    ['a ticket in a review of the team', undefined, ticket('active', 'Code Review'), 'In review'],
    ['a ticket that waits for a test', undefined, ticket('active', 'Ready for QA'), 'In review'],
    ['a closed ticket', undefined, closed, 'Done'],
    ['an agent at work', run('Running'), todo, 'In progress'],
    ['a question of the agent', run('Needs you'), active, 'Needs you'],
    ['a run that failed', run('Failed'), active, 'Needs you'],
    ['a run that was cut off', run('Interrupted'), active, 'Needs you'],
    // The person who stopped it knows about it.
    ['a run that the person stopped', run('Stopped'), active, 'In progress'],
    ['finished work', run('In review', { standing: work }), active, 'In review'],
    ['finished work whose test on Dev failed', run('In review', { standing: { ...work, failed: true } }), active, 'Needs you'],
    ['merged work', run('Merged', { standing: { ...work, files: 0, into: ['main'] } }), active, 'Merged'],
    ['merged work of a closed ticket', run('Merged'), closed, 'Done'],
    // Work that no branch has is not over, whatever the ticket says.
    ['finished work of a closed ticket', run('In review', { standing: work }), closed, 'In review'],
    ['an answer without changes, on a closed ticket', run('In review'), closed, 'Done'],
    ['a stopped run of a closed ticket', run('Stopped'), closed, 'Done'],
    ['a failed run of a closed ticket', run('Failed'), closed, 'Done'],
    ['an agent at work on a closed ticket', run('Running'), closed, 'In progress'],
    // A test asks for no new work.
    ['work under test', run('Running', { test: { environment: 'Dev', state: 'running', done: 0, total: 3 } }), active, 'In review'],
    ['merged work under test', run('Running', { test: { environment: 'Production', state: 'running', done: 0, total: 3 } }), active, 'Merged'],
    ['a chat with its answer', run('In review', { ticket: '' }), undefined, 'Done'],
    ['a chat with changes', run('In review', { ticket: '', standing: work }), undefined, 'In review'],
    ['a chat whose changes are merged', run('Merged', { ticket: '' }), undefined, 'Done'],
    ['an answered chat about a ticket', run('In review', { ticket: '' }), active, 'In progress'],
  ])('puts %s under its group', (_what, run, issue, group) => {
    expect(groupOf(run, issue)).toBe(group);
  });

  it('lets go of a chat that ended without an answer a day ago', () => {
    const chat = (status: string, hours: number) =>
      groupOf(run(status, { ticket: '', updated: new Date(Date.now() - hours * 3_600_000).toISOString() }));
    expect(chat('Failed', 23)).toBe('Needs you');
    expect(chat('Failed', 25)).toBe('Done');
    expect(chat('Interrupted', 25)).toBe('Done');
    expect([chat('Stopped', 1), chat('Stopped', 25)]).toEqual(['In progress', 'Done']);
    // A question and an agent at work do not get old, and neither does a task with an open ticket.
    expect([chat('Needs you', 99), chat('Running', 99)]).toEqual(['Needs you', 'In progress']);
    expect(groupOf(run('Failed', { updated: '2026-01-01T00:00:00Z' }), active)).toBe('Needs you');
  });

  it('names the stage under what waits for the person', () => {
    expect(stageOf(run('Needs you'), active)).toBe('In progress');
    expect(stageOf(run('In review', { standing: { ...work, failed: true } }), active)).toBe('In review');
    expect(needsYou(undefined)).toBe(false);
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
    expect(asks({ since: '', question: 'How many retries?' })).toEqual({ text: 'How many retries?', warns: true });
    expect(asks({ since: '', request })).toEqual({ text: 'Change orders-dev', warns: true });
    expect(asks({ since: '' })?.text).toBe('Waiting for your answer');
    expect(reasonOf(run('Failed'), active)).toEqual({ text: 'Failed', warns: true });
    const steps = { done: 2, total: 4, now: 'Run the tests' };
    expect(reasonOf(run('Running', { steps }), active)).toEqual({ text: 'Step 3 of 4', short: '3/4' });
    expect(reasonOf(run('Running', { steps: { ...steps, done: 4 } }), active)?.short).toBe('4/4');
    expect(reasonOf(run('Running'), active)).toEqual({ text: 'Codex' });
    expect(reasonOf(run('Stopped'), active)).toEqual({ text: 'Stopped', warns: true });
    const review = (standing: Worked['standing'], over: Partial<Worked> = {}) =>
      reasonOf(run('In review', { standing, ...over }), active);
    expect(review({ ...work, failed: true })?.text).toBe('Dev test failed');
    expect(review(work)).toEqual({ text: '', change: { added: 20, removed: 4 } });
    expect(review({ ...work, committed: true })).toEqual({ text: 'Not merged yet', warns: true });
    expect(review({ files: 0, added: 0, removed: 0, unread: true })?.warns).toBe(true);
    const checkouts = [{ id: 'api', name: 'API', base: 'main', branch: 'update/r', direct: false, merged: false, pull: 7 }];
    expect(review(work, { checkouts })).toEqual({ text: 'PR #7', short: '#7' });
    const landed = { files: 0, added: 0, removed: 0, into: ['main', 'develop'] };
    expect(reasonOf(run('Merged', { standing: landed }), active)?.text).toBe('in main and develop');
    // The word of the ticket system says more only when it is another one.
    expect(reasonOf(undefined, ticket('active', 'Ready for QA'))).toEqual({ text: 'Ready for QA' });
    expect(reasonOf(undefined, ticket('active', 'in review'))).toBeUndefined();
    expect(reasonOf(undefined, todo)).toBeUndefined();
  });
});
