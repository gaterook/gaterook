import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import type { Run } from './model';
import { ReviewActions, RunChanges, RunDialogs, type ReviewStep } from './run-review';
import { Changed, RunReviews, type Pull } from './run-reviews';
import { changedFiles, type RepoChanges } from './run-view';

const run = {
  id: 'r1',
  title: 'PAY-318 · Show the refund reason',
  ticket: 'jira.PAY-318',
  agent: 'codex',
  status: 'In review',
  revision: 1,
} as Run;
const patch = [
  'diff --git a/src/refund.ts b/src/refund.ts',
  '--- a/src/refund.ts',
  '+++ b/src/refund.ts',
  '@@ -1,2 +1,3 @@',
  ' const refund = read();',
  '-show(refund);',
  "+const reason = refund.reason ?? 'None';",
  '+show(refund, reason);',
  '',
].join('\n');
const repo = (name: string, over: Partial<RepoChanges> = {}): RepoChanges => ({
  id: name,
  name,
  base: 'main',
  branch: 'update/r1',
  head: '0f3c9d2b7a6e',
  direct: false,
  merged: false,
  dirty: false,
  digest: 'd-' + name,
  truncated: false,
  patch,
  files: changedFiles(patch),
  ...over,
});
const pull: Pull = {
  number: 7,
  state: 'open',
  url: 'https://github.example/acme/api/pull/7',
  title: 'Show the refund reason',
  body: 'Support needs it.',
  draft: false,
  scope: 'acme/api',
  account: '@alex',
  head: 'update/r1',
  headSHA: '0f3c9d2b7a6e',
  base: 'main',
};

/** The run went on after its pull request was opened, and the GitHub CLI can push. */
const newer = { head: 'fe12dc34ba56' };
const waiting: Pull = { ...pull, pushable: true };
const uncommitted =
  'This run has changes that are not committed. Commit them first, then push them to this PR.';
const unchecked =
  'This run has changes that are not committed. GateRook cannot check them here, so commit and push them in your Git client.';

/** Stands in for the store: the components only show it and call its actions. */
class Reviews {
  readonly rows = signal<readonly RepoChanges[]>([]);
  readonly open = signal<Readonly<Record<string, Pull>>>({});
  /** Pull requests that GitHub did not describe yet, and why it could not describe them. */
  readonly numbers = signal<Readonly<Record<string, number>>>({});
  /** Why the run, or a folder of it, could not be read. */
  readonly failures = signal<Readonly<Record<string, string>>>({});
  /** Repositories without a remote on GitHub. */
  readonly local = signal<readonly string[]>([]);
  /** Repositories that left the run and whose worktree cannot be read. */
  readonly lost = signal<readonly string[]>([]);
  readonly steps = signal<readonly string[]>([]);
  readonly repos = () => this.rows();
  readonly unread = () => this.lost();
  readonly pull = (_run: Run, folder: string) => this.open()[folder];
  readonly pullNumber = (_run: Run, folder: string) =>
    this.open()[folder]?.number ?? this.numbers()[folder];
  readonly failure = (_run: Run, folder = '') => this.failures()[folder] ?? '';
  readonly hosted = (folder: string) => !this.local().includes(folder);
  readonly published = (changed: Run, { id }: RepoChanges) =>
    !!this.pullNumber(changed, id) && this.open()[id]?.state !== 'closed';
  readonly done = () => this.steps();
  readonly commit = vi.fn(async (..._args: unknown[]) => undefined);
  readonly merge = vi.fn(async (..._args: unknown[]) => undefined);
  readonly publish = vi.fn(
    async (
      _run: Run,
      _repo: RepoChanges,
      { draft }: { draft: boolean },
    ): Promise<Pull | undefined> => ({
      ...pull,
      draft,
    }),
  );
  readonly update = vi.fn(async (_run: Run, { id, head }: RepoChanges): Promise<Pull> => {
    const updated = { ...this.open()[id], headSHA: head };
    this.open.update((all) => ({ ...all, [id]: updated }));
    return updated;
  });
  readonly readPulls = vi.fn(async (..._args: unknown[]) => undefined);
  readonly changePull = vi.fn(async (..._args: unknown[]) => undefined);
  readonly check = vi.fn(async (..._args: unknown[]) => undefined);
}

