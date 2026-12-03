import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { ApiError } from '../../core/api/api-error';
import {
  ChangedFile,
  DevelopmentApi,
  HandedOff,
  QueuedMessage,
  Run,
  RunDiff,
  RunItem,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GITHUB_SETTINGS, JIRA_SETTINGS } from '../tasks/run-settings.fixtures';
import { TaskPage } from './task.page';
import { AGENTS, ISSUE, ITEMS, JIRA, PLAN, item, preview, run } from './task.fixtures';

const NOW = signal(Date.parse('2026-10-22T12:30:00Z'));
const fakeTime: Partial<TimeService> = {
  now: NOW,
  minute: NOW,
  relative: (t) => (t ? '2 min ago' : ''),
  absolute: (t) => t ?? '',
  iso: (t) => t ?? '',
  clock: (t) => t?.slice(11, 16) ?? '',
  secondsUntil: () => 180,
};

const RETRY_PATCH =
  'diff --git a/src/refunds/retry.ts b/src/refunds/retry.ts\n--- a/src/refunds/retry.ts\n+++ b/src/refunds/retry.ts\n' +
  '@@ -1,2 +1,2 @@\n const limit = 1;\n-retry(once);\n+retry(limit);\n';
const TEST_PATCH =
  'diff --git a/src/refunds/webhook.test.ts b/src/refunds/webhook.test.ts\n--- a/src/refunds/webhook.test.ts\n' +
  '+++ b/src/refunds/webhook.test.ts\n@@ -4 +4 @@\n-a\n+b\n';
const file = (path: string, insertions: number, deletions: number): ChangedFile => ({
  path,
  from: null,
  status: 'modified',
  insertions,
  deletions,
  binary: false,
  protectedPlace: false,
});
const DIFF: RunDiff = {
  runId: 'run_1',
  baseSha: 'abc123',
  headSha: 'def456',
  treeSha: 'fed654',
  files: [file('src/refunds/retry.ts', 12, 2), file('src/refunds/webhook.test.ts', 2, 1)],
  insertions: 14,
  deletions: 3,
  diff: RETRY_PATCH + TEST_PATCH,
  truncated: false,
  masked: 0,
  uncommitted: true,
  commitsAhead: 0,
};
const ONE_FILE: RunDiff = {
  ...DIFF,
  files: [DIFF.files[0]],
  insertions: 12,
  deletions: 2,
  diff: RETRY_PATCH,
};

const waiting = (id: string, text: string): QueuedMessage => ({
  id,
  text,
  attachments: [],
  at: '2026-10-22T12:20:00Z',
});

const HANDED_OFF: HandedOff = {
  run: run({ key: 'ORD-482', branch: 'gaterook/ord-482', state: 'handed-off' }),
  handoff: {
    commitSha: 'c0ffee',
    branch: 'gaterook/ord-482',
    pullRequestUrl: 'https://github.com/acme/orders-service/pull/215',
    compareUrl: null,
    via: 'cli',
    commented: true,
    moved: 'Move to In Review',
    warnings: [],
    at: '2026-10-22T12:31:00Z',
    loggedSeconds: null,
  },
  masked: 0,
};

let api: Record<string, ReturnType<typeof vi.fn>>;
let desktop: Record<string, unknown>;
let handlers: [string, (e: unknown) => void][];

beforeEach(() => {
  handlers = [];
  api = {
    trackers: vi.fn().mockResolvedValue([]),
    connections: vi.fn().mockResolvedValue([JIRA]),
    agents: vi.fn().mockResolvedValue(AGENTS),
    runs: vi.fn().mockResolvedValue([run({ waiting: 'question' })]),
    summary: vi.fn().mockResolvedValue({ attention: 1 }),
    issue: vi.fn().mockResolvedValue(ISSUE),
    runSettings: vi.fn().mockResolvedValue(JIRA_SETTINGS),
    runItems: vi.fn().mockResolvedValue({ runId: 'run_1', items: ITEMS, seq: 9, more: false }),
    runDiff: vi.fn().mockResolvedValue(ONE_FILE),
    runApprovals: vi.fn().mockResolvedValue([]),
    handOffPlan: vi.fn().mockResolvedValue(PLAN),
    handOff: vi.fn().mockResolvedValue(HANDED_OFF),
    accountModels: vi.fn().mockResolvedValue({ models: [], message: null }),
    scopeBranches: vi.fn().mockResolvedValue({ branches: ['main', 'master', 'release'], defaultBranch: 'main' }),
    recommendSkills: vi.fn().mockResolvedValue({ recommended: [] }),
    previewRun: vi.fn().mockResolvedValue(preview({ key: 'ORD-485' })),
    startRun: vi.fn(),
    interruptRun: vi.fn().mockResolvedValue(run()),
    stopRun: vi.fn().mockResolvedValue(run({ state: 'stopped' })),
    resumeRun: vi.fn().mockResolvedValue(run()),
    switchAgent: vi.fn(),
    catchUpRun: vi.fn().mockResolvedValue(undefined),
    discardRun: vi.fn().mockResolvedValue(run({ state: 'discarded' })),
    answer: vi.fn(),
    decide: vi.fn(),
    sendMessage: vi.fn(),
    sendQueuedNow: vi.fn(),
    removeQueued: vi.fn(),
    configureRun: vi.fn(),
  };
  desktop = {
    agentFilesPickerAvailable: false,
    agentFolderPickerAvailable: false,
    listOpenInApps: vi.fn().mockResolvedValue([
      { id: 'cursor', name: 'Cursor' },
      { id: 'terminal', name: 'Terminal' },
    ]),
    openWorktree: vi.fn().mockResolvedValue(undefined),
    openCompareUrl: vi.fn().mockResolvedValue(undefined),
    openTrackerLink: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'tasks/task', component: TaskPage }], withComponentInputBinding()),
      provideKitIcons(),
      { provide: CoreStore, useValue: { address: () => '127.0.0.1:7475' } },
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: desktop },
      { provide: TimeService, useValue: fakeTime },
      {
        provide: EventStream,
        useValue: {
          on: (type: string, fn: (e: unknown) => void) => {
            handlers.push([type, fn]);
            return () => undefined;
          },
        },
      },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function open(url = '/tasks/task?connection=tc_1&key=PAY-311') {
  const harness = await RouterTestingHarness.create();
  // As in the shell: the page scrolls in main.
  const main = document.body.appendChild(document.createElement('main'));
  main.className = 'gw-shell__main';
  main.appendChild(harness.fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r));
      await harness.fixture.whenStable();
    }
  };
  await harness.navigateByUrl(url, TaskPage);
  await settle();
  const el = harness.routeNativeElement as HTMLElement;
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? null;
  const text = (sel: string, within: ParentNode = el) =>
    squash(within.querySelector(sel)?.textContent);
  const button = (label: string, within: ParentNode = el) =>
    Array.from(within.querySelectorAll<HTMLElement>('button, a')).find(
      (b) => squash(b.textContent) === label,
    ) ?? null;
  const click = async (target: Element | null) => {
    (target as HTMLElement).click();
    await settle();
  };
  const kv = (card: string) =>
    Object.fromEntries(
      Array.from(el.querySelectorAll(`[aria-labelledby="${card}"] .gw-kv__row`)).map((r) => [
        squash(r.querySelector('dt')!.textContent),
        squash(r.querySelector('dd')!.textContent),
      ]),
    );
  const steps = () =>
    Array.from(el.querySelectorAll('.gw-stepper__step')).map((s) => [
      s.getAttribute('data-state'),
      squash(s.querySelector('.gw-stepper__description')!.textContent),
    ]);
  const emit = (type: string, e: unknown) =>
    handlers.filter(([t]) => t === type).forEach(([, fn]) => fn(e));
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { harness, el, settle, squash, text, button, click, kv, steps, emit, lastToast };
}

