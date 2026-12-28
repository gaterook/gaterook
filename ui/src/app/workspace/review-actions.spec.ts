import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { Toasts } from '../kit/toast';
import { workspaceIcons } from './icons';
import type { Run, Tested, Thread } from './model';
import { ReviewActions, type Closing, type Moving } from './review-actions';
import type { ReviewStep } from './run-review';
import { RunReviews, type Pull, type PullAct } from './run-reviews';
import type { RepoChanges } from './run-view';

const run = {
  id: 'r1',
  title: 'PAY-318 · Show the refund reason',
  ticket: 'jira.PAY-318',
  agent: 'codex',
  status: 'In review',
  revision: 1,
} as Run;
const HEAD = '0f3c9d2b7a6e';
const repo = (name: string, over: Partial<RepoChanges> = {}): RepoChanges => ({
  id: name,
  name,
  base: 'main',
  branch: 'update/r1',
  head: HEAD,
  direct: false,
  merged: false,
  dirty: false,
  digest: 'd-' + name,
  truncated: false,
  patch: '',
  files: [{ path: name + '.ts', added: 2, removed: 1, binary: false, lines: [] }],
  github: true,
  ...over,
});
const pull: Pull = {
  number: 7,
  state: 'open',
  url: 'https://github.example/acme/api/pull/7',
  title: 'Show the refund reason',
  body: '',
  draft: false,
  scope: 'acme/api',
  account: '@alex',
  head: 'update/r1',
  headSHA: HEAD,
  base: 'main',
  pushable: true,
};
const landed: Pull = { ...pull, state: 'merged', landed: HEAD };

/** Stands in for the store: the block only shows it and calls its actions. */
class Reviews {
  readonly rows = signal<readonly RepoChanges[]>([]);
  readonly pulls = signal<Readonly<Record<string, Pull>>>({});
  readonly numbers = signal<Readonly<Record<string, number>>>({});
  readonly failures = signal<Readonly<Record<string, string>>>({});
  readonly acts = signal<Readonly<Record<string, PullAct>>>({});
  /** Whether the last test was about the present work, which is unknown while that is being read. */
  readonly covered = signal<boolean | undefined>(true);
  readonly repos = () => this.rows();
  readonly unread = () => [];
  readonly pull = (_run: Run, folder: string) => this.pulls()[folder];
  readonly pullNumber = (_run: Run, folder: string) =>
    this.pulls()[folder]?.number ?? this.numbers()[folder];
  readonly failure = (_run: Run, folder = '') => this.failures()[folder] ?? '';
  readonly hosted = (folder: string) => folder !== 'local';
  readonly lacks = (_run: Run, { id, unpushed, github }: RepoChanges) => !!unpushed && !!github && !this.pulls()[id];
  readonly doing = (_run: Run, folder: string) => this.acts()[folder];
  readonly covers = () => this.covered();
  readonly readPulls = vi.fn(async (..._args: unknown[]) => undefined);
  readonly merge = vi.fn(async (..._args: unknown[]) => undefined);
  readonly test = vi.fn(async (_run: Run, _environment: string, _checks: string[]): Promise<void> => {});
  readonly letAssist = vi.fn(async (_run: Run, _again?: boolean) => undefined);
  readonly repair = vi.fn(async (..._args: unknown[]) => undefined);
  readonly changePull = vi.fn(async (_run: Run, folder: string): Promise<Pull> => {
    this.pulls.update((all) => ({ ...all, [folder]: landed }));
    return landed;
  });
  readonly update = vi.fn(async (_run: Run, { id, head }: RepoChanges): Promise<Pull> => {
    const updated = { ...this.pulls()[id], headSHA: head };
    this.pulls.update((all) => ({ ...all, [id]: updated }));
    return updated;
  });
}

