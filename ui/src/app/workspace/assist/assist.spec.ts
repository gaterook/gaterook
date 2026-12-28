import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { GwModelPicker } from '../../pages/task/model-picker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../../kit/toast';
import { workspaceIcons } from '../icons';
import type { Run } from '../model';
import { TicketsStore, type Binding, type Issue } from '../tickets/tickets-store';
import { AssistControl, doingOf, stateOfRelease } from './assist-control';
import { AssistNow } from './assist-now';
import { AssistSettingsPage } from './assist-settings';
import { AssistStore, needOf, requestOf, type AssistView, type Idea, type Release } from './assist-store';
import { AssistWindow } from './assist-window';
import { IdeaContext, IdeaLine, IdeaList, LookAround } from './ideas';
import { QueueBar } from './queue-bar';
import { ReleasePage } from './release-page';
import { RunWay } from './run-way';

const run = (id: string, over: Partial<Run> = {}) =>
  ({ id, title: id, ticket: '', project: 'shop', agent: 'codex', mode: 'assist', status: 'Running', revision: 1, updated: '', ...over }) as Run;
const release = (over: Partial<Release> = {}): Release => ({
  project: 'shop',
  name: 'Shop',
  id: 'rel-1',
  state: 'ready',
  run: 'helper',
  before: '1.0.0',
  version: '1.1.0',
  changes: [{ title: 'Retry failed jobs', ref: 'PAY-1' }, { title: 'Answer with an object', look: 'Clients get another answer' }],
  todo: [{ title: 'Set RETRIES on Production', why: 'Dev has it.' }],
  ticked: [],
  checks: [{ title: 'The tests pass', result: '12 passed' }],
  notes: ['Failed jobs run again.'],
  steps: [{ title: 'Tag it', root: 0, command: 'git tag v1.1.0' }, { title: 'Deploy it', root: 0, command: 'deploy v1.1.0' }],
  back: [{ title: 'Deploy 1.0.0', root: 0, command: 'deploy v1.0.0' }],
  question: '',
  tasks: ['r1', 'r2'],
  tickets: ['j.1', 'j.2'],
  next: [],
  roots: ['shop'],
  seen: [],
  ...over,
});
const view = (over: Partial<AssistView> = {}): AssistView => ({
  revision: 3,
  ready: true,
  on: true,
  level: 'autopilot',
  projects: {},
  source: 'mine',
  slots: 2,
  own: false,
  guards: ['main', 'payments', 'access', 'migrations', 'deleting', 'delivery', 'large'],
  worker: { agent: '', model: '', effort: '' },
  tester: { agent: '', model: '', effort: '' },
  keep: 25,
  kinds: ['broken', 'slow', 'unfinished', 'coming', 'better'],
  times: 'work',
  hour: 9,
  hooks: [],
  queue: [],
  releases: [],
  moved: [],
  ideas: [],
  quiet: [],
  rounds: [],
  ...over,
});
const idea = (id: string, over: Partial<Idea> = {}): Idea => ({
  ...{ id, project: 'shop', kind: 'slow', title: 'Speed up page ' + id, fact: 'Opens in 2.8 s', why: 'Everybody waits.' },
  ...{ done: ['It opens within a second.', 'It shows the same.'], found: '' },
  ...over,
});
const waiting = (id: string, over = {}) => ({ id, key: 'PAY-' + id, title: 'Ticket ' + id, project: 'shop', ...over });
const words = (at?: Element | null) => at?.textContent?.replace(/\s+/g, ' ').trim();