describe('Task: the agent at work', () => {
  it('shows a queued message in the conversation as soon as it is accepted and sends the selected message now', async () => {
    const first = { ...waiting('queued-1', 'Check the logs'), afterSeq: 6, attachments: [{ kind: 'file', name: 'error.log' }] };
    const second = { ...waiting('queued-2', 'Also add a test'), afterSeq: 21, at: '2026-10-22T12:29:00Z' };
    api['runs'].mockResolvedValue([run({ queue: [first] })]);
    const history = [...ITEMS.filter(i => i.kind !== 'question'), item(21, 'text', { text: 'The logs look good.' })];
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: history, seq: 21, more: false });
    api['sendMessage'].mockResolvedValue({ run: run({ queue: [first, second] }), masked: 0, warnings: [], queued: true });
    const { el, text, click, settle, lastToast } = await open();
    const outgoing = () => [...el.querySelectorAll('ol[gwRunTimeline] > .gw-timeline__item--outgoing')];
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = second.text;
    box.dispatchEvent(new Event('input'));
    await settle();
    api['runs'].mockResolvedValue([run({ queue: [first, second] })]);
    await click(el.querySelector('form[gwRunComposer] button[type="submit"]'));

    expect(api['sendMessage']).toHaveBeenCalledWith('run_1', second.text, [], 0);
    expect(box.value).toBe('');
    expect(lastToast()).toBeUndefined();
    expect(text('form[gwRunComposer]')).not.toContain(first.text);
    expect(text('form[gwRunComposer]')).not.toContain(second.text);
    expect(outgoing().map(row => text('gw-chat-markdown', row))).toEqual([first.text, second.text]);
    const messages = [...el.querySelectorAll('ol[gwRunTimeline] gw-chat-markdown')].map(body => body.textContent?.trim());
    expect(messages.slice(-3)).toEqual([first.text, 'The logs look good.', second.text]);
    const row = outgoing()[1];
    expect(text('.gw-tag__label', outgoing()[0])).toBe('error.log');
    const send = row.querySelector('button[aria-label="Send now: Also add a test"]')!;
    expect(row.querySelector('gw-chat-markdown')!.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    api['sendQueuedNow'].mockResolvedValue(run({ queue: [first] }));
    api['runs'].mockResolvedValue([run({ queue: [first] })]);
    api['runItems'].mockResolvedValue({
      runId: 'run_1', items: [{ ...item(25, 'user', { text: second.text }), itemId: second.id }], seq: 25, more: false,
    });
    await click(send);
    expect(api['sendQueuedNow']).toHaveBeenCalledWith('run_1', second.id);
    const delivered = outgoing().filter(message => text('gw-chat-markdown', message) === second.text);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].querySelector('[aria-label^="Send now"]')).toBeNull();
    expect(el.querySelector('ol[gwRunTimeline] [aria-label="Send now: Check the logs"]')).not.toBeNull();
  });

  it('shows one row per message when delivery reaches the transcript before the queue refresh', async () => {
    const first = waiting('queued-1', 'Check again');
    const second = waiting('queued-2', first.text);
    api['runs'].mockResolvedValue([run({ queue: [first, second] })]);
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', items: [ITEMS[0]], seq: 1, more: false });
    const { el, emit, settle, click } = await open();
    const outgoing = () => [...el.querySelectorAll('ol[gwRunTimeline] > .gw-timeline__item--outgoing')];
    expect(outgoing()).toHaveLength(2);
    api['runItems'].mockResolvedValue({
      runId: 'run_1', items: [{ ...item(2, 'user', { text: first.text }), itemId: first.id }], seq: 2, more: false,
    });
    emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq: 2 });
    await settle();
    expect(outgoing()).toHaveLength(2);
    const pending = el.querySelectorAll('ol[gwRunTimeline] [aria-label="Send now: Check again"]');
    expect(pending).toHaveLength(1);
    api['sendQueuedNow'].mockResolvedValue(run({ queue: [] }));
    await click(pending[0]);
    expect(api['sendQueuedNow']).toHaveBeenCalledWith('run_1', second.id);
  });

  it('shows the complete waiting message when opening a run whose list preview was truncated', async () => {
    const message = waiting('queued-1', 'Review this change. '.repeat(110) + 'Start with the tests.');
    const preview = { ...message, text: message.text.slice(0, 2000), truncated: true, sending: true };
    api['runs'].mockResolvedValue([run({ queue: [preview] })]);
    api['run'] = vi.fn().mockResolvedValue(run({ queue: [message] }));
    const { el, text, click } = await open();
    expect(api['run']).toHaveBeenCalledWith('run_1');
    const row = el.querySelector('ol[gwRunTimeline] > .gw-timeline__item--outgoing')!;
    expect(text('gw-chat-markdown', row)).toBe(message.text);
    expect(row.textContent).toContain('Sending…');
    for (const button of row.querySelectorAll('button')) {
      expect(button.getAttribute('aria-disabled')).toBe('true');
      await click(button);
    }
    expect(api['sendQueuedNow']).not.toHaveBeenCalled();
    expect(api['removeQueued']).not.toHaveBeenCalled();
  });

  it('can remove individual waiting messages while the agent starts and keeps the message if removal fails', async () => {
    const first = waiting('queued-1', 'Check the logs');
    const second = waiting('queued-2', 'And the README');
    api['runs'].mockResolvedValue([run({ state: 'starting', queue: [first, second] })]);
    api['removeQueued'].mockResolvedValueOnce(run({ state: 'starting', queue: [second] }));
    const { el, text, click, lastToast } = await open();
    const timeline = el.querySelector('ol[gwRunTimeline]')!;
    const now = timeline.querySelector('[aria-label="Send now: Check the logs"]')!;
    expect(now.getAttribute('aria-disabled')).toBe('true');
    expect(text(`#${now.getAttribute('aria-describedby')}`)).toContain('starting');
    await click(now);
    expect(api['sendQueuedNow']).not.toHaveBeenCalled();

    api['runs'].mockResolvedValue([run({ state: 'starting', queue: [second] })]);
    await click(timeline.querySelector('[aria-label="Remove the waiting message: Check the logs"]'));
    expect(api['removeQueued']).toHaveBeenCalledWith('run_1', first.id);
    expect(timeline.textContent).not.toContain(first.text);
    api['removeQueued'].mockRejectedValueOnce(
      new ApiError('server', 503, { title: 'The core is unavailable', detail: 'Try again.' }),
    );
    await click(timeline.querySelector('[aria-label="Remove the waiting message: And the README"]'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'The core is unavailable' });
    expect(timeline.textContent).toContain(second.text);
  });

  it('keeps a waiting message visible and actionable in the review conversation', async () => {
    const message = waiting('queued-1', 'Also add a test');
    api['runs'].mockResolvedValue([run({ state: 'idle', queue: [message] })]);
    api['sendQueuedNow'].mockResolvedValue(run({ queue: [], version: 4 }));
    const { el, click } = await open();
    expect(el.querySelector('#tk-review')).not.toBeNull();
    const send = el.querySelector('ol[gwRunTimeline] [aria-label="Send now: Also add a test"]')!;
    expect(send.closest('[hidden]')).toBeNull();
    await click(send);
    expect(api['sendQueuedNow']).toHaveBeenCalledWith('run_1', message.id);
  });

  it('shows a reported usage limit during an active turn without stopping or switching automatically', async () => {
    api['runs'].mockResolvedValue([run()]);
    api['runItems'].mockResolvedValue({ items: [item(1, 'usage', { limitReached: true, limitScope: 'turn' })], seq: 1, more: false });
    const { text, button } = await open();
    expect(text('#tk-usage-limit .gw-alert__title')).toContain('token limit for this turn');
    expect(text('#tk-usage-limit .gw-alert__body')).toContain('Interrupt the active turn');
    expect(button('Switch agent')!.getAttribute('aria-disabled')).toBe('true');
    expect(api['switchAgent']).not.toHaveBeenCalled();
    expect(api['interruptRun']).not.toHaveBeenCalled();
    expect(api['stopRun']).not.toHaveBeenCalled();
  });

  it('shows a question that waits: the stepper, the plan, the run and the answer box', async () => {
    const { el, text, button, click, kv, steps } = await open();
    expect(text('.gw-breadcrumb')).toBe('Tasks PAY-311');
    expect(text('.gw-page-header__title')).toBe('Retry failed refund webhooks');
    expect(text('.gw-page-header__meta')).toBe(
      'PAY-311 In Progress Medium priority Payments · Bug Open in Jira (opens in your browser)',
    );
    expect(el.querySelector('.gw-page-header__meta .gw-badge')!.className).toContain(
      'gw-badge--info',
    );
    expect(steps()).toEqual([
      ['complete', 'Worktree from main at 12:05'],
      ['current', 'Claude Code waits for your answer'],
      ['upcoming', 'You check the changes'],
      ['upcoming', 'Pull request and Jira'],
    ]);
    expect(text('#tk-plan-n')).toBe('2 of 4 steps done');
    expect(text('[aria-labelledby="tk-plan-t"] [aria-current="step"]')).toBe(
      'Choose the retry limit, waiting for your answer',
    );
    expect(text('[aria-labelledby="tk-changes-t"] .gw-card__description')).toBe(
      'In the worktree, not committed: 1 file, +12 −2',
    );
    const changed = el.querySelector('[aria-label="Changed files"] li')!;
    expect(changed.textContent).toBe('refunds/retry.ts +12 −2');
    expect(changed.getAttribute('title')).toBe('src/refunds/retry.ts');
    expect(kv('tk-run-t')).toEqual({
      Agent: 'CC Claude Code',
      Account: 'Personal · alex.morgan@mail.example',
      'Follow it': 'Here in GateRook',
      Worktree: '~/code/payments-api/.worktrees/pay-311',
      Branch: 'gaterook/pay-311 from main',
      Started: '2 min ago',
      Model: 'opus',
      Mode: 'Edit in its worktree. The agent can also post ticket comments.',
      Endpoints: 'default',
    });
    expect(kv('tk-tracker-t')).toEqual({
      Status: 'In Progress',
      'On start': 'Moves the ticket to In Progress',
      'On hand off': 'What you check in Hand off',
    });
    // Only what a start does: the ticket system isn't asked for its statuses.
    expect(api['runSettings']).toHaveBeenCalledWith('tc_1', false);
    expect(api['runItems']).toHaveBeenCalledWith('run_1', 0);
    expect(api['handOffPlan']).not.toHaveBeenCalled();

    // The page scrolls whole; the answer box is the detail column's last child, sticky.
    const composer = el.querySelector<HTMLFormElement>(
      '.gw-split--sticky > .gw-split__detail > form.gw-composer',
    )!;
    expect(composer.parentElement).toBe(el.querySelector('.gw-split')?.firstElementChild);
    expect(composer.parentElement?.nextElementSibling?.getAttribute('aria-label')).toBe('Ticket and run details');
    expect(composer.classList).toContain('gw-composer--sticky');
    expect(composer.getAttribute('aria-label')).toBe('Answer Claude Code');

    const interrupt = button('Interrupt')!;
    expect(interrupt.getAttribute('aria-disabled')).toBe('true');
    expect(text(`#${interrupt.getAttribute('aria-describedby')}`)).toBe(
      'Nothing to interrupt: the agent is waiting for you.',
    );
    await click(interrupt);
    expect(api['interruptRun']).not.toHaveBeenCalled();

    await click(el.querySelector('.gw-page-header__meta a'));
    expect(desktop['openTrackerLink']).toHaveBeenCalledWith(
      'tc_1',
      'https://acme.atlassian.net/browse/PAY-311',
    );
  });

  it('says a start leaves the status as it is when the connection names no move', async () => {
    api['runSettings'].mockResolvedValue({ ...JIRA_SETTINGS, startStatus: null });
    const { kv } = await open();
    expect(kv('tk-tracker-t')['On start']).toBe('Leaves the status as it is');
  });

  it('names no start move on GitHub, whose issues have no status to move', async () => {
    api['runs'].mockResolvedValue([run({ trackerKind: 'github' })]);
    api['runSettings'].mockResolvedValue(GITHUB_SETTINGS);
    const { kv } = await open();
    expect(kv('tk-tracker-t')).not.toHaveProperty('On start');
  });

  it('shows the Plan card from the start, while the agent makes its plan before changing files', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter((i) => i.kind !== 'plan'), seq: 9, more: false });
    api['runs'].mockResolvedValue([run({ state: 'working', waiting: null })]);
    const { el, text } = await open();
    expect(text('#tk-plan-t')).toBe('Plan');
    expect(text('#tk-plan-n')).toBe(
      'Claude Code is making a plan. Its steps show here and are marked as it works through them.',
    );
    expect(el.querySelector('[aria-labelledby="tk-plan-t"] [role="progressbar"]')).toBeNull();
    expect(el.querySelector('#tk-plan-n .gw-spinner')).not.toBeNull();
  });

  it('says so on a run that ended without a plan', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter((i) => i.kind !== 'plan'), seq: 9, more: false });
    api['runs'].mockResolvedValue([run({ state: 'stopped', endedAt: '2026-10-22T12:20:00Z' })]);
    const { el, text } = await open();
    expect(text('#tk-plan-n')).toBe('Claude Code didn’t report a plan.');
    expect(el.querySelector('#tk-plan-n .gw-spinner')).toBeNull();
  });

  it('reads only the items after the last one when the run changes; the conversation opens on the messages and says what the agent does now', async () => {
    const { el, emit, settle, squash, click } = await open();
    const titles = () =>
      Array.from(
        el.querySelectorAll('ol[gwRunTimeline] > li > .gw-timeline__content > .gw-timeline__title'),
      ).map((t) => squash(t.textContent));
    expect(el.querySelector<HTMLInputElement>('input[name="tk-show"][value="messages"]')!.checked).toBe(true);
    // The question waits for the person: nothing says that the agent works.
    expect(titles()).toEqual(['You started the run', 'Claude Code', 'Claude Code asks you']);
    api['runItems'].mockResolvedValueOnce({
      runId: 'run_1',
      items: [
        {
          ...ITEMS[6],
          seq: 10,
          payload: { ...ITEMS[6].payload, state: 'answered', answer: '3 times' },
        },
      ],
      seq: 10,
      more: false,
    });
    // The person answered: the run no longer waits.
    api['runs'].mockResolvedValue([run()]);
    await TestBed.inject(DevelopmentStore).refreshRuns();
    emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq: 10 });
    emit('development.run', { runId: 'run_9', state: 'working', waiting: null, seq: 3 });
    await settle();
    expect(api['runItems']).toHaveBeenLastCalledWith('run_1', 9);
    expect(api['runItems']).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual([
      'You started the run',
      'Claude Code',
      'Claude Code asked you',
      'Claude Code is working',
    ]);
    expect(squash(el.querySelector('#tk-working .gw-timeline__meta')!.textContent)).toBe('Ran npm test -- refunds');
    expect(el.querySelector('#tk-working .gw-spinner')).not.toBeNull();

    await click(el.querySelector('input[name="tk-show"][value="all"]'));
    expect(titles()).toEqual([
      'You started the run',
      'Read 2 files, changed a file and ran a command',
      'Claude Code',
      'Claude Code asked you',
      'Claude Code is working',
    ]);
  });

  it('says the agent works only while its turn goes on and it waits for nobody', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter((i) => i.kind !== 'question'), seq: 9, more: false });
    const { el, settle } = await open();
    const store = TestBed.inject(DevelopmentStore);
    const shows = async (r: Run) => {
      api['runs'].mockResolvedValue([r]);
      await store.refreshRuns();
      await settle();
      return el.querySelector('#tk-working .gw-timeline__title')?.textContent?.trim() ?? null;
    };
    expect(await shows(run({ waiting: null }))).toBe('Claude Code is working');
    for (const waits of [run({ waiting: 'permission' }), run({ waiting: null, approvals: 1 }), run({ state: 'idle', waiting: null })]) {
      expect(await shows(waits)).toBeNull();
    }
    expect(await shows(run({ state: 'starting', waiting: null }))).toBe('Claude Code is starting');
  });

  it('opens a working run at its newest entry and follows it, unless you scrolled up to read', async () => {
    api['runs'].mockResolvedValue([run()]);
    api['answer'].mockResolvedValue(run());
    const firstItems = { runId: 'run_1', items: ITEMS, seq: 9, more: false };
    let finishFirstRead!: (page: typeof firstItems) => void;
    api['runItems'].mockReturnValueOnce(new Promise((resolve) => (finishFirstRead = resolve)));
    const { el, emit, settle } = await open();
    // The page scrolls inside the shell's main; the conversation's column ends `below` its edge.
    const main = el.closest('main')!;
    let below = 300;
    main.getBoundingClientRect = () => ({ bottom: 600 }) as DOMRect;
    el.querySelector<HTMLElement>('.gw-split__detail')!.getBoundingClientRect = () =>
      ({ bottom: 600 + below }) as DOMRect;
    let seq = 9;
    const arrives = async () => {
      seq++;
      api['runItems'].mockResolvedValueOnce({ runId: 'run_1', items: [item(seq, 'text', { text: 'More.' })], seq, more: false });
      emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq });
      await settle();
    };

    // By default: the first entries take the page to the conversation's end.
    finishFirstRead(firstItems);
    await settle();
    expect(main.scrollTop).toBe(300);
    // Near the end the page follows; a person who scrolled up to read stays there.
    below = 40;
    await arrives();
    expect(main.scrollTop).toBe(340);
    below = 500;
    await arrives();
    expect(main.scrollTop).toBe(340);
    // Their own answer shows at the end again.
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = '5 times';
    box.dispatchEvent(new Event('input'));
    await settle();
    box.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_7', '5 times');
    expect(main.scrollTop).toBe(840);
  });

  it('reads the conversation of a run opened while it still read another one’s', async () => {
    api['runs'].mockResolvedValue([
      run({ waiting: 'question' }),
      run({ id: 'run_2', key: 'PAY-312' }),
    ]);
    let first!: (page: unknown) => void;
    api['runItems'].mockImplementation((id: string) =>
      id === 'run_1'
        ? new Promise((r) => (first = r))
        : Promise.resolve({ runId: id, items: ITEMS, seq: 9, more: false }),
    );
    const { harness, settle } = await open();
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-312', TaskPage);
    await settle();
    first({ runId: 'run_1', items: ITEMS, seq: 9, more: false });
    await settle();
    expect(api['runItems']).toHaveBeenLastCalledWith('run_2', 0);
  });

  it('leaves the conversation of a running agent to it, also when the window gets focus', async () => {
    const { settle } = await open();
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['catchUpRun']).not.toHaveBeenCalled();
  });

  it('interrupts a working agent, and stops it after a confirmation', async () => {
    api['runs'].mockResolvedValue([run()]);
    const { el, button, click, lastToast } = await open();
    await click(button('Interrupt'));
    expect(api['interruptRun']).toHaveBeenCalledWith('run_1');

    await click(button('Stop run'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-stop')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('#tk-stop-t')!.textContent).toBe('Stop this run?');
    expect(dialog.querySelector('#tk-stop-d')!.textContent).toBe(
      'The agent stops now. Its worktree, changes and conversation stay on this computer, and the ticket stays In Progress in Jira.',
    );
    expect(document.activeElement?.textContent).toBe('Cancel');
    await click(button('Stop run', dialog));
    expect(api['stopRun']).toHaveBeenCalledWith('run_1');
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({ title: 'Run stopped' });
  });

  it('opens the worktree in the default app or another, straight from the click, and shows main’s refusal as it comes', async () => {
    api['runs'].mockResolvedValue([run()]);
    const { el, button, click, lastToast } = await open();
    await click(button('Open in Cursor'));
    expect(desktop['openWorktree']).toHaveBeenCalledWith('run_1', 'cursor');
    expect(lastToast()).toMatchObject({
      title: 'Opening Cursor',
      body: "Cursor opens the worktree of this run. Edits you make there are part of the run's changes.",
    });
    (desktop['openWorktree'] as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('GateRook opens apps only for the window you are using.'),
    );
    await click(el.querySelector('[aria-label="Open the worktree in another app"]'));
    await click(button('Terminal', el.querySelector('#tk-open-menu')!));
    expect(desktop['openWorktree']).toHaveBeenLastCalledWith('run_1', 'terminal');
    expect(lastToast()).toMatchObject({
      tone: 'danger',
      title: 'The worktree didn’t open',
      body: 'GateRook opens apps only for the window you are using.',
    });
  });

  it('takes the keyboard to the request that waits from #tk-waiting', async () => {
    const request: RunItem = item(8, 'permission', {
      kind: 'execute',
      state: 'waiting',
      command: 'curl https://billing.acme.example/health',
      options: [{ id: 'allow_once', label: 'Allow once', kind: 'allow_once' }],
    });
    api['runs'].mockResolvedValue([run({ key: 'SUP-1182', waiting: 'permission' })]);
    api['runItems'].mockResolvedValue({
      runId: 'run_1',
      items: [...ITEMS.slice(0, 6), request],
      seq: 9,
      more: false,
    });
    const { steps } = await open('/tasks/task?connection=tc_1&key=SUP-1182#tk-waiting');
    expect(steps()[1]).toEqual(['current', 'Claude Code waits for your approval']);
    expect(document.activeElement?.id).toBe('tk-waiting');
  });
});

