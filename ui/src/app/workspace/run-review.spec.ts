import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Run } from './model';
import { ReviewActions, RunChanges, RunDialogs, type ReviewStep } from './run-review';
import { RunReviews, type Pull } from './run-reviews';
import { changedFiles, type RepoChanges } from './run-view';

const run = {
  id: 'r1',
  title: 'PAY-318 · Show the refund reason',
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

/** Stands in for the store: the components only show it and call its actions. */
class Reviews {
  readonly rows = signal<readonly RepoChanges[]>([]);
  readonly open = signal<Readonly<Record<string, Pull>>>({});
  readonly steps = signal<readonly string[]>([]);
  readonly repos = () => this.rows();
  readonly pull = (_run: Run, folder: string) => this.open()[folder];
  readonly done = () => this.steps();
  readonly commit = vi.fn(async (..._args: unknown[]) => undefined);
  readonly merge = vi.fn(async (..._args: unknown[]) => undefined);
  readonly publish = vi.fn(async (..._args: unknown[]) => undefined);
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

  describe('quick actions', () => {
    function show(github: boolean) {
      const fixture = TestBed.createComponent(ReviewActions);
      fixture.componentRef.setInput('run', run);
      fixture.componentRef.setInput('github', github);
      const steps: ReviewStep[] = [];
      const pulls = vi.fn();
      fixture.componentInstance.show.subscribe((step) => steps.push(step));
      fixture.componentInstance.pulls.subscribe(pulls);
      fixture.detectChanges();
      return { fixture, host: fixture.nativeElement as HTMLElement, steps, pulls };
    }

    it('offers only what can be done with these changes', () => {
      reviews.rows.set([repo('api', { direct: true })]);
      const { fixture, host } = show(true);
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
      fixture.componentRef.setInput('github', false);
      fixture.detectChanges();
      expect(buttons(host)).not.toContain('Create PR');
    });

    it('leads to an open pull request, or to the list of several', () => {
      reviews.rows.set([repo('api')]);
      reviews.open.set({ api: pull });
      const { fixture, host, steps, pulls } = show(true);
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
      const { fixture, host, steps } = show(false);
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
    function show(over: Partial<Run> = {}, github = true) {
      const fixture = TestBed.createComponent(RunChanges);
      fixture.componentRef.setInput('run', { ...run, ...over });
      fixture.componentRef.setInput('github', github);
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
      ['GitHub is not connected', {}, false, {}, 'Connect GitHub to manage pull requests.'],
      ['the agent asks', { status: 'Needs you' }, true, {}, 'Answer the agent first'],
      ['the agent works', { status: 'Running' }, true, {}, 'when the agent finishes'],
      ['the edits are direct', {}, true, { direct: true }, 'Choose a source branch different'],
      ['the change was cut', {}, true, { truncated: true }, 'too large to check here'],
    ])('says why there is no pull request when %s', (_when, over, github, change, reason) => {
      reviews.rows.set([repo('api', change)]);
      const { host, steps } = show(over, github);
      const button = create(host);
      expect(button.getAttribute('aria-disabled')).toBe('true');
      const note = host.querySelector('#' + button.getAttribute('aria-describedby'));
      expect(note?.textContent?.replace(/\s+/g, ' ')).toContain(reason);
      button.click();
      expect(reviews.publish).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
    });

    it('creates a pull request in the chosen way and shows an error beside its repository', async () => {
      reviews.rows.set([repo('api'), repo('web')]);
      reviews.publish.mockRejectedValueOnce(new Error('Push the branch.'));
      const { fixture, host, steps, changed } = show();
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
      expect(reviews.publish).toHaveBeenLastCalledWith(run, reviews.rows()[0], {
        title: run.title,
        body: 'The last answer',
        draft: true,
      });
      choose(host, 'manual');
      create(host).click();
      expect(steps).toEqual([{ kind: 'manual', folder: 'api' }]);
    });

    it('commits first when there is nothing to publish yet, and links an open pull request', () => {
      reviews.rows.set([repo('api', { dirty: true }), repo('web')]);
      reviews.open.set({ web: pull });
      const { fixture, host, steps } = show();
      create(host).click();
      expect(steps).toEqual([{ kind: 'pull', folder: 'api' }]);
      expect(reviews.publish).not.toHaveBeenCalled();
      const web = host.querySelectorAll('.studio-repo-changes')[1];
      expect(web.querySelector('.studio-pr')?.textContent).toContain('#7');
      Array.from(web.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find((item) => item.textContent!.includes('Dismiss'))!
        .click();
      fixture.detectChanges();
      expect(web.querySelector('.studio-pr')).toBeNull();
      named(web as HTMLElement, 'Show PR').click();
      fixture.detectChanges();
      expect(web.querySelector('.studio-pr')).toBeTruthy();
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
      return { fixture, dialog, confirm, send, changed, quote, guide };
    }
    const type = (field: Element, value: string) => {
      (field as HTMLInputElement).value = value;
      field.dispatchEvent(new Event('input'));
    };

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
      dialog.querySelector<HTMLInputElement>('#pull-1')!.click();
      fixture.detectChanges();
      await send();
      await vi.waitFor(() => expect(dialog.open).toBe(false));
      expect(reviews.publish).toHaveBeenCalledExactlyOnceWith(run, reviews.rows()[0], {
        title: run.title,
        body: 'The last answer',
        draft: false,
      });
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
      const again = await show({ kind: 'check', env: 'Dev' });
      named(again.dialog, 'Draft guide').click();
      expect(again.guide).toHaveBeenCalledExactlyOnceWith('Dev');
      expect(guide).not.toHaveBeenCalled();
    });
  });
});
