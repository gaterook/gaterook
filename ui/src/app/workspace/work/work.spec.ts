import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relevant, type Project, type Run } from '../model';
import { initials } from '../tickets/ticket-icons';
import type { Binding, Issue } from '../tickets/tickets-store';
import {
  githubSummary,
  jiraSummary,
  repositoriesFor,
  repositoriesOf,
  scopesOf,
  sourcesOf,
} from './sources';
import { age, found, placeOf, placeOfRun, undecided, waitingOf, wordsOf, workOf } from './work';

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id.toUpperCase(),
  folders: [id],
  sources: [],
  assignee: '',
  status: '',
  keyword: '',
  memory: '',
  revision: 1,
  ...over,
});
const issue = (key: string, over: Partial<Issue> = {}): Issue => ({
  id: 'b.' + key,
  source: 'jira',
  scope: 'PAY',
  key,
  title: 'Retry refunds',
  status: 'To do',
  type: 'Bug',
  phase: 'todo',
  revision: '2026-01-01T00:00:00Z',
  ...over,
});
const run = (id: string, over: Partial<Run> = {}): Run => ({
  id,
  title: id,
  ticket: '',
  linked: '',
  project: '',
  agent: 'codex',
  model: '',
  effort: '',
  mode: 'manual',
  status: 'Done',
  revision: 1,
  branch: '',
  base: '',
  repository: '',
  tokens: 0,
  updated: '2026-01-01T00:00:00Z',
  ...over,
});
const binding = (provider: 'jira' | 'github', scopes: string[]): Binding => ({
  id: provider,
  provider,
  host: 'example',
  account: 'Sam',
  scopes,
  checked: '',
  pending: false,
});

describe('A suggested task', () => {
  const jira = { ...project('pay'), sources: ['jira:PAY', 'github:example/api'] };

  it('comes from a source of the project', () => {
    expect(relevant(issue('PAY-1'), jira)).toBe(true);
    expect(relevant(issue('WEB-1', { scope: 'WEB' }), jira)).toBe(false);
    expect(relevant(issue('PAY-1', { source: 'github' }), jira)).toBe(false);
  });
  it('fits every filter of the Jira projects', () => {
    const mine = { ...jira, assignee: 'You', status: 'To do', keyword: ' REFUND ' };
    expect(relevant(issue('PAY-1', { assignees: ['Alex', 'You'] }), mine)).toBe(true);
    expect(relevant(issue('PAY-1', { assignees: ['Alex'] }), mine)).toBe(false);
    expect(relevant(issue('PAY-1'), mine)).toBe(false);
    expect(relevant(issue('PAY-1'), { ...mine, assignee: 'Unassigned' })).toBe(true);
    expect(relevant(issue('PAY-1', { assignees: ['You'], status: 'Done' }), mine)).toBe(false);
    expect(relevant(issue('PAY-1', { assignees: ['You'], title: 'Export' }), mine)).toBe(false);
  });
  it('has the keyword in its key, its title, one label or one component', () => {
    const word = (keyword: string) => ({ ...jira, keyword });
    const one = issue('PAY-7', { labels: ['back', 'end'], components: ['Ledger'] });
    expect(relevant(one, word('pay-7'))).toBe(true);
    expect(relevant(one, word('ledger'))).toBe(true);
    expect(relevant(one, word('back'))).toBe(true);
    expect(relevant(one, word('back end'))).toBe(false);
  });
  it('needs no filter when it comes from GitHub', () => {
    const narrow = { ...jira, assignee: 'You', status: 'To do', keyword: 'ledger' };
    const one = issue('api#1', { source: 'github', scope: 'example/api', status: 'Open' });
    expect(relevant(one, narrow)).toBe(true);
    expect(relevant({ ...one, scope: 'example/tools' }, narrow)).toBe(false);
  });
});