describe('Task: scrolling', () => {
  /** Says that what a ResizeObserver of the page watches changed size. */
  let resize: (target: Element) => void;
  beforeEach(() => {
    const observed = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly changed: ResizeObserverCallback) {}
        observe(target: Element) {
          observed.set(target, () => this.changed([], this as unknown as ResizeObserver));
        }
        unobserve() {}
        disconnect() {}
      },
    );
    resize = (target) => observed.get(target)!();
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Main's layout, which jsdom doesn't have: 800px of window over `content.height`. Returns a scroll by the person. */
  function layout(main: HTMLElement, content: { height: number }) {
    let top = 0;
    Object.defineProperties(main, {
      clientHeight: { configurable: true, get: () => 800 },
      scrollHeight: { configurable: true, get: () => content.height },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (y: number) => (top = Math.max(0, Math.min(y, content.height - 800))),
      },
    });
    return (y: number) => {
      main.scrollTop = y;
      main.dispatchEvent(new Event('scroll'));
    };
  }

  it('moves the header and the stepper away while the page scrolls down and back as soon as it scrolls up', async () => {
    const { el, settle } = await open();
    const head = el.querySelector<HTMLElement>(':scope > .gw-page__head')!;
    expect(head.firstElementChild?.classList).toContain('gw-page-header');
    expect(head.lastElementChild?.classList).toContain('gw-stepper');
    const scroll = layout(el.closest('main')!, { height: 3000 });
    Object.defineProperty(head, 'offsetHeight', { configurable: true, get: () => 200 });
    resize(head);
    await settle();
    // The sticky sidebar stays under them while they show.
    expect(el.style.getPropertyValue('--gw-page-head-size')).toBe('200px');

    const away = async (y: number) => {
      scroll(y);
      await settle();
      return head.hasAttribute('data-away');
    };
    expect(await away(150)).toBe(false); // they haven't scrolled by yet
    expect(await away(600)).toBe(true);
    expect(await away(598)).toBe(true); // 2px is no direction
    expect(await away(500)).toBe(false);
    expect(await away(900)).toBe(true);
    expect(await away(0)).toBe(false);
  });
});