describe('Assist in the window', () => {
  let now: AssistView;
  let refuse: string;
  const sent = vi.fn();

  beforeEach(() => {
    now = view();
    refuse = '';
    sent.mockReset();
    const answers = (method: string) => async (input: object) => {
      if (refuse) return { error: refuse };
      sent(method, input);
      if (method === 'assist.save') now = { ...now, ...input };
      return { value: now };
    };
    window.workspace = Object.fromEntries(['assist.get', 'assist.save', 'assist.take', 'assist.release', 'assist.idea'].map((name) => [name, answers(name)]));
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete window.workspace;
  });

  async function show<T>(type: Type<T>, inputs: Record<string, unknown> = {}) {
    const store = TestBed.inject(AssistStore);
    await store.read();
    sent.mockReset();
    const fixture = TestBed.createComponent(type);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    fixture.detectChanges();
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });
    const button = (name: string) => [...host.querySelectorAll('button')].find((one) => words(one) === name || one.getAttribute('aria-label') === name)!;
    const press = (name: string) => {
      button(name).click();
      fixture.detectChanges();
    };
    const choose = (label: string, value: string) => {
      const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      select.value = value;
      select.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };
    /** The last change is through, so the next one can begin. */
    const free = async () => {
      await new Promise((done) => setTimeout(done));
      await settled(() => expect(host.querySelector('[aria-disabled="true"], [aria-busy="true"]')).toBeNull());
    };
    return { store, fixture, host, settled, button, press, choose, free };
  }

  describe('the store', () => {
    it('leaves out nothing that went wrong while Assist is off', async () => {
      const { store } = await show(QueueBar, { ticket: '' });
      const states = async (on: boolean) => {
        now = view({ on, releases: (['ready', 'failing', 'stopped', 'asks'] as const).map((state) => release({ state, project: state, step: state === 'stopped' ? 2 : undefined })) });
        await store.read();
        return store.waiting().map(({ release: { state } }) => state);
      };
      expect(await states(true)).toEqual(['failing', 'ready', 'stopped', 'asks']);
      expect(await states(false)).toEqual(['failing', 'stopped']);
    });
    it('merges only as far as the person has said, also while Assist is off', async () => {
      const { store } = await show(QueueBar, { ticket: '' });
      const merges = async (over: Partial<AssistView>, project = 'shop') => {
        now = view(over);
        await store.read();
        return store.merges(project);
      };
      expect(await merges({ level: 'merge' })).toBe(true);
      expect(await merges({ level: 'merge', on: false })).toBe(true);
      expect(await merges({ level: 'review', on: false })).toBe(false);
      expect(await merges({ projects: { shop: { level: 'review' } } })).toBe(false);
      // Nobody has said anything yet, so the mode of a task does.
      expect(await merges({ level: 'review', ready: false, on: false })).toBe(true);
    });
    it('reads what is new once, and never sends back what only the core knows', async () => {
      const store = TestBed.inject(AssistStore);
      now = view({ held: 'Waits', queue: [waiting('1')], releases: [release()], since: 'x', raised: 'y', moved: [{ id: 'j.1', status: 'In Review' }] });
      await store.follow(7);
      await store.follow(7);
      expect(sent.mock.calls.map(([method]) => method)).toEqual(['assist.get']);
      await store.save({ level: 'merge' });
      expect(Object.keys(sent.mock.calls.at(-1)![1])).toEqual([
        'revision', 'ready', 'on', 'level', 'projects', 'source', 'slots', 'own', 'guards', 'worker', 'tester', 'keep', 'kinds', 'times', 'hour', 'hooks',
      ]);
      expect(store.stirs()).toBe(true);
    });
    it('knows how far each project goes', async () => {
      const store = TestBed.inject(AssistStore);
      now = view({ level: 'merge', projects: { docs: { level: 'review' }, shop: { level: 'autopilot' } } });
      await store.read();
      expect([store.levelOf(), store.levelOf('docs'), store.levelOf('shop')]).toEqual(['merge', 'review', 'merge']);
      expect([store.reaches('merge', 'docs'), store.reaches('review', 'docs'), store.takes()]).toEqual([false, true, false]);
      now = { ...now, on: false };
      await store.read();
      expect(store.reaches('ideas')).toBe(false);
    });
    it('says what a release needs from the person', () => {
      const text = (over: Partial<Release>) => {
        const need = needOf(release(over));
        return need && [need.title, need.text];
      };
      expect(text({})).toEqual(['Release Shop 1.1.0', '2 changes, tested · 1 thing only you can do']);
      expect(text({ ticked: [0], changes: [], tasks: ['r1'] })).toEqual(['Release Shop 1.1.0', '1 change, tested']);
      expect(text({ state: 'failing', why: '4% of requests fail' })).toEqual(['Shop 1.1.0 causes errors', '4% of requests fail']);
      expect(text({ state: 'stopped', why: 'Exit code 1' })).toEqual(['The release of Shop stopped', 'Exit code 1']);
      expect(text({ state: 'asks', question: 'Who deploys it?' })).toEqual(['Who deploys it?', 'For the next release of Shop']);
      expect(text({ state: 'broken', why: '2 tests fail' })).toEqual(['Shop fails its checks', '2 tests fail']);
      // Autopilot repairs it already, or there is nothing to do for anybody.
      expect([text({ state: 'broken', fix: 'r9' }), text({ state: 'preparing' }), text({ state: 'sending' }), text({ state: 'out' }), text({ state: '' })]).toEqual(Array(5).fill(undefined));
    });
    it('tells each state of a release once, and has moved tickets read again', async () => {
      const tell = vi.fn();
      vi.stubGlobal('workspaceNotices', tell);
      vi.spyOn(document, 'hasFocus').mockReturnValue(false);
      const follow = vi.spyOn(TestBed.inject(TicketsStore), 'follow').mockResolvedValue();
      const store = TestBed.inject(AssistStore);
      now = view({ releases: [release({ project: 'docs', id: 'old' })], moved: [{ id: 'j.1', status: 'In Progress' }] });
      await store.read();
      expect([tell.mock.calls.length, follow.mock.calls.length]).toEqual([0, 0]);
      now = view({ releases: [release({ project: 'docs', id: 'old' }), release()], moved: [{ id: 'j.1', status: 'In Review' }, { id: 'j.2', status: 'In Review' }] });
      await store.read();
      await store.read();
      expect(tell.mock.calls).toEqual([['show', { run: 'helper', title: 'Release Shop 1.1.0', body: '2 changes, tested · 1 thing only you can do' }]]);
      expect(follow.mock.calls.filter(([ids]) => ids.length)).toEqual([[['j.1', 'j.2']]]);
    });
    it('knows the release of merged work, and the turn of a ticket', async () => {
      const store = TestBed.inject(AssistStore);
      now = view({ releases: [release()], queue: [waiting('1'), waiting('2', { kept: true }), waiting('3')] });
      await store.read();
      expect([store.releaseOf({ id: 'r1' })?.id, store.releaseOf({ id: 'r7' }), store.releaseOf()]).toEqual(['rel-1', undefined, undefined]);
      expect(['1', '2', '3', '4'].map((id) => store.turnOf(id))).toEqual([0, undefined, 1, undefined]);
      now = view({ releases: [release({ state: 'out', next: ['r9'] })], level: 'merge', queue: [waiting('1')] });
      await store.read();
      expect([store.releaseOf({ id: 'r1' }), store.turnOf('1')]).toEqual([undefined, undefined]);
      // What was merged since goes out with the next one, whose page is the same.
      expect(store.releaseOf({ id: 'r9' })?.id).toBe('rel-1');
    });
  });

  describe('the panel', () => {
    it('begins with the questions, and never turns anything on by itself', async () => {
      now = view({ ready: false, on: false, level: 'review' });
      const { store, host, press } = await show(AssistControl, { runs: [] });
      expect(host.querySelector('button')!.getAttribute('aria-label')).toBe('Set up Assist');
      press('Set up Assist');
      press('Set up');
      expect([store.asks(), sent.mock.calls.length]).toEqual(['setup', 0]);
    });
    it('names Autopilot, what is at work and what comes next', async () => {
      now = view({ queue: [waiting('1'), waiting('2', { kept: true }), waiting('3'), waiting('4', { why: 'It waits until PAY-9 is done.' })], releases: [release(), release({ project: 'docs', name: 'Docs', state: 'back' })] });
      const test = (state: 'running' | 'passed') => ({ environment: 'Branch' as const, state, done: 1, total: 3 });
      const runs = [
        run('Build it'),
        run('Test it', { test: test('running') }),
        run('Merge it', { test: test('passed'), assist: { merging: true } }),
        run('By hand', { mode: 'bypass' }),
        run('Over', { status: 'Merged' }),
        run('helper', { kind: 'release' }),
      ];
      now = { ...now, rounds: [{ project: 'docs', run: 'look', phase: 'looking' }] };
      const { host } = await show(AssistControl, { runs, projects: [{ id: 'docs', name: 'Docs' }] });
      expect(host.querySelector('button')!.getAttribute('aria-label')).toBe('Autopilot works on 3 tasks');
      expect(words(host.querySelector('button'))).toBe('Autopilot');
      const rows = [...host.querySelectorAll('.gw-nav__item')].map((row) => [words(row.querySelector('.gw-nav__label')), words(row.querySelector('.gw-text-caption')), row.getAttribute('href')]);
      expect(rows).toEqual([
        ['Shop 1.1.0', 'Ready', '#release/shop'],
        ['Build it', 'Building', '#chat/Build it'],
        ['Test it', 'Testing', '#chat/Test it'],
        ['Merge it', 'Merging', '#chat/Merge it'],
        ['Docs', 'Looking around', '#chat/look'],
        ['Ticket 1', 'Next', '#task/1'],
        ['Ticket 3', 'Then', '#task/3'],
        ['Ticket 4', 'Waits', '#task/4'],
      ]);
    });
    it('changes the level at once, and asks in a window before Autopilot', async () => {
      now = view({ level: 'review' });
      const { store, host, settled, free } = await show(AssistControl, { runs: [] });
      const level = (name: string) => host.querySelector<HTMLInputElement>('#assist-level-' + name)!;
      level('autopilot').click();
      await settled(() => expect(level('review').checked).toBe(true));
      expect([store.asks(), sent.mock.calls.length]).toEqual(['autopilot', 0]);
      level('merge').click();
      await settled(() => expect(level('merge').checked).toBe(true));
      expect(sent.mock.calls.at(-1)).toMatchObject(['assist.save', { level: 'merge', on: true }]);
      await free();
      // Somebody who closes the question of the system has answered it.
      refuse = 'CANCELLED';
      level('ideas').click();
      await settled(() => expect(level('merge').checked).toBe(true));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      await free();
      refuse = 'STALE';
      host.querySelector<HTMLInputElement>('#assist-on')!.click();
      await settled(() => expect(words(host.querySelector('[role="alert"]'))).toContain('changed while you were working'));
      expect(host.querySelector<HTMLInputElement>('#assist-on')!.checked).toBe(true);
    });
    it('says what holds Autopilot', async () => {
      now = view({ held: 'Takes nothing new while 5 things wait for you.', queue: [waiting('1')] });
      const { host } = await show(AssistControl, { runs: [] });
      expect(host.querySelector('button')!.getAttribute('aria-label')).toBe('Autopilot waits');
      expect(host.querySelector('button svg')!.getAttribute('class')).toContain('gw-fg-warning');
      expect(words(host.querySelector('.gw-popover__body .gw-fg-warning'))).toBe('Takes nothing new while 5 things wait for you.');
      expect(words(host.querySelector('.gw-nav__item'))).toContain('Waits');
    });
    it('watches a release for half an hour', () => {
      const out = (minutes: number) => stateOfRelease(release({ state: 'out', out: new Date(Date.now() - minutes * 60_000).toISOString() }));
      expect([out(5), out(45), stateOfRelease(release({ state: '', tasks: ['r1'] })), stateOfRelease(release({ state: '' }))]).toEqual(['Watching', '', '1 change', '2 changes']);
      expect(doingOf(run('x', { test: { environment: 'Branch', state: 'failed', done: 3, total: 3, fixing: true } }))).toBe('Fixing');
      // Work on a new message after a passed test is no merge.
      const test = { environment: 'Branch', state: 'passed', done: 3, total: 3 } as const;
      expect([doingOf(run('x', { test, assist: {} })), doingOf(run('x', { test, assist: { merging: true } }))]).toEqual(['Building', 'Merging']);
    });
  });

  describe('the way of a task', () => {
    const checked = (state: 'running' | 'passed' | 'failed', over = {}) => ({ environment: 'Branch', state, done: 3, total: 3, ...over }) as Run['test'];
    const from = (base: string, over = {}) => ({ id: base, name: base, base, branch: 'update/x', direct: false, merged: false, ...over });
    async function way(over: Partial<Run>, tester = '') {
      const { host } = await show(RunWay, { run: run('x', { checkouts: [from('develop')], ...over }), tester });
      return [words(host.querySelector('h2')), ...Array.from(host.querySelectorAll('li'), (row) => Array.from(row.querySelectorAll('.gw-toolbar > span'), words).join(' · '))];
    }
    it('says what is done, what goes on and what waits for the person', async () => {
      const [built, tested] = ['Build, done · Codex', 'Test, done · Cursor'];
      const [merge, out] = ['Merge, not done yet · Into develop', 'Release, not done yet · You'];
      const steps: Record<string, [Partial<Run>, string[]]> = {
        begins: [{}, ['Build, in progress · Codex', 'Test, not done yet · Cursor', merge, out]],
        tests: [{ test: checked('running') }, [built, 'Test, in progress · Cursor', merge, out]],
        repairs: [{ test: checked('failed', { fixing: true }) }, ['Build, in progress · Codex', 'Test, not done yet · Cursor', merge, out]],
        merges: [{ test: checked('passed'), assist: { merging: true } }, [built, tested, 'Merge, in progress · Into develop', out]],
        'goes on with a message': [{ test: checked('passed'), assist: {} }, ['Build, in progress · Codex', 'Test, not done yet · Cursor', merge, out]],
        'gives up on a defect': [{ status: 'In review', test: checked('failed'), assist: { held: 'The test still finds a problem.' } }, [built, 'Test, waiting for you · Cursor', merge, out]],
        asks: [{ status: 'Needs you' }, ['Build, waiting for you · Codex', 'Test, not done yet · Cursor', merge, out]],
      };
      for (const [name, [over, rows]] of Object.entries(steps)) expect(await way(over, 'cursor'), name).toEqual(['Autopilot', ...rows]);
    });
    it('follows merged work to its release', async () => {
      const last = async (over: Partial<Release>) => {
        now = view({ releases: [release({ tasks: ['x'], ...over })] });
        return (await way({ status: 'Merged', test: checked('passed') })).slice(3);
      };
      const merged = 'Merge, done · Into develop';
      expect(await last({ state: '' })).toEqual([merged, 'Release, not done yet · You']);
      expect(await last({ state: 'ready' })).toEqual([merged, 'Release, waiting for you · You']);
      expect(await last({ state: 'sending' })).toEqual([merged, 'Release, in progress · You']);
      expect(await last({ state: 'out' })).toEqual([merged, 'Release, done · You']);
      // It was merged since the last release, or long before it.
      expect(await last({ state: 'out', tasks: ['r1'], next: ['x'] })).toEqual([merged, 'Release, not done yet · You']);
      expect(await last({ state: 'out', tasks: ['r1'] })).toEqual([merged]);
    });
    it('leaves main to the person', async () => {
      const yours = { status: 'In review', test: checked('passed'), assist: { yours: true, held: 'Tested. Only you merge into main.' } } as const;
      expect((await way({ ...yours, checkouts: [from('main'), from('develop')] }))[3]).toBe('Merge, waiting for you · You, into main');
      now = view({ guards: [] });
      expect((await way({ checkouts: [from('main')] }))[3]).toBe('Merge, not done yet · Into main');
      now = view({ level: 'review' });
      expect((await way({ ...yours }))[3]).toBe('Merge, waiting for you · You');
    });
    it('shows no step that a task does not have', async () => {
      now = view({ level: 'merge', projects: { shop: { level: 'merge' } }, tester: { agent: 'claude-desktop', model: '', effort: '' } });
      // Work in a folder of the person is where it belongs already.
      expect(await way({ checkouts: [from('develop', { direct: true })] })).toEqual(['Assist', 'Build, in progress · Codex', 'Test, not done yet · Claude Desktop']);
      now = view({ projects: { shop: { unreleased: true } } });
      expect(await way({})).toHaveLength(4);
    });
  });

  describe('the questions', () => {
    const chosen = (host: HTMLElement, name: string) => host.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value;
    it('come one at a time, with one more for Autopilot', async () => {
      now = view({ ready: false, on: false, level: 'review' });
      const { store, host, fixture, settled, press } = await show(AssistWindow);
      store.asks.set('setup');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      const title = () => [words(host.querySelector('.gw-dialog__title')), words(host.querySelector('.gw-dialog__description'))];
      expect([title(), chosen(host, 'assist-how-far')]).toEqual([['How far should Assist go by itself?', 'Question 1 of 2'], 'review']);
      host.querySelector<HTMLInputElement>('input[value="autopilot"]')!.click();
      fixture.detectChanges();
      press('Next');
      expect([title(), chosen(host, 'assist-source')]).toEqual([['Which new tasks may it take?', 'Question 2 of 3'], 'mine']);
      host.querySelector<HTMLInputElement>('input[value="label"]')!.click();
      press('Next');
      expect(title()).toEqual(['What should it look for?', 'Question 3 of 3']);
      host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click();
      press('Back');
      expect(chosen(host, 'assist-source')).toBe('label');
      press('Next');
      expect(sent).not.toHaveBeenCalled();
      press('Turn on');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(false));
      expect(sent.mock.calls.at(-1)).toMatchObject(['assist.save', { ready: true, on: true, level: 'autopilot', source: 'label', kinds: ['broken', 'unfinished', 'coming', 'better'] }]);
    });
    it('stay open after a refusal, and Autopilot leaves alone what the person holds back', async () => {
      now = view({ level: 'merge', projects: { shop: { level: 'review', tests: 'npm test' } } });
      const { store, host, settled, press, free } = await show(AssistWindow);
      store.asks.set('autopilot');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      expect(words(host.querySelector('.gw-dialog__title'))).toBe('Turn on Autopilot?');
      refuse = 'CANCELLED';
      press('Turn on Autopilot');
      await free();
      expect([host.querySelector('dialog')!.open, host.querySelector('[role="alert"]')]).toEqual([true, null]);
      refuse = '';
      press('Turn on Autopilot');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(false));
      expect(sent.mock.calls.at(-1)).toMatchObject(['assist.save', { level: 'autopilot', on: true, projects: { shop: { level: 'review', tests: 'npm test' } } }]);
    });
  });

  describe('what Autopilot does, on Home', () => {
    const rows = (host: HTMLElement) =>
      [...host.querySelectorAll('li')].map((li) => [
        words(li.querySelector('.gw-text-h3')) ?? '',
        words(li.querySelector('.gw-text-small')),
        li.querySelector('a')?.getAttribute('href') ?? '',
        ...(li.querySelector('.gw-spinner') ? ['busy'] : []),
      ]);
    const test = (over: object) => ({ environment: 'Branch', state: 'running', agent: 'claude-desktop', done: 1, total: 4, ...over }) as Run['test'];

    it('says which app works on which task', async () => {
      const checkouts = [{ base: 'develop' }, { base: 'develop' }] as Run['checkouts'];
      const runs = [
        run('Build it', { steps: { done: 1, total: 4, now: 'Write it' } }),
        run('Test it', { test: test({}) }),
        run('Fix it', { test: test({ state: 'failed', fixing: true }) }),
        run('Merge it', { test: test({ state: 'passed' }), checkouts, assist: { going: true, merging: true } }),
        run('Later', { status: 'In review', assist: { going: true, after: '2026-01-05T09:30:00', waits: 'The plan of Codex is used up.' } }),
        // The person has these: one in another mode, and one that Assist has left to them.
        run('By hand', { mode: 'manual' }),
        run('Left', { status: 'In review', assist: { held: 'Tested. Only you merge into main.', yours: true } }),
      ];
      const { host } = await show(AssistNow, { runs });
      expect(rows(host)).toEqual([
        ['Build it', 'Codex builds it, step 2 of 4', '#chat/Build it', 'busy'],
        ['Test it', 'Claude Desktop tests it, 1 of 4 checks', '#chat/Test it', 'busy'],
        ['Fix it', 'Codex fixes what the test has found', '#chat/Fix it', 'busy'],
        ['Merge it', 'Codex merges it into develop', '#chat/Merge it', 'busy'],
        ['Later', 'Goes on at 09:30. The plan of Codex is used up.', '#chat/Later'],
      ]);
      expect(host.querySelector('.gw-empty')).toBeNull();
    });
    it('goes on with its releases, a look around and the ticket that comes next', async () => {
      now = view({
        queue: [waiting('1', { why: 'It waits until PAY-9 is done.' }), waiting('2'), waiting('3'), waiting('4', { kept: true })],
        releases: [
          release({ project: 'shop', state: 'preparing' }),
          release({ project: 'docs', name: 'Docs', version: '', state: '', tasks: ['r5'] }),
          // This one is with the person, and Home shows it on the other card.
          release({ project: 'site', name: 'Site', state: 'ready' }),
        ],
        rounds: [{ project: 'docs', run: 'look', phase: 'looking' }],
      });
      const { host, store, fixture } = await show(AssistNow, { runs: [], projects: [{ id: 'docs', name: 'Docs' }] });
      expect(rows(host)).toEqual([
        ['Shop 1.1.0', 'Checks the merged work and prepares the release', '#release/shop', 'busy'],
        ['Docs', 'Looks around for ideas', '#chat/look', 'busy'],
        ['Ticket 2', 'Comes next, then 2 more from To do', '#task/2'],
        ['Docs', '1 change merged for the next release', '#release/docs'],
      ]);
      now = view({ held: 'Takes nothing new until you release. 10 changes are ready.', queue: [waiting('1', { why: 'It waits until PAY-9 is done.' })] });
      await store.read();
      fixture.detectChanges();
      expect(rows(host)).toEqual([
        ['', 'Takes nothing new until you release. 10 changes are ready.', ''],
        ['Ticket 1', 'It waits until PAY-9 is done.', '#task/1'],
      ]);
    });
    it('says what it is there for while it has nothing to do', async () => {
      const { host, store, fixture } = await show(AssistNow, { runs: [] });
      expect(words(host.querySelector('.gw-empty'))).toBe('No tickets to take Autopilot takes them from Jira or GitHub. Connect a ticket system');
      TestBed.inject(TicketsStore).bindings.set([{ id: 'j' } as Binding]);
      fixture.detectChanges();
      // The person merges into main themselves, unless they let Autopilot do it.
      expect(words(host.querySelector('.gw-empty'))).toBe('Nothing to do Builds and tests your tickets from To do.');
      now = view({ source: 'label', guards: [] });
      await store.read();
      fixture.detectChanges();
      expect(words(host.querySelector('.gw-empty'))).toBe('Nothing to do Builds, tests and merges tickets with the label autopilot.');
    });
  });

  it('says when the turn of a ticket comes, and who does it', async () => {
    now = view({ queue: [waiting('1'), waiting('2'), waiting('3', { kept: true })] });
    const { host, fixture, press, settled, free } = await show(QueueBar, { ticket: '2' });
    const says = () => [words(host.querySelector('[role="status"]')), ...[...host.querySelectorAll('button')].map(words)];
    expect(says()).toEqual(['Autopilot takes this after 1 other', 'Take it first', 'Keep it for me']);
    press('Take it first');
    await settled(() => expect(sent.mock.calls).toEqual([['assist.take', { ticket: '2', place: 'first' }]]));
    fixture.componentRef.setInput('ticket', '1');
    fixture.detectChanges();
    expect(says()).toEqual(['Autopilot takes this next', 'Keep it for me']);
    fixture.componentRef.setInput('ticket', '3');
    fixture.detectChanges();
    expect(says()).toEqual(['Autopilot leaves this to you', 'Let Autopilot take it']);
    // The pressed button is gone, and the keyboard goes on with the one that is there now.
    fixture.componentRef.setInput('ticket', '1');
    await free();
    const keep = [...host.querySelectorAll('button')].at(-1)!;
    keep.focus();
    now = view({ queue: [waiting('1', { kept: true })] });
    keep.click();
    await settled(() => expect(says()).toEqual(['Autopilot leaves this to you', 'Let Autopilot take it']));
    await settled(() => expect(words(document.activeElement)).toBe('Let Autopilot take it'));
    fixture.componentRef.setInput('ticket', '9');
    fixture.detectChanges();
    expect(host.querySelector('section')).toBeNull();
  });

  describe('the settings', () => {
    const projects = [{ id: 'shop', name: 'Shop' }, { id: 'docs', name: 'Docs' }];
    it('turn Assist on and off, and say how far it goes', async () => {
      now = view({ level: 'merge' });
      const { store, host, settled, free } = await show(AssistSettingsPage, { projects });
      const power = host.querySelector<HTMLInputElement>('input[aria-label="Assist"]')!;
      const reach = () => [...host.querySelectorAll<HTMLInputElement>('[name="assist-reach"]')];
      const chosen = () => reach().find(({ checked }) => checked)?.value;
      expect([power.checked, reach().map(({ value }) => value), chosen()]).toEqual([true, ['ideas', 'review', 'merge', 'autopilot'], 'merge']);
      power.click();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].on).toBe(false));
      await settled(() => expect(words(host)).toContain('Nothing runs in the background.'));
      await free();
      reach()[1].click();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].level).toBe('review'));
      await free();
      // Full Autopilot has a window of its own. Until its answer the level from before counts.
      sent.mockReset();
      reach()[3].click();
      await settled(() => expect([store.asks(), chosen()]).toEqual(['autopilot', 'review']));
      expect(sent).not.toHaveBeenCalled();
    });
    it('leave out what counts for nothing at the chosen level', async () => {
      const { store, host, fixture, settled } = await show(AssistSettingsPage, { projects });
      const groups = async (over: Partial<AssistView>) => {
        now = view(over);
        await store.read();
        fixture.detectChanges();
        return [...host.querySelectorAll('h2.gw-section__title')].map(words);
      };
      const has = (label: string) => !!host.querySelector(`select[aria-label="${label}"]`);
      expect(await groups({ on: false })).toEqual(['New tasks', 'AI apps', 'You merge yourself', 'Projects', 'Ideas', 'Hooks']);
      host.querySelector<HTMLInputElement>('[name="assist-slots"][value="3"]')!.click();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].slots).toBe(3));
      expect(await groups({ level: 'merge' })).toEqual(['AI apps', 'You merge yourself', 'Projects', 'Ideas', 'Hooks']);
      expect([has('AI app for new tasks'), has('How far Assist goes in Shop')]).toEqual([false, true]);
      expect(await groups({ level: 'review' })).toEqual(['AI apps', 'Projects', 'Ideas', 'Hooks']);
      // An app that the person has chosen stays in sight, because the look around can need it.
      await groups({ level: 'ideas', worker: { agent: 'codex', model: '', effort: '' } });
      expect([has('AI app for new tasks'), has('How far Assist goes in Shop')]).toEqual([true, false]);
      fixture.componentRef.setInput('projects', []);
      fixture.detectChanges();
      expect(words(host.querySelector('[aria-labelledby="assist-projects"]'))).toBe('Projects No projects Assist works in your projects. Add one first.');
    });
    it('say why a change did not go through beside what the person has pressed', async () => {
      const { host, choose, settled, free } = await show(AssistSettingsPage, { projects });
      const place = () => [...host.querySelectorAll('[role="alert"]')].map((one) => one.closest('[role="group"]')?.getAttribute('aria-labelledby'));
      refuse = 'UNAVAILABLE';
      host.querySelector<HTMLInputElement>('[aria-labelledby="assist-guards"] input')!.click();
      await settled(() => expect(place()).toEqual(['assist-guards']));
      await free();
      choose('Part of each plan that Assist leaves to you', '40');
      await settled(() => expect(place()).toEqual(['assist-apps']));
      await free();
      refuse = '';
      choose('Part of each plan that Assist leaves to you', '40');
      await settled(() => expect([place(), sent.mock.calls.at(-1)?.[1].keep]).toEqual([[], 40]));
    });
    it('hold back a project, and forget a limit that is none', async () => {
      now = view({ level: 'merge', projects: { docs: { level: 'review' } } });
      const { host, choose, settled, free } = await show(AssistSettingsPage, { projects });
      const select = (name: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="How far Assist goes in ${name}"]`)!;
      expect([select('Shop').value, select('Docs').value, [...select('Shop').options].map((o) => o.value)]).toEqual(['merge', 'review', ['ideas', 'review', 'merge']]);
      expect(host.querySelector('select[aria-label="Which tasks Autopilot takes"]')).toBeNull();
      choose('How far Assist goes in Docs', 'merge');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].projects).toEqual({ docs: { level: undefined } }));
      await free();
      choose('How far Assist goes in Shop', 'ideas');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].projects.shop).toEqual({ level: 'ideas' }));
      // A refused change shows again what counts.
      await free();
      refuse = 'CANCELLED';
      select('Docs').focus();
      choose('How far Assist goes in Docs', 'ideas');
      await settled(() => expect(select('Docs').value).toBe('merge'));
      expect(document.activeElement).toBe(select('Docs'));
    });
    it('keep the app that tests while it is disconnected', async () => {
      now = view({ tester: { agent: 'cursor', model: '', effort: '' } });
      const { host, choose, settled, free } = await show(AssistSettingsPage, { projects, apps: [{ id: 'codex', name: 'Codex' }] });
      const tester = host.querySelector<HTMLSelectElement>('select[aria-label="AI app that tests"]')!;
      expect([tester.value, [...tester.options].map(words)]).toEqual(['cursor', ['Another app than wrote it', 'Codex', 'Cursor']]);
      choose('AI app that tests', 'codex');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].tester).toEqual({ agent: 'codex', model: '', effort: '' }));
      await free();
      const boxes = host.querySelectorAll<HTMLInputElement>('[aria-labelledby="assist-guards"] input');
      expect(words(boxes[0].closest('label')!)).toBe('Into main, master or production');
      boxes[1].click();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].guards).toEqual(['main', 'access', 'migrations', 'deleting', 'delivery', 'large']));
    });
    it('choose the app, the model and the level for the tasks that Assist begins', async () => {
      const codex = { id: 'codex', name: 'Codex', account: 'demo', modelsCheckedAt: Date.now(), models: ['large', 'small'], defaultModel: 'large', efforts: ['low', 'high'], modelEfforts: { small: ['low'] } };
      const { host, choose, settled, free, fixture } = await show(AssistSettingsPage, { projects, apps: [codex, { id: 'cursor', name: 'Cursor' }] });
      const asked: string[] = [];
      (fixture.componentInstance as AssistSettingsPage).needsModels.subscribe((app) => asked.push(app));
      const job = host.querySelector<HTMLSelectElement>('select[aria-label="AI app for new tasks"]')!;
      expect([job.value, words(job.options[0]), host.querySelector('gw-model-picker')]).toEqual(['', 'The app that you used last', null]);
      choose('AI app for new tasks', 'codex');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1]).toMatchObject({ worker: { agent: 'codex', model: '', effort: '' }, tester: { agent: '' } }));
      await free();
      now = view({ worker: { agent: 'codex', model: 'large', effort: 'high' } });
      await TestBed.inject(AssistStore).read();
      await settled(() => expect(host.querySelector('#assist-worker-model')).not.toBeNull());
      host.querySelector<HTMLElement>('#assist-worker-model')!.click();
      await settled(() => expect(asked).toEqual(['codex']));
      // The other model has no such level.
      const picker: GwModelPicker = fixture.debugElement.query(By.directive(GwModelPicker)).componentInstance;
      picker.modelPicked.emit('small');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].worker).toEqual({ agent: 'codex', model: 'small', effort: '' }));
    });
    it('leave everything but main to Autopilot, unless the person has chosen otherwise', async () => {
      const store = TestBed.inject(AssistStore);
      const guards = async (before: Partial<AssistView>, change: object) => {
        now = view(before);
        await store.read();
        await store.save(change);
        return sent.mock.calls.at(-1)?.[1].guards;
      };
      const usual = view().guards;
      expect(await guards({ level: 'merge' }, { level: 'autopilot' })).toEqual(['main']);
      expect(await guards({ level: 'autopilot', guards: ['main'] }, { level: 'merge' })).toEqual(usual);
      expect(await guards({ level: 'merge', guards: ['main', 'payments'] }, { level: 'autopilot' })).toEqual(['main', 'payments']);
      expect(await guards({ level: 'autopilot', guards: usual }, { slots: 1 })).toEqual(usual);
      expect(await guards({ level: 'merge' }, { level: 'autopilot', guards: [] })).toEqual([]);
    });
    it('say when Assist looks around, and which kinds went quiet', async () => {
      now = view({ quiet: ['better'], kinds: ['broken'] });
      const { host, choose, settled, free, fixture } = await show(AssistSettingsPage, { projects });
      expect(host.querySelector('select[aria-label="Time of the look around"]')).toBeNull();
      expect(words(host)).toContain('Better Quiet, because you sent its ideas away');
      choose('When Assist looks around', 'daily');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1]).toMatchObject({ times: 'daily', hour: 9 }));
      await free();
      choose('Time of the look around', '7');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].hour).toBe(7));
      await free();
      host.querySelector<HTMLInputElement>('input[aria-label="Its own ideas once To do is empty"]')!.click();
      fixture.detectChanges();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].own).toBe(true));
    });
    it('give a script of the person a name and a command', async () => {
      now = view({ door: '/home/.gaterook/hooks.sock' });
      const { host, press, settled, fixture } = await show(AssistSettingsPage, { projects });
      const section = () => host.querySelector('[aria-labelledby="assist-hooks"]')!;
      const write = (id: string, value: string) => {
        const field = host.querySelector<HTMLInputElement>('#' + id)!;
        field.value = value;
        field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        fixture.detectChanges();
      };
      const save = () => {
        [...host.querySelectorAll<HTMLElement>('#assist-hook .gw-btn--primary')].at(-1)!.click();
        fixture.detectChanges();
      };
      expect(words(section())).toBe('Hooks Add hook No hooks A script of yours can ask for a look, for example after a deployment.');
      press('Add hook');
      write('hook-name', 'After deploy');
      save();
      expect(words(host.querySelector('#assist-hook [role="alert"]'))).toMatch(/^Use small letters/);
      write('hook-name', 'deployed');
      write('hook-project', 'docs');
      write('hook-look', ' The order page on Stage. ');
      save();
      const one = { name: 'deployed', project: 'docs', look: 'The order page on Stage.' };
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].hooks).toEqual([one]));
      await settled(() => expect(words(section())).toContain('deployed Docs · The order page on Stage. Copy command'));
      expect(host.querySelector<HTMLElement>('[aria-label="Copy the command for deployed"]')!.title).toBe(
        'curl -fsS --unix-socket "/home/.gaterook/hooks.sock" http://gaterook/deployed -d "What happened"',
      );
      press('Add hook');
      write('hook-name', 'deployed');
      save();
      expect(words(host.querySelector('#assist-hook [role="alert"]'))).toBe('There is a hook with this name already.');
      press('Edit deployed');
      write('hook-name', 'staged');
      save();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].hooks).toEqual([{ ...one, name: 'staged' }]));
      await settled(() => expect(words(section())).toContain('staged'));
      press('Remove staged');
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].hooks).toEqual([]));
    });
    it('take down how a project is tested and released', async () => {
      const { host, press, settled, fixture } = await show(AssistSettingsPage, { projects });
      press('Tests and release');
      await settled(() => expect(host.querySelector<HTMLDialogElement>('#assist-guide')!.open).toBe(true));
      const area = host.querySelector<HTMLTextAreaElement>('#assist-tests')!;
      area.value = ' npm test ';
      area.dispatchEvent(new Event('input'));
      host.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')!.click();
      fixture.detectChanges();
      expect(host.querySelector('#assist-release')).toBeNull();
      host.querySelector<HTMLElement>('#assist-guide .gw-btn--primary')!.click();
      await settled(() => expect(host.querySelector<HTMLDialogElement>('#assist-guide')!.open).toBe(false));
      expect(sent.mock.calls.at(-1)?.[1].projects).toEqual({ shop: { tests: 'npm test', release: '', unreleased: true } });
    });
  });

  describe('the ideas', () => {
    it('are the same words for the person, the ticket and the agent', () => {
      expect(requestOf(idea('1', { url: 'http://localhost:4317/orders?page=2' }))).toBe(
        'Speed up page 1\n\nOpens in 2.8 s. Everybody waits.\n/orders?page=2\n\nAcceptance criteria\n- It opens within a second.\n- It shows the same.',
      );
    });
    it('take one line on Home, and lead to the rest', async () => {
      const take = vi.fn();
      const { host, fixture, press } = await show(IdeaLine, { ideas: [1, 2, 3, 4, 5].map((n) => idea(String(n))) });
      fixture.componentInstance.take.subscribe(take);
      expect([...host.querySelectorAll('button')].map((b) => [words(b), b.title])).toEqual([1, 2, 3].map((n) => ['Speed up page ' + n, `Speed up page ${n}. Opens in 2.8 s`]));
      expect([words(host.querySelector('a')), host.querySelector('a')!.getAttribute('href')]).toEqual(['5 ideas', '#tasks/ideas']);
      press('Speed up page 2');
      expect(take).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: '2' }));
      fixture.componentRef.setInput('ideas', [idea('1')]);
      fixture.detectChanges();
      expect(host.querySelector('a')).toBeNull();
    });
    it('stand in a list, where the person sends them away and brings them back', async () => {
      const report = vi.spyOn(TestBed.inject(Toasts), 'report');
      now = view({ ideas: [idea('1'), idea('2', { kind: 'broken', title: 'Repair the footer', project: 'docs' })] });
      const { host, fixture, press, button, settled } = await show(IdeaList, { projects: [{ id: 'shop', name: 'Shop' }, { id: 'docs', name: 'Docs' }] });
      const rows = () => [...host.querySelectorAll('.studio-idea')].map(words);
      expect(rows()).toEqual(['Slow Speed up page 1Shop · Opens in 2.8 s', 'Broken Repair the footerDocs · Opens in 2.8 s']);
      fixture.componentRef.setInput('query', 'docs');
      fixture.detectChanges();
      expect(rows()).toHaveLength(1);
      fixture.componentRef.setInput('query', 'nothing');
      fixture.detectChanges();
      expect(words(host.querySelector('[role="status"]'))).toBe('No matching ideas');
      fixture.componentRef.setInput('query', '');
      fixture.detectChanges();
      now = { ...now, ideas: [idea('1')] };
      button('Not useful: Repair the footer').focus();
      press('Not useful: Repair the footer');
      await settled(() => expect(rows()).toHaveLength(1));
      // The keyboard goes on with the next one.
      await settled(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Not useful: Speed up page 1'));
      expect(sent.mock.calls).toEqual([['assist.idea', { action: 'drop', id: '2' }]]);
      const [title, , , link] = report.mock.calls[0];
      expect([title, link!.label]).toEqual(['Assist shows fewer ideas like this', 'Undo']);
      (link as { run: () => void }).run();
      await settled(() => expect(sent.mock.calls.at(-1)).toEqual(['assist.idea', { action: 'undo', id: '2' }]));
      // The kind has gone quiet with this one.
      now = { ...now, ideas: [], quiet: ['slow'] };
      press('Not useful: Speed up page 1');
      await settled(() => expect(words(host.querySelector('[role="status"]'))).toBe('No ideas right now'));
      expect(report.mock.calls.at(-1)![0]).toBe('No more ideas of the kind “Slow”');
    });
    it('come when the person asks for them', async () => {
      const { host, press, settled, store, fixture } = await show(LookAround);
      press('Look around now');
      await settled(() => expect(sent.mock.calls).toEqual([['assist.idea', { action: 'look' }]]));
      now = { ...now, rounds: [{ project: 'shop', run: 'r', phase: 'checking' }] };
      await store.read();
      fixture.detectChanges();
      expect(words(host.querySelector('button'))).toBe('Looking around…');
      host.querySelector('button')!.click();
      expect(sent.mock.calls.filter(([method]) => method === 'assist.idea')).toHaveLength(1);
    });
    it('unfold in the message box', async () => {
      const { host, fixture, press } = await show(IdeaContext, { idea: idea('1', { url: 'http://localhost:4317/orders' }) });
      const remove = vi.fn();
      fixture.componentInstance.remove.subscribe(remove);
      expect(words(host.querySelector('summary'))).toBe('Speed up page 1 Opens in 2.8 s');
      expect([...host.querySelectorAll('li')].map(words)).toEqual(['It opens within a second.', 'It shows the same.']);
      expect(host.querySelector('gw-picture')).toBeNull();
      press('Remove the idea');
      expect(remove).toHaveBeenCalledOnce();
    });
    it('belong to a page or to a task', async () => {
      const store = TestBed.inject(AssistStore);
      now = view({ ideas: [idea('1', { url: 'http://localhost:4317/orders/' }), idea('2', { url: 'https://shop.example/a?x=1' }), idea('3', { beside: 'r1' })] });
      await store.read();
      const about = (address: string) => store.ideasAbout(address).map(({ id }) => id);
      // A development server can have another port with each start.
      expect([about('http://127.0.0.1:5173/orders?page=2'), about('https://shop.example/a'), about('https://shop.example/b'), about(''), about('about:blank')]).toEqual([['1'], ['2'], [], [], []]);
      expect([store.besideOf({ id: 'r1' }).length, store.besideOf({ id: 'r2' }).length, store.besideOf().length]).toEqual([1, 0, 0]);
    });
  });

  describe('the page of a release', () => {
    const issue = (id: string, key: string, phase: string) => ({ id, key, title: key + ' of the ticket system', phase, status: '' }) as Issue;
    const inputs = { project: 'shop', runs: [run('r1', { ticket: 'j.1', status: 'Merged' }), run('r2', { ticket: 'j.2', status: 'Merged' }), run('helper', { kind: 'release', status: 'In review' }), run('Next one')] };
    beforeEach(() => {
      vi.spyOn(TestBed.inject(TicketsStore), 'known').mockImplementation((id) => ({ 'j.1': issue('j.1', 'PAY-1', 'active'), 'j.2': issue('j.2', 'PAY-2', 'done') })[id]);
    });
    const list = (host: HTMLElement, id: string) => [...host.querySelectorAll(`section[aria-labelledby="${id}"] li`)].map(words);

    it('has what only the person can do, what deserves a look, and what else is on its way', async () => {
      now = view({ releases: [release()] });
      const { host, settled } = await show(ReleasePage, inputs);
      expect([words(host.querySelector('h1')), words(host.querySelector('header .gw-badge'))]).toEqual(['Shop 1.1.0', 'Checked']);
      expect(list(host, 'release-todo')).toEqual(['Set RETRIES on ProductionDev has it.']);
      expect(list(host, 'release-changes').map((row) => row!.replace(/\s/g, ''))).toEqual([
        'AnswerwithanobjectClientsgetanotheranswer',
        'RetryfailedjobsPAY-1',
        'NextoneStillbeingbuilt.Itgoesoutlaterunlessyouwait',
      ]);
      expect(host.querySelector('a[href="#task/j.1/r1"]')).not.toBeNull();
      host.querySelector<HTMLInputElement>('#todo-0')!.click();
      await settled(() => expect(sent.mock.calls.at(-1)).toEqual(['assist.release', { project: 'shop', id: 'rel-1', action: 'tick', row: 0, done: true }]));
    });
    it('names every task that changes something sensitive, also one that the plan leaves out', async () => {
      now = view({ releases: [release({ kinds: { r1: ['payments'], r2: ['payments', 'the database schema'] } })] });
      const { host } = await show(ReleasePage, inputs);
      expect(list(host, 'release-changes').map((row) => row!.replace(/\s+/g, ' ')).slice(0, 3)).toEqual([
        'Retry failed jobsChanges payments PAY-1',
        'Answer with an objectClients get another answer',
        'PAY-2 of the ticket systemChanges payments and the database schema PAY-2',
      ]);
    });
    it('releases only after the window with every step', async () => {
      now = view({ releases: [release()] });
      const { host, press, settled, free } = await show(ReleasePage, inputs);
      press('Release…');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      expect(sent).not.toHaveBeenCalled();
      expect(words(host.querySelector('dialog .gw-alert'))).toContain('Set RETRIES on Production');
      expect([...host.querySelectorAll('dialog ol li')].map(words)).toEqual([
        'Tag it git tag v1.1.0',
        'Deploy it deploy v1.1.0',
        // One of the two tickets is closed already.
        'Move PAY-1 to Done',
        'Look at Production for 30 minutes, without changing anything',
      ]);
      refuse = 'CANCELLED';
      press('Release to Production');
      await free();
      expect(host.querySelector('dialog')!.open).toBe(true);
      refuse = '';
      press('Release to Production');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(false));
      expect(sent.mock.calls).toEqual([['assist.release', { project: 'shop', id: 'rel-1', action: 'start' }]]);
    });
    it('goes on with the step that did not go through', async () => {
      now = view({ releases: [release({ state: 'stopped', step: 2, why: 'Deploy it did not go through: exit code 1.', log: 'HTTP 403' })] });
      const { host, press, settled } = await show(ReleasePage, inputs);
      expect(words(host.querySelector('.gw-alert__title'))).toBe('Deploy it did not go through: exit code 1.');
      expect(words(host.querySelector('pre'))).toBe('HTTP 403');
      press('Go on with step 2…');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      expect(host.querySelector('dialog ol li')!.classList).toContain('gw-fg-muted');
      expect(words(host.querySelector('dialog .studio-form'))).toContain('Goes on with step 2.');
    });
    it('leaves the way back and the repair to the person after errors', async () => {
      now = view({ releases: [release({ state: 'failing', why: '4.1% of requests fail, 0.2% before', out: new Date().toISOString(), seen: [{ title: 'Errors', result: '4.1%', failed: true }] })] });
      const { host, fixture, press, settled } = await show(ReleasePage, inputs);
      const repair = vi.fn();
      fixture.componentInstance.repair.subscribe(repair);
      expect(words(host.querySelector('.gw-alert__title'))).toBe('4.1% of requests fail, 0.2% before');
      press('Fix it and release again');
      expect([repair.mock.calls, sent.mock.calls.length]).toEqual([[['Fix the problem that 1.1.0 has on Production: 4.1% of requests fail, 0.2% before']], 0]);
      press('Roll back to 1.0.0…');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      expect([...host.querySelectorAll('dialog ol li')].map(words)).toEqual(['Deploy 1.0.0 deploy v1.0.0']);
      press('Roll back');
      await settled(() => expect(sent.mock.calls.at(-1)).toEqual(['assist.release', { project: 'shop', id: 'rel-1', action: 'back' }]));
    });
    it('asks how a project is released when nobody has written it down', async () => {
      now = view({ releases: [release({ state: 'asks', version: '', steps: [], question: '' })] });
      const { host, button, press, settled } = await show(ReleasePage, inputs);
      expect(words(host.querySelector('#release-question'))).toBe('How is Shop released?');
      expect(button('Save and check again').disabled).toBe(true);
      const area = host.querySelector('textarea')!;
      area.value = 'A tag starts it.';
      area.dispatchEvent(new Event('input'));
      await settled(() => expect(button('Save and check again').disabled).toBe(false));
      press('Save and check again');
      await settled(() => expect(sent.mock.calls.at(-1)).toEqual(['assist.release', { project: 'shop', id: 'rel-1', action: 'answer', text: 'A tag starts it.' }]));
    });
    it('has a way on in every state, and no work for an agent while Assist is off', async () => {
      const cases: [Partial<Release>, string[], string[]][] = [
        [{ state: '' }, ['Prepare release'], []],
        [{ state: 'preparing' }, [], []],
        [{ state: 'ready' }, ['Check again', 'Release…'], ['Release…']],
        [{ state: 'broken' }, ['Check again'], []],
        [{ state: 'sending' }, ['Releasing…'], ['Releasing…']],
        [{ state: 'stopped' }, ['Try again'], []],
        // Nothing of it is out before the first step.
        [{ state: 'stopped', step: 1 }, ['Check again', 'Go on with step 1…'], ['Go on with step 1…']],
        [{ state: 'stopped', step: 2 }, ['Check again', 'Roll back…', 'Go on with step 2…'], ['Roll back…', 'Go on with step 2…']],
        [{ state: 'stopped', step: 2, returning: true }, ['Check again', 'Go on with step 2…'], ['Go on with step 2…']],
        [{ state: 'out', out: new Date().toISOString(), looks: 1, next: ['r9'] }, ['Roll back…'], ['Roll back…']],
        [{ state: 'out', looks: 2, next: ['r9'] }, ['Prepare next release', 'Roll back…'], ['Roll back…']],
        [{ state: 'out', looks: 2, back: [] }, [], []],
        [{ state: 'failing', next: ['r9'] }, ['Prepare next release'], []],
        [{ state: 'back' }, ['Prepare release'], []],
      ];
      const { host, store, fixture } = await show(ReleasePage, inputs);
      for (const [over, on, off] of cases)
        for (const [is, wanted] of [[true, on], [false, off]] as const) {
          now = view({ on: is, releases: [release(over)] });
          await store.read();
          fixture.detectChanges();
          const header = host.querySelector('.gw-page-header')!;
          expect([...header.querySelectorAll('button')].map(words), JSON.stringify([over, is])).toEqual(wanted);
          expect([...header.querySelectorAll('.gw-btn--primary')].length, JSON.stringify([over, is])).toBeLessThan(2);
        }
      now = view({ on: false, releases: [release({ state: 'asks' })] });
      await store.read();
      fixture.detectChanges();
      expect(host.querySelector('textarea')).toBeNull();
    });
    it('keeps the keyboard on the page once a button has done its work', async () => {
      const main = Object.assign(document.createElement('main'), { id: 'main', tabIndex: -1 });
      document.body.append(main);
      now = view({ releases: [release()] });
      const { button, settled, store } = await show(ReleasePage, inputs);
      const turns = async (over: Partial<Release>) => {
        now = view({ releases: [release(over)] });
        await store.read();
      };
      button('Check again').focus();
      await turns({ state: 'preparing' });
      // Nothing is left to press here, so it goes on from the page.
      await settled(() => expect(document.activeElement).toBe(main));
      await turns({ state: 'stopped', step: 2 });
      await settled(() => expect(button('Check again')).toBeDefined());
      button('Check again').focus();
      await turns({ state: 'stopped' });
      await settled(() => expect(words(document.activeElement)).toBe('Try again'));
    });
    it('names the repository of a step where there are several', async () => {
      now = view({ releases: [release({ roots: ['shop-api', 'shop-web'], steps: [{ title: 'Publish', root: 0, command: 'npm publish' }, { title: 'Publish', root: 1, command: 'npm publish' }] })] });
      const { host, press, settled } = await show(ReleasePage, inputs);
      press('Release…');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      expect([...host.querySelectorAll('dialog ol li')].map(words).slice(0, 2)).toEqual(['Publish in shop-api npm publish', 'Publish in shop-web npm publish']);
    });
    it('says that there is nothing to release', async () => {
      const { host } = await show(ReleasePage, inputs);
      expect(words(host.querySelector('[role="status"]'))).toBe('Nothing to release');
    });
  });
});