describe('Task sources', () => {
  const bindings = [binding('jira', ['PAY', 'OPS']), binding('github', ['acme/web', 'other/web'])];

  it('belong to one system', () => {
    const { sources } = project('p', { sources: ['jira:PAY', 'github:acme/web'] });
    expect(sourcesOf({ sources }, 'jira')).toEqual(['PAY']);
    expect(sourcesOf({ sources }, 'github')).toEqual(['acme/web']);
    expect(scopesOf([...bindings, binding('jira', ['PAY'])], 'jira')).toEqual(['PAY', 'OPS']);
  });
  it('go by the remote of a folder, and by its name only without one', () => {
    const names = { one: 'web', two: 'Web', three: 'docs' };
    const scopes = ['acme/web', 'other/web'];
    const from = (origins: [string, string][]) =>
      repositoriesFor(['one'], names, new Map(origins), scopes);
    expect(from([['one', 'Acme/Web']])).toEqual(['acme/web']);
    // A fork of somebody else is not the connected repository.
    expect(from([['one', 'fork/web']])).toEqual([]);
    expect(from([])).toEqual(scopes);
    expect(repositoriesFor(['one', 'two', 'three'], names, new Map(), scopes)).toEqual(scopes);
  });
  it('keep a chosen repository that no folder comes from', () => {
    const own = project('p', {
      folders: ['one'],
      sources: ['github:other/web', 'github:gone/web'],
    });
    const origins = new Map([['one', 'acme/web']]);
    expect(repositoriesOf(own, { one: 'web' }, origins, bindings)).toEqual([
      'acme/web',
      'other/web',
    ]);
  });
  it('fit into one line each', () => {
    const narrow = project('p', {
      sources: ['jira:PAY', 'jira:OLD'],
      assignee: 'You',
      status: 'To do',
      keyword: 'refund',
    });
    expect(jiraSummary(narrow, bindings)).toBe(
      'PAY, OLD (paused) · Assigned to me · To do · “refund”',
    );
    expect(jiraSummary(project('p'), bindings)).toBe('Choose projects');
    expect(githubSummary(project('p'), []).label).toBe('No matching repos');
    expect(githubSummary(project('p'), ['acme/web', 'acme/api'])).toEqual({
      label: '0 of 2 repos',
      hint: 'Choose repositories',
    });
    const chosen = project('p', { sources: ['github:acme/web'] });
    expect(githubSummary(chosen, ['acme/web'])).toEqual({
      label: '1 of 1 repo · web',
      hint: 'acme/web',
    });
  });
});