describe('Finished run', () => {
  let reviews: Reviews;
  beforeEach(() => {
    reviews = new Reviews();
    TestBed.configureTestingModule({
      providers: [workspaceIcons(), { provide: RunReviews, useValue: reviews }],
    });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });
  const buttons = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('button'), (b) => b.textContent!.trim().replace(/\s+/g, ' '));
  const named = (host: HTMLElement, name: string) =>
    Array.from(host.querySelectorAll('button')).find((b) => b.textContent!.trim() === name)!;
  const toasts = () =>
    TestBed.inject(Toasts)
      .all()
      .map(({ title }) => title);
  const refusal = (text: string, code: string) => Object.assign(new Error(text), { code });

  describe('quick actions', () => {
    function show() {
      const fixture = TestBed.createComponent(ReviewActions);
      fixture.componentRef.setInput('run', run);
      const steps: ReviewStep[] = [];
      const pulls = vi.fn();
      fixture.componentInstance.show.subscribe((step) => steps.push(step));
      fixture.componentInstance.pulls.subscribe(pulls);
      fixture.detectChanges();
      return { fixture, host: fixture.nativeElement as HTMLElement, steps, pulls };
    }

    it('offers only what can be done with these changes', () => {
      reviews.rows.set([repo('api', { direct: true })]);
      const { fixture, host } = show();
      // Direct edits are on the branch already.
      expect(buttons(host).slice(0, 2)).toEqual(['Review changes +2−1', 'Code review']);
      reviews.rows.set([repo('api', { merged: true, into: 'develop' }), repo('web')]);
      fixture.detectChanges();
      expect(buttons(host).slice(0, 4)).toEqual([
        'Review changes +4−2',
        'Merge to…',
        'Create PR',
        'Code review',
      ]);
      expect(host.querySelector('[role="status"]')?.textContent).toContain(
        'Merged · api → develop',
      );
      reviews.local.set(['api']);
      fixture.detectChanges();
      expect(buttons(host)).toContain('Create PR');
      reviews.local.set(['api', 'web']);
      fixture.detectChanges();
      expect(buttons(host)).not.toContain('Create PR');
    });

    it('waits for a repository that left the run with its changes', () => {
      const { fixture, host } = show();
      const offered = (...rows: RepoChanges[]) => {
        reviews.rows.set(rows);
        fixture.detectChanges();
        return buttons(host).slice(1, -2);
      };
      const away = { removed: true };
      expect(offered(repo('api', away), repo('web'))).toEqual(['Merge to…', 'Code review']);
      expect(offered(repo('api', away))).toEqual(['Merge to…', 'Code review']);
    });

    it('keeps the rest at hand after a merge', () => {
      const { fixture, host } = show();
      const after = (into?: string) => {
        reviews.rows.set([repo('api', { merged: true, into })]);
        fixture.detectChanges();
        expect(host.querySelectorAll('.studio-test')).toHaveLength(2);
        return [
          host.querySelector('[role="status"]')?.textContent?.trim(),
          buttons(host).slice(1, -2),
        ];
      };
      expect(after('develop')).toEqual([
        'Merged · api → develop',
        ['Merge to…', 'Create PR', 'Code review'],
      ]);
      // The branch that the run started from has the work, so no merge is left.
      expect(after('main')).toEqual(['Merged · api → main', ['Create PR', 'Code review']]);
      expect(after()).toEqual(['Merged · api → main', ['Create PR', 'Code review']]);
    });

    it('leads to an open pull request, or to the list of several', () => {
      reviews.rows.set([repo('api')]);
      reviews.open.set({ api: pull });
      const { fixture, host, steps, pulls } = show();
      named(host, 'View PR').click();
      expect(steps).toEqual([{ kind: 'view', folder: 'api' }]);
      reviews.rows.set([repo('api'), repo('web')]);
      fixture.detectChanges();
      named(host, 'Pull requests').click();
      expect(pulls).toHaveBeenCalledOnce();
    });

    it('shows how far the checks are', () => {
      reviews.rows.set([repo('api')]);
      reviews.steps.set(['revision', 'behavior']);
      const { fixture, host, steps } = show();
      const dev = host.querySelector<HTMLButtonElement>('.studio-test')!;
      expect(dev.textContent).toContain('2/3');
      dev.click();
      expect(steps).toEqual([{ kind: 'check', env: 'Dev' }]);
      reviews.steps.set(['revision', 'behavior', 'regression']);
      fixture.detectChanges();
      expect(dev.querySelector('.gw-icon-tile--success')).toBeTruthy();
    });
  });

  describe('changes in Details', () => {
    function show(over: Partial<Run> = {}) {
      const fixture = TestBed.createComponent(RunChanges);
      fixture.componentRef.setInput('run', { ...run, ...over });
      fixture.componentRef.setInput('body', () => 'The last answer');
      const steps: ReviewStep[] = [];
      const changed = vi.fn();
      fixture.componentInstance.show.subscribe((step) => steps.push(step));
      fixture.componentInstance.changed.subscribe(changed);
      fixture.detectChanges();
      return { fixture, host: fixture.nativeElement as HTMLElement, steps, changed };
    }
    const create = (host: HTMLElement) =>
      host.querySelector<HTMLButtonElement>('.gw-btn-group > button')!;
    const choose = (host: HTMLElement, mode: string) => {
      host.querySelector<HTMLButtonElement>('.gw-btn-group [aria-haspopup="menu"]')!.click();
      host.querySelector<HTMLButtonElement>(`[data-value="${mode}"]`)!.click();
    };

    it.each([
      ['it is not on GitHub', {}, ['api'], {}, 'This repository has no remote on GitHub.'],
      ['the agent asks', { status: 'Needs you' }, [], {}, 'Answer the agent first'],
      ['the agent works', { status: 'Running' }, [], {}, 'when the agent finishes'],
      ['the edits are direct', {}, [], { direct: true }, 'Choose a source branch different'],
      ['the change was cut', {}, [], { truncated: true }, 'GateRook cannot check this'],
      ['the repository left', {}, [], { removed: true }, 'Add this repository back to the run'],
      ['its origin is unread after it left', {}, ['api'], { removed: true }, 'back to the run'],
    ])('says why there is no pull request when %s', (_when, over, local, change, reason) => {
      reviews.rows.set([repo('api', change)]);
      reviews.local.set(local);
      const { host, steps } = show(over);
      const button = create(host);
      expect(button.getAttribute('aria-disabled')).toBe('true');
      const note = host.querySelector('#' + button.getAttribute('aria-describedby'));
      expect(note?.textContent?.replace(/\s+/g, ' ')).toContain(reason);
      button.click();
      expect(reviews.publish).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
    });

    it('says which repositories cannot be read, beside the changes of the others', () => {
      reviews.lost.set(['docs', 'web']);
      const { fixture, host } = show();
      const notes = () =>
        [...host.querySelectorAll(':scope > p')].map((note) => note.textContent!.trim());
      const note = (name: string) =>
        `Changes in ${name} are not shown. Its worktree is on another branch or cannot be read.`;
      expect(notes()).toEqual([note('docs'), note('web')]);
      expect(buttons(host)).toEqual([]);
      reviews.rows.set([repo('api')]);
      fixture.detectChanges();
      expect(notes()).toEqual([note('docs'), note('web')]);
      expect(create(host).getAttribute('aria-disabled')).toBeNull();
      expect(buttons(host).at(-1)).toBe('Review changes');
    });

    it('publishes work that a local branch has already', async () => {
      reviews.rows.set([repo('api', { merged: true, into: 'develop' })]);
      const { host, changed } = show({ status: 'Merged' });
      expect(host.textContent).toContain('Merged into develop.');
      create(host).click();
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect(reviews.publish).toHaveBeenCalledOnce();
    });

    it('creates a pull request in the chosen way and shows an error beside its repository', async () => {
      reviews.rows.set([repo('api'), repo('web')]);
      reviews.publish.mockRejectedValueOnce(new Error('Push the branch.'));
      const { fixture, host, steps, changed } = show();
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      choose(host, 'draft');
      fixture.detectChanges();
      expect(create(host).textContent?.trim()).toBe('Create draft PR');
      create(host).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
      });
      const [api, web] = Array.from(host.querySelectorAll('.studio-repo-changes'));
      expect(api.textContent).toContain('Push the branch.');
      expect(web.textContent).not.toContain('Push the branch.');
      expect(changed).not.toHaveBeenCalled();
      create(host).click();
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      // The key of the ticket is in the text.
      expect(reviews.publish).toHaveBeenLastCalledWith(run, reviews.rows()[0], {
        title: 'Show the refund reason',
        body: 'The last answer',
        draft: true,
      });
      expect(say.mock.calls.flat()).toContain('Draft PR #7 created in api');
      choose(host, 'manual');
      create(host).click();
      expect(steps).toEqual([{ kind: 'manual', folder: 'api' }]);
    });

    it.each([
      ['a commit', { dirty: true }, 'draft', { kind: 'pull', folder: 'api', mode: 'draft' }],
      ['the text', {}, 'manual', { kind: 'manual', folder: 'api' }],
    ])('leaves it to the window for %s to say what stops the next try', async (...all) => {
      const [, now, mode, step] = all;
      const text = 'late.ts changed in the meantime. Check the changes, then try again.';
      reviews.rows.set([repo('api')]);
      reviews.publish.mockImplementationOnce(async () => {
        reviews.rows.set([repo('api', now)]);
        throw new Changed(text, []);
      });
      const { fixture, host, steps } = show();
      create(host).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelector('[role="alert"]')?.textContent).toBe(text);
      });
      choose(host, mode);
      create(host).click();
      fixture.detectChanges();
      expect(steps).toEqual([step]);
      expect(host.querySelector('[role="alert"]')).toBeNull();
    });

    it('commits first when there is nothing to publish yet, and links an open pull request', () => {
      reviews.rows.set([repo('api', { dirty: true }), repo('web')]);
      reviews.open.set({ web: pull });
      const { fixture, host, steps } = show();
      create(host).click();
      expect(steps).toEqual([{ kind: 'pull', folder: 'api', mode: 'regular' }]);
      expect(reviews.publish).not.toHaveBeenCalled();
      const web = host.querySelectorAll('.studio-repo-changes')[1];
      expect(web.querySelector('.studio-pr')?.textContent).toContain('#7');
      Array.from(web.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find((item) => item.textContent!.includes('Dismiss'))!
        .click();
      fixture.detectChanges();
      expect(web.querySelector('.studio-pr')).toBeNull();
      const restore = named(web as HTMLElement, 'Show PR');
      expect(document.activeElement).toBe(restore);
      restore.click();
      fixture.detectChanges();
      expect(web.querySelector('.studio-pr')).toBeTruthy();
      expect(document.activeElement).toBe(web.querySelector('[data-pr="more"]'));
      choose(host, 'draft');
      create(host).click();
      expect(steps.at(-1)).toEqual({ kind: 'pull', folder: 'api', mode: 'draft' });
    });

    const items = (host: HTMLElement) =>
      Array.from(host.querySelectorAll<HTMLElement>('.studio-pr [role="menuitem"]'), (item) =>
        item.textContent!.trim(),
      );
    const pick = (host: HTMLElement, name: string) =>
      Array.from(host.querySelectorAll<HTMLElement>('.studio-pr [role="menuitem"]'))
        .find((item) => item.textContent!.trim() === name)!
        .click();
    const status = (host: HTMLElement) =>
      host.querySelector('.studio-pr .gw-status')?.textContent?.trim();

    it.each([
      ['Open', 'success', {}, ['Merge PR', 'Convert to draft']],
      ['Draft', 'neutral', { draft: true }, []],
      ['Merged', 'brand', { state: 'merged' as const }, []],
      ['Closed', 'danger', { state: 'closed' as const }, []],
    ])('shows a pull request as %s', (label, tone, over, offered) => {
      reviews.rows.set([repo('api')]);
      reviews.open.set({ api: { ...pull, ...over } });
      const { host } = show();
      expect(status(host)).toBe(label);
      expect(host.querySelector('.studio-pr .gw-status--' + tone)).toBeTruthy();
      expect(items(host)).toEqual([
        'View pull request',
        'Copy link',
        'View changes',
        ...offered,
        'Dismiss',
      ]);
      expect(host.textContent!.includes('Mark as ready on GitHub')).toBe(label === 'Draft');
      // Work whose pull request was closed can have another one.
      expect(!!host.querySelector('.gw-btn-group')).toBe(label === 'Closed');
    });

    it.each([
      ['the agent asks', { status: 'Needs you' }, {}, 'Answer the agent first'],
      ['the agent works', { status: 'Running' }, {}, 'when the agent finishes'],
      ['the run was stopped', { status: 'Stopped' }, {}, 'Change this PR on GitHub.'],
      ['there is newer work', {}, { head: 'another' }, 'push the branch yourself.'],
      ['a file changed', {}, { dirty: true }, uncommitted],
      ['a large change is not committed', {}, { dirty: true, truncated: true }, unchecked],
      ['the repository left', {}, { removed: true }, 'back to the run to change this PR'],
    ])('leaves an open pull request alone when %s', (_when, over, change, reason) => {
      reviews.rows.set([repo('api', change)]);
      reviews.open.set({ api: pull });
      const { host } = show(over);
      expect(host.querySelector('.studio-repo-changes > p')?.textContent).toContain(reason);
      expect(items(host)).not.toContain('Merge PR');
      expect(items(host)).not.toContain('Convert to draft');
      expect(named(host, 'Push new commits')).toBeUndefined();
    });

    it.each([
      ['it is open', 'In review', waiting, newer, true],
      ['it is a draft', 'In review', { ...waiting, draft: true }, newer, true],
      ['a local branch has the work already', 'Merged', waiting, { ...newer, merged: true }, true],
      ['it has the newest commit', 'In review', waiting, {}, false],
      ['GitHub has other commits', 'In review', { ...waiting, ahead: true }, newer, false],
      ['it is merged', 'In review', { ...waiting, state: 'merged' as const }, newer, false],
      ['it is closed', 'In review', { ...waiting, state: 'closed' as const }, newer, false],
      ['a file is not committed', 'In review', waiting, { ...newer, dirty: true }, false],
      ['the change was cut', 'In review', waiting, { ...newer, truncated: true }, false],
      ['the repository left the run', 'In review', waiting, { ...newer, removed: true }, false],
      ['the agent works', 'Running', waiting, newer, false],
      ['the agent asks', 'Needs you', waiting, newer, false],
      ['the run was stopped', 'Stopped', waiting, newer, false],
      ['the account is one of the settings', 'In review', pull, newer, false],
    ])(
      'knows whether a pull request can get new commits when %s',
      (_when, status, open, change, offered) => {
        reviews.rows.set([repo('api', change)]);
        reviews.open.set({ api: open });
        const { host } = show({ status });
        const push = named(host, 'Push new commits');
        expect(!!push).toBe(offered);
        if (!offered) return;
        const reason = host.querySelector('#' + push.getAttribute('aria-describedby'));
        expect(reason?.textContent).toBe('This run has new commits. Push them to update this PR.');
        expect(items(host)).not.toContain('Merge PR');
      },
    );

    it('leads to the window of the pull request for changes that are not committed', () => {
      const changed = { ...newer, dirty: true };
      reviews.rows.set([repo('api', changed), repo('web', { ...changed, truncated: true })]);
      reviews.open.set({ api: waiting, web: { ...waiting, number: 8 } });
      const { fixture, host, steps } = show();
      const [api, web] = Array.from(host.querySelectorAll<HTMLElement>('.studio-repo-changes'));
      const commit = named(api, 'Commit changes');
      expect(commit.getAttribute('aria-haspopup')).toBe('dialog');
      const reason = host.querySelector('#' + commit.getAttribute('aria-describedby'));
      expect(reason?.textContent).toBe(uncommitted);
      commit.click();
      expect(steps).toEqual([{ kind: 'view', folder: 'api' }]);
      expect(reviews.commit).not.toHaveBeenCalled();
      expect(named(web, 'Commit changes')).toBeUndefined();
      fixture.componentRef.setInput('run', { ...run, status: 'Running' });
      fixture.detectChanges();
      expect(named(api, 'Commit changes')).toBeUndefined();
    });

    it('pushes new commits, and lets the pull request be merged again', async () => {
      reviews.rows.set([repo('api', newer), repo('web', newer)]);
      reviews.open.set({ api: waiting, web: { ...waiting, number: 8 } });
      const { fixture, host } = show();
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      const [api, web] = Array.from(host.querySelectorAll<HTMLElement>('.studio-repo-changes'));
      const push = (at: HTMLElement) => named(at, 'Push new commits');
      let refuse = (_reason: Error) => {};
      reviews.update.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
      push(api).focus();
      push(api).click();
      fixture.detectChanges();
      expect(push(api).getAttribute('aria-busy')).toBe('true');
      expect(push(web).getAttribute('aria-disabled')).toBe('true');
      push(web).click();
      push(api).click();
      expect(reviews.update).toHaveBeenCalledExactlyOnceWith(run, reviews.rows()[0]);
      refuse(new Error('GitHub refused update/r1.'));
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(api.querySelector('[role="alert"]')?.textContent).toBe('GitHub refused update/r1.');
      });
      expect(web.querySelector('[role="alert"]')).toBeNull();
      // A closed question leaves everything as it was, without a message.
      reviews.update.mockRejectedValueOnce(refusal('Cancelled.', 'CANCELLED'));
      push(api).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(push(api).getAttribute('aria-busy')).toBeNull();
      });
      expect(api.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(push(api));
      push(api).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(push(api)).toBeUndefined();
        expect(document.activeElement).toBe(api.querySelector('[data-pr="more"]'));
      });
      expect(say.mock.calls.flat()).toContain('PR #7 in api has commit fe12dc34ba56 now');
      expect(items(api)).toContain('Merge PR');
      expect(items(web)).not.toContain('Merge PR');
    });

    it('offers new commits also for a pull request that the person dismissed', async () => {
      reviews.rows.set([repo('api', newer)]);
      reviews.open.set({ api: waiting });
      const { fixture, host } = show();
      pick(host, 'Dismiss');
      fixture.detectChanges();
      named(host, 'Push new commits').click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(document.activeElement).toBe(named(host, 'Show PR'));
      });
      expect(named(host, 'Push new commits')).toBeUndefined();
    });

    it('changes an open pull request and says why GitHub refused', async () => {
      reviews.rows.set([repo('api'), repo('web')]);
      reviews.open.set({ api: pull });
      const { fixture, host } = show();
      let refuse = (_reason: Error) => {};
      reviews.changePull.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
      pick(host, 'Merge PR');
      fixture.detectChanges();
      expect(reviews.changePull).toHaveBeenCalledExactlyOnceWith(run, 'api', 'pull.merge');
      expect(status(host)).toBe('Merging…');
      expect(items(host)).not.toContain('Convert to draft');
      // An answer that takes long must not take the focus from what the person does meanwhile.
      const field = document.body.appendChild(document.createElement('input'));
      field.focus();
      refuse(new Error('Reviews are missing.'));
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelector('[role="alert"]')?.textContent).toBe('Reviews are missing.');
        expect(status(host)).toBe('Open');
      });
      fixture.detectChanges();
      expect(document.activeElement).toBe(field);
      field.remove();
      reviews.changePull.mockRejectedValueOnce(
        Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' }),
      );
      pick(host, 'Convert to draft');
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(status(host)).toBe('Open');
      });
      expect(reviews.changePull).toHaveBeenLastCalledWith(run, 'api', 'pull.draft');
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(host.querySelector('[data-pr="more"]'));
    });

    it('keeps the state of one run away from another run in the same folder', async () => {
      reviews.rows.set([repo('api')]);
      let refuse = (_reason: Error) => {};
      reviews.publish.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
      const { fixture, host } = show();
      const open = (id: string) => {
        fixture.componentRef.setInput('run', { ...run, id });
        fixture.detectChanges();
      };
      const label = () => create(host).textContent?.trim();
      choose(host, 'draft');
      create(host).click();
      fixture.detectChanges();
      expect(label()).toBe('Create draft PR');
      expect(create(host).getAttribute('aria-busy')).toBe('true');
      expect(create(host).firstElementChild?.className).toContain('gw-spinner');
      open('r2');
      expect(label()).toBe('Create PR');
      const focused = document.body.appendChild(document.createElement('input'));
      focused.focus();
      refuse(new Error('Push the branch.'));
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(create(host).getAttribute('aria-disabled')).toBeNull();
      });
      expect(host.querySelector('[role="alert"]')).toBeNull();
      reviews.open.set({ api: pull });
      fixture.detectChanges();
      pick(host, 'Dismiss');
      fixture.detectChanges();
      expect(named(host, 'Show PR')).toBeTruthy();
      open('r1');
      expect(named(host, 'Show PR')).toBeUndefined();
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('Push the branch.');
      reviews.open.set({});
      fixture.detectChanges();
      expect(label()).toBe('Create draft PR');
      focused.remove();
    });

    it('shows the number before GitHub answers and asks again after a failure', () => {
      reviews.rows.set([repo('api')]);
      reviews.numbers.set({ api: 7 });
      const { fixture, host } = show();
      expect(host.querySelector('.studio-pr')?.textContent).toContain('#7');
      expect(status(host)).toBe('Checking…');
      expect(host.querySelector('.gw-btn-group')).toBeNull();
      reviews.failures.set({ api: 'OFFLINE' });
      fixture.detectChanges();
      expect(status(host)).toBe('Unavailable');
      named(host, 'Try again').click();
      expect(reviews.readPulls).toHaveBeenCalledExactlyOnceWith(run, 0);
    });

    it('creates the pull request after the sign-in that it lacked', async () => {
      const signIn = vi.fn(async (_input: object) => ({ value: true }));
      window.workspace = { 'github.signin': signIn };
      reviews.rows.set([repo('api')]);
      reviews.publish.mockRejectedValueOnce(refusal('Sign in first.', 'GITHUB_SIGN_IN'));
      const { fixture, host, changed } = show();
      create(host).click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelector('[role="alert"]')?.textContent).toBe('Sign in first.');
      });
      named(host, 'Sign in to GitHub').click();
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      fixture.detectChanges();
      expect(signIn).toHaveBeenCalledExactlyOnceWith({});
      expect(reviews.publish).toHaveBeenCalledTimes(2);
      expect(reviews.publish.mock.calls[1]).toEqual(reviews.publish.mock.calls[0]);
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(named(host, 'Sign in to GitHub')).toBeUndefined();
    });

    it('reads a pull request again with another account', async () => {
      window.workspace = { 'github.signin': async () => ({ value: true }) };
      reviews.rows.set([repo('api')]);
      reviews.numbers.set({ api: 7 });
      reviews.failures.set({ api: 'GITHUB_ACCESS' });
      const { host } = show();
      expect(status(host)).toBe('Unavailable');
      expect(named(host, 'Try again')).toBeUndefined();
      named(host, 'Use another account').click();
      await vi.waitFor(() => expect(reviews.readPulls).toHaveBeenCalledExactlyOnceWith(run, 0));
    });
  });

  describe('windows', () => {
    async function show(step: ReviewStep, over: Partial<Run> = {}) {
      const fixture = TestBed.createComponent(RunDialogs);
      document.body.append(fixture.nativeElement);
      fixture.componentRef.setInput('run', { ...run, ...over });
      fixture.componentRef.setInput('body', () => 'The last answer');
      const changed = vi.fn();
      const quote = vi.fn();
      const guide = vi.fn();
      const failed = vi.fn();
      fixture.componentInstance.failed.subscribe(failed);
      fixture.componentInstance.changed.subscribe(changed);
      fixture.componentInstance.quote.subscribe(quote);
      fixture.componentInstance.guide.subscribe(guide);
      const host: HTMLElement = fixture.nativeElement;
      fixture.detectChanges();
      const dialog = host.querySelector('dialog')!;
      fixture.componentInstance.open(step);
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(dialog.open).toBe(true);
      });
      const confirm = () =>
        dialog.querySelector<HTMLButtonElement>('.gw-dialog__footer .gw-btn--primary')!;
      const send = async () => {
        confirm().click();
        await vi.waitFor(() => expect(changed).toHaveBeenCalled());
        fixture.detectChanges();
      };
      return { fixture, dialog, confirm, send, changed, quote, guide, failed };
    }
    const type = (field: Element, value: string) => {
      (field as HTMLInputElement).value = value;
      field.dispatchEvent(new Event('input'));
    };
    const notes = (dialog: HTMLElement) =>
      Array.from(dialog.querySelectorAll('p.gw-text-caption'), (note) =>
        note.textContent!.replace(/\s+/g, ' ').trim(),
      );
    const pushes =
      'If GitHub does not have this commit yet, GateRook pushes the branch after you confirm. Without the GitHub CLI, push it yourself first.';

    it('shows every changed line and quotes it in the chat', async () => {
      reviews.rows.set([repo('api'), repo('web')]);
      const { dialog, quote } = await show({ kind: 'changes', folder: 'api' });
      expect(dialog.querySelectorAll('.gw-diff')).toHaveLength(1);
      expect(dialog.querySelectorAll('.gw-diff__line--add')).toHaveLength(2);
      expect(dialog.querySelector('.gw-dialog__footer .gw-btn--primary')).toBeNull();
      dialog.querySelector<HTMLButtonElement>('[aria-label="Ask about src/refund.ts"]')!.click();
      expect(quote).toHaveBeenCalledExactlyOnceWith(
        "src/refund.ts\n> const reason = refund.reason ?? 'None';\n> show(refund, reason);\n\n",
      );
      expect(dialog.open).toBe(false);
    });

    it('merges every repository into its base and asks for a message only to commit', async () => {
      reviews.rows.set([
        repo('api'),
        repo('web', { base: 'master' }),
        repo('old', { merged: true }),
      ]);
      const clean = await show({ kind: 'merge' });
      expect(clean.confirm().textContent?.trim()).toBe('Merge to main and master');
      expect(clean.dialog.querySelectorAll('.studio-merge-row')).toHaveLength(2);
      expect(clean.dialog.querySelector('input[required]')).toBeNull();
      await clean.send();
      expect(reviews.merge).toHaveBeenCalledExactlyOnceWith(
        run,
        reviews.rows().slice(0, 2),
        run.title,
        {},
      );
      expect(clean.dialog.open).toBe(false);
      reviews.rows.set([repo('api', { dirty: true })]);
      const open = await show({ kind: 'merge' });
      type(open.dialog.querySelector('input[required]')!, '  ');
      open.fixture.detectChanges();
      expect(open.confirm().disabled).toBe(true);
    });

    it('asks for the repositories that left the run before a merge', async () => {
      const branches = vi.fn(async () => ({ error: 'DENIED' }));
      window.workspace = { 'repository.branches': branches };
      reviews.rows.set([repo('api', { removed: true }), repo('web')]);
      const { dialog, confirm } = await show({ kind: 'merge' });
      expect(dialog.querySelector('h2')?.textContent).toBe('Check the source folders');
      expect(dialog.querySelector('.gw-dialog__body')?.textContent?.trim()).toBe(
        'Restore the changed repositories in Manage repos before merging.',
      );
      expect(confirm()).toBeNull();
      expect(named(dialog, 'Close')).toBeTruthy();
      expect(branches).not.toHaveBeenCalled();
      // The others can still have pull requests of their own.
      const pulls = await show({ kind: 'pull' });
      expect(pulls.dialog.textContent).not.toContain('api');
      expect(pulls.confirm().textContent?.trim()).toBe('Create PR');
    });

    it('merges a repository into another branch that the person chose', async () => {
      const branches = vi.fn(async (input: object) =>
        'id' in input && input.id === 'web'
          ? { value: { branches: ['develop', 'main', 'update/r1'] } }
          : { error: 'DENIED' },
      );
      window.workspace = { 'repository.branches': branches };
      reviews.rows.set([repo('api'), repo('web')]);
      const { fixture, dialog, confirm, send } = await show({ kind: 'merge' });
      const menus = () => Array.from(dialog.querySelectorAll('gw-branch-menu'));
      const offered = (menu: Element) =>
        Array.from(menu.querySelectorAll('[role="option"]'), (o) => o.textContent!.trim());
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(offered(menus()[1])).toEqual(['develop', 'main']);
      });
      // The branches of the first one could not be read, so it goes where it started.
      expect(offered(menus()[0])).toEqual(['main']);
      const trigger = menus()[1].querySelector('button')!;
      expect(trigger.getAttribute('aria-label')).toBe('Merge target for web: main');
      trigger.click();
      menus()[1].querySelector<HTMLButtonElement>('[data-value="develop"]')!.click();
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-label')).toBe('Merge target for web: develop');
      expect(confirm().textContent?.trim()).toBe('Merge to main and develop');
      await send();
      expect(reviews.merge).toHaveBeenCalledExactlyOnceWith(run, reviews.rows(), run.title, {
        web: 'develop',
      });
      // The next window starts from the usual branches again.
      expect((await show({ kind: 'merge' })).confirm().textContent?.trim()).toBe('Merge to main');
    });

    it('goes on with the rest of a merge that stopped, and offers merged work to other branches', async () => {
      window.workspace = {
        'repository.branches': async () => ({
          value: { branches: ['develop', 'main', 'release'] },
        }),
      };
      reviews.rows.set([repo('api'), repo('web')]);
      const { fixture, dialog, confirm, send } = await show({ kind: 'merge' });
      const rows = (host: HTMLElement) =>
        Array.from(host.querySelectorAll('.studio-merge-row'), (row) => [
          row.querySelector('.gw-text-h3')!.textContent!.trim(),
          ...Array.from(row.querySelectorAll('[role="option"]'), (o) => o.textContent!.trim()),
        ]);
      const all = ['develop', 'main', 'release'];
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(rows(dialog)).toEqual([
          ['api', ...all],
          ['web', ...all],
        ]);
      });
      for (const menu of dialog.querySelectorAll('gw-branch-menu')) {
        menu.querySelector('button')!.click();
        menu.querySelector<HTMLButtonElement>('[data-value="develop"]')!.click();
      }
      fixture.detectChanges();
      expect(confirm().textContent?.trim()).toBe('Merge to develop');
      reviews.merge.mockImplementationOnce(async () => {
        reviews.rows.set([repo('api', { merged: true, into: 'develop' }), repo('web')]);
        throw new Error('The rest stopped.');
      });
      await send();
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('The rest stopped.');
      expect(rows(dialog)).toEqual([['web', ...all]]);
      const next = await show({ kind: 'merge' });
      await vi.waitFor(() => {
        next.fixture.detectChanges();
        expect(rows(next.dialog)).toEqual([
          ['api', 'main', 'release'],
          ['web', ...all],
        ]);
      });
      expect(next.confirm().textContent?.trim()).toBe('Merge to main');
    });

    it('stays open with the reason when an action stops, and quietly when it was cancelled', async () => {
      reviews.rows.set([repo('api')]);
      reviews.merge.mockRejectedValueOnce(new Error('main moved.'));
      const { dialog, send, changed } = await show({ kind: 'merge' });
      await send();
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('main moved.');
      changed.mockClear();
      reviews.merge.mockRejectedValueOnce(
        Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' }),
      );
      await send();
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
    });

    it('commits before a pull request can point at the work', async () => {
      reviews.rows.set([repo('api', { dirty: true }), repo('web')]);
      const { fixture, dialog, confirm, send } = await show({ kind: 'pull' });
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      expect(notes(dialog)).toEqual(['Commit the changes first. Then create the pull request.']);
      type(dialog.querySelector('input:not([type])')!, 'Show the reason');
      await send();
      expect(reviews.commit).toHaveBeenCalledExactlyOnceWith(
        run,
        [reviews.rows()[0]],
        'Show the reason',
      );
      expect(reviews.publish).not.toHaveBeenCalled();
      expect(dialog.open).toBe(true);
      reviews.rows.set([repo('api'), repo('web')]);
      fixture.detectChanges();
      expect(confirm().textContent?.trim()).toBe('Create 2 PRs');
      expect(notes(dialog)).toEqual([pushes]);
      dialog.querySelector<HTMLInputElement>('#pull-1')!.click();
      fixture.detectChanges();
      await send();
      await vi.waitFor(() => expect(dialog.open).toBe(false));
      expect(reviews.publish).toHaveBeenCalledExactlyOnceWith(run, reviews.rows()[0], {
        title: 'Show the refund reason',
        body: 'The last answer',
        draft: false,
      });
      expect(toasts()).toEqual(['Created 1 PR']);
    });

    it('offers pull requests only for repositories on GitHub and goes on after a download', async () => {
      const install = vi.fn(async (_input: object) => ({ value: true }));
      window.workspace = { 'program.install': install };
      reviews.rows.set([repo('api'), repo('web')]);
      reviews.local.set(['web']);
      reviews.publish.mockRejectedValueOnce(refusal('It is not here.', 'GITHUB_CLI_REQUIRED'));
      const { dialog, confirm, send, changed } = await show({ kind: 'pull' });
      expect(confirm().textContent?.trim()).toBe('Create PR');
      expect(dialog.querySelector('fieldset')?.textContent).not.toContain('web');
      await send();
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('It is not here.');
      changed.mockClear();
      named(dialog, 'Download GitHub CLI').click();
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect(install).toHaveBeenCalledExactlyOnceWith({ id: 'gh' });
      expect(reviews.publish.mock.calls.map(([, { id }]) => id)).toEqual(['api', 'api']);
      await vi.waitFor(() => expect(dialog.open).toBe(false));
    });

    it('says how many pull requests are new, and nothing about the ones that were open', async () => {
      reviews.rows.set([repo('api'), repo('web')]);
      const both = await show({ kind: 'pull' });
      await both.send();
      await vi.waitFor(() => expect(toasts()).toEqual(['Created 2 PRs']));
      reviews.publish.mockResolvedValue(undefined);
      const again = await show({ kind: 'pull' });
      await again.send();
      await vi.waitFor(() => expect(again.dialog.open).toBe(false));
      expect(reviews.publish).toHaveBeenCalledTimes(4);
      expect(toasts()).toHaveLength(1);
    });

    it.each([
      ['draft', 'Create draft PR', true],
      ['manual', 'Create PR', false],
    ] as const)('still creates a %s pull request after the commit', async (mode, label, draft) => {
      reviews.rows.set([repo('api', { dirty: true })]);
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      const { fixture, dialog, confirm, send } = await show({ kind: 'pull', folder: 'api', mode });
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      reviews.commit.mockImplementationOnce(async () => {
        reviews.rows.set([repo('api')]);
        return undefined;
      });
      await send();
      expect(dialog.open).toBe(true);
      expect(confirm().textContent?.trim()).toBe(label);
      expect(notes(dialog)).toEqual([pushes]);
      if (mode === 'manual') {
        expect(dialog.querySelector('h2')?.textContent).toBe('Manually create PR');
        type(dialog.querySelector('input')!, 'Refund reason');
        fixture.detectChanges();
      }
      await send();
      await vi.waitFor(() => expect(dialog.open).toBe(false));
      expect(reviews.publish).toHaveBeenCalledExactlyOnceWith(run, reviews.rows()[0], {
        title: mode === 'manual' ? 'Refund reason' : 'Show the refund reason',
        body: 'The last answer',
        draft,
      });
      // A pull request that the person wrote appears in Details, where this window was opened.
      expect(toasts()).toEqual(draft ? ['Created draft PR'] : []);
      expect(say.mock.calls.flat().filter((text) => text !== 'Working…')).toEqual(
        draft ? [] : ['PR #7 created in api'],
      );
    });

    describe('when the run changed outside GateRook', () => {
      const added = patch.replaceAll('src/refund.ts', 'by-hand.ts');
      const both = { patch: patch + added, files: changedFiles(patch + added) };
      const text = 'by-hand.ts changed in the meantime. Check the changes, then try again.';
      /** The store reads the run again before it refuses, so the window has the new changes. */
      const refuse =
        (now: Partial<RepoChanges>, e: Error = new Changed(text, changedFiles(added))) =>
        async () => {
          reviews.rows.set([repo('api', now)]);
          throw e;
        };
      const alert = (dialog: HTMLElement) => dialog.querySelector('[role="alert"]')?.textContent;
      const listed = (dialog: HTMLElement) =>
        Array.from(dialog.querySelectorAll('.gw-diff'), (file) => [
          file.querySelector('.gw-diff__filename')!.textContent,
          file.querySelectorAll('.gw-diff__line--add').length,
        ]);
      const label = (button: HTMLElement) => button.textContent!.trim();

      it.each([
        ['commit', 'pull', 'Commit changes'],
        ['merge', 'merge', 'Merge to main'],
      ] as const)(
        'shows the new lines and acts on them with the next press: %s',
        async (name, kind, action) => {
          reviews.rows.set([repo('api', { dirty: true })]);
          reviews[name].mockImplementationOnce(refuse({ dirty: true, ...both }));
          const { dialog, confirm, send } = await show({ kind });
          type(dialog.querySelector('input[required]')!, 'Show the reason');
          confirm().focus();
          await send();
          expect(alert(dialog)).toBe(text);
          expect(listed(dialog)).toEqual([['by-hand.ts', 2]]);
          // The person goes on from here: the message, the button and the focus are still there.
          const field = dialog.querySelector<HTMLInputElement>('input[required]')!;
          expect([field.value, label(confirm()), confirm().disabled]).toEqual([
            'Show the reason',
            action,
            false,
          ]);
          expect(document.activeElement).toBe(confirm());
          await send();
          expect(reviews[name].mock.calls.map(([, repos]) => repos)).toEqual([
            [repo('api', { dirty: true })],
            [repo('api', { dirty: true, ...both })],
          ]);
          expect(reviews[name].mock.lastCall?.[2]).toBe('Show the reason');
          expect([alert(dialog), listed(dialog)]).toEqual([undefined, []]);
        },
      );

      it.each(['pull', 'manual'] as const)(
        'commits what came after the commit before a pull request has it: %s',
        async (kind) => {
          reviews.rows.set([repo('api')]);
          reviews.publish.mockImplementationOnce(refuse({ dirty: true, ...both }));
          const { fixture, dialog, confirm, send } = await show({ kind, folder: 'api' });
          if (kind === 'manual') {
            type(dialog.querySelector('input')!, 'Refund reason');
            type(dialog.querySelector('textarea')!, 'Asked by support.');
            fixture.detectChanges();
          }
          expect(label(confirm())).toBe('Create PR');
          await send();
          expect([alert(dialog), listed(dialog)]).toEqual([text, [['by-hand.ts', 2]]]);
          expect(label(confirm())).toBe('Commit changes');
          expect(notes(dialog)).toHaveLength(1);
          expect(notes(dialog)[0]).toMatch(/^Commit the changes first.* Then create the pull/);
          reviews.commit.mockImplementationOnce(async () => {
            reviews.rows.set([repo('api', { ...newer, ...both })]);
            return undefined;
          });
          await send();
          expect(reviews.commit).toHaveBeenCalledExactlyOnceWith(
            run,
            [repo('api', { dirty: true, ...both })],
            kind === 'manual' ? 'Refund reason' : run.title,
          );
          expect(reviews.publish).toHaveBeenCalledOnce();
          expect([label(confirm()), notes(dialog)]).toEqual(['Create PR', [pushes]]);
          await send();
          await vi.waitFor(() => expect(dialog.open).toBe(false));
          expect(reviews.publish).toHaveBeenLastCalledWith(run, reviews.rows()[0], {
            title: kind === 'manual' ? 'Refund reason' : 'Show the refund reason',
            body: kind === 'manual' ? 'Asked by support.' : 'The last answer',
            draft: false,
          });
        },
      );

      it('keeps the steps of a checklist, which the next press saves for the new lines', async () => {
        const why =
          'by-hand.ts changed in the meantime. Check the changes and the steps, then try again.';
        const now = { dirty: true, ...both };
        reviews.rows.set([repo('api')]);
        reviews.check.mockImplementationOnce(refuse(now, new Changed(why, changedFiles(added))));
        const { fixture, dialog, confirm, send } = await show({ kind: 'check', env: 'Dev' });
        const boxes = Array.from(dialog.querySelectorAll<HTMLInputElement>('#test-steps input'));
        boxes[0].click();
        boxes[2].click();
        fixture.detectChanges();
        confirm().focus();
        await send();
        expect([alert(dialog), listed(dialog)]).toEqual([why, [['by-hand.ts', 2]]]);
        expect(boxes.map((box) => box.checked)).toEqual([true, false, true]);
        expect([label(confirm()), confirm().disabled]).toEqual(['Save progress', false]);
        expect(document.activeElement).toBe(confirm());
        expect(toasts()).toEqual([]);
        await send();
        await vi.waitFor(() => expect(dialog.open).toBe(false));
        const saved = [run, 'Dev', ['revision', 'regression']];
        expect(reviews.check.mock.calls).toEqual([saved, saved]);
        expect(toasts()).toEqual(['Checklist saved for this run']);
      });

      it('goes on to the text of a pull request when the person made the commit', async () => {
        const why = 'The files are the same, but the commits of this run changed.';
        reviews.rows.set([repo('api', { dirty: true })]);
        reviews.commit.mockImplementationOnce(refuse(newer, refusal(why, 'STALE')));
        const { dialog, confirm, send } = await show({
          kind: 'pull',
          folder: 'api',
          mode: 'manual',
        });
        await send();
        expect(dialog.querySelector('h2')?.textContent).toBe('Manually create PR');
        expect(dialog.textContent).toContain(newer.head);
        expect([alert(dialog), listed(dialog)]).toEqual([why, []]);
        expect(label(confirm())).toBe('Create PR');
        await send();
        expect(reviews.commit).toHaveBeenCalledOnce();
        expect(reviews.publish).toHaveBeenCalledOnce();
      });

      it('offers the branches of a repository that has changes only now', async () => {
        window.workspace = {
          'repository.branches': async (input: object) => ({
            value: { branches: 'id' in input && input.id === 'docs' ? ['main', 'next'] : ['main'] },
          }),
        };
        reviews.rows.set([repo('api')]);
        reviews.merge.mockImplementationOnce(async () => {
          reviews.rows.set([repo('api'), repo('docs')]);
          throw new Changed('guide.md in docs changed.', changedFiles(added));
        });
        const { fixture, dialog, send } = await show({ kind: 'merge' });
        await send();
        await vi.waitFor(() => {
          fixture.detectChanges();
          const menus = Array.from(dialog.querySelectorAll('gw-branch-menu'), (menu) =>
            Array.from(menu.querySelectorAll('[role="option"]'), (o) => o.textContent!.trim()),
          );
          expect(menus).toEqual([['main'], ['main', 'next']]);
        });
      });

      it('names a file that has no lines to show, and shows many files step by step', async () => {
        const nothing = { added: 0, removed: 0, binary: false, lines: [] };
        reviews.rows.set([repo('api')]);
        reviews.merge.mockRejectedValueOnce(
          new Changed(text, [
            { path: 'old.ts', ...nothing, gone: true },
            { path: 'logo.png', ...nothing, binary: true },
            ...Array.from({ length: 20 }, (_, n) => ({ path: n + '.ts', ...nothing })),
          ]),
        );
        const { fixture, dialog, send } = await show({ kind: 'merge' });
        await send();
        const files = () =>
          Array.from(dialog.querySelectorAll('.gw-diff__text'), (row) => row.textContent);
        expect(files().slice(0, 3)).toEqual([
          'No longer part of the change',
          'Binary file changed',
          'No changes to the text',
        ]);
        expect(files()).toHaveLength(20);
        named(dialog, 'Show 2 more files').click();
        fixture.detectChanges();
        expect(files()).toHaveLength(22);
      });
    });

    it('goes on with one run while the person works on another', async () => {
      reviews.rows.set([repo('api')]);
      let refuse = (_reason: Error) => {};
      reviews.merge.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
      const { fixture, dialog, confirm, changed, failed } = await show({ kind: 'merge' });
      confirm().click();
      fixture.detectChanges();
      // The button keeps its label and the focus. Another press does nothing.
      expect(confirm().textContent?.trim()).toBe('Merge to main');
      expect(confirm().getAttribute('aria-busy')).toBe('true');
      expect(confirm().disabled).toBe(false);
      confirm().click();
      expect(reviews.merge).toHaveBeenCalledOnce();
      named(dialog, 'Cancel').click();
      await vi.waitFor(() => expect(dialog.open).toBe(false));
      fixture.componentRef.setInput('run', { ...run, id: 'r2', title: 'Another run' });
      fixture.componentInstance.open({ kind: 'merge' });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(dialog.open).toBe(true);
      });
      expect(confirm().textContent?.trim()).toBe('Merge to main');
      expect(confirm().disabled).toBe(false);
      refuse(new Error('main moved.'));
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      fixture.detectChanges();
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      expect(failed).toHaveBeenCalledExactlyOnceWith(
        'PAY-318 · Show the refund reason: main moved.',
      );
    });

    it('shows a pull request as GitHub has it', async () => {
      reviews.rows.set([repo('api')]);
      reviews.open.set({ api: { ...pull, state: 'merged', body: 'Support **needs** it.' } });
      const { fixture, dialog } = await show({ kind: 'view', folder: 'api' });
      expect(dialog.querySelector('h2')?.textContent).toBe('api #7 · Merged');
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(dialog.querySelector('.studio-description strong')?.textContent).toBe('needs');
      });
      const rows = Array.from(dialog.querySelectorAll('.gw-kv__row'), (row) =>
        Array.from(row.children, (cell) => cell.textContent!.trim()),
      );
      expect(rows).toEqual([
        ['Repository', 'acme/api'],
        ['Head', 'update/r1'],
        ['Commit', '0f3c9d2b7a6e'],
        ['Base', 'main'],
      ]);
    });

    const facts = (dialog: HTMLElement) =>
      Array.from(dialog.querySelectorAll('.gw-kv__row'), (row) =>
        Array.from(row.children, (cell) => cell.textContent!.trim()).join(': '),
      ).slice(2);

    it('pushes new commits to an open pull request and shows them there', async () => {
      reviews.rows.set([repo('api', newer), repo('web', newer)]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog, confirm, changed } = await show({ kind: 'view', folder: 'api' });
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      expect(confirm().textContent?.trim()).toBe('Push new commits');
      expect(facts(dialog)).toEqual([
        'Commit: 0f3c9d2b7a6e',
        'New commit: fe12dc34ba56',
        'Base: main',
      ]);
      expect(notes(dialog)).toEqual(['This run has new commits. Push them to update this PR.']);
      const settled = async (check: () => void) => {
        await vi.waitFor(() => {
          fixture.detectChanges();
          check();
        });
      };
      reviews.update.mockRejectedValueOnce(refusal('Cancelled.', 'CANCELLED'));
      confirm().focus();
      confirm().click();
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      fixture.detectChanges();
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(confirm());
      reviews.update.mockRejectedValueOnce(new Error('GitHub refused update/r1.'));
      confirm().click();
      await settled(() =>
        expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
          'GitHub refused update/r1.',
        ),
      );
      confirm().click();
      await settled(() => expect(confirm()).toBeNull());
      expect(reviews.update).toHaveBeenLastCalledWith(run, reviews.rows()[0]);
      // The window stays, with the new commit and with the focus.
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      expect(facts(dialog)).toEqual(['Commit: fe12dc34ba56', 'Base: main']);
      expect(notes(dialog)).toEqual([]);
      await settled(() =>
        expect((document.activeElement as HTMLElement).textContent?.trim()).toBe('Close'),
      );
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(say.mock.calls.flat()).toContain('PR #7 in api has commit fe12dc34ba56 now');
      expect(toasts()).toEqual([]);
    });

    it('commits the newest changes first, and then pushes them in the same window', async () => {
      const [api, web] = [repo('api', { dirty: true }), repo('web', { dirty: true })];
      reviews.rows.set([api, web]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog, confirm, send, changed } = await show({
        kind: 'view',
        folder: 'api',
      });
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      const message = () => dialog.querySelector<HTMLInputElement>('label input');
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      expect(notes(dialog)).toEqual([uncommitted]);
      expect(facts(dialog)).toEqual(['Commit: 0f3c9d2b7a6e', 'Base: main']);
      expect(message()?.value).toBe(run.title);
      type(message()!, ' ');
      fixture.detectChanges();
      expect(confirm().disabled).toBe(true);
      type(message()!, 'Name the missing reason');
      fixture.detectChanges();
      reviews.commit.mockImplementationOnce(async () => {
        reviews.rows.set([repo('api', newer), web]);
        return undefined;
      });
      confirm().focus();
      await send();
      expect(reviews.commit).toHaveBeenCalledExactlyOnceWith(run, [api], 'Name the missing reason');
      expect(say.mock.calls.flat()).toContain('Committed the changes in api');
      // Nothing went to GitHub yet. The person sees the commit first.
      expect(reviews.update).not.toHaveBeenCalled();
      expect(dialog.open).toBe(true);
      expect(message()).toBeNull();
      expect(facts(dialog)).toEqual([
        'Commit: 0f3c9d2b7a6e',
        'New commit: fe12dc34ba56',
        'Base: main',
      ]);
      expect(confirm().textContent?.trim()).toBe('Push new commits');
      expect(document.activeElement).toBe(confirm());
      changed.mockClear();
      await send();
      expect(reviews.update).toHaveBeenCalledExactlyOnceWith(run, repo('api', newer));
      expect(facts(dialog)).toEqual(['Commit: fe12dc34ba56', 'Base: main']);
    });

    it('commits only the changes that the window began with or has shown since', async () => {
      const [first, later, last] = ['+a', '+b', '+c'].map((lines) =>
        repo('api', { dirty: true, patch: lines }),
      );
      reviews.rows.set([first]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog, confirm, send, changed } = await show({
        kind: 'view',
        folder: 'api',
      });
      const alert = () => dialog.querySelector('[role="alert"]')?.textContent;
      const files = () =>
        Array.from(dialog.querySelectorAll('.gw-diff__filename'), (name) => name.textContent);
      const press = () => {
        changed.mockClear();
        return send();
      };
      // The person went to an editor and came back, which reads the changes again.
      reviews.rows.set([later]);
      fixture.detectChanges();
      const nothing = 'The changes did not load.';
      reviews.commit.mockRejectedValueOnce(refusal(nothing, 'STALE'));
      await press();
      expect(reviews.commit).toHaveBeenLastCalledWith(run, [first], run.title);
      expect([alert(), files()]).toEqual([nothing, []]);
      // That did not say what is different, so the window is still about the first changes.
      const text = 'src/refund.ts changed in the meantime. Check the changes, then try again.';
      reviews.commit.mockRejectedValueOnce(new Changed(text, changedFiles(patch)));
      await press();
      expect(reviews.commit).toHaveBeenLastCalledWith(run, [first], run.title);
      expect([alert(), files()]).toEqual([text, ['src/refund.ts']]);
      expect(dialog.open).toBe(true);
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      // Now it is about what it shows, and not about what came after that.
      reviews.rows.set([last]);
      fixture.detectChanges();
      await press();
      expect(reviews.commit).toHaveBeenLastCalledWith(run, [later], run.title);
      expect([alert(), files()]).toEqual([undefined, []]);
    });

    it('names the commit of a run that has open changes as well', async () => {
      reviews.rows.set([repo('api', { ...newer, dirty: true })]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog, confirm } = await show({ kind: 'view', folder: 'api' });
      expect(facts(dialog)).toEqual([
        'Commit: 0f3c9d2b7a6e',
        'New commit: fe12dc34ba56',
        'Base: main',
      ]);
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      // After "Update branch" on GitHub the commit of the run can be the older one.
      reviews.open.set({ api: { ...waiting, ahead: true } });
      fixture.detectChanges();
      expect(facts(dialog)).toEqual(['Commit: 0f3c9d2b7a6e', 'Base: main']);
      expect(confirm().textContent?.trim()).toBe('Commit changes');
    });

    it('goes on to the push when somebody committed the changes elsewhere', async () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog, confirm, send } = await show({ kind: 'view', folder: 'api' });
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      reviews.rows.set([repo('api', newer)]);
      fixture.detectChanges();
      expect(confirm().textContent?.trim()).toBe('Push new commits');
      expect(dialog.querySelector('label input')).toBeNull();
      await send();
      expect(reviews.commit).not.toHaveBeenCalled();
      expect(reviews.update).toHaveBeenCalledExactlyOnceWith(run, repo('api', newer));
      // The files change once more while the window is open.
      reviews.rows.set([repo('api', { ...newer, dirty: true })]);
      fixture.detectChanges();
      expect(confirm().textContent?.trim()).toBe('Commit changes');
      await send();
      const again = repo('api', { ...newer, dirty: true });
      expect(reviews.commit).toHaveBeenCalledExactlyOnceWith(run, [again], run.title);
    });

    it('asks for no commit of a pull request that takes none anymore', async () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      reviews.open.set({ api: { ...waiting, state: 'merged' } });
      const { dialog } = await show({ kind: 'view', folder: 'api' });
      expect(dialog.querySelector('label input')).toBeNull();
      expect(named(dialog, 'Commit changes')).toBeUndefined();
    });

    it('tells about a push that ends after its window was closed', async () => {
      reviews.rows.set([repo('api', newer)]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog, confirm, changed } = await show({ kind: 'view', folder: 'api' });
      let finish = (_updated: Pull) => {};
      reviews.update.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      confirm().click();
      fixture.detectChanges();
      named(dialog, 'Close').click();
      await vi.waitFor(() => expect(dialog.open).toBe(false));
      finish({ ...pull, headSHA: newer.head });
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect(toasts()).toEqual(['PR #7 in api has commit fe12dc34ba56 now']);
    });

    it.each([
      ['there is nothing new', { pushable: true }, {}, {}, []],
      ['it is merged', { state: 'merged' as const, pushable: true }, newer, {}, []],
      ['it is closed', { state: 'closed' as const, pushable: true }, newer, {}, []],
      ['the agent works', { pushable: true }, newer, { status: 'Running' }, []],
      [
        'GitHub has other commits',
        { pushable: true, ahead: true },
        newer,
        {},
        ['This PR has commits that this run does not have. Pull them in its worktree first.'],
      ],
      [
        'a large change is not committed',
        { pushable: true },
        { ...newer, dirty: true, truncated: true },
        {},
        [unchecked],
      ],
      [
        'the change was cut',
        { pushable: true },
        { ...newer, truncated: true },
        {},
        [
          'This run has new commits. GateRook cannot check the change here, so push the branch in your Git client.',
        ],
      ],
      [
        'only the settings have an account',
        {},
        newer,
        {},
        [
          'This run has new commits. Without a sign-in in the GitHub CLI, push the branch yourself.',
        ],
      ],
    ])('pushes nothing from the pull request when %s', async (_when, open, change, over, why) => {
      reviews.rows.set([repo('api', change)]);
      reviews.open.set({ api: { ...pull, ...open } });
      const { dialog, confirm } = await show({ kind: 'view', folder: 'api' }, over);
      expect(confirm()).toBeNull();
      expect(facts(dialog)).toEqual(['Commit: 0f3c9d2b7a6e', 'Base: main']);
      expect(notes(dialog)).toEqual(why);
    });

    it('waits for a decision about its changes only while a window asks for one', async () => {
      reviews.rows.set([repo('api', newer)]);
      reviews.open.set({ api: waiting });
      const { fixture, dialog } = await show({ kind: 'view', folder: 'api' });
      const { componentInstance: windows } = fixture;
      expect(windows.deciding()).toBe(false);
      windows.close();
      windows.open({ kind: 'merge' });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(dialog.open).toBe(true);
      });
      expect(windows.deciding()).toBe(true);
      windows.close();
      expect(windows.deciding()).toBe(false);
    });

    it('saves a checklist step by step and never marks it done by itself', async () => {
      reviews.rows.set([repo('api')]);
      const { fixture, dialog, confirm, send, guide } = await show({
        kind: 'check',
        env: 'Production',
      });
      expect(dialog.querySelector('h2')?.textContent).toBe('Verify on Production');
      expect(dialog.textContent).toContain('api @ 0f3c9d2b7a6e (update/r1)');
      expect(confirm().textContent?.trim()).toBe('Save progress');
      const boxes = Array.from(dialog.querySelectorAll<HTMLInputElement>('#test-steps input'));
      for (const box of boxes) box.click();
      fixture.detectChanges();
      expect(confirm().textContent?.trim()).toBe('Mark verified');
      boxes[1].click();
      fixture.detectChanges();
      await send();
      expect(reviews.check).toHaveBeenCalledExactlyOnceWith(run, 'Production', [
        'revision',
        'regression',
      ]);
      expect(toasts()).toEqual(['Checklist saved for this run']);
      const again = await show({ kind: 'check', env: 'Dev' });
      named(again.dialog, 'Draft guide').click();
      expect(again.guide).toHaveBeenCalledExactlyOnceWith('Dev');
      expect(guide).not.toHaveBeenCalled();
    });
  });
});
