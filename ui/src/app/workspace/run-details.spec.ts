import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Checkout, Run } from './model';
import { RunDetails } from './run-details';
import { RunReviews } from './run-reviews';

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
    expect(headings(host)).toEqual(['AI plan', 'Environment']);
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
    expect(headings(host)).toEqual(['Environment']);
    fixture.componentRef.setInput('run', run({ status: 'Running', checkouts: [] }));
    fixture.detectChanges();
    expect(headings(host)).toEqual(['Environment']);
  });

  it('leads to the chats that are linked to the task, and leaves the ticket to its own tab', () => {
    const chats = [run({ id: 'c1', title: 'Compare two caches', ticket: '', linked: 'b.1' })];
    const { fixture, host } = show({ run: run({ ticket: 'b.1' }), chats });
    const link = host.querySelector<HTMLAnchorElement>('a.gw-link')!;
    expect([link.textContent!.trim(), link.hash]).toEqual(['Compare two caches', '#chat/c1']);
    fixture.componentRef.setInput('chats', []);
    fixture.detectChanges();
    expect(Array.from(host.querySelectorAll('h2'), (h) => h.textContent!.trim())).toEqual(['Environment']);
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

  it('leads from where the agent works to what is known about it', () => {
    const { fixture, host, text } = show({ run: run(), project: 'Payments', projectID: 'pay', known: 0 });
    const link = () => host.querySelector('a[href="#project/pay/memory"]');
    expect(link()).toBeNull();
    fixture.componentRef.setInput('known', 4);
    fixture.detectChanges();
    expect(text('a[href="#project/pay/memory"]')).toBe('Memory of Payments4');
    // A chat without a project has only a memory of its own.
    fixture.componentRef.setInput('projectID', '');
    fixture.detectChanges();
    expect(link()).toBeNull();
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