describe('A list of work', () => {
  const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`;

  it('puts first what the person started or continued last', () => {
    const list = workOf([
      run('busy', { asked: at(1), updated: at(50) }),
      run('answered', { asked: at(9), updated: at(9) }),
      // Its messages have no time yet.
      run('old', { updated: at(5) }),
      run('second', { ticket: 'b.PAY-1', asked: at(2), updated: at(30) }),
      run('first', { ticket: 'b.PAY-1', asked: at(7), updated: at(8) }),
    ]);
    expect(list.map(({ id }) => id)).toEqual(['answered', 'b.PAY-1', 'old', 'busy']);
    const ticket = list[1];
    expect([ticket.run.id, ticket.updated]).toEqual(['first', Date.parse(at(30))]);
  });
  it('shows the run that waits, then the one at work, then the one opened last', () => {
    const ticket = 'b.PAY-1';
    const runs = [run('one', { ticket }), run('two', { ticket })];
    const shown = (list: Run[], opened?: string) =>
      workOf(list, new Map(opened ? [[ticket, opened]] : [])).map((entry) => entry.run.id);
    expect(shown(runs)).toEqual(['two']);
    expect(shown(runs, 'one')).toEqual(['one']);
    const busy = [...runs, run('three', { ticket, status: 'Running' })];
    expect(shown(busy, 'one')).toEqual(['three']);
    expect(shown([...busy, run('four', { ticket, status: 'Needs you' })], 'one')).toEqual(['four']);
  });
  it('has each ticket and chat that waits for the person once, the longest wait first', () => {
    const waiting = (id: string, minute: number, over: Partial<Run> = {}) =>
      run(id, {
        status: 'Needs you',
        updated: at(59 - minute),
        waits: { since: at(minute) },
        ...over,
      });
    const runs = [
      waiting('chat', 9),
      waiting('later', 8, { ticket: 'b.PAY-1' }),
      waiting('first', 2, { ticket: 'b.PAY-1' }),
      run('works', { status: 'Running' }),
      waiting('lost', 1, { ticket: 'x.OPS-1' }),
    ];
    const ids = (list: readonly Run[]) => list.map((r) => r.id);
    expect(ids(waitingOf(runs))).toEqual(['lost', 'first', 'chat']);
    expect(ids(runs)).toEqual(['chat', 'later', 'first', 'works', 'lost']);
    // GRAI declines a request on its own when its time is over, so that one cannot wait.
    const held = (deadline?: string) => ({
      since: at(20),
      request: { id: 'q', connection: 'orders-dev', tool: 'sql_execute', deadline },
    });
    const requests = [
      ...runs,
      waiting('soon', 0, { waits: held(at(25)) }),
      waiting('open', 0, { waits: held() }),
      waiting('sooner', 0, { waits: held(at(24)) }),
    ];
    expect(ids(waitingOf(requests))).toEqual(['sooner', 'soon', 'lost', 'first', 'chat', 'open']);
  });
  it('leaves out what stands in the list above, unless another run is in work', () => {
    const ask = (id: string, over: Partial<Run>) => run(id, { status: 'Needs you', ...over });
    const [one, two] = [ask('one', { ticket: 'b.PAY-1' }), ask('two', { ticket: 'b.PAY-2' })];
    const runs = [
      one,
      ask('again', { ticket: 'b.PAY-1' }),
      two,
      run('stopped', { ticket: 'b.PAY-2', status: 'Stopped' }),
      run('works', { ticket: 'b.PAY-2', status: 'Running' }),
      ask('lost', { ticket: 'x.OPS-1' }),
    ];
    const shown = (opened: [string, string][]) =>
      workOf(runs, new Map(opened), [one, two]).map((entry) => entry.run.id);
    expect(shown([])).toEqual(['works', 'lost']);
    // The run that the person opened last does not hide the one at work.
    expect(shown([['b.PAY-2', 'stopped']])).toEqual(['works', 'lost']);
  });
  it('has work that ended without a result and work whose test failed among what waits', () => {
    const failed = { files: 1, added: 1, removed: 0, failed: true };
    const ids = (list: readonly Run[]) => list.map((r) => r.id);
    // A chat that ended without an answer waits only for a day.
    const at = (minute: number) => new Date(Date.now() - (60 - minute) * 60_000).toISOString();
    const runs = [
      run('broken', { ticket: 'b.PAY-1', status: 'Failed', updated: at(1) }),
      run('cut', { status: 'Interrupted', updated: at(2) }),
      run('tested', { ticket: 'b.PAY-2', status: 'In review', standing: failed, updated: at(3) }),
      run('stopped', { ticket: 'b.PAY-3', status: 'Stopped', updated: at(4) }),
      // Another run has finished the task that this one could not.
      run('done', { ticket: 'b.PAY-4', status: 'In review', updated: at(5) }),
      run('late', { ticket: 'b.PAY-4', status: 'Failed', updated: at(6) }),
    ];
    const open = (id: string) => issue(id.slice(2), { phase: 'active' });
    expect(ids(waitingOf(runs, open))).toEqual(['broken', 'cut', 'tested']);
    // Nobody waits for a ticket that is closed.
    const closed = (id: string) => (id === 'b.PAY-1' ? issue('PAY-1', { phase: 'done' }) : open(id));
    expect(ids(waitingOf(runs, closed))).toEqual(['cut', 'tested']);
    // Nobody can say yet whether the others are over.
    const some = (id: string) => (id === 'b.PAY-1' ? open(id) : undefined);
    expect(ids(waitingOf(runs, some))).toEqual(['broken', 'cut']);
    expect(undecided(runs, some)).toEqual(['b.PAY-2']);
    expect(undecided(runs, open)).toEqual([]);
    // A question waits in any case, so its ticket decides nothing.
    const asks = run('asks', { ticket: 'b.PAY-5', status: 'Needs you' });
    expect(ids(waitingOf([asks]))).toEqual(['asks']);
    expect(undecided([asks], () => undefined)).toEqual([]);
  });
  it('says where the work belongs', () => {
    const projects = [
      project('api', { sources: ['jira:PAY'] }),
      project('web', { sources: ['jira:PAY'] }),
    ];
    expect(placeOf(issue('PAY-1'), projects)).toEqual({
      text: '2 matching projects',
      title: 'API, WEB',
    });
    expect(placeOf(issue('PAY-1'), projects, 'web').text).toBe('WEB');
    expect(placeOf(issue('OPS-1', { scope: 'OPS' }), projects).text).toBe('No project');
    expect(placeOfRun(run('chat', { repository: 'api' })).text).toBe('api');
    expect(placeOfRun(run('chat')).text).toBe('No project');
    // The account no longer sees the ticket.
    const lost = run('lost', { ticket: 'b.PAY-1', project: 'api' });
    expect(placeOfRun(lost, undefined, projects).text).toBe('API');
    expect(placeOfRun(lost, undefined, projects, { 'b.PAY-1': 'web' }).text).toBe('WEB');
  });
  it('finds a ticket by its people, sprint and run, and a chat by its repository', () => {
    const one = issue('PAY-1', {
      assignees: ['Sam'],
      reporter: 'Kim',
      sprints: [{ id: 1, name: 'Sprint 24', state: 'active', startDate: '', endDate: '' }],
    });
    const words = wordsOf(run('r', { agent: 'codex' }), one, 'Payments');
    for (const query of ['', ' sprint 24 ', 'KIM', 'sam', 'codex', 'payments', 'jira', 'pay-1'])
      expect(found(query, words)).toBe(true);
    expect(found('github', words)).toBe(false);
    expect(found('ledger', wordsOf(run('chat', { repository: 'ledger' })))).toBe(true);
  });

  describe('tells the age', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: Date.parse('2026-01-10T12:00:00Z') });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    it('in a few signs', () => {
      expect(age('2026-01-10T11:59:40Z')).toBe('now');
      // The clock of the ticket system can be ahead.
      expect(age('2026-01-10T12:03:00Z')).toBe('now');
      expect(age('2026-01-10T11:01:00Z')).toBe('59m');
      expect(age('2026-01-10T09:30:00Z')).toBe('2h');
      expect(age('2026-01-07T12:00:00Z')).toBe('3d');
      expect(age('')).toBe('');
    });
  });
  it('has letters for a full name and for a login', () => {
    expect(initials('Priya Nair')).toBe('PN');
    expect(initials('Jean-Luc Picard')).toBe('JP');
    expect(initials('priya-nair')).toBe('PN');
    expect(initials('octocat')).toBe('O');
    expect(initials('')).toBe('');
  });
});
