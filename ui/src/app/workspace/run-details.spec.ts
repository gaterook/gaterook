import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Checkout, Run } from './model';
import { RunDetails } from './run-details';
import { RunReviews } from './run-reviews';
import { TicketsStore, type Issue } from './tickets/tickets-store';

const checkout = (name: string, over: Partial<Checkout> = {}): Checkout => ({
  id: name,
  name,
  base: 'main',
  branch: 'update/r1',
  direct: false,
  merged: false,
  ...over,
});
const notes = checkout('notes', { base: '', branch: '', direct: true });
const run = (over: Partial<Run> = {}) =>
  ({ id: 'r1', title: 'Notes', agent: 'codex', status: 'In review', revision: 1, ...over }) as Run;

describe('Run details', () => {
  const load = vi.fn(async (..._args: unknown[]) => true);
  let failure = '';
  function show(inputs: Record<string, unknown>) {
    TestBed.configureTestingModule({
      providers: [
        workspaceIcons(),
        {
          provide: RunReviews,
          useValue: {
            repos: () => [],
            unread: () => [],
            failure: () => failure,
            load,
            readPulls: async () => {},
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(RunDetails);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const text = (selector: string) =>
      host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    return { fixture, host, text };
  }
  afterEach(() => {
    TestBed.resetTestingModule();
    delete window.workspace;
    failure = '';
    load.mockClear();
  });

  it('begins with the plan of the agent, whatever the state of the run', () => {
    const checkouts = [checkout('api')];
    const plan = [{ text: 'Read the code', state: 'done' }];
    const headings = (host: HTMLElement) => Array.from(host.querySelectorAll('h2'), (h) => h.textContent!.trim());
    const { fixture, host } = show({ run: run({ status: 'Running', checkouts }) });
    // It is on its way.
    expect(headings(host).slice(0, 2)).toEqual(['AI plan', 'Chat context']);
    expect(host.querySelector('.studio-details-close + section > .gw-toolbar')).not.toBeNull();
    for (const status of ['Running', 'Needs you', 'Stopped', 'In review']) {
      fixture.componentRef.setInput('run', run({ status, checkouts }));
      fixture.componentRef.setInput('plan', plan);
      fixture.detectChanges();
      expect(headings(host)[0]).toBe('AI plan');
    }
    // Finished work without a plan, and a chat without folders, leave the part out.
    fixture.componentRef.setInput('plan', null);
    fixture.detectChanges();
    expect(headings(host)[0]).toBe('Chat context');
    fixture.componentRef.setInput('run', run({ status: 'Running', checkouts: [] }));
    fixture.detectChanges();
    expect(headings(host)[0]).toBe('Chat context');
  });

  it('says for which folders it cannot list changes once the agent has finished', () => {
    const checkouts = [checkout('api'), notes, { ...notes, id: 'plans', name: 'plans' }];
    const { fixture, host, text } = show({ run: run({ status: 'Running', checkouts }) });
    expect(host.querySelector('#unlisted-changes')).toBeNull();
    fixture.componentRef.setInput('run', run({ checkouts }));
    fixture.detectChanges();
    expect(text('#unlisted-changes')).toContain('GateRook cannot list changes in notes, plans.');
    fixture.componentRef.setInput('run', run({ checkouts: [checkout('api')] }));
    fixture.detectChanges();
    expect(host.querySelector('#unlisted-changes')).toBeNull();
  });

  it('shows a folder without a branch as a local one', () => {
    const { host } = show({
      run: run(),
      project: 'Payments',
      repositories: [checkout('api'), notes],
    });
    const lines = Array.from(host.querySelectorAll('.gw-card__heading'), (line) => [
      line.textContent!.replace(/\s+/g, ' ').trim(),
      !!line.querySelector('.lucide-folder-git-2'),
    ]);
    expect(lines).toEqual([
      ['apiWorktree main → update/r1', true],
      ['notesLocal No branch', false],
    ]);
  });

  it('reads the changes again once Git is there', async () => {
    window.workspace = { 'program.install': async () => ({ value: true }) };
    failure = 'GIT_REQUIRED';
    const { host } = show({ run: run() });
    expect(host.textContent).not.toContain('Try again');
    const button = host.querySelector<HTMLButtonElement>('gw-remedy button')!;
    expect(button.textContent.trim()).toBe('Download Git');
    button.click();
    await vi.waitFor(() => expect(load).toHaveBeenCalledExactlyOnceWith(run(), true));
  });
});

const issue: Issue = {
  id: 'b.10001',
  source: 'jira',
  scope: 'PAY',
  key: 'PAY-318',
  title: 'Show the refund reason',
  description: 'Support cannot see why a refund was made.',
  status: 'To do',
  type: 'Story',
  phase: 'todo',
  revision: '1',
};

describe('Details of a chat with a linked task', () => {
  let limited: { limited?: string };
  const get = vi.fn();
  beforeEach(() => {
    limited = {};
    get.mockReset().mockResolvedValue({ value: issue });
    window.workspace = {
      'integration.status': async () => ({
        value: [
          {
            id: 'b',
            provider: 'jira',
            host: 'example.atlassian.net',
            account: 'demo',
            scopes: ['PAY'],
            checked: '',
            pending: false,
            ...limited,
          },
        ],
      }),
      'issue.list': async () => ({ value: { issues: [], partial: false } }),
      'issue.get': get,
    };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    delete window.workspace;
  });

  it('loads the description by itself when a limit ends', async () => {
    const store = TestBed.inject(TicketsStore);
    limited = { limited: new Date(Date.now() + 60_000).toISOString() };
    await store.refresh();
    const fixture = TestBed.createComponent(RunDetails);
    fixture.componentRef.setInput('issueID', issue.id);
    const text = () => {
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    };
    expect(text()).toContain('The description then loads by itself.');
    expect(text()).toMatch(/Jira limits requests until \d+:\d\d\s[AP]M\./);
    expect(get).not.toHaveBeenCalled();
    limited = {};
    store.changed();
    await vi.waitFor(() => expect(text()).toContain('Support cannot see why'));
    expect(text()).not.toContain('limits requests');
    expect(get).toHaveBeenCalledOnce();
  });
});