describe('Task: calls that wait in Approvals', () => {
  it('shows them at the end of the conversation, and reads them again when one is decided', async () => {
    api['runs'].mockResolvedValue([run({ key: 'SUP-1182', approvals: 1 })]);
    api['runItems'].mockResolvedValue({
      runId: 'run_1',
      items: ITEMS.slice(0, 6),
      seq: 9,
      more: false,
    });
    api['runApprovals'].mockResolvedValue([
      {
        id: 'ap_1',
        tool: 'sql_execute',
        endpoint: 'default',
        env: 'dev',
        connection: 'orders-db',
        summary: 'UPDATE orders SET state = 1',
        createdAt: '2026-10-22T12:28:00Z',
        expiresAt: '2026-10-22T12:33:00Z',
      },
    ]);
    const { el, steps, emit, settle, text } = await open(
      '/tasks/task?connection=tc_1&key=SUP-1182#tk-waiting',
    );
    expect(api['runApprovals']).toHaveBeenCalledWith('run_1');
    expect(steps()[1]).toEqual(['current', 'Claude Code waits for your approval']);
    expect(text('[aria-labelledby="tk-plan-t"] [aria-current="step"]')).toBe(
      'Choose the retry limit, waiting for your approval',
    );
    const interrupt = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Interrupt',
    )!;
    expect(interrupt.getAttribute('aria-disabled')).toBe('true');
    expect(text(`#${interrupt.getAttribute('aria-describedby')}`)).toBe(
      'Nothing to interrupt: the agent is waiting for you.',
    );
    expect(document.activeElement?.id).toBe('tk-waiting');
    expect(text('#tk-waiting .gw-timeline__title')).toBe('Waiting for your approval');
    const list = el.querySelector(
      '#tk-waiting [aria-label="Requests of this run in Approvals, 1"]',
    )!;
    expect(list.querySelector('a')!.getAttribute('href')).toBe('/approvals/ap_1');

    api['runApprovals'].mockResolvedValue([]);
    emit('approval.resolved', { id: 'ap_1', status: 'approved', via: 'ui' });
    await settle();
    expect(el.querySelector('#tk-waiting')).toBeNull();
  });
});

