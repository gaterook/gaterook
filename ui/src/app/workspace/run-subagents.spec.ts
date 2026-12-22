import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { workspaceIcons } from './icons';
import type { Run, Step, Subagent } from './model';
import { RunSubagents } from './run-subagents';

const START = Date.parse('2026-12-20T10:00:00Z');
const run = { id: 'r1', agent: 'codex', status: 'Running', revision: 4 } as Run;
const read = (name: string): Step => ({ kind: 'read', name });
const helper = (id: string, change: Partial<Subagent> = {}): Subagent => ({
  id,
  title: 'Subagent ' + id,
  state: 'working',
  started: new Date(START).toISOString(),
  ...change,
});

describe('RunSubagents', () => {
  let stop: ReturnType<typeof vi.fn>;
  let announce: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: START + 50_000 });
    stop = vi.fn(async () => ({ value: true }));
    vi.stubGlobal('workspace', { 'run.subagent.stop': stop });
    announce = vi.fn();
    TestBed.configureTestingModule({
      providers: [workspaceIcons(), { provide: Announcer, useValue: { announce } }],
    });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function show(subagents: Subagent[], change: Partial<Run> = {}, stoppable = true) {
    const fixture = TestBed.createComponent(RunSubagents);
    const changed = vi.fn();
    fixture.componentInstance.changed.subscribe(changed);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const set = async (list: Subagent[], next: Partial<Run> = change, can = stoppable) => {
      fixture.componentRef.setInput('run', { ...run, ...next });
      fixture.componentRef.setInput('subagents', list);
      fixture.componentRef.setInput('stoppable', can);
      await fixture.whenStable();
    };
    await set(subagents);
    const get = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
    const rows = (label: string) =>
      [...host.querySelectorAll(`[aria-label="${label}"] > li`)].map((li) =>
        li.textContent.replace(/\s+/g, ' ').trim(),
      );
    return { fixture, host, set, get, rows, changed };
  }

  it('lists those at work first, with their time and latest step', async () => {
    const { host, get, rows, fixture } = await show([
      helper('a', { state: 'finished', count: 1, steps: [read('a.ts')] }),
      helper('b', { steps: [read('src/one.ts'), { kind: 'changed', name: 'src/two.ts' }] }),
      helper('c'),
      helper('d', { state: 'failed' }),
      helper('e', { state: 'stopped', count: 40, steps: [read('e.ts')] }),
    ]);
    expect(get('h2').textContent).toBe('Subagents');
    expect(get('.gw-toolbar__end').textContent).toBe('2 working');
    expect(rows('Working subagents')).toEqual([
      'Subagent b, working 50 s Changed src/two.ts',
      'Subagent c, working 50 s',
    ]);
    expect(host.querySelectorAll('.gw-spinner')).toHaveLength(2);
    vi.advanceTimersByTime(70_000);
    await fixture.whenStable();
    expect(rows('Working subagents')[1]).toBe('Subagent c, working 2 min');

    const more = get('[aria-controls="ended-subagents"]');
    expect([more.textContent.trim(), more.ariaExpanded]).toEqual(['3 finished', 'false']);
    expect(get('#ended-subagents').hidden).toBe(true);
    more.click();
    await fixture.whenStable();
    expect(more.ariaExpanded).toBe('true');
    expect(get('#ended-subagents').hidden).toBe(false);
    expect(rows('Finished subagents')).toEqual([
      'Subagent a, finished 1 step',
      'Subagent d, failed',
      'Subagent e, stopped 40 steps',
    ]);
  });

  it('opens a row to all that the app reported about it', async () => {
    const steps = [read('a.ts'), { kind: 'used', name: 'jira_search' } as Step, read('.')];
    const { get, host, fixture } = await show([
      helper('a', { steps, count: 30, answer: 'Two **callers**' }),
      helper('b'),
    ]);
    const [first, second] = [0, 1].map((n) => get(`#subagent-${n}-row`));
    expect([first.ariaExpanded, first.getAttribute('aria-controls')]).toEqual([
      'false',
      'subagent-0',
    ]);
    expect(get('#subagent-0').hidden).toBe(true);
    first.click();
    second.click();
    await fixture.whenStable();
    expect(first.ariaExpanded).toBe('true');
    // The latest step stands in the list now.
    expect(host.querySelector('li > p.gw-truncate')).toBeNull();
    expect(get('#subagent-0 p').textContent.trim()).toBe('The latest 3 of 30 steps');
    const list = get('#subagent-0 ol');
    expect(list.ariaLabel).toBe('Steps of the subagent: Subagent a');
    expect([...list.children].map((li) => li.textContent.trim())).toEqual([
      'Read a.ts',
      'Used jira_search',
      'Read the project folder',
    ]);
    expect(get('#subagent-0').textContent).toContain('callers');
    expect(get('#subagent-1').textContent.trim()).toBe(
      'The app didn’t report this subagent’s own steps.',
    );
    first.click();
    await fixture.whenStable();
    expect(get('#subagent-0').hidden).toBe(true);
  });

  it('keeps a row open when the subagent ends', async () => {
    const { get, set, fixture } = await show([helper('a', { steps: [read('a.ts')] })]);
    get('#subagent-0-row').click();
    await set([
      helper('a', { steps: [read('a.ts')], count: 1, state: 'finished', answer: 'Done' }),
    ]);
    get('[aria-controls="ended-subagents"]').click();
    await fixture.whenStable();
    expect(get('#subagent-0-row').ariaExpanded).toBe('true');
    expect(get('#subagent-0').textContent).toContain('Done');
  });

  it('says what is unknown about a subagent of a run that has ended', async () => {
    const { host, rows } = await show([helper('a', { steps: [read('a.ts')] })], {
      status: 'Interrupted',
    });
    expect(rows('Subagents last reported working')).toEqual([
      'Subagent a, last reported working Last reported working Read a.ts',
    ]);
    expect(host.querySelector('.gw-spinner, .gw-toolbar__end, [data-stop]')).toBeNull();
  });

  it('offers Stop only where the app can stop one', async () => {
    const { host, set } = await show([helper('a')], {}, false);
    expect(host.querySelector('[data-stop]')).toBeNull();
    await set([helper('a')], { status: 'Needs you' }, true);
    expect(host.querySelector('[data-stop]')).toBeTruthy();
  });

  it('stops one, and says so when the app reports it', async () => {
    const { get, host, set, changed, fixture } = await show([helper('a'), helper('b')]);
    const button = get('[aria-label="Stop the subagent: Subagent b"]');
    button.focus();
    button.click();
    button.click();
    await fixture.whenStable();
    expect(stop.mock.calls).toEqual([[{ id: 'r1', subagent: 'b' }]]);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(changed).toHaveBeenCalledOnce();
    announce.mockClear();

    await set([helper('a'), helper('b', { state: 'stopped' })]);
    expect(announce.mock.calls).toEqual([['Subagent b stopped. Codex goes on without it.']]);
    expect(document.activeElement).toBe(get('[aria-controls="ended-subagents"]'));
    expect(host.querySelectorAll('[data-stop]')).toHaveLength(1);
    // Its state is said once.
    await set([helper('a'), helper('b', { state: 'stopped' })], { revision: 9 });
    expect(announce).toHaveBeenCalledOnce();
  });

  it('keeps the focus near when the run ends before the stopped one is reported', async () => {
    const { get, set } = await show([helper('a'), helper('b')]);
    get('[data-stop="b"]').focus();
    get('[data-stop="b"]').click();
    await set([helper('a'), helper('b')], { status: 'Ready for review' });
    expect(document.activeElement).toBe(get('#subagent-1-row'));
    announce.mockClear();
    await set([helper('a', { state: 'finished' }), helper('b', { state: 'stopped' })], {
      status: 'Ready for review',
    });
    expect(document.activeElement).toBe(get('[aria-controls="ended-subagents"]'));
    expect(announce).not.toHaveBeenCalled();
  });

  it('doesn’t say that an ended run goes on', async () => {
    const { get, set } = await show([helper('a')]);
    get('[data-stop]').click();
    announce.mockClear();
    await set([helper('a', { state: 'stopped' })], { status: 'Ready for review' });
    expect(announce.mock.calls).toEqual([['Subagent a stopped.']]);
  });

  it('keeps the focus near when a row moves to the finished ones', async () => {
    const { get, set } = await show([helper('a'), helper('b'), helper('c')]);
    get('#subagent-0-row').focus();
    await set([helper('a', { state: 'finished' }), helper('b'), helper('c')]);
    expect(document.activeElement).toBe(get('[aria-controls="ended-subagents"]'));
    get('[aria-controls="ended-subagents"]').click();
    get('#subagent-1-row').focus();
    await set([helper('a', { state: 'finished' }), helper('b', { state: 'failed' }), helper('c')]);
    expect(document.activeElement).toBe(get('#ended-subagents #subagent-1-row'));
  });

  it('leaves the focus where the person has moved it', async () => {
    const { get, set } = await show([helper('a'), helper('b')]);
    get('[data-stop="b"]').click();
    get('#subagent-0-row').focus();
    await set([helper('a'), helper('b', { state: 'stopped' })]);
    expect(document.activeElement).toBe(get('#subagent-0-row'));
  });

  it('tells when a subagent could not be stopped', async () => {
    stop.mockResolvedValue({ error: 'STALE' });
    const { get, host, set, changed, fixture } = await show([helper('a')]);
    get('[data-stop]').click();
    await fixture.whenStable();
    expect(get('[role="alert"]').textContent).toBe(
      'Subagent a was not stopped. It may have finished already.',
    );
    expect(get('[data-stop]').ariaBusy).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    announce.mockClear();
    await set([helper('a', { state: 'finished' })]);
    expect(announce).not.toHaveBeenCalled();
    expect(host.querySelector('[data-stop]')).toBeNull();
  });
});
