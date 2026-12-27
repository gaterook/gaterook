import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../kit/announcer';
import { workspaceIcons } from './icons';
import type { Check, Environment, Message, Run, Snapshot, Tested, Thread } from './model';
import type { Issue } from './tickets/tickets-store';
import { Workspace } from './workspace';

const task: Issue = {
  id: 'b.10001',
  source: 'jira',
  scope: 'PAY',
  key: 'PAY-318',
  title: 'Show the refund reason',
  status: 'To do',
  type: 'Story',
  phase: 'todo',
  revision: '1',
  description:
    'Support cannot see why.\n\nAcceptance criteria\n- Show the reason.\n- Keep old refunds.',
  comments: [],
  transitions: [],
};
const first = { title: 'Dev runs the reviewed commits' };
const live = { title: 'The release contains the merged commits' };
const good = (check: Check): Check => ({ ...check, result: 'passed', finding: 'As expected.' });
const bad = (check: Check): Check => ({
  ...check,
  result: 'failed',
  finding: 'The reason is empty.',
});

/** Plays the core. Every change raises the revision of the run, and a test is about one state of the work. */
class Core {
  readonly calls: (readonly [string, object])[] = [];
  readonly messages: Message[] = [{ role: 'codex', text: 'The reason shows now.' }];
  readonly tests: Partial<Record<Environment, Tested>> = {};
  /** The commit that the last test of an environment was about. */
  readonly about: Partial<Record<Environment, string>> = {};
  /** What the agent waits for. */
  asks: Partial<Thread> = {};
  head = 'aaa';
  patch = 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n';
  /** The pull request of the run, as GitHub has it. */
  pull?: { state: string; headSHA: string; landed?: string };
  constructor(
    readonly snapshot: Snapshot,
    public run: Run,
  ) {
    this.change({});
  }
  change(over: Partial<Run>) {
    this.run = { ...this.run, ...over, revision: this.run.revision + 1 };
    this.snapshot.runs = [this.run];
  }
  report(environment: Environment, over: Partial<Tested>, status = this.run.status) {
    const test = { ...this.tests[environment]!, ...over };
    this.tests[environment] = test;
    if (test.state !== 'running' && 'state' in over)
      this.messages.push({ role: 'Status', text: 'The test is over.', note: true, test });
    const done = test.checks.filter((c) => c.result).length;
    const { state, fixing, ended } = test;
    this.change({
      status,
      test: { environment, state, fixing, ended, done, total: test.checks.length },
    });
  }
  /** Changes a repository as the agent does. */
  commit(head: string) {
    this.head = head;
  }
  private answer(input: object) {
    const { id, revision } = input as { id: string; revision: number };
    return id === this.run.id && revision === this.run.revision;
  }
  private get digest() {
    return [this.head, this.run.revision].join();
  }
  readonly methods: NonNullable<typeof window.workspace> = {
    'run.items': async () => ({
      value: {
        run: this.run,
        messages: [...this.messages],
        questions: null,
        plan: null,
        tests: { ...this.tests },
        ...this.asks,
      },
    }),
    'review.diff': async () => {
      const landed = this.pull?.landed === this.head;
      const { checkouts = [] } = this.run;
      return {
        value: {
          checkouts: checkouts.map((c) => ({
            ...c,
            ...{ head: this.head, changed: !!this.patch, dirty: false, github: !!this.pull },
            ...{ merged: landed, landed, done: landed },
          })),
          diff: { digest: this.digest, patch: this.patch, truncated: false },
          ...{ head: this.head, branch: 'update/r1', dirty: false },
          tested: Object.keys(this.about).filter((e) => this.about[e as Environment] === this.head),
        },
      };
    },
    'check.start': async (input) => {
      const { environment, digest, checks } = input as {
        environment: Environment;
        digest: string;
        checks: string[];
      };
      if (!this.answer(input) || digest !== this.digest) return { error: 'STALE' };
      this.calls.push(['check.start', input]);
      this.about[environment] = this.head;
      this.messages.push({ role: 'You', text: 'Test these changes on Dev.' });
      this.tests[environment] = {
        ...{ environment, state: 'running', agent: this.run.agent },
        checks: [environment === 'Dev' ? first : live, ...checks.map((title) => ({ title }))],
      };
      this.report(environment, {}, 'Running');
      return { value: null };
    },
    'check.stop': async (input) => {
      if (!this.answer(input)) return { error: 'STALE' };
      this.calls.push(['check.stop', {}]);
      return { value: true };
    },
    'check.fix': async (input) => {
      if (!this.answer(input)) return { error: 'STALE' };
      this.calls.push(['check.fix', {}]);
      this.report('Dev', { fixing: true }, 'Running');
      return { value: null };
    },
    'run.stop': async () => {
      this.calls.push(['run.stop', {}]);
      return { value: true };
    },
    'pull.read': async () => ({
      value: {
        ...{ number: 7, url: 'https://github.example/7', title: 'Show it', body: '' },
        ...{ draft: false, scope: 'acme/api', account: 'alex', head: 'update/r1', base: 'main' },
        ...{ pushable: true, waits: [], ...this.pull },
      },
    }),
    'pull.preview': async () => ({ value: { preview: 'p1', pull: {} } }),
    'pull.create': async () => {
      this.pull = { state: 'open', headSHA: this.head };
      return this.methods['pull.read']({});
    },
  };
}

