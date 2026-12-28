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
    const lines = Array.from(host.querySelectorAll('.studio-plan-step'), (line) => [
      line.textContent!.replace(/\s+/g, ' ').trim(),
      !!line.querySelector('.lucide-folder-git-2'),
    ]);
    expect(lines).toEqual([
      ['apifrom main', true],
      ['notesNo branch', false],
    ]);
  });

  it('names each branch once and copies it', async () => {
    const copied = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { clipboard: { writeText: copied } });
    const { host } = show({
      run: run(),
      project: 'Payments',
      repositories: [checkout('api'), checkout('web'), checkout('site', { base: 'v3', branch: 'v3', direct: true }), notes],
    });
    const words = (at: Element | null) => at?.textContent?.replace(/\s+/g, ' ').trim();
    const places = Array.from(host.querySelectorAll('[aria-labelledby="place-title"] > .gw-stack'), (place) => [
      words(place.querySelector('button')),
      Array.from(place.querySelectorAll('li'), words),
    ]);
    // Several repositories of a task have the same branch. A folder of the person has its own.
    expect(places).toEqual([
      ['update/r1Worktree', ['apifrom main', 'webfrom main']],
      ['v3Local', ['site']],
      [undefined, ['notesNo branch']],
    ]);
    const copy = host.querySelector<HTMLButtonElement>('button[title="Copy update/r1"]')!;
    expect(copy.getAttribute('aria-label')).toBe('Copy branch name update/r1');
    copy.click();
    await vi.waitFor(() => expect(copied).toHaveBeenCalledExactlyOnceWith('update/r1'));
    vi.unstubAllGlobals();
  });

  it('keeps memory and instructions apart from the place of the work', () => {
    const headings = (host: HTMLElement) => Array.from(host.querySelectorAll('h2'), (h) => h.textContent!.trim());
    const { fixture, host } = show({ run: run(), project: 'Payments', projectID: 'pay', known: 4, repositories: [checkout('api')] });
    const rows = () =>
      Array.from(host.querySelectorAll('[aria-labelledby="knowledge-title"] .studio-file'), (row) => row.textContent!.replace(/\s+/g, ' ').trim());
    expect(headings(host)).toEqual(['Environment', 'Memory and instructions']);
    expect(rows()).toEqual(['Memory of Payments4', 'Instructions']);
    fixture.componentRef.setInput('repositories', [checkout('api'), checkout('web')]);
    fixture.componentRef.setInput('known', 0);
    fixture.detectChanges();
    expect(rows()).toEqual(['Instructions for api', 'Instructions for web']);
    fixture.componentRef.setInput('repositories', []);
    fixture.detectChanges();
    expect(headings(host)).toEqual(['Environment']);
  });

  it('shows the way of a task only while Assist finishes it', () => {
    const { fixture, host } = show({ run: run({ mode: 'assist', status: 'Running', checkouts: [checkout('api')] }) });
    const way = () => host.querySelector('section[aria-labelledby="way-title"]');
    expect(way()).not.toBeNull();
    for (const over of [{ mode: 'bypass' }, { mode: 'assist', kind: 'release' }]) {
      fixture.componentRef.setInput('run', run({ status: 'Running', checkouts: [checkout('api')], ...over }));
      fixture.detectChanges();
      expect(way()).toBeNull();
    }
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

  describe('Repository instructions', () => {
    function editor(started = true) {
      HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
        this.open = true;
      };
      HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement, value = '') {
        this.returnValue = value;
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
      const repositories = [checkout('api'), checkout('store')];
      const read = vi.fn(async (input: object) => ({
        value: (input as { scope: string }).scope === 'shared'
          ? { file: 'AGENTS.md', branch: 'main', text: 'Build first', revision: 'v1' }
          : { text: 'Keep it short', revision: 'private' },
      }));
      const save = vi.fn(async (_input: object): Promise<{ error?: string; value?: boolean }> => ({ value: true }));
      window.workspace = { 'instructions.read': read, 'instructions.save': save };
      const { fixture, host } = show({
        project: 'Payments', repositories, run: started ? run({ checkouts: repositories }) : undefined,
      });
      const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) => host.querySelector<T>(selector)!;
      const settle = async () => {
        fixture.detectChanges();
        await new Promise((done) => setTimeout(done));
        await fixture.whenStable();
        fixture.detectChanges();
      };
      const text = () => get<HTMLTextAreaElement>('#repo-instructions');
      const type = (value: string) => {
        text().value = value;
        text().dispatchEvent(new Event('input'));
        fixture.detectChanges();
      };
      const click = async (selector: string) => {
        get(selector).click();
        await settle();
      };
      const open = () => click('[aria-label="Instructions for store"]');
      return { host, get, text, open, click, type, read, save, fixture, settle };
    }

    it('reads only on open, keeps both drafts and saves to the chosen checkout and scope', async () => {
      const { get, text, open, click, type, read, save } = editor();
      expect(read).not.toHaveBeenCalled();
      await open();
      expect(read).toHaveBeenCalledExactlyOnceWith({ id: 'store', run: 'r1', scope: 'shared' });
      expect(get('dialog').textContent).toContain('AGENTS.md');
      expect(get('[data-instructions]').disabled).toBe(true);
      type('Build and test');
      await click('input[value="personal"]');
      expect(text().value).toBe('Keep it short');
      type('Show commands');
      await click('input[value="shared"]');
      expect(text().value).toBe('Build and test');
      await click('[data-instructions]');
      expect(save).toHaveBeenCalledExactlyOnceWith({
        id: 'store', run: 'r1', scope: 'shared', revision: 'v1', text: 'Build and test',
      });
      expect(text().value).toBe('Show commands');
      await click('[data-instructions]');
      expect(save).toHaveBeenLastCalledWith({
        id: 'store', run: 'r1', scope: 'personal', revision: 'private', text: 'Show commands',
      });
      expect(get('dialog')).toBeNull();
      expect(load).toHaveBeenCalledOnce();
    });

    it('keeps stale edits for copying, requires a reload and refreshes an original folder after saving', async () => {
      const { get, text, open, click, type, read, save, fixture } = editor(false);
      const refresh = vi.fn();
      fixture.componentInstance.folderEdited.subscribe(refresh);
      await open();
      expect(read).toHaveBeenCalledWith({ id: 'store', run: '', scope: 'shared' });
      expect(get('#instructions-status').textContent).toContain('Original folder');
      save.mockResolvedValueOnce({ error: 'STALE' });
      type('A draft');
      await click('[data-instructions]');
      expect(get('[role=alert]').textContent).toContain('changed');
      expect(text().value).toBe('A draft');
      expect(get('[data-instructions]').disabled).toBe(true);
      read.mockResolvedValueOnce({ value: { file: 'AGENTS.md', branch: 'main', text: 'Agent edit', revision: 'v2' } });
      await click('dialog .gw-dialog__body button');
      expect(text().value).toBe('Agent edit');
      type('Agent edit and mine');
      await click('[data-instructions]');
      expect(save).toHaveBeenLastCalledWith({
        id: 'store', run: '', scope: 'shared', revision: 'v2', text: 'Agent edit and mine',
      });
      expect(refresh).toHaveBeenCalledOnce();
    });

    it('keeps a late read in its own tab and confirms discarding a private draft', async () => {
      const { get, text, open, click, type, read, save, settle } = editor();
      let resolve!: (reply: Awaited<ReturnType<typeof read>>) => void;
      read.mockReturnValueOnce(new Promise((done) => (resolve = done)));
      await open();
      expect(text().readOnly).toBe(true);
      await click('input[value="personal"]');
      type('Mine');
      resolve({ value: { file: 'CLAUDE.md', text: 'Theirs', revision: 'v2', branch: 'main' } });
      await settle();
      expect(text().value).toBe('Mine');
      await click('.gw-dialog__close');
      expect(get('[role=alert]').textContent).toContain('Discard');
      await click('button.gw-btn--danger');
      expect(get('dialog')).toBeNull();
      expect(save).not.toHaveBeenCalled();
    });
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
