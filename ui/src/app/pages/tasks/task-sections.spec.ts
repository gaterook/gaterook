import { Issue, IssueSprint } from '../../core/api/development.api';
import { ISSUE } from '../task/task.fixtures';
import { openSprint, sectionOf, sectionView, sprintGroups, sprintProjects, sprintWhen } from './task-sections';

const sprint = (id: string, state: IssueSprint['state'], startDate: string | null, endDate: string | null = null): IssueSprint =>
  ({ id, name: `PAY Sprint ${id}`, state, startDate, endDate });
const CURRENT = sprint('14', 'active', '2026-10-12T08:00:00Z', '2026-10-23T17:00:00Z');
const NEXT = sprint('15', 'future', '2026-10-26T08:00:00Z', '2026-11-06T17:00:00Z');
const LATER = sprint('16', 'future', '2026-11-09T08:00:00Z');
const todo = (key: string, more: Partial<Issue> = {}): Issue =>
  ({ ...ISSUE, key, title: key, status: 'To Do', statusCategory: 'new', ...more });

describe('sectionView', () => {
  it('names a section, opens All otherwise and keeps links from before the sections', () => {
    expect(['work', 'review', 'next', 'later', 'done', 'open'].map(sectionView)).toEqual(['work', 'review', 'next', 'later', 'done', 'open']);
    expect(sectionView('todo')).toBe('next');
    expect(sectionView('progress')).toBe('work');
    expect(sectionView(undefined)).toBe('open');
    expect(sectionView('anything')).toBe('open');
  });
});

describe('openSprint', () => {
  it('takes the running sprint, else the next to start, and leaves closed ones as history', () => {
    expect(openSprint(todo('PAY-1', { sprints: [NEXT, sprint('13', 'closed', '2026-09-28T08:00:00Z'), CURRENT] }))).toBe(CURRENT);
    expect(openSprint(todo('PAY-2', { sprints: [LATER, NEXT] }))).toBe(NEXT);
    expect(openSprint(todo('PAY-3', { sprints: [sprint('13', 'closed', null)] }))).toBeNull();
    expect(openSprint(todo('PAY-4'))).toBeNull();
  });
});

describe('sectionOf', () => {
  const planned = sprintProjects([todo('PAY-1', { sprints: [CURRENT] })]);

  it('puts started work in work and review statuses in review, whatever their sprint', () => {
    expect(sectionOf({ ...ISSUE, sprints: [NEXT] }, false, planned)).toBe('work');
    expect(sectionOf({ ...ISSUE, status: 'Ready for QA', sprints: [NEXT] }, false, planned)).toBe('review');
    expect(sectionOf({ ...ISSUE, status: 'Unavailable', statusCategory: null }, false, planned)).toBe('work');
    expect(sectionOf({ ...ISSUE, status: 'Done', statusCategory: 'done' }, true, planned)).toBe('done');
  });

  it('puts a task an agent works on or that waits for you in work, whatever its status says', () => {
    expect(sectionOf(todo('PAY-2', { sprints: [NEXT] }), true, planned)).toBe('work');
    expect(sectionOf({ ...ISSUE, status: 'In review' }, true, planned)).toBe('work');
  });

  it('puts what is left to do in a current sprint up next, and a later sprint later', () => {
    expect(sectionOf(todo('PAY-2', { sprints: [CURRENT] }), false, planned)).toBe('next');
    expect(sectionOf(todo('PAY-3', { sprints: [NEXT] }), false, planned)).toBe('later');
  });

  it('keeps tasks without a sprint up next in projects without sprints, and in the backlog of those with them', () => {
    expect(sectionOf(todo('PAY-4'), false, planned)).toBe('later');
    expect(sectionOf(todo('WEB-4', { projectKey: 'WEB' }), false, planned)).toBe('next');
    // The same project key on another site is another project.
    expect(sectionOf(todo('PAY-5', { connectionId: 'tc_2' }), false, planned)).toBe('next');
    expect(sectionOf(todo('PAY-6'), false, new Set())).toBe('next');
  });
});

describe('sprintGroups', () => {
  it('lists sprints by their dates, then the tasks in none, keeping the order of each one\'s tasks', () => {
    const rows = [
      todo('WEB-1', { projectKey: 'WEB', projectName: 'Web' }), todo('PAY-2', { sprints: [LATER] }),
      todo('PAY-3', { sprints: [NEXT] }), todo('PAY-4', { sprints: [NEXT] }), todo('ORD-5', { projectKey: 'ORD', projectName: 'Orders' }),
    ].map(issue => ({ issue }));
    expect(sprintGroups('later', rows).map(group => [group.kind, group.sprint?.name ?? null, group.rows.map(row => row.issue.key), group.projects]))
      .toEqual([
        ['sprint', 'PAY Sprint 15', ['PAY-3', 'PAY-4'], ['Payments']],
        ['sprint', 'PAY Sprint 16', ['PAY-2'], ['Payments']],
        ['backlog', null, ['WEB-1', 'ORD-5'], ['Web', 'Orders']],
      ]);
    expect(sprintGroups('next', [{ issue: todo('WEB-1', { projectKey: 'WEB' }) }])[0].kind).toBe('no-sprint');
  });

  it('keeps sprints of two sites apart even when their ids match', () => {
    const rows = [todo('PAY-1', { sprints: [CURRENT] }), todo('PAY-1', { connectionId: 'tc_2', sprints: [CURRENT] })]
      .map(issue => ({ issue }));
    expect(sprintGroups('next', rows)).toHaveLength(2);
  });
});

describe('sprintWhen', () => {
  const date = (iso: string) => iso.slice(5, 10);
  const at = (day: string) => new Date(`${day}T14:30:00`).getTime();

  it('counts a running sprint\'s days left by this computer\'s days', () => {
    const ends = sprint('14', 'active', '2026-10-12T08:00:00', '2026-10-23T09:00:00');
    expect(sprintWhen(ends, at('2026-10-20'), date)).toBe('Ends in 3 days');
    expect(sprintWhen(ends, at('2026-10-22'), date)).toBe('Ends tomorrow');
    expect(sprintWhen(ends, at('2026-10-23'), date)).toBe('Ends today');
    expect(sprintWhen(ends, at('2026-10-24'), date)).toBe('Ended 10-23');
    expect(sprintWhen(sprint('14', 'active', null), at('2026-10-24'), date)).toBe('Running');
  });

  it('says when a later sprint starts', () => {
    expect(sprintWhen(NEXT, at('2026-10-22'), date)).toBe('Starts 10-26');
    expect(sprintWhen(sprint('17', 'future', null), at('2026-10-22'), date)).toBe('Not started');
  });
});