describe('Task: review and hand-off', () => {
  const idle = (more: Partial<Run> = {}) =>
    run({
      key: 'ORD-482',
      branch: 'gaterook/ord-482',
      state: 'idle',
      updatedAt: '2026-10-22T12:23:00Z',
      ...more,
    });
  const finished = [
    ...ITEMS.slice(0, 6),
    item(7, 'text', { text: 'Retries now back off 3 times.\n\nTests pass.' }),
  ];

  beforeEach(() => {
    api['runs'].mockResolvedValue([idle()]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: finished, seq: 9, more: false });
    api['runDiff'].mockResolvedValue(DIFF);
  });

  it('marks a file in a protected place in the list and in its diff', async () => {
    api['runDiff'].mockResolvedValue({
      ...DIFF,
      files: [DIFF.files[0], { ...DIFF.files[1], protectedPlace: true }],
    });
    const { el, text, button, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(text('[aria-label="Other changed files"] li')).toBe(
      'Protected src/refunds/webhook.test.ts +2 −1 · Show diff of webhook.test.ts',
    );
    expect(text('#tk-review-diff .gw-diff__header')).toBe('src/refunds/retry.ts +12 −2');
    await click(button('Show diff of webhook.test.ts'));
    expect(text('#tk-review-diff .gw-diff__header')).toBe(
      'src/refunds/webhook.test.ts Protected +2 −1',
    );
    expect(el.querySelector('#tk-review-diff .gw-diff__body')!.getAttribute('aria-label')).toBe(
      'Changes to webhook.test.ts, protected',
    );
  });

  it('shows what to check: the summary, the checks and the changes, then Hand off', async () => {
    const { el, text, button, click, steps } = await open(
      '/tasks/task?connection=tc_1&key=ORD-482#tk-review',
    );
    expect(steps().slice(1, 3)).toEqual([
      ['complete', 'Finished at 12:23 after 18 min'],
      ['current', 'Your turn: 2 files changed'],
    ]);
    expect(document.activeElement?.id).toBe('tk-review-t');
    expect(text('#tk-review .gw-card__description')).toBe(
      'Claude Code finished at 12:23. Check what it changed before anything leaves this computer.',
    );
    expect(text('#tk-review blockquote')).toBe('Retries now back off 3 times. Tests pass.');
    expect(text('[aria-labelledby="tk-review-checks-t"] li')).toBe(
      'npm test -- refunds passed · 12:10',
    );
    expect(text('#tk-review-diff-t')).toBe('Changes · 2 files, +14 −3');
    expect(text('#tk-review-diff .gw-diff__filename')).toBe('src/refunds/retry.ts');
    await click(button('Show diff of webhook.test.ts'));
    expect(text('#tk-review-diff .gw-diff__filename')).toBe('src/refunds/webhook.test.ts');

    expect(el.querySelector('form[gwRunHandOff]')).not.toBeNull();
    expect(api['handOffPlan']).toHaveBeenCalledWith('run_1');
    // On review the message box doesn't stick, so it never covers Hand off.
    const composer = el.querySelector('form.gw-composer')!;
    expect(composer.classList).not.toContain('gw-composer--sticky');
    expect(composer.getAttribute('aria-label')).toBe('Ask Claude Code for changes');
    await click(button('Ask for changes'));
    expect(document.activeElement?.id).toBe('tk-reply-text');

    // The conversation is folded away.
    expect(el.querySelector<HTMLElement>('#tk-log')!.hidden).toBe(true);
    expect(text('[aria-labelledby="tk-chat-t"] .gw-card__description')).toBe(
      '7 entries from 12:05 to 12:23',
    );

    await click(button('Hand off ORD-482'));
    expect(api['handOff']).toHaveBeenCalledWith(
      'run_1',
      expect.objectContaining({ headSha: 'def456' }),
    );
    expect(api['runs']).toHaveBeenCalledTimes(2);
  });

  it('opens the worktree with the agent’s changes in the default app', async () => {
    const { button, click, lastToast } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(button('Interrupt')).toBeNull();
    await click(button('Open in Cursor'));
    expect(lastToast()).toMatchObject({
      body: "Cursor opens the worktree of ORD-482 with Claude Code's changes.",
    });
  });

  it('discards the run after a danger confirmation that names what goes', async () => {
    const { el, button, click, text, lastToast } = await open(
      '/tasks/task?connection=tc_1&key=ORD-482',
    );
    await click(button('Discard run'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-discard')!;
    expect(dialog.open).toBe(true);
    expect(text('#tk-discard-t', dialog)).toBe('Discard the run on ORD-482?');
    expect(text('#tk-discard-d', dialog)).toBe(
      "Deletes the worktree ~/code/payments-api/.worktrees/pay-311 and the branch gaterook/ord-482 with its 2 changed files. This can't be undone.",
    );
    expect(text('.gw-dialog__body', dialog)).toBe(
      'Nothing was pushed. ORD-482 stays In Progress in Jira, and the calls of the run stay in Activity.',
    );
    await click(button('Discard run on ORD-482', dialog));
    expect(api['discardRun']).toHaveBeenCalledWith('run_1', 'gaterook/ord-482');
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({ title: 'Run on ORD-482 discarded' });
  });

  it('says when the hand-off can’t be prepared, and tries again', async () => {
    api['handOffPlan'].mockRejectedValueOnce(
      new ApiError('server', 500, {
        title: 'The hand-off can’t be prepared',
        detail: 'git didn’t answer.',
      }),
    );
    const { el, button, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('form[gwRunHandOff]')).toBeNull();
    await click(button('Try again'));
    expect(el.querySelector('form[gwRunHandOff]')).not.toBeNull();
  });
});

describe('Task: a run that ended', () => {
  it('offers to switch after a reported limit and keeps the original conversation attributed to its author', async () => {
    const source = run({ state: 'failed' });
    const limited = [...ITEMS.slice(0, 6), item(8, 'usage', { limitReached: true, limitScope: 'account' })];
    api['runs'].mockResolvedValue([source]);
    api['runItems'].mockResolvedValue({ items: limited, seq: 8, more: false });
    api['agents'].mockResolvedValue(AGENTS.map(a => a.id === 'codex'
      ? { ...a, accounts: a.accounts.map(acc => ({ ...acc, signIn: 'signedIn' })) } : a));
    const { el, click, button, text, settle, steps } = await open();
    expect(text('#tk-usage-limit .gw-alert__title')).toBe('Claude Code reached its account usage limit');
    await click(button('Choose another agent'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    const choose = dialog.querySelector('select')!;
    expect([...choose.options].map(o => o.value)).toEqual(['', 'ac_cc_1', 'ac_cx_1']);
    expect(button('Switch agent', dialog)!.getAttribute('aria-disabled')).toBe('true');
    await click(button('Cancel', dialog));
    expect(api['switchAgent']).not.toHaveBeenCalled();
    await click(button('Switch agent'));
    const select = dialog.querySelector('select')!;
    select.value = 'ac_cx_1';
    select.dispatchEvent(new Event('change'));
    await settle();
    const target = run({ state: 'idle', agent: 'codex', accountId: 'ac_cx_1', version: 4, agentGeneration: 1 });
    api['switchAgent'].mockImplementation(async () => {
      api['runs'].mockResolvedValue([target]);
      api['runItems'].mockResolvedValue({ seq: 9, more: false, items: [item(9, 'agent-switch', {
        fromAgent: source.agent, fromAccountId: source.accountId, agent: target.agent, accountId: target.accountId,
      })] });
      return target;
    });
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).toHaveBeenCalledExactlyOnceWith(source, 'codex', 'ac_cx_1');
    expect(dialog.open).toBe(false);
    expect(el.querySelector('#tk-usage-limit')).toBeNull();
    expect(el.querySelector('form[aria-label="Message Codex"]')).not.toBeNull();
    expect(steps()[1]).toEqual(['current', 'Codex is ready for your message']);
    expect(text('.gw-timeline__meta')).toContain('Claude Code · Personal');
    const titles = [...el.querySelectorAll('.gw-timeline__title')].map(t => t.textContent?.trim());
    expect(titles).toContain('Claude Code');
    expect(titles).toContain('You switched to Codex · Work.');
  });

  it('refuses a stale choice and exposes sign-in requirements in the account picker', async () => {
    api['runs'].mockResolvedValue([run({ state: 'stopped' })]);
    const { el, click, button, settle } = await open();
    await click(button('Switch agent'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    const choose = dialog.querySelector('select')!;
    expect(choose.querySelector<HTMLOptionElement>('[value="ac_cx_1"]')!.disabled).toBe(true);
    choose.value = 'ac_cc_1';
    choose.dispatchEvent(new Event('change'));
    await settle();
    api['runs'].mockResolvedValue([run({ state: 'stopped', version: 4, mode: 'bypass' })]);
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(button('Switch agent', dialog)!.getAttribute('aria-disabled')).toBe('true');
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).not.toHaveBeenCalled();
  });
  it('a stopped run continues, and keeps its conversation', async () => {
    api['runs'].mockResolvedValue([run({ state: 'stopped', endedAt: '2026-10-22T12:20:00Z' })]);
    const { el, text, button, click, kv, lastToast } = await open();
    expect(text('[role="status"].gw-alert .gw-alert__title')).toBe('You stopped the run');
    expect(kv('tk-run-t')['Ran']).toBe('12:05 to 12:20, 15 min');
    expect(el.querySelector('ol.gw-timeline')).not.toBeNull();
    expect(el.querySelector('form.gw-composer')).toBeNull();
    await click(button('Continue run'));
    expect(api['resumeRun']).toHaveBeenCalledWith('run_1');
    expect(lastToast()).toMatchObject({
      title: 'Run continued',
      body: 'Claude Code picks up the same conversation.',
    });
  });

  it('reads what another app said in a stopped run’s conversation when it opens and when the window gets focus', async () => {
    api['runs'].mockResolvedValue([run({ state: 'stopped', endedAt: '2026-10-22T12:20:00Z' })]);
    const { settle } = await open();
    expect(api['catchUpRun']).toHaveBeenCalledTimes(1);
    expect(api['catchUpRun']).toHaveBeenCalledWith('run_1');

    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['catchUpRun']).toHaveBeenCalledTimes(2);
  });

  it('a failed run says why, and can be continued or discarded', async () => {
    api['runs'].mockResolvedValue([run({ state: 'failed', error: 'The agent could not start.' })]);
    const { text, steps, button } = await open();
    expect(text('.gw-alert--danger')).toBe('The run failed The agent could not start.');
    expect(steps()[1]).toEqual(['error', 'Failed at 12:27']);
    expect(button('Continue run')).not.toBeNull();
    expect(button('Discard run')).not.toBeNull();
  });

  it('a handed-off run says what was done, and can be continued or discarded', async () => {
    api['runs'].mockResolvedValue([
      run({
        state: 'handed-off',
        endedAt: '2026-10-22T12:31:00Z',
        prUrl: null,
        handoff: {
          ...HANDED_OFF.handoff,
          branch: 'gaterook/pay-311',
          pullRequestUrl: null,
          compareUrl: 'https://github.com/acme/payments-api/compare/main...gaterook/pay-311',
          via: 'page',
        },
      }),
    ]);
    const { el, text, button, click, steps } = await open();
    expect(text('[role="status"].gw-alert')).toBe(
      'Handed off Pushed gaterook/pay-311 and commented on PAY-311. Open the compare page',
    );
    expect(steps().slice(1)).toEqual([
      ['complete', 'Claude Code finished'],
      ['complete', 'You checked the changes'],
      ['complete', 'Handed off at 12:31'],
    ]);
    await click(button('Open the compare page'));
    expect(desktop['openCompareUrl']).toHaveBeenCalledWith('run_1');
    expect(button('Continue run')).not.toBeNull();

    await click(button('Discard run'));
    expect(text('#tk-discard .gw-dialog__body')).toBe(
      'gaterook/pay-311 stays on origin. The calls of the run stay in Activity.',
    );
    expect(el.querySelector('#tk-discard')).not.toBeNull();
  });

  it('a run changed outside GateRook offers nothing to do', async () => {
    api['runs'].mockResolvedValue([run({ state: 'changed' })]);
    const { el, text } = await open();
    expect(text('.gw-alert--danger')).toBe(
      "Changed outside GateRook This run was changed outside GateRook, so GateRook doesn't act on it. Its worktree stays where it is.",
    );
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
    expect(el.querySelector('ol.gw-timeline')).toBeNull();
  });
});

describe('Task: not started', () => {
  beforeEach(() => api['runs'].mockResolvedValue([]));

  it('reviews the start with the project’s defaults, and shows the ticket as its ticket system has it', async () => {
    api['issue'].mockResolvedValue({
      ...ISSUE,
      key: 'ORD-485',
      description: 'Stock stays reserved.\n\n<script>x</script>',
    });
    const { el, text, steps } = await open('/tasks/task?connection=tc_1&key=ORD-485');
    expect(api['previewRun']).toHaveBeenCalledWith('tc_1', 'ORD-485', undefined, undefined, undefined, undefined);
    expect(el.querySelector('.gw-stepper')!.getAttribute('aria-label')).toBe('Task, not started');
    expect(steps()[0]).toEqual(['current', 'Choose the agent and what it gets']);
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    expect(text('#tk-issue-t')).toBe('From Jira');
    expect(
      Array.from(el.querySelectorAll('[aria-labelledby="tk-issue-desc-t"] p')).map(
        (p) => p.textContent,
      ),
    ).toEqual(['Stock stays reserved.', '<script>x</script>']);
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
  });

  it('reads the ticket again once the run started, so the status the start moved it to shows without a reload', async () => {
    api['previewRun'].mockResolvedValue(preview({ startStatus: 'In Progress' }));
    api['issue'].mockResolvedValueOnce({ ...ISSUE, status: 'To Do', statusCategory: 'new' });
    api['startRun'].mockImplementation(async () => {
      api['runs'].mockResolvedValue([run()]);
      return { run: run(), masked: 0, warnings: [] };
    });
    const { text, kv, click, button } = await open();
    expect(text('.gw-page-header__meta .gw-badge')).toBe('To Do');
    await click(button('Start agent'));
    expect(api['issue']).toHaveBeenCalledTimes(2);
    expect(text('.gw-page-header__meta .gw-badge')).toBe('In Progress');
    expect(kv('tk-tracker-t')).toEqual({
      Status: 'In Progress',
      'On start': 'Moves the ticket to In Progress',
      'On hand off': 'What you check in Hand off',
    });
  });

  it('previews two of three folders, retains the edited branch and retries the same selection', async () => {
    api['startRun'].mockResolvedValue({ run: run(), masked: 0, warnings: [] });
    const apiFolder = preview().folders[0];
    const web = { id: 'pf_web', folder: '/code/web', folderDisplay: '/code/web', baseBranch: 'master' };
    const docs = { id: 'pf_docs', folder: '/code/docs', folderDisplay: '/code/docs', baseBranch: 'release' };
    const folders = [apiFolder, web, docs];
    const selected = [apiFolder.id, docs.id];
    api['previewRun']
      .mockResolvedValueOnce(preview({ folders, folderId: null, folderIds: folders.map(f => f.id) }))
      .mockRejectedValueOnce(new Error('Folder unavailable.'))
      .mockResolvedValueOnce(preview({ folders, folderId: null, folderIds: selected, previewId: 'pv_subset', branch: 'gaterook/new' }));
    const { el, click, button, settle } = await open();
    const boxes = [...el.querySelectorAll<HTMLInputElement>('input[name="tk-folders"]')];
    expect(boxes.map(b => b.checked)).toEqual([true, true, true]);
    expect(el.querySelector('select#tk-folder')).toBeNull();
    expect(boxes.map(b => b.labels?.[0].textContent?.trim())).toEqual(folders.map(f => f.folderDisplay));
    const branch = el.querySelector<HTMLInputElement>('#tk-branch')!;
    branch.value = 'feature/payment-retries';
    branch.dispatchEvent(new Event('input'));
    await click(boxes[1]);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', selected, undefined);
    el.querySelector('form#tk-start')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(api['startRun']).not.toHaveBeenCalled();
    await click(button('Try again'));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', selected, undefined);
    expect(boxes.map(b => b.checked)).toEqual([true, false, true]);
    expect(branch.value).toBe('feature/payment-retries');
    await click(button('Start agent'));
    expect(api['startRun']).toHaveBeenCalledWith(expect.objectContaining({ previewId: 'pv_subset', branch: branch.value }));
  });

  it('keeps the last preview from starting with an empty selection and lets the user reselect a folder', async () => {
    const folder = preview().folders[0];
    const { el, click } = await open();
    const box = el.querySelector<HTMLInputElement>('input[name="tk-folders"]')!;
    const start = el.querySelector('button[type="submit"]')!;
    await click(box);
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector('#tk-folder-hint')?.textContent).toContain('Select at least one folder');
    expect(api['previewRun']).toHaveBeenCalledTimes(1);
    el.querySelector('form#tk-start')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(api['startRun']).not.toHaveBeenCalled();
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [folder.id], undefined);
    expect(start.getAttribute('aria-disabled')).toBeNull();
  });

  it('uses the selected base branch for this run and remembers it when a folder is reselected', async () => {
    const folder = preview().folders[0];
    const docs = { id: 'pf_docs', folder: '/code/docs', folderDisplay: '/code/docs', baseBranch: 'main' };
    const folders = [folder, docs];
    const all = folders.map(f => f.id);
    api['previewRun'].mockImplementation((_c, _k, _a, _account, ids: readonly string[] = all, bases: Record<string, string> = {}) =>
      Promise.resolve(preview({ folders: folders.map(f => ({ ...f, baseBranch: bases[f.id] ?? f.baseBranch })),
        folderIds: ids, folderId: ids.length === 1 ? ids[0] : null, previewId: 'pv_bases' })));
    const { el, click, settle } = await open();
    const row = el.querySelector('form#tk-start tbody tr')!;
    const search = row.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    search.value = 'rel';
    search.dispatchEvent(new Event('input'));
    await settle();
    expect(el.querySelector('button[type="submit"]')?.getAttribute('aria-disabled')).toBe('true');
    await click(row.querySelector('[role="option"][data-value="release"]'));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { [folder.id]: 'release' });
    expect(search.value).toBe('release');
    await click(checkbox);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [docs.id], undefined);
    await click(checkbox);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', all, { [folder.id]: 'release' });
    expect(el.querySelector('button[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
  });

  it('uses the branches of a GitHub clone found by its remote when there are no configured folders', async () => {
    const p = preview({ trackerKind: 'github', folderSource: 'remote', folders: [], folderIds: [], folderId: null,
      baseBranch: 'main', remoteBranches: ['main', 'release'] });
    api['previewRun'].mockResolvedValueOnce(p).mockResolvedValueOnce({ ...p, baseBranch: 'release' });
    const { el, click } = await open();
    expect(el.querySelector('input[name="tk-folders"]')).toBeNull();
    const search = el.querySelector<HTMLInputElement>('#tk-start gw-run-base-branch [role="combobox"]')!;
    expect(search.value).toBe('main');
    await click(search);
    await click(el.querySelector('[role="option"][data-value="release"]'));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { remote: 'release' });
    expect(search.value).toBe('release');
    expect(api['scopeBranches']).not.toHaveBeenCalled();
  });

  it('shows the pictures the agent gets after the description, and only images it can show', async () => {
    api['previewRun'].mockResolvedValue(
      preview({
        key: 'PAY-319',
        images: [
          {
            id: 'im_1',
            name: 'checkout.png',
            mimeType: 'image/png',
            size: 68,
            data: 'iVBORw0KGgo=',
          },
          {
            id: 'im_2',
            name: 'drawing.svg',
            mimeType: 'image/svg+xml',
            size: 40,
            data: 'PHN2Zz4=',
          },
        ],
      }),
    );
    const { el } = await open('/tasks/task?connection=tc_1&key=PAY-319');
    const pictures = Array.from(
      el.querySelectorAll<HTMLImageElement>('[aria-labelledby="tk-issue-desc-t"] img'),
    );
    expect(pictures.map((p) => [p.alt, p.getAttribute('src')])).toEqual([
      ['checkout.png', 'data:image/png;base64,iVBORw0KGgo='],
    ]);
  });

  it('starts the next issue’s review afresh when only the query changes', async () => {
    api['previewRun']
      .mockResolvedValueOnce(preview({ key: 'ORD-485' }))
      .mockResolvedValueOnce(preview({ key: 'ORD-486', previewId: 'pv_2' }));
    const { harness, settle, text } = await open('/tasks/task?connection=tc_1&key=ORD-485');
    expect(text('#tk-start-t')).toBe('Start an agent on ORD-485');
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=ORD-486', TaskPage);
    await settle();
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'ORD-486', undefined, undefined, undefined, undefined);
    expect(text('#tk-start-t')).toBe('Start an agent on ORD-486');
  });

  it('asks before Bypass permissions, naming the agent, and keeps the mode when you cancel', async () => {
    const { el, settle, text, button, click } = await open(
      '/tasks/task?connection=tc_1&key=ORD-485',
    );
    const bypass = el.querySelector<HTMLInputElement>('#tk-perm-bypass')!;
    const dialog = el.querySelector<HTMLDialogElement>('#tk-bypass')!;
    bypass.checked = true;
    bypass.dispatchEvent(new Event('change'));
    await settle();
    expect(dialog.open).toBe(true);
    expect(text('#tk-bypass-d')).toBe(
      'Claude Code stops asking before it acts outside its worktree: in other folders, on the network, in containers. Your services keep their approvals, policies and limits.',
    );
    await click(button('Cancel', dialog));
    expect(dialog.open).toBe(false);
    expect(el.querySelector<HTMLInputElement>('#tk-perm-edit')!.checked).toBe(true);

    bypass.checked = true;
    bypass.dispatchEvent(new Event('change'));
    await settle();
    await click(button('Bypass permissions', dialog));
    expect(dialog.open).toBe(false);
    expect(bypass.checked).toBe(true);
  });

  it('starts with the agent and account Tasks asked for', async () => {
    await open('/tasks/task?connection=tc_1&key=ORD-485&agent=codex&account=ac_cx_1');
    expect(api['previewRun']).toHaveBeenCalledWith('tc_1', 'ORD-485', 'codex', 'ac_cx_1', undefined, undefined);
  });

  it('falls back to an available account when the project has no usable default', async () => {
    api['previewRun'].mockRejectedValueOnce(
      new ApiError('unprocessable', 422, {
        title: 'Choose an agent',
        detail: 'No default agent.',
        field: '/agent',
      } as never),
    );
    await open('/tasks/task?connection=tc_1&key=ORD-485');
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'ORD-485', 'claude-code', 'ac_cc_1', undefined, undefined);
  });

  it('says why the run can’t be prepared, and tries again', async () => {
    api['previewRun'].mockRejectedValueOnce(
      new ApiError('server', 500, { title: 'The core didn’t answer', detail: 'Try again.' }),
    );
    const { el, text, button, click } = await open(
      '/tasks/task?connection=tc_1&key=ORD-485&agent=codex&account=ac_cx_1',
    );
    expect(text('[role="alert"] .gw-alert__title')).toBe('The core didn’t answer');
    await click(button('Try again'));
    expect(api['previewRun']).toHaveBeenCalledTimes(2);
    expect(el.querySelector('form#tk-start')).not.toBeNull();
  });
});