// The first page of the file is compiled as well, which takes a busy computer some seconds.
describe('A run under test', { timeout: 20_000 }, () => {
  const previous = location.href;
  let snapshot: Snapshot;
  let core: Core;

  function plays(over: Partial<Run> = {}) {
    core = new Core(snapshot, {
      ...{ id: 'r1', title: 'PAY-318 · Show the refund reason', ticket: task.id, linked: '' },
      ...{ project: 'p', agent: 'codex', model: '', effort: '', mode: 'manual' },
      ...{ status: 'In review', revision: 0, branch: '', base: '', repository: '', tokens: 0 },
      updated: '2026-01-01T00:00:00Z',
      checkouts: [
        { id: 'api', name: 'API', base: 'main', branch: 'update/r1', direct: false, merged: false },
      ],
      ...over,
    } as Run);
    Object.assign(window.workspace!, core.methods);
  }

  beforeEach(() => {
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 1000));
    const nothing = { present: false, code: 'NONE', schema: 0, services: 0, disabled: 0 };
    snapshot = {
      started: true,
      connected: { codex: true },
      folders: { api: 'API' },
      runs: [],
      projects: [
        {
          ...{ id: 'p', name: 'Payments', folders: ['api'], sources: ['jira:PAY'], assignee: '' },
          ...{ status: '', keyword: '', memory: '', revision: 1 },
        },
      ],
      assignments: {},
      drafts: {},
      migration: { ...nothing, trackers: 0, accounts: 0, runs: 0 },
    };
    const ok = (value: unknown) => async () => ({ value });
    window.workspace = {
      'workspace.snapshot': async () => ({ value: { ...snapshot } }),
      'agent.list': ok([
        { id: 'codex', name: 'Codex', ready: true, installed: true, connected: true },
      ]),
      'preferences.get': ok(null),
      'services.status': ok({ state: 'offline', count: 0, message: 'Offline' }),
      'integration.status': ok([
        {
          ...{ id: 'b', provider: 'jira', host: 'example.atlassian.net', account: 'demo' },
          ...{ scopes: ['PAY'], checked: '2026-01-01T00:00:00Z', pending: false },
        },
      ]),
      'issue.list': ok({ issues: [task], partial: false }),
      'issue.get': ok(task),
      'draft.save': ok(1),
      'repository.origins': ok({ api: 'acme/api' }),
      'repository.branches': ok({
        ...{ branch: 'main', head: 'aaa', branches: ['main'], heads: { main: 'aaa' } },
        dirty: false,
      }),
      'repository.folders': async (input) => ({
        value: (input as { ids: string[] }).ids.map((id) => ({
          ...{ id, name: id, place: '~/' + id, trusted: false, projects: [] },
        })),
      }),
    };
    TestBed.configureTestingModule({ imports: [Workspace], providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    delete window.workspace;
    history.replaceState(null, '', previous);
  });

  async function open(hash: string) {
    history.replaceState(null, '', hash);
    const fixture = TestBed.createComponent(Workspace);
    const root = fixture.componentInstance;
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const settled = (check: () => void) =>
      vi.waitFor(
        () => {
          fixture.detectChanges();
          check();
        },
        { timeout: 4000 },
      );
    const words = (at?: Element | null) => at?.textContent?.trim().replace(/\s+/g, ' ');
    const card = () => host.querySelector<HTMLElement>('gw-run-check')!;
    const title = () => words(host.querySelector('#check-title'));
    /** A window comes before the page behind it. */
    const buttons = () => {
      const shown = host.querySelector('dialog[open]') ?? host;
      return Array.from(shown.querySelectorAll<HTMLButtonElement>('button'));
    };
    const page = {
      ...{ fixture, root, host, settled, words, card, title },
      text: () => words(card().querySelector('.gw-card__description')),
      rows: () => Array.from(card().querySelectorAll('.studio-check-list li'), words),
      offered: () => Array.from(card().querySelectorAll('button'), words),
      named: (name: string) => buttons().find((b) => words(b)!.startsWith(name))!,
      press: (name: string) => {
        page.named(name).focus();
        page.named(name).click();
      },
      /** The buttons that lead on. A page has one at most, so that the next step is plain. */
      mains: () =>
        Array.from(
          host.querySelectorAll(
            '#thread .gw-btn--primary, #next-step .gw-btn--primary, #composer [type="submit"].gw-btn--primary',
          ),
          (b) => words(b) || b.getAttribute('aria-label'),
        ),
      toasts: () =>
        Array.from(document.querySelectorAll('.gw-toast'), (toast) => [
          toast.className,
          words(toast.querySelector('.gw-toast__content')),
        ]),
      reads: async (title: string) => {
        await root.poll();
        await settled(() => expect(page.title()).toBe(title));
      },
      go: async (hash: string) => {
        root.go(hash);
        await vi.waitFor(() => expect('#' + root.path).toBe(location.hash));
        fixture.detectChanges();
      },
    };
    await settled(() => expect(root.app?.id).toBe('codex'));
    await settled(() => expect(card() ?? host.querySelector('#review-actions .gw-btn')).toBeTruthy());
    return page;
  }
  const said = () => vi.spyOn(TestBed.inject(Announcer), 'announce');

  it('gives the reviewed work to the agent and shows its progress and result', async () => {
    plays();
    const page = await open('#task/b.10001/r1');
    const announce = said();
    page.root.draft.text = 'Not sent yet';
    // There may be no need for a test, so no card asks for one.
    expect(page.card()).toBeNull();
    expect(page.named('Test on Dev').title).toBe('Codex runs 3 checks with test data');
    expect(page.mains()).toEqual(['Merge to main']);
    page.press('Test on Dev');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
    expect(core.calls).toEqual([
      [
        'check.start',
        {
          ...{ id: 'r1', revision: 1, environment: 'Dev', folder: 'api', digest: 'aaa,1' },
          checks: ['Show the reason', 'Keep old refunds'],
        },
      ],
    ]);
    await vi.waitFor(() => expect(announce).toHaveBeenLastCalledWith('Codex is testing on Dev.'));
    await vi.waitFor(() => expect(document.activeElement).toBe(page.named('Stop test')));
    // Nothing else can be done with the work now, and the next message waits for the end.
    expect(page.mains()).toEqual(['Queue message']);
    // The card says what the agent does, so nothing stands above the message box.
    expect(page.host.querySelector('.studio-next')).toBeNull();

    const { checks } = core.tests.Dev!;
    core.report('Dev', { checks: [good(checks[0]), checks[1], checks[2]] });
    await page.root.poll();
    await page.settled(() => expect(page.text()).toBe('1 of 3 checks done'));
    expect(page.rows()).toEqual([
      'Passed: Dev runs the reviewed commits As expected.',
      'Checking: Show the reason',
      'Waiting: Keep old refunds',
    ]);
    core.report('Dev', { state: 'passed', checks: checks.map(good) }, 'In review');
    await page.reads('Dev test passed');
    expect(page.offered()).toEqual(['Test again']);
    expect(page.mains()).toEqual(['Merge to main']);
    await vi.waitFor(() => expect(announce).toHaveBeenLastCalledWith('Dev test passed.'));
    expect(document.activeElement).toBe(page.named('Test again'));
    // The conversation keeps the result when a later test replaces the card. Its code loads apart from the page.
    await page.settled(() =>
      expect(page.host.querySelector('#thread')!.textContent).toContain(
        'Tested on Dev · 3 of 3 checks passed',
      ),
    );
    expect(page.root.draft.text).toBe('Not sent yet');
    expect(page.toasts()).toEqual([]);
  });

  it('belongs to its run and tells how it ended on another page', async () => {
    plays();
    const page = await open('#task/b.10001/r1');
    page.press('Test on Dev');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
    await page.go('home');
    expect(page.card()).toBeNull();
    const { checks } = core.tests.Dev!;
    core.report('Dev', { checks: [good(checks[0]), checks[1], checks[2]] });
    await page.root.poll();
    page.fixture.detectChanges();
    expect(page.toasts()).toEqual([]);
    core.report('Dev', { state: 'failed', checks: [good(checks[0]), bad(checks[1])] }, 'In review');
    await page.root.poll();
    const news = ['gw-toast gw-toast--warning', 'Dev test failed Show the refund reason'];
    await page.settled(() => expect(page.toasts()).toEqual([news]));
    await page.root.poll();
    page.fixture.detectChanges();
    expect(page.toasts()).toHaveLength(1);
    await page.go('task/b.10001/r1');
    await page.settled(() => expect(page.title()).toBe('Dev test failed'));
  });

  it.each(['the card', 'the page'])(
    'stops from %s, keeps the finished checks and leaves the run as it was',
    async (place) => {
      plays();
      const page = await open('#task/b.10001/r1');
      page.press('Test on Dev');
      await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
      const { checks } = core.tests.Dev!;
      core.report('Dev', { checks: [good(checks[0]), checks[1], checks[2]] });
      await page.root.poll();
      await page.settled(() => expect(page.text()).toBe('1 of 3 checks done'));
      if (place === 'the card') page.press('Stop test');
      else page.root.stop();
      await vi.waitFor(() => expect(core.calls.at(-1)?.[0]).toBe('check.stop'));
      core.report('Dev', { state: 'stopped' }, 'In review');
      await page.reads('Dev test stopped');
      expect(page.text()).toBe('1 of 3 checks finished. The rest did not run.');
      expect(page.root.run?.status).toBe('In review');
      expect(page.mains()).toEqual(['Merge to main']);
      expect(core.calls.map(([name]) => name)).toEqual(['check.start', 'check.stop']);
    },
  );

  it('shows the work also when the page opens during its test', async () => {
    plays();
    const reads = vi.fn(core.methods['review.diff']);
    window.workspace!['review.diff'] = reads;
    const checks = [good(first), { title: 'Show the reason' }];
    core.tests.Dev = { environment: 'Dev', state: 'running', agent: 'codex', checks };
    core.report('Dev', {}, 'Running');
    const page = await open('#task/b.10001/r1');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
    page.root.showChanges();
    const summary = () => page.host.querySelector<HTMLButtonElement>('#studio-changes .studio-pr-head > button');
    await page.settled(() => expect(page.words(summary())).toContain('+1−1'));
    expect(summary()?.getAttribute('aria-expanded')).toBe('false');
    summary()!.click();
    const file = () => page.host.querySelector('#studio-changes .studio-file');
    await page.settled(() => expect(page.words(file())).toContain('x.ts'));
    // Without a message the button of the message box stops the agent.
    expect(page.mains()).toEqual([]);
    // Each result raises the revision, and the work stays the same.
    core.report('Dev', { checks: checks.map(good) });
    await page.root.poll();
    await page.settled(() => expect(page.text()).toBe('2 of 2 checks done'));
    expect(page.words(file())).toContain('x.ts');
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a question',
      { questions: [{ id: 'q1', title: 'Which refund?', options: ['The last', 'All'] }] },
      { question: 'Which refund?' },
      'agent-question',
    ],
    [
      'a request in GRAI',
      {
        request: {
          ...{ id: 'Q1', connection: 'orders-dev', tool: 'sql_execute', change: true },
          ...{ environment: 'dev', endpoint: 'default', text: 'DELETE FROM carts;' },
        },
      },
      { request: { id: 'Q1', connection: 'orders-dev', tool: 'sql_execute', change: true } },
      'agent-request',
    ],
  ])('leads the keyboard to %s during the test', async (_what, asks, waits, id) => {
    plays();
    const page = await open('#task/b.10001/r1');
    page.press('Test on Dev');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
    await vi.waitFor(() => expect(document.activeElement).toBe(page.named('Stop test')));
    core.asks = asks;
    core.change({ status: 'Needs you', waits: { since: '2026-01-01T00:00:00Z', ...waits } });
    await page.root.poll();
    // It takes the place of the card with the button.
    await page.settled(() => expect(page.card()).toBeNull());
    await page.settled(() => expect(document.activeElement?.id).toBe(id));
  });

  /** A test on Dev that has found a problem. */
  async function failing(over: Partial<Run> = {}, pull?: Core['pull']) {
    plays(over);
    core.pull = pull;
    const page = await open('#task/b.10001/r1');
    page.press('Test on Dev');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
    const [build, reason, old] = core.tests.Dev!.checks;
    const checks = [good(build), bad(reason), good(old)];
    core.report('Dev', { state: 'failed', checks }, 'In review');
    await page.reads('Dev test failed');
    return page;
  }

  it('reruns a failed Dev test from the bar and keeps the draft and keyboard in place', async () => {
    const page = await failing();
    await vi.waitFor(() => expect(document.activeElement).toBe(page.named('Ask Codex to fix it')));
    page.root.draft.text = 'Keep this draft';
    expect(page.mains()).toEqual(['Ask Codex to fix it']);
    page.press('Rerun test');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
    expect(core.calls.map(([name]) => name)).toEqual(['check.start', 'check.start']);
    expect(core.calls[1][1]).toMatchObject({ environment: 'Dev', checks: ['Show the reason', 'Keep old refunds'] });
    expect(page.root.draft.text).toBe('Keep this draft');
    expect(page.named('Rerun test')).toBeUndefined();
    await vi.waitFor(() => expect(document.activeElement).toBe(page.named('Stop test')));
  });

  it('lets the agent fix a problem on Dev, and the changed code has to pass again', async () => {
    const page = await failing();
    const announce = said();
    // The problem comes first now, and the merge is still there.
    expect(page.mains()).toEqual(['Ask Codex to fix it']);
    expect(page.host.querySelector('#review-more')!.textContent).toContain('Merge to main');
    page.press('Ask Codex to fix it');
    await page.settled(() => expect(page.title()).toBe('Codex is fixing the problem'));
    expect(page.text()).toBe('The reason is empty.');
    expect(page.mains()).toEqual([]);
    await vi.waitFor(() => expect(announce).toHaveBeenLastCalledWith('Codex is fixing the problem.'));
    expect(page.words(page.host.querySelector('#agent-working'))).toBe('Codex is working');
    await vi.waitFor(() => expect(document.activeElement).toBe(prompt(page.host)));
    core.commit('bbb');
    core.report('Dev', { fixing: false }, 'In review');
    const titles = new Set<string | undefined>();
    await page.root.poll();
    await page.settled(() => {
      titles.add(page.title());
      expect(page.card()).toBeNull();
      expect(page.words(page.host.querySelector('#next-step-note'))).toContain('Dev test is out of date');
    });
    // The old result does not show again on the way.
    expect(titles).not.toContain('Dev test failed');
    expect(page.mains()).toEqual(['Merge to main']);
    await vi.waitFor(() =>
      expect(announce).toHaveBeenLastCalledWith(
        'Codex has finished. Changes are ready for review.',
      ),
    );
    await page.settled(() => expect(page.named('Test on Dev')).toBeTruthy());
    page.press('Test on Dev');
    await page.settled(() => expect(page.title()).toBe('Codex is testing on Dev'));
  });

  it('brings a fix into the open pull request before that can be merged', async () => {
    const own = [
      ...[{ id: 'api', name: 'API', base: 'main', branch: 'update/r1', direct: false }],
    ].map((c) => ({ ...c, merged: false, pull: 7 }));
    const page = await failing({ checkouts: own }, { state: 'open', headSHA: 'aaa' });
    await page.settled(() => expect(page.mains()).toEqual(['Ask Codex to fix it']));
    page.press('Ask Codex to fix it');
    await page.settled(() => expect(page.title()).toBe('Codex is fixing the problem'));
    core.commit('bbb');
    core.report('Dev', { fixing: false }, 'In review');
    await page.root.poll();
    await page.settled(() => expect(page.mains()).toEqual(['Update PR #7']));
    expect(page.host.querySelector('#next-step-note')?.textContent).toContain(
      'PR #7 doesn’t have the latest changes yet.',
    );
    page.press('Update PR #7');
    await page.settled(() => expect(page.mains()).toEqual(['Merge PR #7']));
    expect(core.pull?.headSHA).toBe('bbb');
    expect(page.host.querySelector('#next-step-note')?.textContent).not.toContain('PR #7');
    // GitHub has the fix now, and nobody has tested it yet.
    expect(page.card()).toBeNull();
    expect(page.named('Test on Dev')).toBeTruthy();
  });

  it('stops a fix as any other work', async () => {
    const page = await failing();
    page.press('Ask Codex to fix it');
    await page.settled(() => expect(page.title()).toBe('Codex is fixing the problem'));
    page.root.stop();
    await vi.waitFor(() => expect(core.calls.at(-1)?.[0]).toBe('run.stop'));
    // The system asks before it. The agent works on until then.
    await page.root.poll();
    page.fixture.detectChanges();
    expect(page.title()).toBe('Codex is fixing the problem');
    core.report('Dev', { fixing: false }, 'Stopped');
    await page.root.poll();
    await page.settled(() => expect(page.card()).toBeNull());
    expect(core.tests.Dev?.state).toBe('failed');
  });

  it('checks Production without changing the merged run', async () => {
    plays({ status: 'Merged' });
    const page = await open('#task/b.10001/r1');
    const announce = said();
    expect(page.card()).toBeNull();
    expect(page.named('Verify on Production').title).toBe('Codex runs 3 checks without changing anything');
    page.press('Verify on Production');
    await page.settled(() => expect(page.title()).toBe('Codex is checking Production'));
    await vi.waitFor(() => expect(announce).toHaveBeenLastCalledWith('Codex is checking Production.'));
    expect(core.calls[0][1]).toMatchObject({ environment: 'Production' });
    const why = 'The release does not contain these commits yet. Try again after it is deployed.';
    core.report('Production', { state: 'blocked', why }, 'Merged');
    await page.reads('Couldn’t check Production');
    expect(page.text()).toBe(why);
    expect(page.rows()).toEqual([]);
    await vi.waitFor(() => expect(announce).toHaveBeenLastCalledWith('Couldn’t check Production.'));
    page.press('Try again');
    await page.settled(() => expect(page.title()).toBe('Codex is checking Production'));
    const checks = core.tests.Production!.checks.map(good);
    core.report('Production', { state: 'passed', checks }, 'Merged');
    await page.reads('Production check passed');
    expect(page.root.run?.status).toBe('Merged');
    expect(core.calls.map(([name]) => name)).toEqual(['check.start', 'check.start']);
  });

  /** A check of Production that has found a problem. */
  async function broken(over: Partial<Run>, hash: string) {
    plays({ status: 'Merged', ...over });
    const page = await open(hash);
    page.press('Verify on Production');
    await page.settled(() => expect(page.title()).toBe('Codex is checking Production'));
    const [release, ...rest] = core.tests.Production!.checks;
    const checks = [good(release), bad(rest[0]), good(rest[1])];
    core.report('Production', { state: 'failed', checks }, 'Merged');
    await page.reads('Production check failed');
    return page;
  }
  const request = 'Fix the problem from the Production check: The reason is empty.';
  const prompt = (host: HTMLElement) => host.querySelector<HTMLTextAreaElement>('#prompt')!;

  it('reruns a failed Production check in the merged run without starting a fix', async () => {
    const page = await broken({}, '#task/b.10001/r1');
    const checks = core.tests.Production!.checks.slice(1).map((c) => c.title);
    page.press('Rerun check');
    await page.settled(() => expect(page.title()).toBe('Codex is checking Production'));
    expect(core.calls.map(([name]) => name)).toEqual(['check.start', 'check.start']);
    expect(core.calls[1][1]).toMatchObject({ environment: 'Production', checks });
    expect(page.named('Fix in a new run')).toBeUndefined();
  });

  it('continues after a failed check of Production in a new run', async () => {
    const page = await broken({}, '#task/b.10001/r1');
    expect(page.offered()).toEqual([]);
    expect(page.mains()).toEqual(['Fix in a new run']);
    const before = core.run;
    page.press('Fix in a new run');
    await page.settled(() => expect(page.root.tab).toBe('new'));
    await page.settled(() => expect(prompt(page.host).value).toBe(request));
    await vi.waitFor(() => expect(document.activeElement).toBe(prompt(page.host)));
    expect(page.words(page.host.querySelector('#send'))).toBe('Start agent');
    // The person reads and sends it. The merged run stays as it is.
    expect(core.calls).toHaveLength(1);
    expect(core.run).toBe(before);
    // Another press finds the request there already.
    await page.go('task/b.10001/r1');
    await page.settled(() => expect(page.named('Fix in a new run')).toBeTruthy());
    page.press('Fix in a new run');
    await page.settled(() => expect(page.root.tab).toBe('new'));
    await page.settled(() => expect(prompt(page.host).value).toBe(request));
  });

  it('continues after a failed check of Production in a new chat', async () => {
    const page = await broken({ ticket: '', title: 'Webhook', mode: 'auto' }, '#chat/r1');
    expect(page.mains()).toEqual(['Fix in a new chat']);
    // An unsent chat gives way only when the person agrees.
    const unsent = { ...{ text: 'Unsent', project: '', ticket: '', agent: 'codex', model: '' } };
    snapshot.drafts['launch'] = { ...unsent, effort: '', mode: 'manual', revision: 3 };
    await page.root.poll();
    const dialog = () => page.host.querySelector('dialog[open]');
    page.press('Fix in a new chat');
    await page.settled(() =>
      expect(dialog()?.textContent).toContain('This replaces the current unsent chat draft.'),
    );
    expect(dialog()?.getAttribute('aria-label')).toBe('Start a new chat?');
    page.press('Cancel');
    await page.settled(() => expect(dialog()).toBeNull());
    expect(page.root.page).toBe('chat');
    page.press('Fix in a new chat');
    await page.settled(() => expect(dialog()).toBeTruthy());
    page.press('Start new chat');
    await page.settled(() => expect(prompt(page.host)?.value).toBe(request));
    expect(location.hash).toBe('#new');
    expect(page.root.draft).toMatchObject({ project: 'p', agent: 'codex', mode: 'auto' });
    await vi.waitFor(() => expect(document.activeElement).toBe(prompt(page.host)));
    expect(core.calls).toHaveLength(1);
    // The next new chat begins empty again, and the window asks about it alone.
    await page.go('chat/r1');
    expect(dialog()).toBeNull();
  });

  it('starts nothing without its AI app and leads to what is missing', async () => {
    plays();
    const page = await open('#task/b.10001/r1');
    snapshot.connected = {};
    await page.root.poll();
    await page.settled(() => expect(page.host.querySelector('#app-needed')).toBeTruthy());
    page.press('Test on Dev');
    await page.settled(() =>
      expect(document.activeElement?.closest('#app-needed') ?? null).not.toBeNull(),
    );
    expect(core.calls).toEqual([]);
    expect(page.card()).toBeNull();
  });
});
