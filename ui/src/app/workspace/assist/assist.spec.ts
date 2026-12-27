import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Run } from '../model';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import { AssistControl, doingOf, stateOfRelease } from './assist-control';
import { AssistFlow } from './assist-flow';
import { AssistSettingsPage } from './assist-settings';
import { AssistStore, needOf, type AssistView, type Release } from './assist-store';
import { AssistWindow } from './assist-window';
import { QueueBar } from './queue-bar';
import { ReleasePage } from './release-page';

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
  guards: ['payments', 'access', 'migrations', 'deleting', 'delivery', 'large'],
  tester: { agent: '', model: '', effort: '' },
  keep: 25,
  kinds: ['broken', 'slow', 'unfinished', 'coming', 'better'],
  queue: [],
  releases: [],
  moved: [],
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
    window.workspace = Object.fromEntries(['assist.get', 'assist.save', 'assist.take', 'assist.release'].map((name) => [name, answers(name)]));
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
    it('reads what is new once, and never sends back what only the core knows', async () => {
      const store = TestBed.inject(AssistStore);
      now = view({ held: 'Waits', queue: [waiting('1')], releases: [release()], since: 'x', raised: 'y', moved: [{ id: 'j.1', status: 'In Review' }] });
      await store.follow(7);
      await store.follow(7);
      expect(sent.mock.calls.map(([method]) => method)).toEqual(['assist.get']);
      await store.save({ level: 'merge' });
      expect(Object.keys(sent.mock.calls.at(-1)![1])).toEqual([
        'revision', 'ready', 'on', 'level', 'projects', 'source', 'slots', 'own', 'guards', 'tester', 'keep', 'kinds',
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
      now = view({ releases: [release({ state: 'out' })], level: 'merge', queue: [waiting('1')] });
      await store.read();
      expect([store.releaseOf({ id: 'r1' }), store.turnOf('1')]).toEqual([undefined, undefined]);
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
        run('Merge it', { test: test('passed'), standing: { files: 1, added: 1, removed: 0 } }),
        run('By hand', { mode: 'bypass' }),
        run('Over', { status: 'Merged' }),
        run('helper', { kind: 'release' }),
      ];
      const { host } = await show(AssistControl, { runs });
      expect(host.querySelector('button')!.getAttribute('aria-label')).toBe('Autopilot works on 3 tasks');
      expect(words(host.querySelector('button'))).toBe('Autopilot');
      const rows = [...host.querySelectorAll('.gw-nav__item')].map((row) => [words(row.querySelector('.gw-nav__label')), words(row.querySelector('.gw-text-caption')), row.getAttribute('href')]);
      expect(rows).toEqual([
        ['Shop 1.1.0', 'Ready', '#release/shop'],
        ['Build it', 'Building', '#chat/Build it'],
        ['Test it', 'Testing', '#chat/Test it'],
        ['Merge it', 'Merging', '#chat/Merge it'],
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
    it('stay open after a refusal, and Autopilot counts for every project', async () => {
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
      expect(sent.mock.calls.at(-1)).toMatchObject(['assist.save', { level: 'autopilot', on: true, projects: { shop: { tests: 'npm test' } } }]);
    });
  });

  it('shows the way of the tasks on the start page', async () => {
    now = view({ queue: [waiting('1'), waiting('2', { kept: true })], releases: [release(), release({ project: 'docs', name: 'Docs', state: 'failing', tasks: ['r5'] })] });
    const { host, store, fixture } = await show(AssistFlow, { runs: [run('Build it')] });
    const stages = () => [...host.children].filter((one) => one.tagName !== 'svg').map((one) => [words(one), one.getAttribute('href')]);
    expect(stages()).toEqual([
      ['Next 1Ticket 1', '#task/1'],
      ['Building 1Build it', '#chat/Build it'],
      ['Testing 0Nothing now', null],
      ['Ready to release 3Docs 1.1.0', '#release/docs'],
    ]);
    now = view({ held: 'Takes nothing new until you release. 10 changes are ready.' });
    await store.read();
    fixture.detectChanges();
    expect(stages()[0]).toEqual(['Next 0Takes nothing new until you release. 10 changes are ready.', null]);
  });

  it('says when the turn of a ticket comes, and who does it', async () => {
    now = view({ queue: [waiting('1'), waiting('2'), waiting('3', { kept: true })] });
    const { host, fixture, press, settled } = await show(QueueBar, { ticket: '2' });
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
    fixture.componentRef.setInput('ticket', '9');
    fixture.detectChanges();
    expect(host.querySelector('section')).toBeNull();
  });

  describe('the settings', () => {
    const projects = [{ id: 'shop', name: 'Shop' }, { id: 'docs', name: 'Docs' }];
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
      host.querySelectorAll<HTMLInputElement>('.gw-section input[type="checkbox"]')[0].click();
      await settled(() => expect(sent.mock.calls.at(-1)?.[1].guards).toEqual(['access', 'migrations', 'deleting', 'delivery', 'large']));
    });
    it('take down how a project is tested and released', async () => {
      const { host, press, settled, fixture } = await show(AssistSettingsPage, { projects });
      press('Tests and release');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(true));
      const area = host.querySelector<HTMLTextAreaElement>('#assist-tests')!;
      area.value = ' npm test ';
      area.dispatchEvent(new Event('input'));
      host.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')!.click();
      fixture.detectChanges();
      expect(host.querySelector('#assist-release')).toBeNull();
      press('Save');
      await settled(() => expect(host.querySelector('dialog')!.open).toBe(false));
      expect(sent.mock.calls.at(-1)?.[1].projects).toEqual({ shop: { tests: 'npm test', release: '', unreleased: true } });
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
    it('says that there is nothing to release', async () => {
      const { host } = await show(ReleasePage, inputs);
      expect(words(host.querySelector('[role="status"]'))).toBe('Nothing to release');
    });
  });
});