describe('Next step in the conversation', () => {
  let reviews: Reviews;
  /** How far the clock of the page goes on with each look at it, in milliseconds. */
  let pace: number;
  beforeEach(() => {
    reviews = new Reviews();
    pace = 1000;
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += pace));
    TestBed.configureTestingModule({
      providers: [workspaceIcons(), { provide: RunReviews, useValue: reviews }],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });
  function show(closing?: Closing, moving?: Moving) {
    const fixture = TestBed.createComponent(ReviewActions);
    fixture.componentRef.setInput('run', run);
    fixture.componentRef.setInput('closing', closing);
    fixture.componentRef.setInput('moving', moving);
    const { componentInstance: block } = fixture;
    const steps: ReviewStep[] = [];
    const [inspect, startOver, push, sent, pulls, manage, changed, failed] = Array.from({ length: 8 }, () => vi.fn());
    block.show.subscribe((step) => steps.push(step));
    block.inspect.subscribe(inspect);
    block.startOver.subscribe(startOver);
    block.push.subscribe(push);
    block.offered.subscribe(sent);
    block.pulls.subscribe(pulls);
    block.manage.subscribe(manage);
    block.changed.subscribe(changed);
    block.failed.subscribe(failed);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    fixture.detectChanges();
    const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
    return {
      fixture,
      host,
      steps,
      inspect,
      startOver,
      push,
      sent,
      pulls,
      manage,
      changed,
      failed,
      main: () => host.querySelector<HTMLButtonElement>('.gw-btn--primary'),
      label: () => words(host.querySelector('.gw-btn--primary')),
      /** Where the work stands, and the facts below. */
      title: () => words(host.querySelector('.studio-next-text [role="status"]')),
      note: () => words(host.querySelector('#next-step-note')),
      alert: () => words(host.querySelector('[role="alert"]')),
      /** The buttons of the bar, without the items of its menu. */
      offered: () =>
        Array.from(host.querySelectorAll<HTMLElement>('.studio-next-actions .gw-btn'), (b) => words(b) || b.title),
      /** What else is useful at this moment. */
      quick: () => Array.from(host.querySelectorAll<HTMLElement>('[aria-label="Quick actions"] > button'), words),
      act: (name: string) =>
        Array.from(host.querySelectorAll<HTMLElement>('[aria-label="Quick actions"] > button'))
          .find((button) => words(button) === name)!
          .click(),
      more: () =>
        Array.from(host.querySelectorAll('#review-more [role="menuitem"]'), (item) =>
          words(item.querySelector('.gw-menu__label')?.firstChild as Element),
        ),
      pick: (name: string) =>
        Array.from(host.querySelectorAll<HTMLElement>('#review-more [role="menuitem"]'))
          .find((item) => item.textContent!.includes(name))!
          .click(),
    };
  }
  type Block = ReturnType<typeof show>;
  const refusal = (text: string, code: string) => Object.assign(new Error(text), { code });
  const settled = async (block: Block, check: () => void) =>
    vi.waitFor(() => {
      block.fixture.detectChanges();
      check();
    });

  it.each<
    [label: string, repos: RepoChanges[], pulls: Record<string, Pull>, opens: boolean, step: object]
  >([
    [
      'View PR #7',
      [repo('api')],
      { api: { ...pull, draft: true } },
      true,
      { kind: 'view', folder: 'api' },
    ],
    [
      'Update PR #7',
      [repo('api', { dirty: true })],
      { api: pull },
      true,
      { kind: 'view', folder: 'api' },
    ],
  ])('leads to the window of its one main button: %s', (label, repos, pulls, opens, step) => {
    reviews.rows.set(repos);
    reviews.pulls.set(pulls);
    const block = show();
    expect(block.host.querySelectorAll('.gw-btn--primary')).toHaveLength(1);
    expect(block.label()).toBe(label);
    expect(block.offered()).toEqual([label, 'More']);
    expect(block.quick()).toEqual(['Code review']);
    expect(block.main()!.getAttribute('aria-haspopup')).toBe(opens ? 'dialog' : null);
    block.main()!.click();
    expect(block.steps).toEqual([step]);
  });

  it('hands the work to its agent with one press, which merges where each repository started', async () => {
    reviews.rows.set([
      repo('api'),
      repo('web', { base: 'develop', truncated: true }),
      repo('old', { merged: true }),
      repo('own', { direct: true }),
    ]);
    const block = show();
    const refresh = vi.fn(async () => undefined);
    const allowed = vi.fn(() => false);
    block.fixture.componentRef.setInput('refresh', refresh);
    block.fixture.componentRef.setInput('allowed', allowed);
    block.fixture.detectChanges();
    expect(block.label()).toBe('Merge to main and develop');
    expect(block.main()!.getAttribute('aria-haspopup')).toBeNull();
    // Its AI app cannot work now, and the page says what it lacks.
    block.main()!.click();
    expect(allowed).toHaveBeenCalledOnce();
    expect(reviews.merge).not.toHaveBeenCalled();
    allowed.mockReturnValue(true);
    let refuse = (_reason: Error) => {};
    reviews.merge.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    block.main()!.click();
    block.fixture.detectChanges();
    expect(block.main()!.getAttribute('aria-busy')).toBe('true');
    block.main()!.click();
    expect(reviews.merge).toHaveBeenCalledExactlyOnceWith(run, { api: 'main', web: 'develop' });
    refuse(refusal('The agent cannot work now.', 'DENIED'));
    await settled(block, () => expect(block.alert()).toBe('The agent cannot work now.'));
    expect(block.main()!.getAttribute('aria-busy')).not.toBe('true');
    expect(refresh).not.toHaveBeenCalled();
    block.main()!.click();
    await settled(block, () => expect(refresh).toHaveBeenCalledOnce());
    expect(block.alert()).toBeUndefined();
    // No window was in the way.
    expect(block.steps).toEqual([]);
  });

  it('puts a merge on this computer first and a new pull request under More', async () => {
    reviews.rows.set([repo('api', { dirty: true })]);
    const block = show();
    expect(block.offered()).toEqual(['Merge to main', 'More']);
    expect(block.title()).toBe('Ready to test');
    expect(block.note()).toBe('1 file +2−1');
    expect(block.more()).toEqual(['Create PR', 'Merge to…', 'Review changes']);
    block.pick('Create PR');
    expect(block.steps).toEqual([{ kind: 'pull' }]);
    reviews.pulls.set({ api: pull });
    reviews.rows.set([repo('api')]);
    await settled(block, () => expect(block.offered()).toEqual(['Merge PR #7', 'More']));
    expect(block.title()).toBe('PR #7 is ready to merge');
    expect(block.more()).toEqual(['Merge to…', 'Review changes']);
  });

  it('says that committed work is not merged yet', () => {
    reviews.rows.set([repo('api'), repo('web', { base: 'develop' })]);
    const block = show();
    expect(block.title()).toBe('Not merged yet');
    expect(block.note()).toBe('2 files +4−2 · Committed, but not in main and develop');
    // A part of the work still waits for its commit.
    reviews.rows.set([repo('api'), repo('web', { dirty: true })]);
    block.fixture.detectChanges();
    expect(block.title()).toBe('Ready to test');
  });

  it('leads to Changes for several repositories and for a pull request that cannot be read', () => {
    reviews.rows.set([repo('api'), repo('web')]);
    reviews.pulls.set({ api: landed });
    const block = show();
    expect(block.label()).toBe('Pull requests');
    expect(block.main()!.getAttribute('aria-haspopup')).toBeNull();
    expect(block.title()).toBe('Pull requests are open');
    expect(block.note()).toBe('2 files +4−2 · 1 of 2 PRs merged.');
    expect(block.main()!.getAttribute('aria-describedby')).toBe('next-step-note');
    block.main()!.click();
    expect(block.pulls).toHaveBeenCalledOnce();
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({});
    reviews.numbers.set({ api: 7 });
    block.fixture.detectChanges();
    expect(block.label()).toBe('Checking PR #7…');
    expect(block.main()!.getAttribute('aria-disabled')).toBe('true');
    block.main()!.click();
    expect(block.pulls).toHaveBeenCalledOnce();
    reviews.failures.set({ api: 'OFFLINE' });
    block.fixture.detectChanges();
    expect(block.label()).toBe('View PR #7');
    block.main()!.click();
    expect(block.pulls).toHaveBeenCalledTimes(2);
    expect(block.steps).toEqual([]);
  });

  it('leads back to a repository that left the run', () => {
    reviews.rows.set([repo('api', { removed: true }), repo('web')]);
    const block = show();
    expect(block.label()).toBe('Manage repos');
    expect(block.title()).toBe('A repository is missing');
    expect(block.note()).toContain('Add api back to the run to finish its changes.');
    // A merge could not take its work either.
    expect(block.more()).toEqual(['Review changes']);
    block.main()!.click();
    expect(block.manage).toHaveBeenCalledExactlyOnceWith(['api']);
  });

  it('keeps the less frequent actions under More', () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const block = show();
    const menu = () => block.host.querySelector('#review-more')?.textContent;
    expect(block.more()).toEqual(['Merge to…', 'Review changes']);
    block.pick('Review changes');
    block.pick('Merge to…');
    expect(block.steps).toEqual([{ kind: 'changes' }, { kind: 'merge' }]);
    expect(menu()).toContain('Local branches, without a pull request');
    // The repository is on GitHub, and nobody is signed in there.
    reviews.pulls.set({});
    reviews.rows.set([repo('api', { github: false })]);
    block.fixture.detectChanges();
    expect(block.label()).toBe('Merge to main');
    expect(menu()).toContain('Choose another local branch');
    expect(block.more()).toEqual(['Merge to…', 'Review changes', 'Connect GitHub']);
    block.pick('Connect GitHub');
    expect(block.steps.at(-1)).toEqual({ kind: 'pull' });
    reviews.rows.set([repo('local', { github: false })]);
    block.fixture.detectChanges();
    expect(block.more()).toEqual(['Merge to…', 'Review changes']);
  });

  it('has below what else is useful at this moment, and first the next status of the ticket', async () => {
    reviews.rows.set([repo('api')]);
    let moved!: () => void;
    const go = vi.fn(() => new Promise<void>((done) => (moved = done)));
    const next = { label: 'Move to In Review', says: 'Jira says In Progress', busy: false, run: go };
    const block = show(undefined, next);
    expect(block.quick()).toEqual(['Move to In Review', 'Code review']);
    const [move, review] = block.host.querySelectorAll<HTMLButtonElement>('[aria-label="Quick actions"] > button');
    expect([move.title, review.title]).toEqual(['Jira says In Progress', 'Drafts a request for Codex']);
    review.click();
    expect(block.inspect).toHaveBeenCalledOnce();
    move.focus();
    move.click();
    move.click();
    block.fixture.detectChanges();
    expect(go).toHaveBeenCalledOnce();
    expect([move.getAttribute('aria-busy'), block.main()!.getAttribute('aria-disabled')]).toEqual(['true', 'true']);
    // Once it has moved, its button is gone, and a second Enter merges nothing.
    block.fixture.componentRef.setInput('moving', undefined);
    moved();
    await settled(block, () => expect(document.activeElement).toBe(review));
    await settled(block, () => expect(block.main()!.getAttribute('aria-disabled')).toBeNull());
    expect(document.activeElement).toBe(review);
    block.fixture.componentRef.setInput('moving', { ...next, label: 'Move back to In Progress', back: true, busy: true });
    block.fixture.detectChanges();
    expect(block.quick()).toEqual(['Move back to In Progress', 'Code review']);
    // Somebody moves the ticket in the heading at this moment.
    block.act('Move back to In Progress');
    expect(go).toHaveBeenCalledOnce();
    // Without anything else to press, the keyboard goes to the menu.
    reviews.rows.set([repo('api', { merged: true, done: true })]);
    block.fixture.componentRef.setInput('moving', next);
    block.fixture.detectChanges();
    expect(block.quick()).toEqual(['Move to In Review']);
    block.host.querySelector<HTMLElement>('[aria-label="Quick actions"] > button')!.focus();
    block.act('Move to In Review');
    block.fixture.componentRef.setInput('moving', undefined);
    moved();
    await settled(block, () => expect(document.activeElement?.getAttribute('aria-label')).toBe('More review actions'));
  });

  it('ends the work with a merge on this computer, and drafts the push that GitHub lacks', () => {
    const local = repo('api', { merged: true, into: 'main', done: true, unpushed: true });
    reviews.rows.set([local]);
    const block = show({ label: 'Move PAY-318 to Done', still: 'Jira still says In Review', busy: false, run: vi.fn() });
    expect(block.title()).toBe('Merged into main');
    expect(block.note()).toBe('GitHub does not have it yet · Jira still says In Review');
    expect(block.offered()).toEqual(['Move PAY-318 to Done', 'More']);
    expect(block.more()).toEqual(['Create PR', 'Review changes']);
    expect(block.quick()).toEqual(['Push main']);
    block.act('Push main');
    expect(block.push).toHaveBeenCalledExactlyOnceWith(['main']);
    // The branch of the run has moved on with the merge, so no changes are left to show.
    reviews.rows.set([]);
    const standing = { files: 0, added: 0, removed: 0, into: ['main'], unpushed: true };
    block.fixture.componentRef.setInput('run', { ...run, status: 'Merged', standing });
    block.fixture.detectChanges();
    expect(block.title()).toBe('Merged into main');
    expect(block.note()).toBe('GitHub does not have it yet · Jira still says In Review');
    expect(block.offered()[0]).toBe('Move PAY-318 to Done');
    expect([block.quick(), block.more()]).toEqual([['Push main'], []]);
    expect(block.host.querySelector<HTMLElement>('.studio-next-actions > .gw-menu-host')!.hidden, 'No empty menu').toBe(true);
    block.fixture.componentRef.setInput('run', run);
    // Another branch than the one that the run started from has the work.
    reviews.rows.set([repo('local', { github: false, merged: true, into: 'develop', done: true })]);
    block.fixture.detectChanges();
    expect(block.title()).toBe('Merged into develop');
    expect(block.more()).toEqual(['Merge to…', 'Review changes']);
  });

  it('shows the pull request of merged work in place of a new one', () => {
    const local = repo('api', { merged: true, into: 'main', done: true, unpushed: true });
    reviews.rows.set([local, { ...local, id: 'web', name: 'web' }]);
    const block = show({ label: 'Move PAY-318 to Done', still: 'Jira still says In Review', busy: false, run: vi.fn() });
    reviews.pulls.set({ api: pull });
    block.fixture.detectChanges();
    // The other repository has none yet.
    expect(block.note()).toBe('PR #7 is open on GitHub · GitHub does not have it yet · Jira still says In Review');
    expect([block.more(), block.quick()]).toEqual([['Create PR', 'View PR #7', 'Review changes'], ['Push main']]);
    reviews.rows.set([local]);
    block.fixture.detectChanges();
    expect(block.title()).toBe('Merged into main');
    expect(block.note()).toBe('PR #7 is open on GitHub · Jira still says In Review');
    expect(block.label()).toBe('Move PAY-318 to Done');
    expect([block.more(), block.quick()]).toEqual([['View PR #7', 'Review changes'], []]);
    block.pick('View PR #7');
    expect(block.steps).toEqual([{ kind: 'view', folder: 'api' }]);
    reviews.pulls.set({ api: { ...pull, waits: ['review'] } });
    block.fixture.detectChanges();
    expect(block.note()).toContain('PR #7 waits: it needs an approving review');
  });

  it('says when a ticket is closed although no branch has the work', () => {
    reviews.rows.set([repo('api', { dirty: true })]);
    const block = show();
    const closed = (over: boolean, says: string) => {
      block.fixture.componentRef.setInput('closedTicket', { over, says });
      block.fixture.detectChanges();
      return [block.title(), block.note(), block.label()];
    };
    expect(closed(true, 'Jira says Done')).toEqual(['Not merged', '1 file +2−1 · Jira says Done', 'Merge to main']);
    expect(closed(false, 'changed after PAY-318 was closed')).toEqual([
      'Ready to test',
      '1 file +2−1 · changed after PAY-318 was closed',
      'Merge to main',
    ]);
  });

  it('leads to the next work that waits for a review once this one is merged', () => {
    reviews.rows.set([repo('api')]);
    const block = show();
    const next = () => block.host.querySelector<HTMLAnchorElement>('a.studio-offer');
    block.fixture.componentRef.setInput('following', { path: 'task/jira.PAY-311/r9', name: 'PAY-311 · Retry refunds' });
    block.fixture.detectChanges();
    expect(next()).toBeNull();
    reviews.rows.set([repo('api', { merged: true, done: true })]);
    block.fixture.detectChanges();
    expect(next()!.hash).toBe('#task/jira.PAY-311/r9');
    expect(next()!.textContent!.trim()).toBe('PAY-311 · Retry refunds');
  });

  it('sends what the agent has offered with one press, while the work is not merged', () => {
    reviews.rows.set([repo('api')]);
    const block = show();
    const all = () => Array.from(block.host.querySelectorAll<HTMLElement>('[aria-label="What the agent offers"] > button'));
    const offers = () => all().map((b) => b.textContent!.trim());
    const next = [{ label: 'Add a test for the timeout', detail: 'Only the retry has one.' }, { label: 'Update the runbook' }];
    block.fixture.componentRef.setInput('thread', { run, next });
    block.fixture.detectChanges();
    expect(offers()).toEqual(['Add a test for the timeout', 'Update the runbook']);
    expect(all()[0].title).toBe('Only the retry has one.');
    all()[0].click();
    expect(block.sent).toHaveBeenCalledExactlyOnceWith('Add a test for the timeout');
    reviews.rows.set([repo('api', { merged: true, done: true })]);
    block.fixture.detectChanges();
    expect(offers()).toEqual([]);
  });

  it('shows the test follow-ups of a merged run even when the work is only on this computer', () => {
    reviews.rows.set([repo('api', { merged: true, done: true, unpushed: true })]);
    const block = show();
    const merged = { ...run, status: 'Merged' };
    const next = [{ label: 'Fix the issue' }, { label: 'Rerun the test' }];
    block.fixture.componentRef.setInput('run', merged);
    block.fixture.componentRef.setInput('thread', { run: merged, next });
    block.fixture.detectChanges();
    const actions = Array.from(block.host.querySelectorAll<HTMLButtonElement>('button.studio-offer'));
    expect(actions.map((b) => b.textContent?.trim())).toEqual(next.map((step) => step.label));
    for (const action of actions) action.click();
    expect(block.sent.mock.calls).toEqual([['Fix the issue'], ['Rerun the test']]);
    expect(reviews.test).not.toHaveBeenCalled();
    expect(reviews.repair).not.toHaveBeenCalled();
  });

  it('offers a review of direct edits and of a run without changes, and nothing to publish', () => {
    reviews.rows.set([repo('api', { direct: true, github: false })]);
    const block = show();
    expect(block.offered()).toEqual(['More']);
    expect(block.title()).toBe('Ready to test');
    expect([block.quick(), block.more()]).toEqual([['Code review'], ['Review changes']]);
    reviews.rows.set([]);
    block.fixture.detectChanges();
    expect([block.quick(), block.more()]).toEqual([[], []]);
    expect(block.title()).toBe('Codex has finished');
    expect(block.note()).toBe('No files changed');
  });

  it('merges the pull request, ends the run and goes on to its ticket', async () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const run = vi.fn(async () => undefined);
    const block = show({ label: 'Close issue', still: 'It is still open on GitHub', busy: false, run });
    const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
    const main = block.main()!;
    expect(block.label()).toBe('Merge PR #7');
    main.focus();
    main.click();
    await settled(block, () => expect(block.label()).toBe('Close issue'));
    expect(reviews.changePull).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'r1' }),
      'api',
      'pull.merge',
    );
    expect(say.mock.calls.flat()).toContain('PR #7 merged into main');
    expect(block.title()).toBe('Merged into main');
    expect(block.note()).toBe('PR #7 · It is still open on GitHub');
    expect(block.changed).toHaveBeenCalledOnce();
    // It is the same button, so the focus is on the next step now.
    expect(document.activeElement).toBe(main);
    expect(run).not.toHaveBeenCalled();
    main.click();
    expect(run).toHaveBeenCalledOnce();
    block.fixture.componentRef.setInput('closing', undefined);
    await settled(block, () => {
      expect(block.main()).toBeNull();
      expect((document.activeElement as HTMLElement).textContent).toContain('Review changes');
    });
    block.fixture.componentRef.setInput('run', {
      ...block.fixture.componentInstance.run(),
      status: 'Merged',
    });
    block.fixture.detectChanges();
    expect(block.changed).toHaveBeenCalledOnce();
  });

  it('ignores a press that was meant for the step before', async () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const run = vi.fn(async () => undefined);
    const block = show({ label: 'Move ticket to Done', still: '', busy: false, run });
    block.main()!.click();
    pace = 0;
    await settled(block, () => expect(block.label()).toBe('Move ticket to Done'));
    // A second click finds the same button with another label.
    block.main()!.click();
    expect(run).not.toHaveBeenCalled();
    pace = 1000;
    block.main()!.click();
    expect(run).toHaveBeenCalledOnce();
  });

  it('says why GitHub refused, and nothing after a closed question', async () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const block = show();
    reviews.changePull.mockRejectedValueOnce(refusal('Cancelled.', 'CANCELLED'));
    block.main()!.focus();
    block.main()!.click();
    await settled(block, () => expect(reviews.changePull).toHaveBeenCalledOnce());
    expect(block.alert()).toBeUndefined();
    expect(document.activeElement).toBe(block.main());
    reviews.changePull.mockRejectedValueOnce(refusal('Reviews are missing.', 'REFUSED'));
    block.main()!.click();
    await settled(block, () => expect(block.alert()).toBe('Reviews are missing.'));
    // The page reads the run again every other moment, which is no news.
    block.fixture.componentRef.setInput('run', { ...run });
    block.fixture.detectChanges();
    expect(block.alert()).toBe('Reviews are missing.');
    // The next stage says itself what is in the way.
    reviews.pulls.set({ api: { ...pull, waits: ['review'] } });
    block.fixture.detectChanges();
    expect(block.alert()).toBeUndefined();
    expect(block.title()).toBe('PR #7 has to wait');
    expect(block.note()).toContain('PR #7 can’t be merged yet: it needs an approving review.');
    expect(block.changed).not.toHaveBeenCalled();
  });

  it('goes on with the action once the person has the sign-in that it lacked', async () => {
    window.workspace = { 'github.signin': async () => ({ value: true }) };
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const block = show();
    reviews.changePull.mockRejectedValueOnce(refusal('Sign in first.', 'GITHUB_SIGN_IN'));
    block.main()!.click();
    await settled(block, () => expect(block.alert()).toBe('Sign in first.'));
    block.host.querySelector<HTMLElement>('gw-remedy button')!.click();
    await settled(block, () => expect(block.title()).toBe('Merged into main'));
    expect(reviews.changePull).toHaveBeenCalledTimes(2);
  });

  it('pushes the newest commits of the run to its pull request', async () => {
    const [api] = [repo('api', { head: 'fe12dc34ba56' })];
    reviews.rows.set([api]);
    reviews.pulls.set({ api: pull });
    const block = show();
    const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
    expect(block.label()).toBe('Update PR #7');
    expect(block.title()).toBe('PR #7 is out of date');
    expect(block.note()).toContain('PR #7 doesn’t have the latest changes yet.');
    block.main()!.click();
    await settled(block, () => expect(block.label()).toBe('Merge PR #7'));
    expect(reviews.update).toHaveBeenCalledExactlyOnceWith(run, api);
    expect(say.mock.calls.flat()).toContain('PR #7 has the latest changes');
  });

  it('shows what Details does with the pull request, and starts nothing meanwhile', () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    reviews.acts.set({ api: 'pull.draft' });
    const block = show();
    expect(block.main()!.getAttribute('aria-busy')).toBe('true');
    block.main()!.click();
    expect(reviews.changePull).not.toHaveBeenCalled();
  });

  it('tells about a failure when the person is in another run already', async () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const block = show();
    let refuse = (_reason: Error) => {};
    reviews.changePull.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    block.main()!.click();
    block.fixture.componentRef.setInput('run', { ...run, id: 'r2', title: 'Another run' });
    block.fixture.detectChanges();
    refuse(refusal('Reviews are missing.', 'REFUSED'));
    await settled(block, () => expect(block.failed).toHaveBeenCalledOnce());
    expect(block.failed).toHaveBeenCalledWith(
      'PAY-318 · Show the refund reason: Reviews are missing.',
    );
    expect(block.alert()).toBeUndefined();
  });

  it('tells about a failure when the person has left the page', async () => {
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const block = show();
    let refuse = (_reason: Error) => {};
    reviews.changePull.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    block.main()!.click();
    block.fixture.destroy();
    refuse(refusal('Reviews are missing.', 'REFUSED'));
    const news = { title: 'Show the refund reason', body: 'Reviews are missing.', tone: 'warning' };
    await vi.waitFor(() => expect(TestBed.inject(Toasts).all()).toMatchObject([news]));
    expect(block.failed).not.toHaveBeenCalled();
  });

  it('asks GitHub again while it cannot tell yet, and seldom while its checks run', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const after = async (seconds: number) => {
      await vi.advanceTimersByTimeAsync(seconds * 1_000);
      return reviews.readPulls.mock.calls.length;
    };
    reviews.rows.set([repo('api')]);
    reviews.pulls.set({ api: pull });
    const block = show();
    const set = (over: Partial<Pull>) => {
      reviews.pulls.set({ api: { ...pull, ...over } });
      block.fixture.detectChanges();
      reviews.readPulls.mockClear();
    };
    expect(await after(120)).toBe(0);
    set({ waits: ['unknown'] });
    expect(await after(4)).toBe(1);
    expect(reviews.readPulls).toHaveBeenCalledWith(run, 0);
    expect(await after(16)).toBe(5);
    expect(await after(29)).toBe(5);
    expect(await after(1)).toBe(6);
    set({ waits: ['checks'], running: 2 });
    expect(await after(29)).toBe(0);
    expect(await after(1)).toBe(1);
    // Nobody looks at the window.
    hidden.mockReturnValue(true);
    expect(await after(60)).toBe(1);
    hidden.mockReturnValue(false);
    expect(await after(30)).toBe(2);
    // A person has to act first here, and the window reads again when they return to it.
    set({ waits: ['review'] });
    expect(await after(120)).toBe(0);
    set({ draft: true, running: 2 });
    expect(await after(120)).toBe(0);
    set({ running: 1 });
    block.fixture.destroy();
    expect(await after(120)).toBe(0);
  });

  describe('with a test', () => {
    const tested = (state: Tested['state'], over: Partial<Tested> = {}): Tested => ({
      environment: 'Dev',
      state,
      agent: 'codex',
      checks: [{ title: 'Dev runs the reviewed commits' }],
      ...over,
    });
    function showWith(tests: Thread['tests'], over: Partial<Run> = {}) {
      const block = show();
      const set = (tests: Thread['tests'], over: Partial<Run> = {}, read: Partial<Run> = over) => {
        block.fixture.componentRef.setInput('run', { ...run, ...over });
        block.fixture.componentRef.setInput('thread', { run: { ...run, ...read }, tests });
        block.fixture.detectChanges();
      };
      set(tests, over);
      return { ...block, set, now: () => block.fixture.componentInstance.test() };
    }

    it('has the actions that the agent finds fitting, and the others in the menu', () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      const moving = { label: 'Move to In Review', says: 'Jira says In Progress', busy: false, run: vi.fn() };
      const block = showWith(undefined);
      const hint = () => block.main()?.title;
      // Without its word GateRook goes by its own rules.
      expect([block.title(), block.label(), hint()]).toEqual(['Ready to test', 'Merge to main', 'Where the run started from']);
      expect([block.quick(), block.more()]).toEqual([['Test on Dev', 'Code review'], ['Create PR', 'Merge to…', 'Review changes']]);
      // The person has asked for a test on Dev, and the agent has done it. The status of the ticket is no choice of the agent.
      block.fixture.componentRef.setInput('moving', moving);
      block.set(undefined, { fits: ['merge', 'pull_request'] });
      expect([block.title(), block.label()]).toEqual(['Ready for review', 'Merge to main']);
      expect(block.quick()).toEqual(['Move to In Review', 'Create PR']);
      expect(block.more()).toEqual(['Test on Dev', 'Merge to…', 'Review changes', 'Code review']);
      block.set(undefined, { fits: ['test_on_dev', 'merge', 'pull_request'] });
      expect([block.title(), block.label(), hint()]).toEqual(['Ready to test', 'Test on Dev', 'Codex runs 3 checks with test data']);
      expect(block.quick()).toEqual(['Move to In Review', 'Merge to main', 'Create PR']);
      expect(block.main()!.getAttribute('aria-haspopup')).toBeNull();
      block.set(undefined, { fits: ['pull_request', 'code_review'] });
      expect([block.label(), block.main()!.getAttribute('aria-haspopup')]).toEqual(['Create PR', 'dialog']);
      block.main()!.click();
      expect(block.steps).toEqual([{ kind: 'pull' }]);
      block.act('Code review');
      expect(block.inspect).toHaveBeenCalledOnce();
      // Nothing that only drafts a request is the main button.
      block.set(undefined, { fits: ['code_review'] });
      expect([block.label(), block.quick()]).toEqual([undefined, ['Move to In Review', 'Code review']]);
      expect(block.more()).toEqual(['Merge to main', 'Create PR', 'Test on Dev', 'Merge to…', 'Review changes']);
    });

    it('says when the agent has not finished, and keeps every action within reach', () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      const block = showWith(undefined, { fits: [] });
      expect([block.title(), block.note()]).toEqual(['Not finished yet', '1 file +2−1']);
      expect([block.offered(), block.quick()]).toEqual([['More'], []]);
      expect(block.host.querySelector('.studio-next-row > .gw-fg-warning')).not.toBeNull();
      expect(block.more()).toEqual(['Merge to main', 'Create PR', 'Test on Dev', 'Merge to…', 'Review changes', 'Code review']);
      block.pick('Merge to main');
      expect(reviews.merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' }), { api: 'main' });
      // It can have committed the first part.
      reviews.rows.set([repo('api')]);
      block.fixture.detectChanges();
      expect([block.title(), block.note()]).toEqual(['Not finished yet', '1 file +2−1 · Committed, but not in main']);
    });

    it('starts what the agent has named only with a press, which was meant for it', async () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      const block = showWith(undefined, { fits: ['test_on_dev', 'merge'] });
      const refresh = vi.fn(async () => undefined);
      block.fixture.componentRef.setInput('refresh', refresh);
      block.fixture.componentRef.setInput('criteria', ['Support sees the reason.']);
      block.fixture.detectChanges();
      const announce = vi.spyOn(TestBed.inject(Announcer), 'announce');
      expect([reviews.test, reviews.merge].map((call) => call.mock.calls.length)).toEqual([0, 0]);
      let answer!: () => void;
      reviews.test.mockReturnValueOnce(new Promise<void>((done) => (answer = done)));
      block.main()!.click();
      block.fixture.detectChanges();
      expect(block.main()!.getAttribute('aria-busy')).toBe('true');
      // One request at a time.
      block.act('Merge to main');
      block.main()!.click();
      expect(reviews.test).toHaveBeenCalledOnce();
      expect(reviews.test.mock.calls[0].slice(1, 3)).toEqual(['Dev', ['Support sees the reason']]);
      expect(reviews.merge).not.toHaveBeenCalled();
      answer();
      await settled(block, () => expect(refresh).toHaveBeenCalledOnce());
      expect(announce).toHaveBeenLastCalledWith('Codex is testing on Dev.');
      await settled(block, () => expect(block.main()!.getAttribute('aria-busy')).toBeNull());

      // The merge stands below, and its own button shows that it is on its way.
      const merge = () => block.host.querySelector<HTMLButtonElement>('[aria-label="Quick actions"] > button')!;
      reviews.merge.mockReturnValueOnce(new Promise((done) => (answer = () => done(undefined))));
      merge().click();
      block.fixture.detectChanges();
      expect([merge().getAttribute('aria-busy'), block.main()!.getAttribute('aria-busy')]).toEqual(['true', null]);
      expect(reviews.merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' }), { api: 'main' });
      answer();
      await settled(block, () => expect(merge().getAttribute('aria-busy')).toBeNull());

      // The agent has found something else fitting under the hand of the person.
      pace = 0;
      block.set(undefined, { fits: ['merge', 'test_on_dev'] });
      block.main()!.click();
      block.act('Test on Dev');
      expect([reviews.test, reviews.merge].map((call) => call.mock.calls.length)).toEqual([1, 1]);
    });

    it('checks Production first when the agent says so, and then ends the ticket', () => {
      reviews.rows.set([repo('api', { merged: true, done: true })]);
      const closing = { label: 'Move PAY-318 to Done', still: 'Jira still says In Review', busy: false, run: vi.fn(async () => undefined) };
      const block = showWith(undefined, { status: 'Merged' });
      block.fixture.componentRef.setInput('closing', closing);
      block.fixture.detectChanges();
      expect([block.label(), block.quick()]).toEqual(['Move PAY-318 to Done', ['Verify on Production']]);
      block.set(undefined, { status: 'Merged', fits: ['check_production'] });
      expect([block.label(), block.quick()]).toEqual(['Verify on Production', ['Move PAY-318 to Done']]);
      expect(block.main()!.title).toBe('Codex runs 3 checks without changing anything');
      block.act('Move PAY-318 to Done');
      expect(closing.run).toHaveBeenCalledOnce();
      expect(reviews.test).not.toHaveBeenCalled();
    });

    it('says that a test is out of date only while another one fits', () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      reviews.covered.set(false);
      const block = showWith({ Dev: tested('passed') });
      expect([block.title(), block.note()]).toEqual(['Ready to test', '1 file +2−1 · Dev test is out of date']);
      // The agent has tested the change by itself.
      block.set({ Dev: tested('passed') }, { fits: ['merge'] });
      expect([block.title(), block.note()]).toEqual(['Ready for review', '1 file +2−1']);
      reviews.covered.set(true);
      block.fixture.detectChanges();
      expect(block.note()).toBe('1 file +2−1 · Dev test passed');
      // The changes cannot be read, so nobody can tell.
      reviews.covered.set(undefined);
      reviews.failures.set({ '': 'UNAVAILABLE' });
      block.set({ Dev: tested('passed') });
      expect(block.note()).toBe('1 file +2−1 · Dev test may be out of date');
    });

    it('leaves the page to the card while the agent tests or repairs', () => {
      reviews.rows.set([repo('api')]);
      reviews.pulls.set({ api: { ...pull, draft: true } });
      const block = showWith({ Dev: tested('passed') });
      expect(block.offered()).toEqual(['View PR #7', 'More']);
      expect(block.title()).toBe('PR #7 is a draft');
      for (const work of [tested('running'), tested('failed', { fixing: true })]) {
        block.set({ Dev: work }, { status: 'Running' });
        expect(block.host.querySelector('.studio-next')).toBeNull();
      }
    });

    it('keeps the keyboard close by when the bar goes away', async () => {
      const prompt = document.body.appendChild(document.createElement('textarea'));
      prompt.id = 'prompt';
      reviews.rows.set([repo('api')]);
      const block = showWith({ Dev: tested('passed') });
      block.main()!.focus();
      block.set({ Dev: tested('failed', { fixing: true }) }, { status: 'Running' });
      await settled(block, () => expect(document.activeElement).toBe(prompt));
    });

    it('lets the agent repair what a failed test has found, with the merge under More', async () => {
      reviews.rows.set([repo('api')]);
      const checks = [
        { title: 'Dev runs the reviewed commits', result: 'passed' as const, finding: 'fe12dc3' },
        { title: 'The next order syncs', result: 'failed' as const, finding: 'Order 90212 stayed pending.' },
      ];
      const block = showWith({ Dev: tested('failed', { checks }) });
      const refresh = vi.fn(async () => undefined);
      block.fixture.componentRef.setInput('refresh', refresh);
      block.fixture.detectChanges();
      expect(block.offered()).toEqual(['Rerun test', 'Ask Codex to fix it', 'More']);
      expect(block.quick(), 'The fix comes first').toEqual([]);
      expect(block.title()).toBe('Dev test failed');
      expect(block.note()).toBe('1 of 2 checks passed · Order 90212 stayed pending.');
      expect(block.more()).toEqual(['Merge to main', 'Create PR', 'Merge to…', 'Review changes', 'Code review']);
      block.main()!.click();
      await settled(block, () => expect(refresh).toHaveBeenCalledOnce());
      expect(reviews.repair).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'r1' }),
        expect.objectContaining({ state: 'failed' }),
      );
      block.pick('Merge to main');
      expect(reviews.merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' }), { api: 'main' });
      block.set({ Dev: tested('passed') });
      expect(block.label()).toBe('Merge to main');
      expect(block.note()).toContain('Committed, but not in main');
    });

    it('reruns the same checks once and blocks a competing fix until the request settles', async () => {
      const checks = [
        { title: 'Dev runs the reviewed commits', result: 'passed' as const },
        { title: 'The next order syncs', result: 'failed' as const, finding: 'Order stayed pending.' },
        { title: 'Old orders still work' },
      ];
      const block = showWith({ Dev: tested('failed', { checks }) });
      const again = block.host.querySelector<HTMLButtonElement>('.studio-next-actions .gw-btn')!;
      expect(again.textContent).toContain('Rerun test');
      const allowed = vi.fn(() => false);
      block.fixture.componentRef.setInput('allowed', allowed);
      block.fixture.detectChanges();
      again.click();
      expect(reviews.test).not.toHaveBeenCalled();
      allowed.mockReturnValue(true);
      let refuse!: () => void;
      reviews.test.mockReturnValueOnce(new Promise((_, reject) => {
        refuse = () => reject(refusal('Review the changes again.', 'STALE'));
      }));
      again.click();
      block.fixture.detectChanges();
      expect(again.getAttribute('aria-busy')).toBe('true');
      expect(block.main()!.getAttribute('aria-disabled')).toBe('true');
      again.click();
      block.main()!.click();
      expect(reviews.repair).not.toHaveBeenCalled();
      expect(reviews.test).toHaveBeenCalledExactlyOnceWith(
        run, 'Dev', ['The next order syncs', 'Old orders still work'], 'Dev runs the reviewed commits',
      );
      refuse();
      await settled(block, () => expect(block.alert()).toBe('Review the changes again.'));
      expect(again.getAttribute('aria-busy')).toBeNull();
      reviews.covered.set(false);
      block.fixture.detectChanges();
      expect(block.offered()).not.toContain('Rerun test');
    });

    it('has Assist test the same work again, and nobody else a branch', async () => {
      reviews.rows.set([repo('api')]);
      const checks = [{ title: 'The next order syncs', result: 'failed' as const, finding: 'Order 90212 stayed pending.' }];
      const Branch = tested('failed', { environment: 'Branch', ended: '2026-01-02T10:05:00Z', checks });
      const block = showWith({ Branch }, { mode: 'assist' });
      const again = block.host.querySelector<HTMLButtonElement>('.studio-next-actions .gw-btn')!;
      expect(again.textContent).toContain('Rerun test');
      again.click();
      await settled(block, () => expect(reviews.letAssist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' }), true));
      expect(reviews.test).not.toHaveBeenCalled();
      const other = showWith({ Branch }, { mode: 'bypass' });
      expect(other.offered()).toEqual(['Ask Codex to fix it', 'More']);
    });

    it('begins the fix of merged work in a run of its own', () => {
      reviews.rows.set([repo('api', { merged: true, done: true })]);
      const checks = [{ title: 'Errors stay low', result: 'failed' as const, finding: '3.1% of requests.' }];
      const failed = tested('failed', { environment: 'Production', checks });
      const block = showWith({ Production: failed }, { status: 'Merged' });
      expect(block.label()).toBe('Fix in a new run');
      expect(block.title()).toBe('Production check failed');
      block.main()!.click();
      expect(block.startOver).toHaveBeenCalledExactlyOnceWith(
        'Fix the problem from the Production check: 3.1% of requests.',
      );
      const several = [...checks, { title: 'No order is lost', result: 'failed' as const, finding: '2 orders are gone.' }];
      block.set({ Production: { ...failed, checks: several } }, { status: 'Merged', ticket: '' });
      expect(block.label()).toBe('Fix in a new chat');
      block.main()!.click();
      expect(block.startOver).toHaveBeenLastCalledWith(
        'Fix the problems from the Production check:\n- Errors stay low: 3.1% of requests.\n- No order is lost: 2 orders are gone.',
      );
      expect(reviews.repair).not.toHaveBeenCalled();
    });

    it('tests on Dev until the merge and checks Production after it', () => {
      reviews.rows.set([repo('api')]);
      const block = showWith(undefined);
      expect(block.now()).toEqual({ environment: 'Dev', state: 'idle' });
      const dev = tested('passed');
      block.set({ Dev: dev });
      expect(block.now()).toEqual({ environment: 'Dev', state: 'passed', last: dev });
      reviews.covered.set(false);
      expect(block.now()).toMatchObject({ environment: 'Dev', state: 'outdated' });
      block.set({ Dev: dev }, { status: 'Merged' });
      expect(block.now()).toEqual({ environment: 'Production', state: 'idle' });
      // Production cannot have work that has not left this computer.
      block.set({ Dev: dev }, { status: 'Merged', standing: { files: 0, added: 0, removed: 0, unpushed: true } });
      expect(block.now()).toBeUndefined();
    });

    it('takes the later one of the tests on the branch and on Dev, and still offers the other', () => {
      reviews.rows.set([repo('api')]);
      const [branch, dev] = [
        tested('passed', { environment: 'Branch', ended: '2026-01-02T10:05:00Z' }),
        tested('failed', { ended: '2026-01-02T10:00:00Z' }),
      ];
      const block = showWith({ Dev: dev, Branch: branch });
      expect(block.now()).toEqual({ environment: 'Branch', state: 'passed', last: branch });
      expect(block.note()).toContain('Test passed');
      block.act('Test on Dev');
      expect(reviews.test.mock.calls[0].slice(1, 2)).toEqual(['Dev']);
      block.set({ Dev: { ...dev, ended: '2026-01-02T10:09:00Z' }, Branch: branch });
      expect(block.now()?.environment).toBe('Dev');
    });

    it('says why Assist has left the work to the person, and lets it go on where that helps', async () => {
      reviews.rows.set([repo('api', { dirty: true })]);
      const held = 'The test passed. This changes payments, so you merge it.';
      const branch = tested('passed', { environment: 'Branch', ended: '2026-01-02T10:05:00Z' });
      const block = showWith({ Branch: branch }, { mode: 'assist', fits: ['merge'], assist: { held, yours: true } });
      expect(block.note()).toContain(held);
      expect(block.note()).not.toContain('Test passed');
      expect([block.label(), block.quick()]).toEqual(['Merge to main', []]);
      block.set({ Branch: branch }, { mode: 'assist', fits: ['merge'], assist: { held: 'Assist has taken 12 steps without news from you.' } });
      expect(block.quick()).toEqual(['Let Assist go on']);
      block.act('Let Assist go on');
      await settled(block, () => expect(reviews.letAssist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'r1' })));
      await settled(block, () => expect(block.main()!.getAttribute('aria-disabled')).toBeNull());
      // A problem that it could not have fixed is for the agent, or for another round.
      const failed = tested('failed', { environment: 'Branch', ended: '2026-01-02T10:05:00Z', checks: [{ title: 'It works', result: 'failed', finding: 'It does not.' }] });
      block.set({ Branch: failed }, { mode: 'assist', assist: { held: 'The test still finds a problem after 3 fixes.' } });
      expect([block.title(), block.label(), block.quick()]).toEqual(['Test failed', 'Ask Codex to fix it', []]);
      block.host.querySelector<HTMLButtonElement>('.studio-next-actions > button')!.click();
      await settled(block, () => expect(reviews.letAssist).toHaveBeenCalledTimes(2));
      expect(reviews.test).not.toHaveBeenCalled();
    });

    it('leads merged work to its release, which closes the ticket as well', async () => {
      reviews.rows.set([repo('api', { merged: true, into: 'main', done: true })]);
      const closing = { label: 'Move PAY-318 to Done', still: 'Jira still says In Review', busy: false, run: vi.fn(async () => undefined) };
      const block = showWith(undefined, { status: 'Merged', standing: { files: 0, added: 0, removed: 0, into: ['main'] } });
      block.fixture.componentRef.setInput('closing', closing);
      block.fixture.detectChanges();
      expect([block.title(), block.label()]).toEqual(['Merged into main', 'Move PAY-318 to Done']);
      block.fixture.componentRef.setInput('release', { name: 'Payments 4.2.0', path: 'release/pay' });
      block.fixture.detectChanges();
      expect([block.label(), block.note(), block.quick().includes('Move PAY-318 to Done')]).toEqual(['Open release', 'Goes out with Payments 4.2.0', false]);
      const at = location.href;
      await new Promise((done) => setTimeout(done, 600));
      block.main()!.click();
      expect([location.hash, closing.run.mock.calls.length]).toEqual(['#release/pay', 0]);
      history.replaceState(null, '', at);
    });

    it('keeps the result on screen while the present work is being read', () => {
      reviews.rows.set([repo('api')]);
      const block = showWith({ Dev: tested('failed', { fixing: true }) });
      // The fix has ended. Whether the result still counts is known a moment later.
      reviews.covered.set(undefined);
      block.set({ Dev: tested('failed') }, { revision: 2 });
      expect(block.now()?.state).toBe('fixing');
      reviews.covered.set(false);
      expect(block.now()?.state).toBe('outdated');
      // The conversation of the next revision is not there yet either.
      block.set({ Dev: tested('failed') }, { revision: 3 }, { revision: 2 });
      expect(block.now()?.state).toBe('outdated');
      // Another run shows nothing of it.
      block.set({ Dev: tested('failed') }, { id: 'r2', revision: 3 }, { revision: 2 });
      expect(block.now()).toBeUndefined();
      // Without the present work, nobody can tell whether the last result still counts.
      reviews.covered.set(undefined);
      reviews.failures.set({ '': 'UNAVAILABLE' });
      const last = tested('passed');
      block.set({ Dev: last }, { id: 'r2', revision: 3 });
      expect(block.now()).toEqual({ environment: 'Dev', state: 'outdated', last, unread: true });
      reviews.covered.set(true);
      expect(block.now()).toEqual({ environment: 'Dev', state: 'passed', last });
    });

    it('keeps the result of merged work whose folder is gone', () => {
      reviews.rows.set([repo('api')]);
      reviews.covered.set(undefined);
      reviews.failures.set({ '': 'STALE' });
      const last = tested('passed', { environment: 'Production' });
      const block = showWith({ Production: last }, { status: 'Merged' });
      expect(block.now()).toEqual({ environment: 'Production', state: 'passed', last });
    });
  });
});
