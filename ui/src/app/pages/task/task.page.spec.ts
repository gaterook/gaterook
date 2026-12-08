import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { ApiError } from '../../core/api/api-error';
import {
  ChangedFile,
  DevelopmentApi,
  HandOffPlan,
  HandedOff,
  QueuedMessage,
  Run,
  RunDiff,
  RunFileDiff,
  RunItem,
  RunPipeline,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { ClipboardWriter } from '../../kit/clipboard';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GITHUB_SETTINGS, JIRA_SETTINGS } from '../tasks/run-settings.fixtures';
import { TaskPage } from './task.page';
import {
  AGENTS, HANDED_OFF as PULL_REQUEST_OPENED, ISSUE, ITEMS, JIRA, LEFT_OUT, MERGED, PLAN, afterWork, checks, closePartOf,
  closing, handedOff, item, limitedReview, pipeline, preview, run, waitingApproval, withStage,
} from './task.fixtures';

const NOW = signal(Date.parse('2026-10-22T12:30:00Z'));
const fakeTime: Partial<TimeService> = {
  now: NOW,
  minute: NOW,
  relative: (t) => (t ? '2 min ago' : ''),
  absolute: (t) => t ?? '',
  iso: (t) => t ?? '',
  clock: (t) => t?.slice(11, 16) ?? '',
  date: (t) => (t?.startsWith('2026-10-22') ? 'Today' : 'Oct 21'),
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
    runFileDiff: vi.fn(),
    runApprovals: vi.fn().mockResolvedValue([]),
    handOffPlan: vi.fn().mockResolvedValue(PLAN),
    handOff: vi.fn().mockResolvedValue(HANDED_OFF),
    publishWithAgent: vi.fn(),
    mergeLocally: vi.fn(),
    bringIn: vi.fn(),
    cancelBringIn: vi.fn(),
    accountModels: vi.fn().mockResolvedValue({ models: [], message: null }),
    scopeBranches: vi.fn().mockResolvedValue({ branches: ['main', 'master', 'release'], defaultBranch: 'main' }),
    recommendSkills: vi.fn().mockResolvedValue({ recommended: [] }),
    previewRun: vi.fn().mockResolvedValue(preview({ key: 'ORD-485' })),
    startRun: vi.fn(),
    interruptRun: vi.fn().mockResolvedValue(run()),
    stopRun: vi.fn().mockResolvedValue(run({ state: 'stopped' })),
    resumeRun: vi.fn().mockResolvedValue(run()),
    switchAgent: vi.fn(),
    switchContext: vi.fn().mockResolvedValue({ text: '', digest: null }),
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
    onRunBrowserState: vi.fn(() => () => undefined),
    onRunBrowserPick: vi.fn(() => () => undefined),
    showRunBrowser: vi.fn().mockResolvedValue(null),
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
afterEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
});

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
  const searchFiles = async (within: ParentNode, query: string) => {
    const input = within.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
  };
  const kv = (card: string) =>
    Object.fromEntries(
      Array.from(el.querySelectorAll(`[aria-labelledby="${card}"] .gw-kv__row`)).map((r) => {
        const value = r.querySelector('dd')!.cloneNode(true) as HTMLElement;
        value.querySelectorAll('[role=tooltip]').forEach(tip => tip.remove());
        return [squash(r.querySelector('dt')!.textContent), squash(value.textContent)];
      }),
    );
  const steps = () => Array.from(el.querySelectorAll('.gw-stepper__step')).map((s) => s.getAttribute('data-state'));
  const emit = (type: string, e: unknown) =>
    handlers.filter(([t]) => t === type).forEach(([, fn]) => fn(e));
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { harness, el, settle, squash, text, button, click, searchFiles, kv, steps, emit, lastToast };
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

    expect(api['sendMessage']).toHaveBeenCalledWith('run_1', second.text, [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
    expect(box.value).toBe('');
    expect(lastToast()).toBeUndefined();
    expect(text('form[gwRunComposer]')).not.toContain(first.text);
    expect(text('form[gwRunComposer]')).not.toContain(second.text);
    expect(outgoing().map(row => text('gw-chat-markdown', row))).toEqual([first.text, second.text]);
    const messages = [...el.querySelectorAll('ol[gwRunTimeline] gw-chat-markdown')].map(body => body.textContent?.trim());
    expect(messages.slice(-3)).toEqual([first.text, 'The logs look good.', second.text]);
    const row = outgoing()[1];
    expect(text('.gw-tag__label', outgoing()[0])).toBe('error.log');
    const footer = row.querySelector('.gw-timeline__content + .queued-actions')!;
    const copy = footer.querySelector('button[aria-label="Copy your message"]')!;
    const send = footer.querySelector('button[aria-label="Send now: Also add a test"]')!;
    expect(send.textContent?.trim()).toBe('Send now');
    const remove = footer.querySelector('button[aria-label="Remove the waiting message: Also add a test"]')!;
    expect(remove.querySelector('svg[lucideIcon="x"]')).not.toBeNull();
    const edit = footer.querySelector('button[aria-label="Edit the waiting message in the message box: Also add a test"]')!;
    expect([...row.querySelectorAll('button[aria-label^="Copy"]')]).toEqual([copy]);
    expect([...footer.querySelectorAll('button')]).toEqual([copy, edit, remove, send]);
    expect(outgoing()[0].querySelector('button[aria-label^="Edit"]'), 'its files would stay behind').toBeNull();
    expect(text(`#${send.getAttribute('aria-describedby')}`, footer)).toBe('Queued');
    expect(send.getAttribute('title')).toBe('Interrupt this turn and send the message');

    api['sendQueuedNow'].mockResolvedValue(run({ queue: [first] }));
    api['runs'].mockResolvedValue([run({ queue: [first] })]);
    api['runItems'].mockResolvedValue({
      runId: 'run_1', items: [{ ...item(25, 'user', { text: second.text }), itemId: second.id }], seq: 25, more: false,
    });
    await click(send);
    expect(api['sendQueuedNow']).toHaveBeenCalledWith('run_1', second.id);
    const delivered = outgoing().filter(message => text('gw-chat-markdown', message) === second.text);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].querySelector('.queued-actions')).toBeNull();
    expect(delivered[0].querySelectorAll('button[aria-label="Copy your message"]')).toHaveLength(1);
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

  it('takes a message that waits for the end of the turn back to the message box, before the draft there', async () => {
    const message = { ...waiting('queued-1', 'Then update the changelog'), later: true };
    api['runs'].mockResolvedValue([run({ queue: [message], takesInput: true })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter(i => i.kind !== 'question'), seq: 9, more: false });
    const { el, text, click, settle } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = 'Also the docs';
    box.dispatchEvent(new Event('input'));
    await settle();
    const row = el.querySelector('ol[gwRunTimeline] > .gw-timeline__item--outgoing')!;
    const send = row.querySelector('button[aria-label="Send now: Then update the changelog"]')!;
    expect(text(`#${send.getAttribute('aria-describedby')}`)).toBe('Queued · After this turn');
    expect(send.getAttribute('title')).toBe('Claude Code reads it at its next step');

    api['removeQueued'].mockResolvedValue(run({ queue: [] }));
    api['runs'].mockResolvedValue([run({ queue: [] })]);
    await click(row.querySelector('button[aria-label="Edit the waiting message in the message box: Then update the changelog"]'));

    expect(api['removeQueued']).toHaveBeenCalledWith('run_1', message.id);
    expect(box.value).toBe('Then update the changelog\n\nAlso the docs');
    expect(document.activeElement).toBe(box);
    expect(el.querySelector('ol[gwRunTimeline] .queued-actions')).toBeNull();
  });

  it('keeps the message box as it was when the waiting message was already sent', async () => {
    const message = waiting('queued-1', 'Then update the changelog');
    api['runs'].mockResolvedValue([run({ queue: [message] })]);
    const { el, click, lastToast } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    api['removeQueued'].mockRejectedValueOnce(new ApiError('not-found', 404, {
      title: 'No such message', detail: 'This message no longer waits: it was sent or removed.',
    }));
    await click(el.querySelector('ol[gwRunTimeline] button[aria-label^="Edit the waiting message"]'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'No such message' });
    expect(box.value).toBe('');
  });

  it('shows the complete waiting message when opening a run whose list preview was truncated', async () => {
    const write = vi.spyOn(TestBed.inject(ClipboardWriter), 'write').mockResolvedValue(true);
    const message = waiting('queued-1', 'Review this change. '.repeat(110) + 'Start with the tests.');
    const preview = { ...message, text: message.text.slice(0, 2000), truncated: true, sending: true };
    api['runs'].mockResolvedValue([run({ queue: [preview] })]);
    api['run'] = vi.fn().mockResolvedValue(run({ queue: [message] }));
    const { el, text, click } = await open();
    expect(api['run']).toHaveBeenCalledWith('run_1');
    const row = el.querySelector('ol[gwRunTimeline] > .gw-timeline__item--outgoing')!;
    expect(text('gw-chat-markdown', row)).toBe(message.text);
    expect(row.textContent).toContain('Sending…');
    const footer = row.querySelector('.queued-actions')!;
    await click(footer.querySelector('button[aria-label="Copy your message"]'));
    expect(write).toHaveBeenCalledWith(message.text);
    for (const action of ['Edit the waiting message in the message box', 'Remove the waiting message', 'Send now']) {
      const button = footer.querySelector(`button[aria-label^="${action}:"]`)!;
      expect(button.getAttribute('aria-disabled')).toBe('true');
      await click(button);
    }
    expect(api['sendQueuedNow']).not.toHaveBeenCalled();
    expect(api['removeQueued']).not.toHaveBeenCalled();
  });

  it('takes a waiting message back to edit only once its whole text is read', async () => {
    const message = waiting('queued-1', 'Review this change. '.repeat(110) + 'Start with the tests.');
    const preview = { ...message, text: message.text.slice(0, 2000), truncated: true };
    api['runs'].mockResolvedValue([run({ queue: [preview] })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter(i => i.kind !== 'question'), seq: 9, more: false });
    let read!: (r: Run) => void;
    api['run'] = vi.fn().mockReturnValue(new Promise<Run>(r => (read = r)));
    const { el, click, settle } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    const edit = () => el.querySelector('ol[gwRunTimeline] button[aria-label^="Edit the waiting message"]')!;
    expect(edit().getAttribute('aria-disabled'), 'only the start of it is known').toBe('true');
    await click(edit());
    expect(api['removeQueued']).not.toHaveBeenCalled();

    read(run({ queue: [message] }));
    await settle();
    expect(edit().getAttribute('aria-disabled')).toBeNull();
    api['removeQueued'].mockResolvedValue(run({ queue: [] }));
    api['runs'].mockResolvedValue([run({ queue: [] })]);
    await click(edit());
    expect(box.value).toBe(message.text);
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

  it('scans once on opening and refreshes after a new command or an edit in another app', async () => {
    const { emit, settle } = await open();
    expect(api['runDiff']).toHaveBeenCalledTimes(1);

    const store = TestBed.inject(DevelopmentStore);
    store.runs.update(runs => runs?.map(r => ({ ...r, seq: r.seq + 1 })) ?? []);
    api['runItems'].mockResolvedValue({ items: [item(10, 'text', { text: 'Still working.' })], seq: 10, more: false });
    emit('development.run', { runId: 'run_1' });
    await settle();
    expect(api['runDiff']).toHaveBeenCalledTimes(1);

    api['runItems'].mockResolvedValue({ items: [item(11, 'tool', { kind: 'execute' })], seq: 11, more: false });
    emit('development.run', { runId: 'run_1' });
    await settle();
    expect(api['runDiff']).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['runDiff']).toHaveBeenCalledTimes(3);
  });

  it('shows a reported usage limit during an active turn without stopping or switching automatically', async () => {
    api['runs'].mockResolvedValue([run()]);
    api['runItems'].mockResolvedValue({ items: [item(1, 'usage', { limitReached: true, limitScope: 'turn' })], seq: 1, more: false });
    const { el, text, button, click } = await open();
    expect(text('#tk-usage-limit .gw-alert__title')).toContain('token limit for this turn');
    const switchAgent = el.querySelector<HTMLElement>('#tk-more [aria-controls="tk-switch"]')!;
    expect(switchAgent.getAttribute('aria-disabled')).not.toBe('true');
    // The turn still goes on: nothing to try again yet.
    expect(button('Try again', el.querySelector('#tk-usage-limit')!)).toBeNull();
    await click(button('Switch agent', el.querySelector('#tk-usage-limit')!));
    expect(el.querySelector<HTMLDialogElement>('#tk-switch')!.open).toBe(true);
    expect(api['switchAgent']).not.toHaveBeenCalled();
    expect(api['interruptRun']).not.toHaveBeenCalled();
    expect(api['stopRun']).not.toHaveBeenCalled();
  });

  it('confirms the agent and account picked under a working conversation before switching', async () => {
    const source = run();
    const target = run({ agent: 'codex', accountId: 'ac_cx_1', state: 'idle', version: 4,
      agentGeneration: 1, needsContext: true });
    api['runs'].mockResolvedValue([source]);
    api['agents'].mockResolvedValue(AGENTS.map(a => a.id === 'codex'
      ? { ...a, accounts: a.accounts.map(acc => ({ ...acc, signIn: 'signedIn' })) } : a));
    api['runItems'].mockResolvedValue({ items: [], seq: 0, more: false });
    api['switchContext'].mockResolvedValue({ text: 'Reviewed progress', digest: 'reviewed-digest' });
    api['switchAgent'].mockImplementation(async () => {
      api['runs'].mockResolvedValue([target]);
      return target;
    });

    const { el, click, button, settle } = await open();
    const composer = el.querySelector('form[gwRunComposer]')!;
    const picker = composer.querySelector<HTMLButtonElement>('[aria-controls="tk-reply-agent"]')!;
    const menu = composer.querySelector<HTMLElement>('#tk-reply-agent[role="listbox"]')!;
    const option = (label: string) => [...menu.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(row => row.textContent?.includes(label))!;
    const draft = composer.querySelector('textarea')!;
    draft.value = 'Keep this for the current agent.';
    draft.dispatchEvent(new Event('input'));
    await settle();

    await click(picker);
    expect(picker.textContent).toContain('Claude Code · Personal');
    expect(option('Claude Code · Personal').getAttribute('aria-selected')).toBe('true');
    await click(option('Codex · Work'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('select')!.value).toBe(target.accountId);
    expect(dialog.textContent).toMatch(/ends [^.]*current turn/);
    expect(api['switchAgent']).not.toHaveBeenCalled();
    await click(button('Cancel', dialog));
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(picker);
    expect(draft.value).toBe('Keep this for the current agent.');
    expect(picker.textContent).toContain('Claude Code · Personal');
    expect(api['switchAgent']).not.toHaveBeenCalled();

    await click(picker);
    expect(option('Claude Code · Personal').getAttribute('aria-selected')).toBe('true');
    expect(option('Codex · Work').getAttribute('aria-selected')).toBe('false');
    await click(option('Codex · Work'));
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).toHaveBeenCalledExactlyOnceWith(source, 'codex', target.accountId, 'reviewed-digest', true);
    expect(api['interruptRun']).not.toHaveBeenCalled();
    expect(api['stopRun']).not.toHaveBeenCalled();
    expect(dialog.open).toBe(false);
    expect(picker.textContent).toContain('Codex · Work');
    expect(button('Continue in Codex?', composer)).not.toBeNull();
    expect(draft.value).toBe('');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('keeps the current agent when choosing its account or an unavailable destination', async () => {
    api['runs'].mockResolvedValue([run()]);
    const { el, click } = await open();
    const picker = el.querySelector<HTMLElement>('#tk-reply [aria-controls="tk-reply-agent"]')!;
    const menu = el.querySelector<HTMLElement>('#tk-reply-agent')!;
    await click(picker);
    const unavailable = [...menu.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(row => row.textContent?.includes('Codex · Work'))!;
    expect(unavailable.getAttribute('aria-disabled')).toBe('true');
    expect(unavailable.textContent).toContain('Sign-in needed');
    await click(unavailable);
    await click(menu.querySelector('[aria-selected="true"]'));
    expect(el.querySelector<HTMLDialogElement>('#tk-switch')!.open).toBe(false);
    expect(api['switchContext']).not.toHaveBeenCalled();
    expect(api['switchAgent']).not.toHaveBeenCalled();
  });

  it('copies the chosen branch from the Run card and marks its badge only after the write succeeds', async () => {
    const { el } = await open();
    const clipboard = TestBed.inject(ClipboardWriter);
    const write = vi.spyOn(clipboard, 'write').mockResolvedValueOnce(false).mockResolvedValue(true);
    const source = el.querySelector<HTMLButtonElement>('button[aria-label="Copy branch gaterook/pay-311"]')!;
    const base = el.querySelector<HTMLButtonElement>('button[aria-label="Copy branch main"]')!;
    source.click();
    await Promise.resolve();
    expect(source.hasAttribute('data-copied')).toBe(false);
    source.click();
    await Promise.resolve();
    expect(source.hasAttribute('data-copied')).toBe(true);
    expect(source.nextElementSibling?.textContent).toBe('Branch copied');
    expect(base.hasAttribute('data-copied')).toBe(false);
    base.click();
    await Promise.resolve();
    expect(write.mock.calls.flat()).toEqual(['gaterook/pay-311', 'gaterook/pay-311', 'main']);
  });

  it('addresses a custom answer or refusal to the chosen item and returns to the remaining question', async () => {
    const permission = item(8, 'permission', {
      kind: 'execute', command: 'npm test', state: 'waiting',
      options: [{ id: 'deny', label: 'Deny', kind: 'reject_once' }],
    });
    api['answer'].mockResolvedValue(run({ waiting: 'question' }));
    api['decide'].mockResolvedValue(run({ waiting: 'question' }));
    const local = item(9, 'question', { text: 'Which checks run locally?', state: 'waiting' });
    const ci = item(10, 'question', { text: 'Which checks run in CI?', state: 'waiting' });
    const page = (items: RunItem[], seq: number) => ({ runId: 'run_1', items, seq, more: false });
    api['runItems']
      .mockResolvedValueOnce(page([permission, local, ci], 10))
      .mockResolvedValueOnce(page([item(10, 'question', { ...ci.payload, state: 'answered', answer: 'All checks' })], 11))
      .mockResolvedValueOnce(page([item(8, 'permission', { ...permission.payload, state: 'denied' })], 12))
      .mockResolvedValue(page([], 12));
    const { el, click, text, button, settle } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    const type = async (value: string) => {
      box.value = value;
      box.dispatchEvent(new Event('input'));
      await settle();
    };
    const send = () => click(el.querySelector('#tk-reply button[type=submit]'));
    const label = () => text('label[for="tk-reply-text"]');
    expect(label()).toBe('Answering “Which checks run locally?”');
    await type('Lint');

    const questions = el.querySelectorAll('.gw-timeline .gw-alert');
    await click(button('Write your own answer', questions[1]));
    expect(document.activeElement).toBe(box);
    expect(label()).toBe('Answering “Which checks run in CI?”');
    expect(box.value).toBe('');
    await type('All checks');
    await send();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_10', 'All checks');
    expect(label()).toBe('Answering “Which checks run locally?”');
    expect(box.value).toBe('Lint');

    await click(button('Write a refusal note'));
    expect(label()).toBe('Refusal note for “npm test”');
    await type('Use the CI runner');
    await send();
    expect(api['decide']).toHaveBeenCalledWith('run_1', 'it_8', 'deny', 'Use the CI runner');
    expect(label()).toBe('Your answer to Claude Code');
    expect(button('Write your own answer')).toBeNull();
    expect(box.value).toBe('Lint');
    await send();
    expect(api['answer']).toHaveBeenLastCalledWith('run_1', 'it_9', 'Lint');
  });

  it('shows a question that waits: the stepper, the plan, the run and the answer box', async () => {
    const { el, text, button, click, kv, steps, squash } = await open();
    expect(text('.gw-breadcrumb')).toBe('Tasks PAY-311');
    expect(text('.gw-page-header__title')).toBe('Retry failed refund webhooks');
    // The status is a picker: its menu of statuses stays closed.
    const meta = el.querySelector('.gw-page-header__meta')!.cloneNode(true) as HTMLElement;
    meta.querySelectorAll('.gw-menu').forEach((menu) => menu.remove());
    expect(squash(meta.textContent)).toBe(
      'PAY-311 In Progress Medium priority Payments · Bug Open in Jira (opens in your browser)',
    );
    const status = el.querySelector('.gw-page-header__meta .gw-badge')!;
    expect(status.className).toContain('gw-badge--info');
    expect(status.getAttribute('aria-label')).toBe('Change status for PAY-311, In Progress');
    expect(text('#tk-status-menu .gw-menu__note')).toBe('Moves the issue in Jira');
    // One line in the header, first among its actions; every step keeps its name for assistive technology.
    const stepper = el.querySelector('.gw-page-header__actions > .gw-stepper:first-child')!;
    expect(stepper.classList).toContain('gw-stepper--inline');
    expect(stepper.getAttribute('aria-label')).toBe('Task PAY-311');
    expect([...stepper.querySelectorAll('.gw-stepper__label')].map((l) => squash(l.textContent))).toEqual([
      'Prepare, completed',
      'Work',
      'Review',
      'Hand off',
    ]);
    expect(squash(stepper.querySelector('[aria-current="step"] .gw-stepper__label')?.textContent)).toBe('Work');
    expect(el.querySelector('.gw-stepper__description')).toBeNull();
    expect(steps()).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(text('#tk-plan-n')).toBe('2 of 4 steps done');
    expect(text('[aria-labelledby="tk-plan-t"] [aria-current="step"]')).toBe(
      'Choose the retry limit, waiting for your answer',
    );
    // What is read once about a run is folded into its Details.
    expect(text('[aria-labelledby="tk-run-t"] .gw-card__description')).toBe('Claude Code · Personal, started 2 min ago');
    expect(el.querySelector<HTMLElement>('#tk-run')!.hidden).toBe(true);
    expect(kv('tk-run-t')).toEqual({
      Agent: 'CC Claude Code',
      Account: 'Personal · alex.morgan@mail.example',
      'Follow it': 'Here in GateRook',
      Worktree: '~/code/payments-api/.worktrees/pay-311',
      'Task branch': 'gaterook/pay-311 from main',
      Started: '2 min ago',
      Model: 'opus',
      Mode: 'Edit in its worktree. The agent can also post ticket comments.',
      Endpoints: 'default',
      'In Jira': 'In Progress',
      'On start': 'Moves the ticket to In Progress',
      'On hand off': 'What you choose when you hand off',
    });
    await click(button('Details of the run'));
    expect(el.querySelector<HTMLElement>('#tk-run')!.hidden).toBe(false);
    // Only what a start does: the ticket system isn't asked for its statuses.
    expect(api['runSettings']).toHaveBeenCalledWith('tc_1', false);
    expect(api['runItems']).toHaveBeenCalledWith('run_1', 0);
    expect(api['handOffPlan']).not.toHaveBeenCalled();

    // The page scrolls whole; the answer box is the first column's last child, sticky. What the person checks comes last.
    const composer = el.querySelector<HTMLFormElement>(
      '.gw-split--sticky > .gw-split__detail > form.gw-composer',
    )!;
    expect(composer.parentElement).toBe(el.querySelector('.gw-split')?.firstElementChild);
    const sidebar = composer.parentElement!.nextElementSibling!;
    expect(sidebar.getAttribute('aria-label')).toBe('Task and run');
    const cards = Array.from(sidebar.querySelectorAll(':scope > section'));
    expect(cards.map((card) => card.getAttribute('aria-labelledby')))
      .toEqual(['tk-plan-t', 'tk-changes-t', 'tk-run-t']);
    expect(composer.classList).toContain('gw-composer--sticky');
    expect(composer.getAttribute('aria-label')).toBe('Answer Claude Code');

    // The agent waits for the person: nothing to interrupt, so the header shows no Interrupt. Stop run waits under More actions.
    expect(button('Interrupt')).toBeNull();
    expect(button('Stop run', el.querySelector('#tk-more')!)).not.toBeNull();

    await click(el.querySelector('.gw-page-header__meta a'));
    expect(desktop['openTrackerLink']).toHaveBeenCalledWith(
      'tc_1',
      'https://acme.atlassian.net/browse/PAY-311',
    );
  });

  it('lists the changed files and opens only the selected file, even beyond the combined diff limit', async () => {
    const selected = { ...DIFF.files[1], protectedPlace: true };
    api['runDiff'].mockResolvedValue({
      ...DIFF, files: [DIFF.files[0], selected], diff: RETRY_PATCH, truncated: true,
    });
    api['runFileDiff'].mockResolvedValue({ file: selected, diff: TEST_PATCH, truncated: false, masked: 0 });
    const { el, click, text } = await open();
    const panel = el.querySelector('[aria-labelledby="tk-changes-t"]')!;
    expect(text('#tk-changes-t')).toBe('Changes so far');
    expect(text('.gw-card__description', panel)).toBe('In the worktree, not committed: 2 files, +14 −3');
    const rows = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('[aria-label="Changed files"] button[aria-haspopup="dialog"]'));
    expect(rows().map((row) => row.title)).toEqual([DIFF.files[0].path, selected.path]);
    // A short list needs no search.
    expect(panel.querySelector('input[type="search"]')).toBeNull();
    const opener = rows()[1];
    expect(opener.title).toBe(selected.path);
    expect(opener.textContent).toContain('webhook.test.ts');
    expect(opener.textContent).toContain('Protected');
    expect(opener.textContent).toContain('+2');
    expect(opener.textContent).toContain('−1');
    expect(api['runFileDiff']).not.toHaveBeenCalled();
    await click(opener);
    expect(api['runFileDiff']).toHaveBeenCalledWith('run_1', selected.path, DIFF.treeSha);
    const dialog = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog.id).toBe(opener.getAttribute('aria-controls'));
    expect(text('#' + dialog.getAttribute('aria-labelledby'), dialog)).toContain(selected.path);
    expect(dialog.textContent).toContain('Protected');
    expect(dialog.textContent).not.toContain(DIFF.files[0].path);
    expect(text('.gw-diff__line--del .gw-diff__text', dialog)).toBe('a');
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('b');
    await click(dialog.querySelector('button[aria-label="Close"]'));
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);

    await click(opener);
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('b');
    expect(api['runFileDiff']).toHaveBeenCalledTimes(1);
  });

  it('finds another file by path inside its open diff and returns focus to the original sidebar row', async () => {
    const [original, selected] = DIFF.files;
    api['runDiff'].mockResolvedValue(DIFF);
    api['runFileDiff']
      .mockResolvedValueOnce({ file: original, diff: RETRY_PATCH, truncated: false, masked: 0 })
      .mockResolvedValueOnce({ file: selected, diff: TEST_PATCH, truncated: false, masked: 0 });
    const { el, click, text, searchFiles } = await open();
    const panel = el.querySelector('[aria-labelledby="tk-changes-t"]')!;
    const opener = panel.querySelector<HTMLButtonElement>('[aria-label="Changed files"] button')!;
    expect(opener.title).toBe(original.path);
    await click(opener);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-file-diff')!;
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('retry(limit);');
    await searchFiles(dialog, 'refunds/webhook');
    const results = dialog.querySelectorAll('ul[aria-label="Matching files"] button');
    expect(results).toHaveLength(1);
    await click(results[0]);
    expect(api['runFileDiff']).toHaveBeenLastCalledWith('run_1', selected.path, DIFF.treeSha);
    expect(el.querySelector('dialog[open]')).toBe(dialog);
    expect(dialog.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('');
    expect(text('#' + dialog.getAttribute('aria-labelledby'), dialog)).toContain(selected.path);
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('b');
    await click(dialog.querySelector('button[aria-label="Close"]'));
    expect(document.activeElement).toBe(opener);
  });

  it('pages large file lists and searches the full paths of files beyond the displayed rows', async () => {
    const selected = DIFF.files[1];
    const files = Array.from({ length: 205 }, (_, index) => file(`packages/${index}/webhook.test.ts`, 1, 0));
    api['runDiff'].mockResolvedValue({ ...DIFF, files: [...files, selected], insertions: 207, deletions: 1 });
    api['runFileDiff'].mockResolvedValue({ file: selected, diff: TEST_PATCH, truncated: false, masked: 0 });
    const { el, click, button, searchFiles } = await open();
    const panel = el.querySelector('[aria-labelledby="tk-changes-t"]')!;
    const rows = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('[aria-label="Changed files"] button'));
    expect(rows()).toHaveLength(100);
    await click(button('Show more files', panel));
    expect(rows()).toHaveLength(200);
    expect(rows().map((row) => row.title)).not.toContain(selected.path);

    await searchFiles(panel, 'src/refunds/');
    expect(rows().map((row) => row.title)).toEqual([selected.path]);
    await click(rows()[0]);
    expect(api['runFileDiff']).toHaveBeenCalledWith('run_1', selected.path, DIFF.treeSha);
    expect(panel.querySelector('dialog[open]')?.textContent).toContain(selected.path);
  });

  it('ignores a late patch after the user closes its dialog and selects another file', async () => {
    let completeFirst!: (result: RunFileDiff) => void;
    api['runDiff'].mockResolvedValue(DIFF);
    api['runFileDiff']
      .mockReturnValueOnce(new Promise<RunFileDiff>((resolve) => (completeFirst = resolve)))
      .mockResolvedValueOnce({ file: DIFF.files[1], diff: TEST_PATCH, truncated: false, masked: 0 });
    const { el, click, settle, text } = await open();
    const rows = el.querySelectorAll('[aria-label="Changed files"] button[aria-haspopup="dialog"]');
    await click(rows[0]);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-file-diff')!;
    await click(dialog.querySelector('button[aria-label="Close"]'));
    await click(rows[0]);
    expect(api['runFileDiff']).toHaveBeenCalledTimes(1);
    await click(dialog.querySelector('button[aria-label="Close"]'));
    await click(rows[1]);
    completeFirst({ file: DIFF.files[0], diff: RETRY_PATCH, truncated: false, masked: 0 });
    await settle();
    expect(dialog.open).toBe(true);
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('b');
    expect(dialog.textContent).not.toContain('retry(limit)');
  });

  it('reloads an open file when an edit produces a new summary and ignores an older pending read', async () => {
    let finishOld!: (value: RunFileDiff) => void;
    const file = ONE_FILE.files[0];
    const latest = { file, diff: RETRY_PATCH.replace('retry(limit)', 'retry(42)'), truncated: false, masked: 0 };
    api['runFileDiff'].mockReturnValueOnce(new Promise<RunFileDiff>(resolve => finishOld = resolve))
      .mockResolvedValueOnce(latest);
    const { el, click, emit, settle, text } = await open();
    const row = el.querySelector('aside gw-run-changes [aria-label="Changed files"] button')!;
    await click(row);
    api['runDiff'].mockResolvedValue({ ...ONE_FILE, treeSha: 'next-tree' });
    api['runItems'].mockResolvedValueOnce({
      runId: 'run_1', items: [item(10, 'tool', { kind: 'edit', paths: [file.path] })], seq: 10, more: false,
    });
    emit('development.run', { runId: 'run_1', state: 'working', seq: 10 });
    await settle();
    expect(api['runFileDiff']).toHaveBeenLastCalledWith('run_1', file.path, 'next-tree');
    finishOld({ ...latest, diff: RETRY_PATCH });
    await settle();
    const dialog = el.querySelector('dialog[open]')!;
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('retry(42);');
    await click(dialog.querySelector('button[aria-label="Close"]'));
    await click(row);
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('retry(42);');
    expect(api['runFileDiff']).toHaveBeenCalledTimes(2);
  });

  it('retries a failed file read and refreshes the summary before retrying an expired snapshot', async () => {
    const file = ONE_FILE.files[0];
    api['runFileDiff'].mockRejectedValueOnce(new Error('Temporary read error'))
      .mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'Changes moved', field: '/treeSha' }))
      .mockResolvedValueOnce({ file, diff: RETRY_PATCH, truncated: false, masked: 0 });
    const { el, click, button, text } = await open();
    await click(el.querySelector('aside gw-run-changes [aria-label="Changed files"] button'));
    const dialog = el.querySelector('dialog[open]')!;
    await click(button('Try again', dialog));
    expect(text('[role="alert"] .gw-alert__title', dialog)).toBe('Changes moved');
    api['runDiff'].mockResolvedValue({ ...ONE_FILE, treeSha: 'newer-tree' });
    await click(button('Refresh changes', dialog));
    expect(api['runFileDiff']).toHaveBeenLastCalledWith('run_1', file.path, 'newer-tree');
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('retry(limit);');
    expect(api['runFileDiff']).toHaveBeenCalledTimes(3);
  });

  it('opens the whole-run diff from Changes so far and restores focus after searching', async () => {
    api['runDiff'].mockResolvedValue(DIFF);
    const { el, click, button, searchFiles } = await open();
    expect(el.querySelector('#tk-diff [gwRunDiff]')).toBeNull();
    const opener = button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!)!;
    await click(opener);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-diff')!;
    expect(dialog.open).toBe(true);
    const names = () => Array.from(dialog.querySelectorAll('.gw-diff__filename'), (name) => name.textContent);
    expect(names()).toEqual(DIFF.files.map((f) => f.path));
    await searchFiles(dialog, 'refunds/webhook');
    expect(names()).toEqual([DIFF.files[1].path]);
    await searchFiles(dialog, '');
    expect(names()).toEqual(DIFF.files.map((f) => f.path));
    await click(dialog.querySelector('button[aria-label="Close"]'));
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('says a start leaves the status as it is when the connection names no move', async () => {
    api['runSettings'].mockResolvedValue({ ...JIRA_SETTINGS, startStatus: null });
    const { kv } = await open();
    expect(kv('tk-run-t')['On start']).toBe('Leaves the status as it is');
  });

  it('names no start move on GitHub, whose issues have no status to move', async () => {
    api['runs'].mockResolvedValue([run({ trackerKind: 'github' })]);
    api['runSettings'].mockResolvedValue(GITHUB_SETTINGS);
    const { kv } = await open();
    expect(kv('tk-run-t')).not.toHaveProperty('On start');
    expect(kv('tk-run-t')['So far']).toBe('Nothing written: starting a run changes nothing on GitHub');
  });

  it('shows the Plan card from the start, while the agent makes its plan before changing files', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter((i) => i.kind !== 'plan'), seq: 9, more: false });
    api['runs'].mockResolvedValue([run({ state: 'working', waiting: null })]);
    const { el, text, steps } = await open();
    expect(steps()[1]).toBe('current');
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
    const { el, emit, settle, squash, button } = await open();
    const titles = () =>
      Array.from(
        el.querySelectorAll('ol[gwRunTimeline] > li > .gw-timeline__content > .gw-timeline__title'),
      ).map((t) => squash(t.textContent));
    expect(button('Messages only')).toBeNull();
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
    expect(el.querySelectorAll('#tk-plan .gw-spinner')).toHaveLength(1);
    expect(el.querySelector('#tk-plan [aria-current="step"] .gw-spinner')?.getAttribute('aria-hidden')).toBe('true');
    for (const waits of [run({ waiting: 'question' }), run({ waiting: 'permission' }), run({ approvals: 1 }), run({ state: 'idle' })]) {
      expect(await shows(waits)).toBeNull();
      expect(el.querySelector('#tk-plan .gw-spinner')).toBeNull();
    }
    expect(await shows(run({ state: 'starting', waiting: null }))).toBe('Claude Code is starting');
    expect(el.querySelector('#tk-working .gw-timeline__meta')).toBeNull();
    expect(el.querySelector('#tk-plan .gw-spinner')).toBeNull();
  });

  it('opens a working run at its newest entry and follows it, unless you scrolled up to read', async () => {
    api['runs'].mockResolvedValue([run()]);
    api['answer'].mockResolvedValue(run());
    const firstItems = { runId: 'run_1', items: ITEMS, seq: 9, more: false };
    let finishFirstRead!: (page: typeof firstItems) => void;
    api['runItems'].mockReturnValueOnce(new Promise((resolve) => (finishFirstRead = resolve)));
    const { el, emit, settle } = await open();
    // A new message adds 40px to the column. Replacing a command keeps the same row.
    const main = el.closest('main')!;
    const column = el.querySelector<HTMLElement>('.gw-split__detail')!;
    main.getBoundingClientRect = () => ({ bottom: 600 }) as DOMRect;
    column.getBoundingClientRect = () => {
      const messages = Array.from(column.querySelectorAll('gw-chat-markdown'))
        .filter(m => m.textContent?.trim() === 'More.');
      return { bottom: 900 + messages.length * 40 - main.scrollTop } as DOMRect;
    };
    let seq = 9;
    const arrives = async (update?: RunItem) => {
      seq++;
      const next = update ? { ...update, seq } : item(seq, 'text', { text: 'More.' });
      api['runItems'].mockResolvedValueOnce({ runId: 'run_1', items: [next], seq, more: false });
      emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq });
      await settle();
    };

    // By default: the first entries take the page to the conversation's end.
    finishFirstRead(firstItems);
    await settle();
    expect(main.scrollTop).toBe(300);
    // Reading just above the end, a longer command in the same row doesn't pull the page down.
    main.scrollTop = 260;
    await arrives(item(5, 'tool', { kind: 'execute', command: 'echo one\necho two\necho three', status: 'completed' }));
    expect(main.scrollTop).toBe(260);
    // New messages still follow near the end. A person reading further up stays there.
    await arrives();
    expect(main.scrollTop).toBe(340);
    main.scrollTop = 120;
    await arrives();
    expect(main.scrollTop).toBe(120);
    // Their own answer shows at the end again.
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = '5 times';
    box.dispatchEvent(new Event('input'));
    await settle();
    box.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_7', '5 times');
    expect(main.scrollTop).toBe(380);
  });

  it('opens each conversation immediately and ignores a late reply from an earlier visit', async () => {
    api['runs'].mockResolvedValue([
      run({ waiting: 'question' }),
      run({ id: 'run_2', key: 'PAY-312' }),
    ]);
    let finishFirstRead!: (page: unknown) => void;
    const page = (text: string) => ({ items: [item(1, 'text', { text })], seq: 1, more: false });
    api['runItems']
      .mockReturnValueOnce(new Promise(resolve => (finishFirstRead = resolve)))
      .mockResolvedValueOnce(page('Second conversation'))
      .mockResolvedValueOnce(page('First conversation after returning'));
    const { harness, settle, text } = await open();
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-312', TaskPage);
    await settle();
    expect(api['runItems']).toHaveBeenLastCalledWith('run_2', 0);
    expect(text('ol[gwRunTimeline]')).toContain('Second conversation');

    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-311', TaskPage);
    await settle();
    expect(api['runItems']).toHaveBeenLastCalledWith('run_1', 0);
    finishFirstRead(page('Outdated conversation'));
    await settle();
    expect(text('ol[gwRunTimeline]')).toContain('First conversation after returning');
    expect(text('ol[gwRunTimeline]')).not.toContain('Outdated conversation');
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

  it('opens the worktree in an app from More actions, straight from the click, and shows main’s refusal as it comes', async () => {
    api['runs'].mockResolvedValue([run()]);
    const { el, button, click, lastToast } = await open();
    const more = el.querySelector('#tk-more')!;
    expect([...more.querySelectorAll('.gw-menu__label')].map((l) => l.textContent?.trim()).slice(0, 2))
      .toEqual(['Open in Cursor', 'Open in Terminal']);
    await click(button('Open in Cursor'));
    expect(desktop['openWorktree']).toHaveBeenCalledWith('run_1', 'cursor');
    expect(lastToast()).toMatchObject({
      title: 'Opening Cursor',
      body: "Cursor opens the worktree of this run. Edits you make there are part of the run's changes.",
    });
    (desktop['openWorktree'] as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('GateRook opens apps only for the window you are using.'),
    );
    await click(button('Open in Terminal', more));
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
    expect(steps()[1]).toBe('current');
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

  it('moves the header away while the page scrolls down and back as soon as it scrolls up', async () => {
    const { el, settle } = await open();
    const head = el.querySelector<HTMLElement>(':scope > .gw-page__head')!;
    // The header is all of it: the stepper is one of its actions, with no row of its own.
    expect([...head.children].map((c) => c.className)).toEqual(['gw-page-header']);
    const scroll = layout(el.closest('main')!, { height: 3000 });
    Object.defineProperty(head, 'offsetHeight', { configurable: true, get: () => 200 });
    resize(head);
    await settle();
    // The sticky sidebar stays under it while it shows.
    expect(el.style.getPropertyValue('--gw-page-head-size')).toBe('200px');

    const away = async (y: number) => {
      scroll(y);
      await settle();
      return head.hasAttribute('data-away');
    };
    expect(await away(150)).toBe(false); // it hasn't scrolled by yet
    expect(await away(600)).toBe(true);
    expect(await away(598)).toBe(true); // 2px is no direction
    expect(await away(500)).toBe(false);
    expect(await away(900)).toBe(true);
    expect(await away(0)).toBe(false);
  });

  it('opens beside the final chat summary after all pages arrive and keeps the reading position on updates', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle' })]);
    let finish!: (value: unknown) => void;
    api['runItems']
      .mockResolvedValueOnce({ items: ITEMS, seq: 9, more: true })
      .mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const { el, harness, settle, emit } = await open();
    const main = el.closest('main')!;
    const scroll = layout(main, { height: 3600 });
    const sidebar = el.querySelector('aside')!;
    sidebar.style.position = 'sticky';
    sidebar.scrollTop = 140;
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: this.id === 'tk-summary' ? 1900 - main.scrollTop : 0 } as DOMRect;
    });
    try {
      expect(main.scrollTop).toBe(0);
      finish({ items: [item(10, 'text', { text: 'All checks passed.' })], seq: 10, more: false });
      await settle();
      expect(main.scrollTop).toBeCloseTo(1900 - 800 / 3);
      expect(sidebar.scrollTop).toBe(0);
      expect(document.activeElement?.id).not.toBe('tk-review-t');

      scroll(125);
      api['runItems'].mockResolvedValueOnce({ items: [item(11, 'text', { text: 'Additional context.' })], seq: 11, more: false });
      emit('development.run', { runId: 'run_1', state: 'idle', seq: 11 });
      await settle();
      expect(main.scrollTop).toBe(125);

      await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-311#tk-review', TaskPage);
      await settle();
      expect(document.activeElement?.id).toBe('tk-review-t');
    } finally {
      bounds.mockRestore();
    }
  });

  it('leaves a reader in place during a slow review load, then opens the next stacked review at Hand off', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle' }), run({ id: 'run_2', key: 'PAY-312', state: 'ready' })]);
    let finish!: (value: unknown) => void;
    api['runItems'].mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const { el, harness, settle } = await open('/tasks/task?connection=tc_1&key=PAY-311#tk-review');
    const main = el.closest('main')!;
    const scroll = layout(main, { height: 3600 });
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: this.matches('aside.gw-split__list') ? 2200 - main.scrollTop : 0 } as DOMRect;
    });
    try {
      main.dispatchEvent(new Event('wheel'));
      scroll(80);
      finish({ items: ITEMS, seq: 9, more: false });
      await settle();
      expect(main.scrollTop).toBe(80);
      expect(document.activeElement?.id).not.toBe('tk-review-t');

      api['runItems'].mockResolvedValueOnce({ items: [], seq: 0, more: false });
      await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-312', TaskPage);
      await settle();
      expect(main.scrollTop).toBe(1800);
    } finally {
      bounds.mockRestore();
    }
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
    expect(steps()[1]).toBe('current');
    expect(text('[aria-labelledby="tk-plan-t"] [aria-current="step"]')).toBe(
      'Choose the retry limit, waiting for your approval',
    );
    expect(Array.from(el.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Interrupt')).toBe(false);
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

  it('clears the previous task’s review errors while the new review loads', async () => {
    api['runs'].mockResolvedValue([idle(), idle({ id: 'run_2', key: 'ORD-483' })]);
    const read = (id: string) => id === 'run_1'
      ? Promise.reject(new Error('Worktree unavailable'))
      : new Promise(() => undefined);
    api['runDiff'].mockImplementation(read);
    api['handOffPlan'].mockImplementation(read);
    const { harness, el, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('aside [role="alert"]')?.textContent).toContain('The changes didn’t load');
    expect(el.textContent).toContain('The hand-off can’t be prepared');
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=ORD-483', TaskPage);
    await settle();
    expect(el.textContent).not.toContain('The changes didn’t load');
    expect(el.textContent).not.toContain('The hand-off can’t be prepared');
  });

  it('marks a file in a protected place in the list and in its diff', async () => {
    const protectedFile = { ...DIFF.files[1], protectedPlace: true };
    api['runDiff'].mockResolvedValue({
      ...DIFF,
      files: [DIFF.files[0], protectedFile],
    });
    api['runFileDiff'].mockResolvedValue({ file: protectedFile, diff: TEST_PATCH, truncated: false, masked: 0 });
    const { el, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const panel = el.querySelector('#tk-review gw-run-changes')!;
    const row = panel.querySelector('[aria-label="Changed files"] li:nth-child(2) button')!;
    expect(row.textContent).toContain('Protected');
    await click(row);
    expect(panel.querySelector('dialog[open]')?.textContent).toContain('Protected');
    expect(api['runFileDiff']).toHaveBeenCalledWith('run_1', protectedFile.path, DIFF.treeSha);
  });

  it('shows the summary once at the end of the chat, and one Review card with the changes and Hand off', async () => {
    const { el, text, button, click, steps } = await open(
      '/tasks/task?connection=tc_1&key=ORD-482#tk-review',
    );
    expect(steps().slice(1, 3)).toEqual(['complete', 'current']);
    expect(document.activeElement?.id).toBe('tk-review-t');
    const history = el.querySelector('ol[gwRunTimeline]')!;
    const summary = 'Retries now back off 3 times. Tests pass.';
    expect(history.lastElementChild?.id).toBe('tk-summary');
    expect(text('#tk-summary gw-chat-markdown', history)).toBe(summary);
    expect(text('#tk-summary time', history)).toBe('12:23');
    expect(text('#tk-summary', history)).toMatch(/unverified/i);
    expect([...el.querySelectorAll('gw-chat-markdown')].filter(node => node.textContent?.includes('Retries now back off'))).toHaveLength(1);
    // The next messages the summary suggests; Hand off is the Review card's own action.
    const next = history.querySelector('#tk-summary [role="group"]')!;
    expect([...next.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Test the changes', 'Prepare a walkthrough']);

    const review = el.querySelector('aside')!.firstElementChild!;
    expect(review.id).toBe('tk-review');
    expect(text('.gw-card__description', review)).toBe('Claude Code finished at 12:23.');
    expect(text('#tk-changes-t', review)).toBe('Changes · 2 files, +14 −3');
    expect(review.querySelectorAll('[aria-label="Changed files"] li')).toHaveLength(2);
    expect(button('View diff', review)).not.toBeNull();
    expect([...review.querySelectorAll('.gw-btn--primary')].map((b) => b.textContent?.trim())).toEqual(['Hand off ORD-482']);
    // The rest of what can be done waits under More actions.
    for (const label of ['Open in Cursor', 'Discard run', 'Copy ticket key']) {
      expect(button(label, el.querySelector('#tk-more')!), label).not.toBeNull();
    }
    // Switch agent says how it differs from Start another run.
    expect(text('[aria-controls="tk-switch"] .gw-menu__hint', el.querySelector('#tk-more')!)).toBe('Another agent goes on with this run, in its worktree');
    // The plan is done with: it folds away.
    const plan = el.querySelector<HTMLElement>('#tk-plan')!;
    expect(plan.hidden).toBe(true);
    await click(button('Steps of the plan'));
    expect(plan.hidden).toBe(false);
    expect(text('[aria-labelledby="tk-run-t"] .gw-card__description')).toBe('Claude Code · Personal, ran 18 min, until 12:23');

    expect(api['handOffPlan']).toHaveBeenCalledWith('run_1');
    // The message box sticks in every stage; on review it asks for changes.
    const composer = el.querySelector('form[gwRunComposer]')!;
    expect(composer.classList).toContain('gw-composer--sticky');
    expect(composer.getAttribute('aria-label')).toBe('Ask Claude Code for changes');

    expect(history.closest('[hidden]')).toBeNull();
    expect(history.textContent).toContain('Retries now back off 3 times.');
    const dialog = el.querySelector<HTMLDialogElement>('#tk-handoff')!;
    expect(dialog.open).toBe(false);
    await click(button('Hand off ORD-482', review));
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tk-ho-how-gaterook')!.checked).toBe(true);
    await click(button('Hand off ORD-482', dialog));
    expect(api['handOff']).toHaveBeenCalledWith(
      'run_1',
      expect.objectContaining({ headSha: 'def456' }),
    );
    expect(api['runs']).toHaveBeenCalledTimes(2);
    expect(dialog.open).toBe(false);
  });

  const originRepo = {
    id: 'repo', folderDisplay: 'payments-api', branch: PLAN.branch, baseBranch: 'main',
    repository: PLAN.repository, pullRequestVia: 'cli' as const, pullRequestUrl: null, changed: true, localMergeChanged: true,
    pushDestinations: ['https://github.com/alex/payments-fork.git'], targetBranches: { main: 'abc123', 'release/v2': 'def123' },
    localTargetBranches: { develop: 'abc456', 'release/v2': 'def456' },
  };

  /** Opens Hand off from the Review card and, unless GateRook's own way is wanted, asks the agent instead. */
  async function handOff(page: Awaited<ReturnType<typeof open>>, how?: 'agent-pr' | 'merge') {
    await page.click(page.button('Hand off ORD-482'));
    const dialog = page.el.querySelector<HTMLDialogElement>('#tk-handoff')!;
    if (how) await page.click(dialog.querySelector('#tk-ho-how-' + how));
    const label = how === 'merge' ? 'Merge' : how ? 'Ask Claude Code' : 'Hand off ORD-482';
    return { dialog, send: () => page.button(label, dialog)! };
  }

  it('reads the ticket again after the hand-off, so the status it moved the ticket to shows without a reload', async () => {
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482#tk-review');
    expect(page.text('.gw-page-header__meta .gw-badge')).toBe('In Progress');
    const reads = api['issue'].mock.calls.length;
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'In Review' });
    const { send } = await handOff(page);
    await page.click(send());
    expect(api['issue']).toHaveBeenCalledTimes(reads + 1);
    expect(page.text('.gw-page-header__meta .gw-badge')).toBe('In Review');
  });

  it.each(['merge', 'pr'] as const)('sends the chosen %s target and closes Hand off', async action => {
    api['handOffPlan'].mockResolvedValue({
      ...PLAN, warnings: ['The diff masks a secret.'], repositories: [{
        ...originRepo, pullRequestVia: null,
        localTargetBranches: { ...originRepo.localTargetBranches, '2026': '789abc', 'release/v1': 'aaa111' },
        localTargetBranchOrder: ['develop', '2026', 'release/v2', 'release/v1'],
        targetBranches: { ...originRepo.targetBranches, '2026': '789def', 'release/v1': 'bbb111' },
        targetBranchOrder: ['main', '2026', 'release/v1', 'release/v2'],
      }],
    });
    api['runs'].mockResolvedValue([idle({ agentGeneration: 2 })]);
    api['publishWithAgent'].mockResolvedValue({ run: idle({ state: 'working', agentGeneration: 2 }), warnings: [] });
    api['mergeLocally'].mockResolvedValue({ run: idle({ agentGeneration: 2 }), merges: [{ id: 'repo', folderDisplay:
      'payments-api', branch: PLAN.branch, target: 'release/v2', sha: 'aaa999', checkout: '~/src/payments-api', conflicts: [] }] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { el, click, text, settle } = page;
    const { dialog } = await handOff(page);
    const send = () => page.button(action === 'merge' ? 'Merge' : 'Ask Claude Code', dialog)!;
    // GateRook's own way says what the plan warns about.
    expect(text('form[gwRunHandOff] .gw-alert--warning', dialog)).toContain('The diff masks a secret.');
    await click(dialog.querySelector(action === 'merge' ? '#tk-ho-how-merge' : '#tk-ho-how-agent-pr'));
    expect(dialog.textContent).not.toContain('The diff masks a secret.');
    const field = dialog.querySelector<HTMLInputElement>(`#tk-review-${action}-targets-0`)!;
    expect(text(`label[for="${field.id}"]`, dialog)).toBe('Into');
    const hint = text(`#${field.id}-h`, dialog);
    if (action === 'pr') {
      expect(hint).toContain(`pushes ${PLAN.branch} to ${originRepo.pushDestinations[0]}`);
      expect(hint).toContain('opens the pull request on ' + originRepo.repository);
    } else {
      expect(hint).toContain(`commits the task's work on ${PLAN.branch} and merges it into this branch`);
      expect(hint).not.toContain('pushes');
    }
    const branches = () => [...dialog.querySelectorAll<HTMLElement>(`#${field.id}-options [role="option"]`)].map(row => row.textContent?.trim());
    const releases = action === 'merge' ? ['release/v2', 'release/v1'] : ['release/v1', 'release/v2'];
    // The most recent target first, and chosen until the person picks another.
    expect(branches()).toEqual([action === 'merge' ? 'develop' : 'main', '2026', ...releases]);
    expect(field.value).toBe(action === 'merge' ? 'develop' : 'main');
    field.value = 'RELEASE';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(branches()).toEqual(releases);
    expect(send().getAttribute('aria-disabled')).toBe('true');
    await click(dialog.querySelector(`#${field.id}-options [data-value="release/v2"]`));
    expect(field.value).toBe('release/v2');
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    await click(send());
    if (action === 'pr') {
      expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
        action, agentGeneration: 2, headSha: PLAN.headSha, treeSha: PLAN.treeSha,
        targets: { repo: { branch: 'release/v2', sha: 'def123' } },
      });
      // The agent's turn starts: the page returns to Work.
      expect(el.querySelector('#tk-review')).toBeNull();
      expect(document.activeElement?.id).toBe('tk-reply-text');
    } else {
      // GateRook merges itself; the agent gets no message.
      expect(api['mergeLocally']).toHaveBeenCalledExactlyOnceWith('run_1', {
        headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha, targets: { repo: { branch: 'release/v2', sha: 'def456' } },
      });
      expect(api['publishWithAgent']).not.toHaveBeenCalled();
      expect(page.lastToast()).toMatchObject({ tone: 'success', title: 'Merged into release/v2' });
      expect(page.lastToast()?.body).toContain('The checkout in ~/src/payments-api moved with it.');
    }
    expect(api['handOff']).not.toHaveBeenCalled();
    expect(dialog.open).toBe(false);
  });

  it('offers to bring a conflicting target into the task and keeps Hand off open', async () => {
    api['handOffPlan'].mockResolvedValue({ ...PLAN, repositories: [originRepo] });
    api['mergeLocally'].mockResolvedValue({ run: idle(), merges: [{ id: 'repo', folderDisplay: 'payments-api',
      branch: PLAN.branch, target: 'develop', sha: null, checkout: null, conflicts: ['src/refunds.ts'] }] });
    api['bringIn'].mockResolvedValue({ run: idle(), id: 'repo', target: 'develop', sha: null, conflicts: ['src/refunds.ts'] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { dialog, send } = await handOff(page, 'merge');
    await page.click(send());
    const toast = page.lastToast()!;
    expect(toast).toMatchObject({ tone: 'warning', title: 'Nothing merged into develop' });
    expect(toast.body).toContain('conflict with develop in src/refunds.ts');
    expect(toast.actions[0].label).toBe('Bring develop into the task');
    expect(dialog.open).toBe(true);
    const plans = api['handOffPlan'].mock.calls.length;
    toast.actions[0].onClick!();
    await page.settle();
    expect(api['bringIn']).toHaveBeenCalledExactlyOnceWith('run_1', { repository: 'repo', branch: 'develop', sha: 'abc456' });
    expect(page.lastToast()).toMatchObject({ tone: 'warning', title: 'develop is in the task, with conflicts' });
    expect(api['handOffPlan'].mock.calls.length).toBeGreaterThan(plans);
  });

  it('clears the branch search on Escape and submits the keyboard selection', async () => {
    api['handOffPlan'].mockResolvedValue({ ...PLAN, repositories: [originRepo] });
    api['mergeLocally'].mockResolvedValue({ run: idle(), merges: [] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { click, settle, text } = page;
    const { dialog, send } = await handOff(page, 'merge');
    const field = dialog.querySelector<HTMLInputElement>('#tk-review-merge-targets-0')!;
    const panel = dialog.querySelector<HTMLElement>('#tk-review-merge-targets-0-options')!;
    const press = async (key: string) => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await settle();
    };
    field.value = 'missing-branch';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(panel.querySelector('[role="option"]')).toBeNull();
    expect(panel.textContent).toContain('No matches.');
    expect(send().getAttribute('aria-disabled')).toBe('true');
    expect(text('#' + send().getAttribute('aria-describedby'), dialog)).toBe('Select a branch from the list.');
    await press('Enter');
    expect(api['mergeLocally']).not.toHaveBeenCalled();
    await press('Escape');
    expect(panel.hidden).toBe(true);
    expect(dialog.open).toBe(true);
    expect(field.value).toBe('develop');
    await press('ArrowDown');
    await press('ArrowDown');
    expect(document.getElementById(field.getAttribute('aria-activedescendant')!)?.textContent?.trim()).toBe('release/v2');
    await press('Enter');
    expect(field.value).toBe('release/v2');
    await click(send());
    expect(api['mergeLocally']).toHaveBeenCalledExactlyOnceWith('run_1', {
      headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha, targets: { repo: { branch: 'release/v2', sha: 'def456' } },
    });
  });

  it('sends distinct merge targets for changed repositories and reads a fresh plan after a conflict', async () => {
    api['handOffPlan'].mockResolvedValue({ ...PLAN, warnings: ['The diff masks a secret.'], repositories: [{
      ...originRepo, localTargetBranches: { ...originRepo.localTargetBranches, '2026': 'abc789' },
      localTargetBranchOrder: ['develop', '2026', 'release/v2'],
    }, {
      ...originRepo, id: 'web', repository: 'acme/web', folderDisplay: 'web', localTargetBranches: { develop: 'def111' },
    }, { ...originRepo, id: 'manual', changed: false, localMergeChanged: false, localTargetBranches: {} }] });
    let reject!: (error: unknown) => void;
    api['mergeLocally'].mockImplementation(() => new Promise((_, no) => { reject = no; }));
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { el, click, settle, text, lastToast } = page;
    const { dialog, send } = await handOff(page, 'merge');
    expect(dialog.textContent).not.toContain('The diff masks a secret.');
    const fields = [...dialog.querySelectorAll<HTMLInputElement>('[role="combobox"]')];
    expect(fields.map((f) => text(`label[for="${f.id}"]`, dialog))).toEqual(['Into · payments-api', 'Into · web']);
    expect(fields.map((f) => f.value)).toEqual(['develop', 'develop']);
    expect([...dialog.querySelectorAll(`#${fields[0].id}-options [role="option"]`)].map((o) => o.getAttribute('data-value')))
      .toEqual(['develop', '2026', 'release/v2']);
    await click(dialog.querySelector(`#${fields[0].id}-options [data-value="release/v2"]`));
    send().click();
    send().click();
    await settle();
    expect(api['mergeLocally']).toHaveBeenCalledExactlyOnceWith('run_1', {
      headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha,
      targets: { repo: { branch: 'release/v2', sha: 'def456' }, web: { branch: 'develop', sha: 'def111' } },
    });
    expect(send().getAttribute('aria-disabled')).toBe('true');
    reject(new ApiError('conflict', 409, { title: 'Branch changed', detail: 'Review the target again.' }));
    await settle();
    expect(lastToast()?.title).toBe('Branch changed');
    expect(api['handOffPlan'].mock.calls.length).toBeGreaterThan(1);
    expect(send().getAttribute('aria-disabled')).toBeNull();
    expect(dialog.open).toBe(true);
    expect(el.querySelector('#tk-review')).not.toBeNull();
  });

  it('offers a local merge when the repository has no remote to publish to', async () => {
    api['handOffPlan'].mockResolvedValue({
      ...PLAN, problems: ['No origin configured.'],
      repositories: [{ ...originRepo, repository: null, targetBranches: {}, pushDestinations: [] }],
    });
    api['mergeLocally'].mockResolvedValue({ run: idle(), merges: [] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { click, text } = page;
    const { dialog, send } = await handOff(page);
    expect(send().getAttribute('aria-disabled')).toBe('true');
    await click(dialog.querySelector('#tk-ho-how-agent-pr'));
    expect(page.button('Ask Claude Code', dialog)!.getAttribute('aria-disabled')).toBe('true');
    expect(text('#tk-review-pr-targets-reason', dialog)).toBe('No origin configured.');
    await click(dialog.querySelector('#tk-ho-how-merge'));
    expect(dialog.querySelector<HTMLInputElement>('#tk-review-merge-targets-0')!.value).toBe('develop');
    await click(page.button('Merge', dialog));
    expect(api['mergeLocally']).toHaveBeenCalledExactlyOnceWith('run_1', {
      headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha, targets: { repo: { branch: 'develop', sha: 'abc456' } },
    });
  });

  it('keeps merge unavailable when only remote target branches are available', async () => {
    api['handOffPlan'].mockResolvedValue({ ...PLAN, repositories: [{ ...originRepo, localTargetBranches: {} }] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { click, text } = page;
    const { dialog, send } = await handOff(page, 'merge');
    expect(send().getAttribute('aria-disabled')).toBe('true');
    expect(text('#tk-review-merge-targets-reason', dialog)).toBe('No target branches are available for payments-api.');
    expect(dialog.querySelector('#tk-review-merge-targets-0-options [role="option"]')).toBeNull();
    await click(dialog.querySelector('#tk-ho-how-agent-pr'));
    expect(page.button('Ask Claude Code', dialog)!.getAttribute('aria-disabled')).toBeNull();
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('keeps the local targets available after the task branch was handed off', async () => {
    api['handOffPlan'].mockResolvedValue({
      ...PLAN, problems: ['Nothing to hand off.'], repositories: [{ ...originRepo, changed: false }],
    });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { dialog, send } = await handOff(page, 'merge');
    expect(dialog.querySelector('#tk-review-merge-targets-0-options [data-value="develop"]')).not.toBeNull();
    expect(send().getAttribute('aria-disabled')).toBeNull();
    await page.click(dialog.querySelector('#tk-ho-how-agent-pr'));
    expect(page.button('Ask Claude Code', dialog)!.getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps the agent’s pull request unavailable in plan-only mode, but not GateRook’s merge', async () => {
    api['runs'].mockResolvedValue([idle({ mode: 'plan' })]);
    api['handOffPlan'].mockResolvedValue({ ...PLAN, repositories: [originRepo] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { dialog, send } = await handOff(page, 'agent-pr');
    expect(send().getAttribute('aria-disabled')).toBe('true');
    expect(page.text('#tk-review-pr-targets-reason', dialog)).toBe('Plan only mode cannot change branches.');
    await page.click(send());
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    await page.click(dialog.querySelector('#tk-ho-how-merge'));
    expect(page.button('Merge', dialog)!.getAttribute('aria-disabled')).toBeNull();
  });

  it('puts a suggested message in the draft, and Hand off takes the agent’s pull request target once its plan is read', async () => {
    let providePlan!: (plan: HandOffPlan) => void;
    api['handOffPlan'].mockImplementation(() => new Promise<HandOffPlan>(resolve => { providePlan = resolve; }));
    const actions = [
      { kind: 'test', label: 'Test refund retries', prompt: 'Run npm test -- refunds and report failures.' },
      { kind: 'demo', label: 'Try a failed refund', prompt: 'Walk through a failed refund in the payments demo.' },
      { kind: 'handoff', label: 'Prepare the refund PR', prompt: 'Review the pull request into master.', target: 'master' },
    ];
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      ...finished, item(8, 'user', { text: 'Check the retry cap.' }),
      item(9, 'text', { text: 'The cap is three.', reviewActions: actions }),
      item(10, 'usage', { inputTokens: 150 }),
      item(11, 'plan', { steps: [{ text: 'Check retry cap', status: 'completed' }] }),
    ], seq: 11, more: false });
    const { el, text, button, click, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(text('#tk-summary gw-chat-markdown')).toBe('The cap is three.');
    const next = el.querySelector('#tk-summary [role="group"]')!;
    expect(next.getAttribute('aria-label')).toBe('Next messages suggested by Claude Code');
    expect([...next.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Test refund retries', 'Try a failed refund']);
    const draft = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    draft.value = 'Use the test account.';
    draft.dispatchEvent(new Event('input'));
    await click(button('Test refund retries'));
    await click(button('Test refund retries'));
    expect(document.activeElement).toBe(draft);
    expect(draft.value).toBe('Use the test account.\n\n' + actions[0].prompt);
    await click(button('Try a failed refund'));
    expect(draft.value).toContain(actions[1].prompt);

    await click(button('Hand off ORD-482'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-handoff')!;
    expect(dialog.open).toBe(true);
    expect(text('[role="status"]', dialog)).toBe('Loading hand-off options…');
    providePlan({ ...PLAN, repositories: [{
      id: 'repo', folderDisplay: 'payments-api', branch: PLAN.branch, baseBranch: 'develop',
      repository: PLAN.repository, pullRequestVia: 'cli', pullRequestUrl: null, changed: true, defaultTarget: 'master',
    }] });
    await settle();
    expect(dialog.querySelector<HTMLSelectElement>('form[gwRunHandOff] label.gw-field select')!.value).toBe('master');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(api['handOff']).not.toHaveBeenCalled();
  });

  it('routes a preview-branch demo to the reviewed hand-off form', async () => {
    api['handOffPlan'].mockResolvedValue({ ...PLAN, baseBranch: 'develop', repositories: [{
      id: 'repo', folderDisplay: 'payments-api', branch: PLAN.branch, baseBranch: 'develop',
      repository: PLAN.repository, pullRequestVia: 'cli', pullRequestUrl: null, changed: true, defaultTarget: 'main',
      suggestedTargets: ['demo'],
    }] });
    const reviewActions = [
      { kind: 'test', label: 'Run refund tests', prompt: 'Run the refund test suite.' },
      { kind: 'demo', label: 'Try the refund preview', prompt: 'Review a pull request into the demo branch for testing.', target: 'demo' },
      { kind: 'handoff', label: 'Prepare the main PR', prompt: 'Review a pull request into main.', target: 'main' },
    ];
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      ...finished, item(8, 'text', { text: 'Refund retries are ready to test.', reviewActions }),
    ], seq: 8, more: false });
    const { el, button, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const dialog = el.querySelector<HTMLDialogElement>('#tk-handoff')!;
    const target = () => dialog.querySelector<HTMLSelectElement>('form[gwRunHandOff] label.gw-field select')!;
    await click(button('Hand off ORD-482'));
    expect(target().value).toBe('main');
    await click(dialog.querySelector('button[aria-label="Close"]'));
    expect(dialog.open).toBe(false);
    await click(button('Try the refund preview'));
    expect(dialog.open).toBe(true);
    expect(target().value).toBe('demo');
    expect(el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!.value).toBe('');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(api['handOff']).not.toHaveBeenCalled();
  });

  it('leaves out prior replies when the current turn ends without a final answer', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      ...finished, item(8, 'user', { text: 'Check the retry cap.' }), item(9, 'plan', { steps: [] }),
    ], seq: 9, more: false });
    const { el, text } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('#tk-summary gw-chat-markdown')).toBeNull();
    expect(text('#tk-summary')).toContain('without a final summary');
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
    const summary = 'The refund test fails.\nNext step: check rounding in the webhook.';
    api['switchContext'].mockResolvedValue({ text: summary, digest: 'previewed-summary' });
    const limited = [...ITEMS.slice(0, 6), item(8, 'usage', { limitReached: true, limitScope: 'account' })];
    api['runs'].mockResolvedValue([source]);
    api['runItems'].mockResolvedValue({ items: limited, seq: 8, more: false });
    api['agents'].mockResolvedValue(AGENTS.map(a => a.id === 'codex'
      ? { ...a, accounts: a.accounts.map(acc => ({ ...acc, signIn: 'signedIn' })) } : a));
    const { el, click, button, text, settle, steps } = await open();
    expect(text('#tk-usage-limit .gw-alert__title')).toBe('Claude Code reached its account usage limit');
    await click(button('Switch agent', el.querySelector('#tk-usage-limit')!));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    const choose = dialog.querySelector('select')!;
    expect(dialog.querySelector<HTMLInputElement>('#tk-switch-include')!.checked).toBe(true);
    const details = dialog.querySelector('details')!;
    await click(details.querySelector('summary'));
    expect(details.open).toBe(true);
    expect(details.querySelector('p')!.textContent).toBe(summary);
    expect([...choose.options].map(o => o.value)).toEqual(['', 'ac_cc_1', 'ac_cx_1']);
    expect(button('Switch agent', dialog)!.getAttribute('aria-disabled')).toBe('true');
    await click(button('Cancel', dialog));
    expect(api['switchAgent']).not.toHaveBeenCalled();
    const opener = button('Switch agent', el.querySelector('#tk-usage-limit')!)!;
    opener.focus();
    await click(opener);
    const select = dialog.querySelector('select')!;
    select.value = 'ac_cx_1';
    select.dispatchEvent(new Event('change'));
    await settle();
    const target = run({ state: 'idle', agent: 'codex', accountId: 'ac_cx_1', version: 4,
      agentGeneration: 1, needsContext: true });
    api['switchAgent'].mockImplementation(async () => {
      api['runs'].mockRejectedValueOnce(new Error('Temporary refresh failure')).mockResolvedValue([target]);
      api['runItems'].mockResolvedValue({ seq: 9, more: false, items: [item(9, 'agent-switch', {
        fromAgent: source.agent, fromAccountId: source.accountId, agent: target.agent, accountId: target.accountId,
      })] });
      return target;
    });
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).toHaveBeenCalledExactlyOnceWith(source, 'codex', 'ac_cx_1', 'previewed-summary', false);
    expect(dialog.open).toBe(false);
    expect(el.querySelector('#tk-usage-limit')).toBeNull();
    expect(el.querySelector('form[aria-label="Message Codex"]')).not.toBeNull();
    expect(steps()[1]).toBe('current');
    expect(text('.gw-timeline__meta')).toContain('Claude Code · Personal');
    const titles = [...el.querySelectorAll('.gw-timeline__title')].map(t => t.textContent?.trim());
    expect(titles).toContain('Claude Code');
    expect(titles).toContain('You switched to Codex · Work.');
    const composer = el.querySelector('form[aria-label="Message Codex"]')!;
    expect(opener.isConnected).toBe(false);
    expect(document.activeElement).toBe(button('Continue in Codex?', composer));
    expect(api['sendMessage']).not.toHaveBeenCalled();
    const continued = { ...target, state: 'working', needsContext: false };
    api['sendMessage'].mockResolvedValue({ run: continued, masked: 0, warnings: [], queued: false });
    api['runs'].mockResolvedValue([continued]);
    await click(button('Continue in Codex?', composer));
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(target.id, expect.any(String), [], 1, { onlyAfterSwitch: true, resumeIfNeeded: false });
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(button('Continue in Codex?')).toBeNull();
  });

  it('preserves a user’s focus when the new agent takes time to become ready', async () => {
    const source = run({ state: 'stopped' });
    const target = run({ state: 'starting', version: 4, accountId: 'ac_cc_1', agentGeneration: 1, needsContext: true });
    api['runs'].mockResolvedValue([source]);
    api['switchAgent'].mockImplementation(async () => {
      api['runs'].mockResolvedValue([target]);
      return target;
    });
    const { el, click, button, settle } = await open();
    await click(el.querySelector('#tk-more [aria-controls="tk-switch"]'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    const select = dialog.querySelector('select')!;
    select.value = target.accountId;
    select.dispatchEvent(new Event('change'));
    await settle();
    await click(button('Switch agent', dialog));
    expect(button('Continue in Claude Code?')).toBeNull();
    const picker = el.querySelector<HTMLElement>('#tk-reply [aria-controls="tk-reply-agent"]')!;
    expect(picker.getAttribute('aria-disabled')).toBe('true');
    await click(picker);
    expect(picker.getAttribute('aria-expanded')).toBe('false');
    const input = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    input.focus();
    api['runs'].mockResolvedValue([{ ...target, state: 'idle', version: 5 }]);
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(button('Continue in Claude Code?')).not.toBeNull();
    expect(picker.getAttribute('aria-disabled')).not.toBe('true');
    expect(document.activeElement).toBe(input);
  });

  it('reloads a changed summary for another confirmation and ignores late previews from a closed dialog', async () => {
    const source = run({ state: 'stopped' });
    api['runs'].mockResolvedValue([source]);
    let finish!: (context: { text: string; digest: string }) => void;
    api['switchContext'].mockReturnValueOnce(new Promise(resolve => finish = resolve))
      .mockResolvedValueOnce({ text: 'First review', digest: 'first' })
      .mockResolvedValueOnce({ text: 'New information', digest: 'updated' });
    api['switchAgent'].mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'Conversation changed' }))
      .mockResolvedValueOnce(run());
    const { el, click, button, settle } = await open();
    await click(el.querySelector('#tk-more [aria-controls="tk-switch"]'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    await click(button('Cancel', dialog));
    await click(el.querySelector('#tk-more [aria-controls="tk-switch"]'));
    finish({ text: 'Old dialog', digest: 'stale' });
    await settle();
    const choose = dialog.querySelector('select')!;
    choose.value = 'ac_cc_1';
    choose.dispatchEvent(new Event('change'));
    await settle();
    expect(dialog.querySelector('.switch-summary')?.textContent).toBe('First review');
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).toHaveBeenCalledExactlyOnceWith(source, 'claude-code', 'ac_cc_1', 'first', false);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('.switch-summary')?.textContent).toBe('New information');
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).toHaveBeenLastCalledWith(source, 'claude-code', 'ac_cc_1', 'updated', false);
  });

  it('allows an explicit switch without context when a preview is unavailable', async () => {
    const source = run({ state: 'stopped' });
    api['runs'].mockResolvedValue([source]);
    api['switchContext'].mockRejectedValue(new Error('Unavailable'));
    api['switchAgent'].mockResolvedValue(run());
    const { el, click, button, settle } = await open();
    await click(el.querySelector('#tk-more [aria-controls="tk-switch"]'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    const choose = dialog.querySelector('select')!;
    choose.value = 'ac_cc_1';
    choose.dispatchEvent(new Event('change'));
    await settle();
    await click(button('Retry summary', dialog));
    expect(api['switchContext']).toHaveBeenCalledTimes(2);
    expect(button('Switch agent', dialog)!.getAttribute('aria-disabled')).toBe('true');
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).not.toHaveBeenCalled();
    await click(dialog.querySelector('#tk-switch-include'));
    await click(button('Switch agent', dialog));
    expect(api['switchAgent']).toHaveBeenCalledExactlyOnceWith(source, 'claude-code', 'ac_cc_1', undefined, false);
  });

  it('opens the composer for a switched agent while the timeline still shows the previous agent’s question', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', agent: 'codex', accountId: 'ac_cx_1',
      agentGeneration: 1, needsContext: true })]);
    const { el, button } = await open();
    const composer = el.querySelector('form[aria-label="Message Codex"]')!;
    expect(button('Continue in Codex?', composer)).not.toBeNull();
    expect(document.activeElement).not.toBe(button('Continue in Codex?', composer));
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('refuses a stale choice and exposes sign-in requirements in the account picker', async () => {
    api['runs'].mockResolvedValue([run({ state: 'stopped' })]);
    const { el, click, button, settle } = await open();
    await click(el.querySelector('#tk-more [aria-controls="tk-switch"]'));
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
    expect(el.querySelector('form.gw-composer textarea')).not.toBeNull();
    await click(button('Continue run'));
    expect(api['resumeRun']).toHaveBeenCalledWith('run_1', false);
    expect(lastToast()).toMatchObject({
      title: 'Run continued',
      body: 'Claude Code picks up the same conversation.',
    });
  });

  it.each(['interrupted', 'ready', 'failed', 'handed-off', 'stopped'] as const)(
    'keeps the draft and sends a follow-up directly to the same %s run', async state => {
      const source = run({ agentGeneration: 2 });
      api['runs'].mockResolvedValue([source]);
      api['runItems'].mockResolvedValue({ runId: source.id, items: ITEMS.filter(i => i.kind !== 'question'), seq: 9, more: false });
      const { el, steps, text, settle, lastToast } = await open();
      const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      box.value = 'Test the follow-up.';
      box.dispatchEvent(new Event('input'));
      box.focus();
      api['runs'].mockResolvedValue([{ ...source, state }]);
      await TestBed.inject(DevelopmentStore).refreshRuns();
      await settle();

      expect(el.querySelector('ol.gw-timeline')?.closest('[hidden]')).toBeNull();
      expect(el.querySelector('#tk-reply-text')).toBe(box);
      expect(document.activeElement).toBe(box);
      expect(box.value).toBe('Test the follow-up.');
      expect(el.querySelector('#tk-reply-mode')).toBeNull();
      if (state === 'interrupted') {
        expect(text('.gw-alert__title')).toBe('The agent session ended');
        expect(steps()[1]).toBe('current');
      }
      if (state === 'ready') {
        expect(steps()[2]).toBe('current');
        expect(el.querySelector('ol[gwRunTimeline] #tk-summary')).not.toBeNull();
        expect(el.querySelector('aside #tk-review')).not.toBeNull();
        expect(api['handOffPlan']).toHaveBeenCalledWith(source.id);
        expect(el.textContent).not.toContain('The run was interrupted');
      }

      expect(api['sendMessage']).not.toHaveBeenCalled();
      api['sendMessage'].mockResolvedValue({ run: { ...source, state: 'starting' }, queued: true });
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await settle();
      expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(
        source.id, 'Test the follow-up.', [], 2, { onlyAfterSwitch: false, resumeIfNeeded: true },
      );
      expect(api['answer']).not.toHaveBeenCalled();
      expect(api['resumeRun']).not.toHaveBeenCalled();
      expect(lastToast()?.body).toBe('Claude Code is continuing PAY-311 with your message.');
      expect(box.value).toBe('');
    },
  );

  it('opens a switched agent’s first message after its session ended with the worktree ready', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready', needsContext: true, agentGeneration: 2 })]);
    const { el, button, steps } = await open();
    expect(steps()[1]).toBe('current');
    expect(el.querySelector('form[aria-label="Message Claude Code"]')).not.toBeNull();
    expect(el.querySelector('#tk-review')).toBeNull();
    expect(button('Stop run', el.querySelector('.gw-page-header__actions')!)).toBeNull();
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('uses the card header’s bottom padding while the conversation is empty', async () => {
    api['runs'].mockResolvedValue([run({ state: 'stopped' })]);
    api['runItems'].mockResolvedValue({ items: [], seq: 0, more: false });
    const { el, settle, emit } = await open();
    const card = el.querySelector('[aria-labelledby="tk-chat-t"]')!;
    expect(card.lastElementChild?.classList).toContain('gw-card__header');
    api['runItems'].mockResolvedValue({ items: [item(1, 'text', { text: 'A saved reply.' })], seq: 1, more: false });
    emit('development.run', { runId: 'run_1', seq: 1 });
    await settle();
    expect(card.lastElementChild?.classList).toContain('gw-card__body');
    expect(card.lastElementChild?.textContent).toContain('A saved reply.');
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
    const { el, text, steps, button, squash } = await open();
    expect(text('.gw-alert--danger')).toBe('The run failed The agent could not start.');
    // Not by colour alone: the step that failed has an x and says so.
    expect(steps()[1]).toBe('error');
    const failed = el.querySelector('.gw-stepper__step[data-state="error"]')!;
    expect(squash(failed.textContent)).toBe('Work, failed');
    expect(failed.getAttribute('aria-current')).toBe('step');
    expect(failed.querySelector('.gw-stepper__marker svg')).not.toBeNull();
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
    const { el, text, button, click, steps, squash } = await open();
    const card = el.querySelector('aside [aria-labelledby="tk-done-t"]')!;
    expect(text('#tk-done-t')).toBe('Handed off');
    expect([...card.querySelectorAll('[aria-label="What GateRook did"] li')].map((li) => squash(li.textContent))).toEqual([
      'Pushed gaterook/pay-311, done',
      'Commented on PAY-311, done',
    ]);
    expect(steps()).toEqual(['complete', 'complete', 'complete', 'complete']);
    // The plan is done with; the message box continues the run.
    expect(el.querySelector('[aria-labelledby="tk-plan-t"]')).toBeNull();
    expect(el.querySelector('form[gwRunComposer] textarea')).not.toBeNull();
    await click(button('Open the compare page', card));
    expect(desktop['openCompareUrl']).toHaveBeenCalledWith('run_1');
    expect(button('Continue run', el.querySelector('#tk-more')!)).not.toBeNull();

    await click(button('Discard run'));
    expect(text('#tk-discard .gw-dialog__body')).toBe(
      'gaterook/pay-311 stays on origin. The calls of the run stay in Activity.',
    );
    expect(el.querySelector('#tk-discard')).not.toBeNull();
  });

  it('a handed-off run links its pull request', async () => {
    api['runs'].mockResolvedValue([run({
      key: 'ORD-482', state: 'handed-off', endedAt: '2026-10-22T12:31:00Z',
      handoff: { ...HANDED_OFF.handoff, repositories: [{ id: 'repo', folderDisplay: 'orders-service', branch: 'gaterook/ord-482',
        commitSha: 'c0ffee', pullRequestUrl: 'https://github.com/acme/orders-service/pull/215', compareUrl: null, via: 'cli', pushed: true }] },
    })]);
    const { el, button, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const card = el.querySelector('aside [aria-labelledby="tk-done-t"]')!;
    await click(button('Open pull request #215 (opens in your browser)', card));
    expect(desktop['openCompareUrl']).toHaveBeenCalledWith('run_1', 'repo', 'pull-request');
  });

  it('a handed-off run without a pull request offers to open it, or GateRook’s merge of the pushed branch', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'handed-off', endedAt: '2026-10-22T12:31:00Z', prUrl: null, agentGeneration: 2,
      handoff: { ...HANDED_OFF.handoff, branch: 'gaterook/pay-311', pullRequestUrl: null, compareUrl: null, via: null },
    })]);
    api['handOffPlan'].mockResolvedValue({ ...PLAN, files: [], repositories: [{
      id: 'repo', folderDisplay: 'payments-api', branch: PLAN.branch, baseBranch: 'main', repository: PLAN.repository,
      pullRequestVia: 'cli', pullRequestUrl: null, changed: false, pullRequestPending: true,
      pushDestinations: ['github.com/acme/payments-api'], targetBranches: { main: 'abc123' },
      localMergeChanged: true, localTargetBranches: { develop: 'abc456' },
    }] });
    api['mergeLocally'].mockResolvedValue({ run: run({ state: 'handed-off' }), merges: [{ id: 'repo',
      folderDisplay: 'payments-api', branch: PLAN.branch, target: 'develop', sha: 'aaa999', checkout: null, conflicts: [] }] });
    const { el, text, button, click } = await open();
    const card = el.querySelector('aside [aria-labelledby="tk-done-t"]')!;
    expect(text('.gw-text-caption', card)).toBe('No pull request is open yet. The worktree stays until you discard the run.');
    await click(button('Merge or open a pull request', card));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-handoff')!;
    expect(dialog.open).toBe(true);
    expect(text('#tk-handoff-t', dialog)).toBe('Merge or open a pull request');
    expect(button('Open pull request', dialog)).not.toBeNull();
    // GateRook merges the handed-off branch; the agent stays stopped.
    await click(dialog.querySelector('#tk-ho-how-merge'));
    await click(button('Merge', dialog));
    expect(api['mergeLocally']).toHaveBeenCalledExactlyOnceWith('run_1', {
      headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha, targets: { repo: { branch: 'develop', sha: 'abc456' } },
    });
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    expect(dialog.open).toBe(false);
  });

  it('a run changed outside GateRook offers nothing to do', async () => {
    api['runs'].mockResolvedValue([run({ state: 'changed' })]);
    const { el, text, steps } = await open();
    expect(text('.gw-alert--danger')).toBe(
      "Changed outside GateRook This run was changed outside GateRook, so GateRook doesn't act on it. Its worktree stays where it is.",
    );
    // The stepper stands alone in the header's actions.
    expect([...el.querySelector('.gw-page-header__actions')!.children].map((c) => c.tagName)).toEqual(['OL']);
    expect(steps()).toEqual(['complete', 'error', 'upcoming', 'upcoming']);
    expect(el.querySelector('ol.gw-timeline')).toBeNull();
    expect(api['runDiff']).not.toHaveBeenCalled();
    expect(api['handOffPlan']).not.toHaveBeenCalled();
  });
});

describe('Task: several runs', () => {
  // Codex's run waits for review; Claude Code's, started a little later in a worktree of its own, was stopped.
  const first = run({ agent: 'codex', accountId: 'ac_cx_1', state: 'ready', createdAt: '2026-10-22T12:00:00Z', endedAt: '2026-10-22T12:20:00Z' });
  const second = run({
    id: 'run_2',
    accountId: 'ac_cc_1',
    state: 'stopped',
    branch: 'gaterook/pay-311-x2k4',
    worktree: '/Users/alex/code/payments-api/.worktrees/pay-311-2',
    worktreeDisplay: '~/code/payments-api/.worktrees/pay-311-2',
    createdAt: '2026-10-22T12:06:00Z',
    endedAt: '2026-10-22T12:19:00Z',
  });
  beforeEach(() => {
    api['runs'].mockResolvedValue([second, first]);
    api['runItems'].mockImplementation(async (id: string) => ({ runId: id, items: ITEMS, seq: 9, more: false }));
  });

  /** A tab's accessible name: its text without what assistive technology skips. */
  const name = (tab: Element) => {
    const copy = tab.cloneNode(true) as Element;
    copy.querySelectorAll('[aria-hidden="true"]').forEach((x) => x.remove());
    return copy.textContent!.replace(/\s+/g, ' ').trim();
  };
  const tabs = (el: HTMLElement) =>
    Array.from(el.querySelectorAll('[role="tab"]')).map((t) => [t.id, t.getAttribute('aria-selected')]);
  const url = () => TestBed.inject(Router).url;
  const startAnother = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLElement>('#tk-more [role="menuitem"]')).find((b) =>
      b.textContent!.trim().startsWith('Start another run'),
    )!;

  it('shows the runs as tabs, oldest first, each with its state, and opens on the one that waits for you', async () => {
    const { el, steps } = await open();
    const list = el.querySelector('[role="tablist"]')!;
    expect(list.getAttribute('aria-label')).toBe('Runs of PAY-311');
    const all = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'));
    // New run, a plus, ends them: opening the task never selects it.
    expect(all.map(name)).toEqual(['Codex · Work, Ready for review', 'Claude Code · Work, Stopped at 12:19', 'New run']);
    expect(all.map((t) => [t.id, t.getAttribute('aria-selected'), t.tabIndex])).toEqual([
      ['tk-run-run_1', 'true', 0],
      ['tk-run-run_2', 'false', -1],
      ['tk-run-new', 'false', -1],
    ]);
    // Everything under the tabs is the selected run's, and so is the header's stepper: Codex's run is on Review.
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-run_1');
    expect(steps()).toEqual(['complete', 'complete', 'current', 'upcoming']);
    expect(api['runItems']).toHaveBeenCalledExactlyOnceWith('run_1', 0);
  });

  it('switches runs from their tabs, by click or arrow key, and keeps the one in view in the address', async () => {
    const { el, click, settle, squash, steps } = await open();
    await click(el.querySelector('#tk-run-run_2'));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'true'], ['tk-run-new', 'false']]);
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-run_2');
    expect(api['runItems']).toHaveBeenLastCalledWith('run_2', 0);
    expect([...el.querySelectorAll('.gw-alert__title')].map((t) => squash(t.textContent))).toContain('You stopped the run');
    expect(steps()).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(url()).toContain('run=run_2');

    el.querySelector('#tk-run-run_2')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await settle();
    expect(tabs(el)).toEqual([['tk-run-run_1', 'true'], ['tk-run-run_2', 'false'], ['tk-run-new', 'false']]);
    expect(document.activeElement?.id).toBe('tk-run-run_1');
    expect(url()).toContain('run=run_1');
  });

  it('opens the run the address names, and the one that waits for you when it names none of them', async () => {
    const { el, harness, settle } = await open('/tasks/task?connection=tc_1&key=PAY-311&run=run_2');
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'true'], ['tk-run-new', 'false']]);
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=PAY-311&run=run_9', TaskPage);
    await settle();
    expect(tabs(el)).toEqual([['tk-run-run_1', 'true'], ['tk-run-run_2', 'false'], ['tk-run-new', 'false']]);
  });

  it('shows the one run besides those discarded as a tab, with New run beside it', async () => {
    api['runs'].mockResolvedValue([first, run({ id: 'run_0', state: 'discarded', createdAt: '2026-10-22T11:00:00Z' })]);
    const { el } = await open();
    expect(tabs(el)).toEqual([['tk-run-run_1', 'true'], ['tk-run-new', 'false']]);
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-run_1');
  });

  it('shows no tabs before the task’s first run', async () => {
    api['runs'].mockResolvedValue([run({ id: 'run_0', state: 'discarded' })]);
    const { el } = await open();
    expect(el.querySelector('[role="tablist"]')).toBeNull();
    expect(el.querySelector('[role="tabpanel"]')).toBeNull();
  });

  it('prepares another run in a New run tab, from the project’s defaults, and makes nothing until you start it', async () => {
    api['runs'].mockResolvedValue([first]);
    api['previewRun'].mockResolvedValue(preview({ startStatus: 'In Progress' }));
    const { el, click, kv } = await open('/tasks/task?connection=tc_1&key=PAY-311&agent=codex&account=ac_cx_1');
    await click(startAnother(el));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-new', 'true']]);
    expect(document.activeElement?.id).toBe('tk-run-new');
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-new');
    const issueCard = el.querySelector('#tk-issue-desc-t')!.closest('.gw-card')!;
    expect(issueCard.nextElementSibling?.id).toBe('tk-work-profile');
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    expect(api['previewRun']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-311', undefined, undefined, undefined, undefined);
    expect(kv('tk-setup-t')['On start']).toBe(
      'PAY-311 is already In Progress, so starting changes nothing in Jira. Its other run stays as it is.',
    );
    expect(url()).toContain('run=new');

    // Back to the run before starting: nothing was made, and the tabs stay with the run's selected.
    await click(el.querySelector('#tk-run-run_1'));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'true'], ['tk-run-new', 'false']]);
    expect(url()).toContain('run=run_1');
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  it('opens New run, the plus that ends several runs, by click or arrow key, and makes nothing when you leave it', async () => {
    const { el, click, settle, steps, squash } = await open();
    await click(el.querySelector('#tk-run-new'));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'false'], ['tk-run-new', 'true']]);
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-new');
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    expect(url()).toContain('run=new');
    // The start again: the stages it will go through stand beside it, and the header has nothing to do yet.
    expect(steps()).toEqual([]);
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
    expect(squash(el.querySelector('aside #tk-start-stages .gw-card__description')?.textContent)).toBe('6 of 9 are on');
    // Clicked again, it keeps the start being prepared.
    await click(el.querySelector('#tk-run-new'));
    expect(api['previewRun']).toHaveBeenCalledOnce();

    el.querySelector('#tk-run-new')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await settle();
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'true'], ['tk-run-new', 'false']]);
    expect(url()).toContain('run=run_2');
    el.querySelector('#tk-run-run_2')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await settle();
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'false'], ['tk-run-new', 'true']]);
    expect(document.activeElement?.id).toBe('tk-run-new');
    expect(api['previewRun']).toHaveBeenCalledTimes(2);
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  it('selects the new run once it starts and leaves the others as they are', async () => {
    const started = run({ id: 'run_3', branch: 'gaterook/pay-311-m8q2', createdAt: '2026-10-22T12:30:00Z' });
    api['startRun'].mockImplementation(async () => {
      api['runs'].mockResolvedValue([second, first, started]);
      return { run: started, masked: 0, warnings: [] };
    });
    const { el, click, button, kv } = await open();
    await click(startAnother(el));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'false'], ['tk-run-new', 'true']]);
    expect(kv('tk-setup-t')['On start']).toMatch(/ Its other 2 runs stay as they are\.$/);
    await click(button('Start agent'));
    expect(api['startRun']).toHaveBeenCalledOnce();
    expect(tabs(el)).toEqual([
      ['tk-run-run_1', 'false'],
      ['tk-run-run_2', 'false'],
      ['tk-run-run_3', 'true'],
      ['tk-run-new', 'false'],
    ]);
    expect(document.activeElement?.id).toBe('tk-run-run_3');
    expect(url()).toContain('run=run_3');
    expect(api['stopRun']).not.toHaveBeenCalled();
    expect(api['discardRun']).not.toHaveBeenCalled();
  });

  it('names the run a discard deletes and says the other stays as it is', async () => {
    const { el, click, button, text, lastToast } = await open('/tasks/task?connection=tc_1&key=PAY-311&run=run_2');
    await click(el.querySelector('#tk-more [aria-controls="tk-discard"]'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-discard')!;
    expect(text('#tk-discard-t', dialog)).toBe("Discard Claude Code's run on PAY-311?");
    expect(text('#tk-discard-d', dialog)).toContain('~/code/payments-api/.worktrees/pay-311-2 and the branch gaterook/pay-311-x2k4');
    expect(text('.gw-dialog__body', dialog)).toMatch(/^Codex's run on PAY-311 stays as it is\. /);
    await click(button("Discard Claude Code's run", dialog));
    expect(api['discardRun']).toHaveBeenCalledExactlyOnceWith('run_2', 'gaterook/pay-311-x2k4');
    expect(lastToast()).toMatchObject({
      title: "Claude Code's run on PAY-311 discarded",
      body: "The worktree and the branch are deleted. Codex's run on PAY-311 stays as it is.",
    });
    expect(url()).not.toContain('run=');
  });

  it('says in the hand-off that the other run stays as it is', async () => {
    const { el, click, text } = await open();
    await click(el.querySelector('[aria-controls="tk-handoff"]'));
    expect(el.querySelector<HTMLDialogElement>('#tk-handoff')!.open).toBe(true);
    expect(text('#tk-handoff-d')).toMatch(/ Claude Code's run on PAY-311 stays as it is\.$/);
  });
});

describe('Task: not started', () => {
  beforeEach(() => api['runs'].mockResolvedValue([]));

  const repositoryTrigger = (page: Element) => page.querySelector<HTMLButtonElement>('#tk-repositories-button')!;
  const repoCheckbox = (panel: Element, id: string) =>
    panel.querySelector<HTMLInputElement>(`input[name="tk-run-repos"][value="${id}"]`)!;

  it('shows the latest discarded conversation read-only beside the new run setup', async () => {
    api['runs'].mockResolvedValue([
      run({ id: 'old', state: 'discarded', createdAt: '2026-10-01T00:00:00Z' }),
      run({ state: 'discarded' }),
    ]);
    const { el, text } = await open();
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    expect(text('#tk-chat-t')).toBe('Conversation from the discarded run');
    expect(text('ol.gw-timeline')).toContain('You started the run');
    expect(el.querySelector('ol.gw-timeline [aria-current="step"]')).toBeNull();
    expect(el.querySelector('form[gwRunComposer]')).toBeNull();
    expect(api['runItems']).toHaveBeenCalledExactlyOnceWith('run_1', 0);
    expect(api['runDiff']).not.toHaveBeenCalled();
    expect(api['catchUpRun']).not.toHaveBeenCalled();
  });

  it('reviews the start with the project’s defaults, and shows the ticket as its ticket system has it', async () => {
    api['issue'].mockResolvedValue({
      ...ISSUE,
      key: 'ORD-485',
      description: 'Stock stays reserved.\n\n<script>x</script>',
    });
    const { el, text, steps, button } = await open('/tasks/task?connection=tc_1&key=ORD-485');
    expect(api['previewRun']).toHaveBeenCalledWith('tc_1', 'ORD-485', undefined, undefined, undefined, undefined);
    // No stepper: the Stages card beside the box says what the run goes through.
    expect(steps()).toEqual([]);
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    // Reading and keyboard order before a run starts.
    const detail = el.querySelector('.gw-split__detail')!;
    expect([...detail.children].map(c => c.id || c.getAttribute('aria-labelledby'))).toEqual(['tk-issue-t', 'tk-work-profile', 'tk-start']);
    expect(text('aside #tk-setup-t')).toBe('Run');
    expect(button('Change', el.querySelector('aside')!)!.getAttribute('aria-controls')).toBe('tk-options');
    expect(text('#tk-issue-t')).toBe('From Jira');
    expect(
      Array.from(el.querySelectorAll('[aria-labelledby="tk-issue-desc-t"] p')).map(
        (p) => p.textContent,
      ),
    ).toEqual(['Stock stays reserved.', '<script>x</script>']);
    expect(el.querySelector('script')).toBeNull();
    // Before the run the header has nothing to do: the box below starts it, and beside it the Run card comes first,
    // then the stages the run will go through.
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
    const aside = el.querySelector('aside')!;
    expect([...aside.querySelectorAll(':scope > section')].map((s) => s.getAttribute('aria-labelledby')))
      .toEqual(['tk-setup-t', 'tk-policy-title', 'tk-start-stages-t']);
    expect(text('#tk-start-stages .gw-card__description')).toBe('6 of 9 are on');
  });

  it('renders a numbered Jira checklist between the original paragraphs', async () => {
    const steps = ['Open settings', 'Choose a team', 'Add a member', 'Assign a role', 'Save changes', 'Check access'];
    api['issue'].mockResolvedValue({ ...ISSUE, description: [
      'Invite a teammate.', '', ...steps.map(step => '# ' + step), '', '', 'Expected result:', 'Access is granted.',
    ].join('\r\n') });
    const { el } = await open();
    const body = el.querySelector('gw-ticket-description')!;
    expect([...body.children].map(node => node.tagName)).toEqual(['P', 'OL', 'P']);
    expect([...body.querySelectorAll('ol > li')].map(item => item.textContent)).toEqual(steps);
    expect(body.firstElementChild?.textContent).toBe('Invite a teammate.');
    expect(body.lastElementChild?.querySelector('br')).not.toBeNull();
  });

  it('nests Jira list types and keeps code samples, references and escaped markers literal', async () => {
    api['issue'].mockResolvedValue({ ...ISSUE, description: [
      '# Parent\\\\', 'continued', '#* <img src=x>', '## First child', '# Next', '* Bullet',
      '{code:bash}', '# Sample', '{code}', '#123', '\\# Literal',
    ].join('\n') });
    const { el } = await open();
    const body = el.querySelector('gw-ticket-description')!;
    expect([...body.children].map(node => node.tagName)).toEqual(['OL', 'UL', 'PRE', 'P']);
    expect(body.querySelector('ol > li > br')).not.toBeNull();
    expect(body.querySelector('ol > li')?.textContent).toMatch(/^Parentcontinued/);
    expect(body.firstElementChild?.children).toHaveLength(2);
    expect(body.querySelector('ol > li > ul > li')?.textContent).toBe('<img src=x>');
    expect(body.querySelector('ol > li > ol > li')?.textContent).toBe('First child');
    expect(body.querySelector('img')).toBeNull();
    expect(body.querySelector('code')?.textContent).toBe('# Sample');
    expect(body.querySelector('p')?.textContent).toBe('#123\\# Literal');
  });

  it('keeps hash-prefixed lines in GitHub descriptions out of Jira lists', async () => {
    api['connections'].mockResolvedValue([{ ...JIRA, kind: 'github' }]);
    api['previewRun'].mockResolvedValue(preview({ trackerKind: 'github' }));
    api['issue'].mockResolvedValue({ ...ISSUE, description: '# Heading\n\nBody' });
    const { el } = await open();
    const body = el.querySelector('gw-ticket-description')!;
    expect([...body.querySelectorAll('p')].map(node => node.textContent)).toEqual(['# Heading', 'Body']);
    expect(body.querySelector('ol')).toBeNull();
  });

  it('shows the empty description hint for whitespace-only tickets', async () => {
    api['issue'].mockResolvedValue({ ...ISSUE, description: ' \r\n\r\n ' });
    const { text } = await open();
    expect(text('gw-ticket-description')).toBe('No description.');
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
    expect(kv('tk-run-t')).toMatchObject({
      'In Jira': 'In Progress',
      'On start': 'Moves the ticket to In Progress',
      'On hand off': 'What you choose when you hand off',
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

  it('blocks an empty selection and lets the user restore the last repository from the composer', async () => {
    const folder = preview().folders[0];
    const { el, click } = await open();
    const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
    const start = composer.querySelector('button[type="submit"]')!;
    const trigger = repositoryTrigger(composer);
    await click(trigger);
    const panel = composer.querySelector('#tk-repositories-panel[role="dialog"]')!;
    const box = repoCheckbox(panel, folder.id);
    box.focus();
    await click(box);
    expect(trigger.textContent).toContain('Add repository');
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.getAttribute('aria-describedby')?.split(' ')).toContain('tk-repositories-hint');
    expect(composer.querySelector('#tk-repositories-hint')?.textContent).toMatch(/repository/i);
    expect(document.activeElement).toBe(box);
    expect(box.checked).toBe(false);
    expect(api['previewRun']).toHaveBeenCalledTimes(1);
    composer.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(api['startRun']).not.toHaveBeenCalled();
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [folder.id], undefined);
    expect(start.getAttribute('aria-disabled')).toBeNull();
    expect(box.checked).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(trigger.textContent).toContain('payments-api');
  });

  it('shares base branch choices between the composer and run options and discards unfinished searches', async () => {
    const folder = preview().folders[0];
    api['previewRun'].mockImplementation((_c, _k, _agent, _account, _ids, bases: Record<string, string> = {}) =>
      Promise.resolve(preview({ folders: [{ ...folder, baseBranch: bases[folder.id] ?? folder.baseBranch }] })));
    const { el, click, button, settle } = await open();
    const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
    const start = composer.querySelector('[type="submit"]')!;
    const editor = (within: Element) => {
      const field = within.querySelector<HTMLInputElement>('gw-run-base-branch [role="combobox"]')!;
      expect([...el.querySelectorAll('gw-run-base-branch [role="combobox"]')]).toEqual([field]);
      return field;
    };
    const choices = async (field: HTMLInputElement) => {
      await click(field);
      return [...el.querySelectorAll<HTMLElement>(`#${field.getAttribute('aria-controls')} [role="option"]`)];
    };
    const trigger = repositoryTrigger(composer);
    await click(trigger);
    const inlineChoices = await choices(editor(composer));
    expect(inlineChoices.map(option => option.dataset['value'])).toEqual(['main', 'master', 'release']);
    await click(inlineChoices[2]);
    const filter = editor(composer);
    filter.value = 'unused';
    filter.dispatchEvent(new Event('input'));
    await settle();
    expect(start.getAttribute('aria-disabled')).toBe('true');
    await click(composer.querySelector('#tk-start-text'));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(start.getAttribute('aria-disabled')).toBeNull();
    expect(trigger.textContent).toContain('release');
    await click(button('Change', el.querySelector('aside')!));
    const drawer = el.querySelector<HTMLDialogElement>('#tk-options')!;
    const field = editor(drawer);
    expect(field.value).toBe('release');
    const drawerChoices = await choices(field);
    expect(drawerChoices.map(option => option.dataset['value'])).toEqual(inlineChoices.map(option => option.dataset['value']));
    await click(drawerChoices[1]);
    field.value = 'unfinished';
    field.dispatchEvent(new Event('input'));
    await settle();
    expect(start.getAttribute('aria-disabled')).toBe('true');
    await click(button('Done', drawer));
    expect(drawer.open).toBe(false);
    expect(start.getAttribute('aria-disabled')).toBeNull();
    expect(trigger.textContent).toContain('master');
    await click(trigger);
    expect(editor(composer).value).toBe('master');
    expect(api['previewRun']).toHaveBeenCalledTimes(3);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { [folder.id]: 'master' });
  });

  it('starts with the repositories and base branches chosen from the composer menu, even after a late preview', async () => {
    const folder = preview().folders[0];
    const docs = { id: 'pf_docs', folder: '/code/docs', folderDisplay: '/code/docs', baseBranch: 'master' };
    const folders = [folder, docs];
    const all = folders.map(f => f.id);
    const initial = preview({ folders, folderIds: all, folderId: null });
    const edited = { ...initial, folders: [{ ...folder, baseBranch: 'release' }, docs] };
    let finishOld!: (result: typeof initial) => void;
    api['previewRun'].mockResolvedValueOnce(initial)
      .mockReturnValueOnce(new Promise<typeof initial>(resolve => finishOld = resolve))
      .mockResolvedValueOnce({ ...initial, folderIds: [docs.id], folderId: docs.id, previewId: 'pv_docs' })
      .mockResolvedValueOnce({ ...edited, previewId: 'pv_final' });
    api['startRun'].mockResolvedValue({ run: run(), masked: 0, warnings: [] });
    const { el, click, button, settle } = await open();
    const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
    const instructions = composer.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
    const trigger = repositoryTrigger(composer);
    expect(composer.querySelectorAll('[aria-controls="tk-repositories-panel"]')).toHaveLength(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toContain('payments-api');
    expect(trigger.textContent).toContain('main');
    expect(trigger.textContent).toMatch(/\+1/);
    expect(trigger.textContent).not.toContain('docs');
    expect(instructions.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trigger.closest('.gw-composer__options')?.contains(composer.querySelector('gw-agent-account-picker'))).toBe(true);
    expect(composer.querySelector('gw-run-base-branch')).toBeNull();
    await click(trigger);
    const repositories = composer.querySelector('#tk-repositories-panel[role="dialog"]')!;
    const branches = () => [...repositories.querySelectorAll<HTMLInputElement>('[role="combobox"]')];
    expect(branches().map(field => field.value)).toEqual(['main', 'master']);
    expect(api['scopeBranches']).not.toHaveBeenCalled();
    instructions.value = 'Keep the API compatible.';
    instructions.dispatchEvent(new Event('input'));
    const search = branches()[0];
    search.focus();
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    search.dispatchEvent(enter);
    await settle();
    expect(enter.defaultPrevented).toBe(true);
    expect(search.getAttribute('aria-expanded')).toBe('true');
    expect(api['scopeBranches']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY', { id: folder.id });
    search.value = 'rel';
    search.dispatchEvent(new Event('input'));
    await settle();
    expect(composer.querySelector('[type="submit"]')?.getAttribute('aria-disabled')).toBe('true');
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(search);
    await click(composer.querySelector(`#${search.getAttribute('aria-controls')} [data-value="release"]`));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { [folder.id]: 'release' });
    composer.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(api['startRun']).not.toHaveBeenCalled();
    const box = repoCheckbox(repositories, folder.id);
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [docs.id], undefined);
    expect(branches().map(field => field.value)).toEqual(['master']);
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', all, { [folder.id]: 'release' });
    finishOld({ ...edited, previewId: 'pv_late' });
    await settle();
    expect(branches().map(field => field.value)).toEqual(['release', 'master']);
    expect(instructions.value).toBe('Keep the API compatible.');
    box.focus();
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(trigger);
    expect(composer.querySelector('gw-run-base-branch')).toBeNull();
    await click(button('Start agent', composer));
    expect(api['startRun']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      previewId: 'pv_final', message: initial.message + '\n\nKeep the API compatible.',
    }));
  });

  it('changes the base of a GitHub clone and restores the remote selection from the composer', async () => {
    const p = preview({ trackerKind: 'github', folderSource: 'remote', folders: [], folderIds: [], folderId: null,
      baseBranch: 'main', remoteBranches: ['main', 'release'] });
    api['previewRun'].mockResolvedValueOnce(p).mockResolvedValue({ ...p, baseBranch: 'release' });
    const { el, click } = await open();
    const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
    expect(el.querySelector('input[name="tk-folders"]')).toBeNull();
    const trigger = repositoryTrigger(composer);
    await click(trigger);
    const box = repoCheckbox(composer, 'remote');
    const search = composer.querySelector<HTMLInputElement>('[role="combobox"]')!;
    expect(search.value).toBe('main');
    await click(search);
    await click(el.querySelector(`#${search.getAttribute('aria-controls')} [role="option"][data-value="release"]`));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { remote: 'release' });
    expect(search.value).toBe('release');
    await click(box);
    composer.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(api['startRun']).not.toHaveBeenCalled();
    expect(api['previewRun']).toHaveBeenCalledTimes(2);
    await click(box);
    expect(api['previewRun']).toHaveBeenCalledTimes(3);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { remote: 'release' });
    expect(composer.querySelector('[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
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
    const dialog = el.querySelector<HTMLDialogElement>('#tk-bypass')!;
    const pick = async (value: string) => {
      const trigger = el.querySelector('#tk-mode')!.closest('.gw-menu-host')!.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
      el.querySelector<HTMLElement>(`#tk-mode [data-value="${value}"]`)!.click();
      await settle();
    };
    const mode = () => el.querySelector('#tk-mode [aria-selected="true"]')?.getAttribute('data-value');
    await pick('bypass');
    expect(dialog.open).toBe(true);
    expect(text('#tk-bypass-d')).toBe(
      'Claude Code stops asking before it acts outside its worktree: in other folders, on the network, in containers. Your services keep their approvals, policies and limits.',
    );
    await click(button('Cancel', dialog));
    expect(dialog.open).toBe(false);
    expect(mode()).toBe('edit');

    await pick('bypass');
    await click(button('Bypass permissions', dialog));
    expect(dialog.open).toBe(false);
    expect(mode()).toBe('bypass');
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

describe('Task: the stages of a run', () => {
  const card = (el: HTMLElement) => el.querySelector<HTMLElement>('aside [aria-labelledby="tk-stages-t"]')!;
  const saveStages = async (el: HTMLElement, click: (e: Element | null) => Promise<void>, ...turn: string[]) => {
    await click(card(el).querySelector('.gw-card__actions button'));
    for (const id of turn) await click(el.querySelector(`#tk-stages-${id}`));
    await click(card(el).querySelector('dialog button[type="submit"]'));
  };

  it('continues a saved ready agent with unfinished verification after restarting GateRook', async () => {
    const saved = run({state: 'ready', pipeline: afterWork('checks', [], {waiting: 'verification', workPolicy: preview().workPolicy})});
    api['runs'].mockResolvedValue([saved]);
    api['resumeRun'].mockResolvedValue(run({...saved, state: 'working'}));
    const {el, button, click} = await open();
    expect(el.querySelector('.gw-split__detail [gwTaskVerification]')).not.toBeNull();
    expect(el.querySelector('aside [gwTaskVerification], aside [gwRunStages] .gw-card__actions')).toBeNull();
    await click(button('Continue run', el.querySelector('.gw-page-header__actions')!));
    expect(api['resumeRun']).toHaveBeenCalledExactlyOnceWith(saved.id, false);
  });

  it('shows where the run is beside it, in place of the stepper, above the Run card', async () => {
    api['runs'].mockResolvedValue([run({ state: 'working', pipeline: pipeline('brief') })]);
    const { el, text, steps } = await open();
    expect(steps()).toEqual([]);
    // The header keeps the stage's one action and More actions.
    expect(el.querySelector('.gw-page-header__actions button')?.textContent?.trim()).toBe('Interrupt');
    expect(text('#tk-stages-t')).toBe('Stages');
    expect(text('.gw-card__description', card(el))).toBe('0 of 9 done');
    expect(text('[data-stage="brief"]', card(el))).toBe('Brief, in progress Claude Code is writing it');
    const cards = [...el.querySelectorAll('aside > section')].map((s) => s.getAttribute('aria-labelledby'));
    expect(cards.indexOf('tk-stages-t')).toBe(cards.indexOf('tk-run-t') - 1);
  });

  it('continues implementation after GateRook closed during the test plan', async () => {
    const interrupted = run({ state: 'interrupted', pipeline: pipeline('implementation') });
    api['runs'].mockResolvedValue([interrupted]);
    const { el, button, click } = await open();
    await click(button('Continue run', el.querySelector('.gw-page-header__actions')!));
    expect(api['resumeRun']).toHaveBeenCalledExactlyOnceWith(interrupted.id, true);
  });

  it('confirms Stop all from Stages and continues the same run from the card', async () => {
    const working = run({ pipeline: pipeline('brief') });
    const stopped = { ...working, state: 'stopped' as const, version: working.version + 1 };
    const resumed = { ...working, version: stopped.version + 1 };
    api['runs'].mockResolvedValue([working]);
    let finishStop!: (r: Run) => void;
    api['stopRun'].mockReturnValueOnce(new Promise<Run>((resolve) => { finishStop = resolve; }));
    const { el, button, click, settle } = await open();
    const stopAll = button('Stop all', card(el))!;
    const dialog = el.querySelector<HTMLDialogElement>('#tk-stop')!;
    await click(stopAll);
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(button('Cancel', dialog));
    await click(button('Cancel', dialog));
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(stopAll);
    expect(api['stopRun']).not.toHaveBeenCalled();

    await click(stopAll);
    const confirm = button('Stop run', dialog)!;
    await click(confirm);
    expect(confirm.getAttribute('aria-busy')).toBe('true');
    await click(confirm);
    expect(api['stopRun']).toHaveBeenCalledExactlyOnceWith(working.id);
    api['runs'].mockResolvedValue([stopped]);
    finishStop(stopped);
    await settle();
    expect(dialog.open).toBe(false);
    expect(button('Stop all', card(el))).toBeNull();

    api['resumeRun'].mockResolvedValue(resumed);
    api['runs'].mockResolvedValue([resumed]);
    await click(button('Continue run', card(el)));
    expect(api['resumeRun']).toHaveBeenCalledExactlyOnceWith(working.id, true);
    expect(button('Stop all', card(el))).not.toBeNull();
    expect(button('Continue run', card(el))).toBeNull();
  });

  it('saves a stage turned off while the run works, and says so', async () => {
    api['runs'].mockResolvedValue([run({ state: 'working', pipeline: pipeline('brief') })]);
    api['setRunStages'] = vi.fn().mockResolvedValue(
      run({ state: 'working', pipeline: pipeline('brief', ['plan-review']) }),
    );
    const { el, text, click, lastToast } = await open();
    await saveStages(el, click, 'plan-review');
    expect(api['setRunStages']).toHaveBeenCalledExactlyOnceWith('run_1', ['plan-review']);
    expect(lastToast()).toMatchObject({ title: 'Stages saved', body: 'Plan review is off for this run.' });
    expect(text('.gw-card__description', card(el))).toBe('0 of 8 done · 1 skipped');
    expect(text('[data-stage="plan-review"]', card(el))).toBe('Plan review, skipped Skipped by you');
  });

  it('can stop a handed-off run from Stages while GateRook is watching its pull request', async () => {
    const watching = run({ state: 'handed-off', pipeline: pipeline('close') });
    api['runs'].mockResolvedValue([watching]);
    api['run'] = vi.fn().mockResolvedValue({ ...watching, watchingPullRequest: true });
    const { el, button, click } = await open();
    await click(button('Stop all', card(el)));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-stop')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('GateRook stops watching the pull request.');
    api['stopRun'].mockResolvedValue({ ...watching, state: 'stopped', version: watching.version + 1 });
    await click(button('Stop run', dialog));
    expect(api['stopRun']).toHaveBeenCalledExactlyOnceWith(watching.id);
  });

  it('says why a change wasn’t saved and leaves the stages as they were', async () => {
    api['runs'].mockResolvedValue([run({ state: 'working', pipeline: pipeline('brief') })]);
    api['setRunStages'] = vi.fn().mockRejectedValue(new ApiError('conflict', 409, {
      title: 'Stage has started', detail: 'Plan has started, so it stays as it is. Change only the stages the run hasn’t reached.',
    }));
    const { el, text, click, lastToast } = await open();
    await saveStages(el, click, 'plan');
    expect(api['setRunStages']).toHaveBeenCalledExactlyOnceWith('run_1', ['plan', 'plan-review']);
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Stage has started' });
    expect(text('.gw-card__description', card(el))).toBe('0 of 9 done');
    expect(card(el).querySelector('.gw-card__actions button')?.getAttribute('aria-busy')).toBeNull();
  });

  it('keeps the stepper for a run started before stages', async () => {
    api['runs'].mockResolvedValue([run({ state: 'working' })]);
    const { el, steps } = await open();
    expect(steps()).toEqual(['complete', 'current', 'upcoming', 'upcoming']);
    expect(el.querySelector('[aria-labelledby="tk-stages-t"]')).toBeNull();
  });

  it('asks for the approval of the plan in one alert above the stage’s card, and approves it in one click', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: waitingApproval() })]);
    const approved = run({ state: 'working', mode: 'edit', pipeline: pipeline('implementation', [], { risk: 'medium', done: 3 }) });
    api['approvePlan'] = vi.fn().mockResolvedValue(approved);
    const { el, text, button, click, lastToast } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(text('.gw-alert__title', alert)).toBe('Approve the plan');
    expect(text('.gw-alert__body', alert)).toBe(
      'Medium risk, so nothing changes in a file until you approve. The review found no blockers and left 1 note.',
    );
    expect(text('.gw-alert__actions .gw-text-caption', alert)).toBe('or write what to change below');
    const approve = button('Approve plan', alert)!;
    expect(approve.classList).toContain('gw-btn--primary');
    // One primary action at a time: Send is a default button, and the box says what a message does now.
    expect(el.querySelector('form[gwRunComposer] button[type="submit"]')?.classList).not.toContain('gw-btn--primary');
    expect(el.querySelector('#tk-reply-text')?.getAttribute('placeholder')).toBe('Tell Claude Code what to change in its plan');
    // The mode under the box is the one the work takes; until then the agent plans in Plan only.
    expect(text('#tk-reply-mode .gw-menu__note')).toBe('For the work, once the plan is through. Until then Claude Code plans in Plan only');
    // The alert, then the stage's card, in the first column; the agent's own plan card is gone, and Interrupt too.
    const first = [...el.querySelectorAll('.gw-split__detail > *')].map((n) => n.id || n.getAttribute('aria-labelledby'));
    expect(first.indexOf('tk-asked')).toBeGreaterThan(-1);
    expect(first.indexOf('tk-asked')).toBeLessThan(first.indexOf('tk-stage-t'));
    expect(text('#tk-stage-t')).toBe('Plan review');
    expect(el.querySelector('#tk-plan-t')).toBeNull();
    expect(button('Interrupt')).toBeNull();
    expect(text('[data-stage="plan-review"]', card(el))).toBe(
      'Plan review, waits for your approval No blockers, 1 note · waits for your approval',
    );

    api['runs'].mockResolvedValue([approved]);
    await click(approve);
    expect(api['approvePlan']).toHaveBeenCalledExactlyOnceWith('run_1', 1);
    expect(lastToast()).toMatchObject({ tone: 'success', title: 'Plan approved', body: 'Claude Code starts the work.' });
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(text('#tk-stage-t')).toBe('Implementation');
  });

  /** A run's stages as the core's list has them: where each is, without the rounds, reports and parts it leaves out. */
  const listed = (p: RunPipeline): RunPipeline => ({
    ...p,
    stages: p.stages.map((s) => ({ ...s, rounds: 0, report: null, approvedAt: null, parts: [] })),
  });
  const planning = (p: RunPipeline) => run({ state: 'idle', mode: 'plan', pipeline: p });
  it('quotes the brief question in the editable draft and sends the answer only on submit', async () => {
    const question = 'Should the next version include archived orders?';
    const r = planning(pipeline('plan'));
    api['runs'].mockResolvedValue([r]);
    api['run'] = vi.fn().mockResolvedValue(r);
    api['runItems'].mockResolvedValue({ runId: r.id, seq: 2, more: false, items: [
      ITEMS[0], item(2, 'stage', { stage: 'brief', text: 'Brief written', tone: 'success', questions: [question] }),
    ] });
    api['sendMessage'].mockResolvedValue({ run: r, masked: 0, warnings: [] });
    const { el, click, settle, button } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = 'Keep the current scope.';
    box.dispatchEvent(new Event('input'));
    await settle();
    await click(el.querySelector('[aria-controls="tk-chat"]'));
    await click(button('Reply', el.querySelector('#tk-chat')!));
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('Keep the current scope.\n\n> ' + question + '\n\n');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    box.value += 'Yes, in a later version.';
    box.dispatchEvent(new Event('input'));
    await settle();
    const answer = box.value;
    await click(el.querySelector('form[gwRunComposer] button[type="submit"]'));
    expect(api['sendMessage']).toHaveBeenCalledWith(r.id, answer, [], 0, expect.anything());
    expect(api['answer']).not.toHaveBeenCalled();
  });

  it('shows a live conversation row only while the separate session reviews the plan', async () => {
    const p = pipeline('plan-review');
    api['runs'].mockResolvedValue([planning(p)]);
    api['run'] = vi.fn().mockResolvedValue(planning(withStage(p, 'plan-review', { outcome: 'queued' })));
    const { el, emit, settle, click } = await open();
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    const toggle = chat.querySelector('[aria-controls="tk-chat"]')!;
    const status = () => [...chat.querySelectorAll('[role="status"].gw-timeline__title')]
      .find(row => !row.closest('[hidden]')) ?? null;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(status()).toBeNull();

    // The main agent stays idle as the queued reviewer gets its slot.
    api['run'].mockResolvedValue(planning(withStage(p, 'plan-review', { outcome: 'working' })));
    emit('development.run', { runId: 'run_1', state: 'idle', seq: 9 });
    await settle();
    expect(status()?.textContent).toBe('Plan review in progress');
    expect(status()?.closest('li')?.querySelector('.gw-spinner')?.getAttribute('aria-hidden')).toBe('true');
    await click(toggle);
    expect(status()?.closest('#tk-chat')).toBe(chat.querySelector('#tk-chat'));

    api['runs'].mockResolvedValue([planning(waitingApproval())]);
    api['run'].mockResolvedValue(planning(waitingApproval()));
    emit('development.run', { runId: 'run_1', state: 'idle', seq: 10 });
    await settle();
    expect(status()).toBeNull();
  });
  const working = () => run({ state: 'working', mode: 'edit', pipeline: pipeline('implementation', [], { risk: 'medium', done: 3 }) });

  it.each(['working', 'queued'] as const)('confirms the stored plan before skipping a %s review', async outcome => {
    const review = withStage({ ...waitingApproval(), waiting: null }, 'plan-review', { outcome, rounds: 0, report: null });
    api['runs'].mockResolvedValue([planning(listed(review))]);
    api['run'] = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(planning(review));
    api['skipPlanReview'] = vi.fn().mockResolvedValue(working());
    const { el, text, button, click } = await open();
    const trigger = button('Skip review and start work')!;
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    await click(trigger);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-skip-review')!;
    expect(dialog.open).toBe(false);
    await click(button('Reload plan'));
    expect(trigger.getAttribute('aria-disabled')).toBeNull();
    await click(trigger);
    expect(dialog.open).toBe(true);
    expect(text('gw-stage-report', dialog)).toContain('Revert the commit.');
    expect(text('#tk-skip-review-d', dialog)).toContain('Edit in its worktree');
    await click(button('Cancel', dialog));
    expect(api['skipPlanReview']).not.toHaveBeenCalled();
    await click(trigger);
    api['runs'].mockResolvedValue([working()]);
    api['run'].mockResolvedValue(working());
    await click(button('Start implementation', dialog));
    expect(api['skipPlanReview']).toHaveBeenCalledExactlyOnceWith('run_1', 1, false);
    expect(text('#tk-stage-t')).toBe('Implementation');
  });

  it('requires a new choice for a revised plan and surfaces a rejected override', async () => {
    const revision = withStage({ ...waitingApproval(), stage: 'plan', waiting: 'plan' }, 'plan-review', {
      rounds: 1, report: { verdict: 'blockers', blockers: ['The retry has no limit'] },
    });
    const next = withStage(revision, 'plan', { rounds: 2 });
    api['runs'].mockResolvedValue([planning(listed(revision))]);
    api['run'] = vi.fn().mockResolvedValue(planning(revision));
    api['skipPlanReview'] = vi.fn().mockRejectedValue(new ApiError('conflict', 409, { title: 'Plan changed', detail: 'Read the updated plan.' }));
    const { el, text, button, click, emit, settle, lastToast } = await open();
    const dialog = el.querySelector<HTMLDialogElement>('#tk-skip-review')!;
    await click(button('Skip review and start work'));
    expect(text('[aria-label="Unresolved blockers"]', dialog)).toContain('The retry has no limit');
    api['runs'].mockResolvedValue([{ ...planning(listed(next)), seq: 12 }]);
    api['run'].mockResolvedValue({ ...planning(next), seq: 12 });
    emit('development.run', { runId: 'run_1', state: 'idle', seq: 12 });
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(button('Start implementation', dialog)?.getAttribute('aria-disabled')).toBe('true');
    await click(button('Start implementation', dialog));
    expect(api['skipPlanReview']).not.toHaveBeenCalled();
    await click(button('Cancel', dialog));
    await click(button('Skip review and start work'));
    await click(button('Start implementation', dialog));
    expect(api['skipPlanReview']).toHaveBeenCalledExactlyOnceWith('run_1', 2, true);
    expect(lastToast()).toMatchObject({ title: 'Plan changed' });
  });

  it('approves the round of the plan the page read, and reads the run again when the agent revised it since', async () => {
    api['runs'].mockResolvedValue([planning(listed(waitingApproval()))]);
    api['run'] = vi.fn().mockResolvedValue(planning(waitingApproval()));
    api['approvePlan'] = vi.fn().mockRejectedValueOnce(new ApiError('conflict', 409, {
      title: 'Plan changed', detail: 'The agent revised the plan after you read it. Read the plan as it is now, then approve it.',
    })).mockResolvedValueOnce(working());
    const { el, button, click, lastToast } = await open();
    // The agent revises the plan while the page shows its first round.
    api['run'].mockResolvedValue(planning(withStage(waitingApproval(), 'plan', { rounds: 2 })));
    await click(button('Approve plan', el.querySelector<HTMLElement>('#tk-asked')!));
    expect(api['approvePlan']).toHaveBeenCalledExactlyOnceWith('run_1', 1);
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Plan changed' });

    // The page read the run again, so the next click approves the plan as it is now.
    api['runs'].mockResolvedValue([working()]);
    api['run'].mockResolvedValue(working());
    await click(button('Approve plan', el.querySelector<HTMLElement>('#tk-asked')!));
    expect(api['approvePlan']).toHaveBeenLastCalledWith('run_1', 2);
    expect(lastToast()).toMatchObject({ tone: 'success', title: 'Plan approved' });
  });

  it('approves no plan before the page has read it, and reads it', async () => {
    api['runs'].mockResolvedValue([planning(listed(waitingApproval()))]);
    // The run's own read failed: the stages say where they are, not what they left.
    api['run'] = vi.fn().mockRejectedValueOnce(new ApiError('server', 503, { title: 'The core is unavailable' }))
      .mockResolvedValue(planning(waitingApproval()));
    api['approvePlan'] = vi.fn().mockResolvedValue(working());
    const { el, text, button, click, lastToast } = await open();
    expect(text('#tk-asked .gw-alert__body')).toBe('Loading the plan and its review. Nothing changes in a file until you approve.');
    const reads = api['run'].mock.calls.length;
    await click(button('Approve plan', el.querySelector<HTMLElement>('#tk-asked')!));
    expect(api['approvePlan']).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ title: 'The plan is still loading', body: 'Approve it once you’ve read it.' });
    expect(api['run'].mock.calls.length).toBeGreaterThan(reads);
    expect(text('#tk-asked .gw-alert__body')).toBe(
      'Medium risk, so nothing changes in a file until you approve. The review found no blockers and left 1 note.',
    );

    await click(button('Approve plan', el.querySelector<HTMLElement>('#tk-asked')!));
    expect(api['approvePlan']).toHaveBeenCalledExactlyOnceWith('run_1', 1);
  });

  it('on Implementation, has the stage’s card with the steps, the changes so far and its own checks, and no other plan', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'working', waiting: 'question', pipeline: pipeline('implementation', [], { risk: 'medium', done: 3 }),
    })]);
    const { el, text, kv } = await open();
    const stage = el.querySelector<HTMLElement>('[aria-labelledby="tk-stage-t"]')!;
    expect(text('#tk-stage-t')).toBe('Implementation');
    expect(text('.gw-card__description', stage)).toBe('Claude Code · step 3 of 4 · waiting for your answer since 12:12');
    expect(text('#tk-stage-steps-n')).toBe('2 of 4 steps done');
    expect(text('[aria-current="step"]', stage)).toBe('Choose the retry limit, waiting for your answer');
    // The page's list of the changed files, with View diff, under the stage's own heading.
    expect(text('#tk-changes-t', stage)).toBe('Changes so far · 1 file, +12 −2');
    expect(stage.querySelector('button[aria-controls="tk-diff"]')).not.toBeNull();
    expect(kv('tk-stage-own-t')).toEqual({ Tests: 'npm test -- refunds passed at 12:10' });
    // The agent's plan and its changes have no cards of their own beside it.
    const aside = [...el.querySelectorAll('aside > section')].map((s) => s.getAttribute('aria-labelledby'));
    expect(aside).not.toContain('tk-plan-t');
    expect(aside).not.toContain('tk-changes-t');
    expect(aside.indexOf('tk-stages-t')).toBe(aside.indexOf('tk-run-t') - 1);
  });

  it('asks the agent’s question in the alert above the stage’s card, with its answers in one click', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'working', waiting: 'question', pipeline: pipeline('implementation', [], { risk: 'medium', done: 3 }),
    })]);
    api['answer'].mockResolvedValue(undefined);
    const { el, text, button, click, squash, lastToast } = await open('/tasks/task?connection=tc_1&key=PAY-311#tk-waiting');
    const alert = el.querySelector<HTMLElement>('#tk-waiting')!;
    expect(alert.classList).toContain('gw-alert');
    expect(document.activeElement).toBe(alert);
    expect(text('.gw-alert__title', alert)).toBe('Claude Code asks you');
    expect(text('gw-chat-markdown', alert)).toBe('Retry 3 times or 5 times?');
    expect([...alert.querySelectorAll('.gw-alert__actions button')].map((b) => squash(b.textContent))).toEqual(['3 times', '5 times']);
    expect(text('.gw-alert__actions .gw-text-caption', alert)).toBe('or write your own answer below');
    // The alert, then the stage's card; no other alert, and Send stays the one primary action.
    const first = [...el.querySelectorAll('.gw-split__detail > *')].map((n) => n.id || n.getAttribute('aria-labelledby'));
    expect(first.indexOf('tk-waiting')).toBeLessThan(first.indexOf('tk-stage-t'));
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(el.querySelector('.gw-split__detail .gw-btn--primary')).toBe(el.querySelector('form[gwRunComposer] button[type="submit"]'));
    // The collapsed preview shows the question. Opening the history shows its status without another set of answers.
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    expect(text('#tk-chat-preview .tk-chat-preview__text', chat)).toBe('Retry 3 times or 5 times?');
    const toggle = chat.querySelector<HTMLElement>('.gw-card__actions button')!;
    expect(squash(toggle.textContent)).toBe('4 entries');
    expect(toggle.getAttribute('aria-controls')).toBe('tk-chat');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector<HTMLElement>('#tk-chat')!.hidden).toBe(true);
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector<HTMLElement>('#tk-chat')!.hidden).toBe(false);
    expect(text('.gw-card__description', chat)).toBe('Latest: Claude Code asked you a question · 12:12');
    expect(text('[aria-current="step"] .gw-timeline__title', chat)).toBe('Claude Code asks you');
    expect(button('3 times', chat)).toBeNull();
    expect(button('Messages only', chat)).toBeNull();

    await click(button('5 times', alert));
    expect(api['answer']).toHaveBeenCalledExactlyOnceWith('run_1', 'it_7', '5 times');
    expect(lastToast()).toMatchObject({ title: 'Answer sent', body: 'Claude Code goes on with your answer.' });
  });

  it('asks for the agent’s request in the alert with the exact command, and decides it in one click', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'working', waiting: 'permission', pipeline: pipeline('implementation', [], { done: 3 }),
    })]);
    api['runItems'].mockResolvedValue({
      runId: 'run_1', seq: 9, more: false,
      items: [...ITEMS.slice(0, 6), item(8, 'permission', {
        kind: 'execute', state: 'waiting', command: 'docker compose up -d postgres',
        options: [
          { id: 'allow', label: 'Allow once', kind: 'allow_once' },
          { id: 'deny', label: 'Deny', kind: 'reject_once' },
        ],
      })],
    });
    api['decide'].mockResolvedValue(undefined);
    const { el, text, button, click, squash } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-waiting')!;
    expect(text('.gw-alert__title', alert)).toBe('Claude Code asks to run a command outside its worktree');
    expect(text('gw-code-block', alert)).toContain('docker compose up -d postgres');
    expect(text('.gw-alert__actions', alert)).toBe('Allow once Deny or write below what Claude Code should do instead');
    expect([...alert.querySelectorAll('.gw-alert__actions button')].map((b) => squash(b.textContent))).toEqual(['Allow once', 'Deny']);
    expect(el.querySelector('#tk-reply-text')?.getAttribute('placeholder')).toBe('Tell Claude Code what to do instead');
    // The conversation only says that it waits.
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    await click(chat.querySelector('[aria-controls="tk-chat"]'));
    expect(text('.gw-card__description', chat)).toBe('Latest: Claude Code asked for your approval · 12:13');
    expect(button('Allow once', chat)).toBeNull();

    await click(button('Allow once', alert));
    expect(api['decide']).toHaveBeenCalledExactlyOnceWith('run_1', 'it_8', 'allow');
  });

  it('says how many calls wait in Approvals in the alert, with their rows in the stage’s card', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'working', approvals: 1, pipeline: pipeline('implementation', [], { risk: 'medium', done: 3 }),
    })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter((i) => i.kind !== 'question'), seq: 9, more: false });
    api['runApprovals'].mockResolvedValue([{
      id: 'ap_1', tool: 'sql_execute', endpoint: 'default', env: 'dev', connection: 'orders-db',
      summary: 'UPDATE orders SET state = 1', createdAt: '2026-10-22T12:28:00Z', expiresAt: '2026-10-22T12:33:00Z',
    }]);
    const { el, text, emit, settle, click } = await open('/tasks/task?connection=tc_1&key=PAY-311#tk-waiting');
    const alert = el.querySelector<HTMLElement>('#tk-waiting')!;
    expect(document.activeElement).toBe(alert);
    expect(text('.gw-alert__title', alert)).toBe('1 call waits for your approval');
    expect(text('.gw-alert__body', alert)).toBe(
      'Claude Code can\'t go on until you decide. A change to your services waits for you whatever the risk class, and a request you don\'t answer is denied when its timer runs out.',
    );
    const stage = el.querySelector<HTMLElement>('[aria-labelledby="tk-stage-t"]')!;
    expect(text('.gw-card__description', stage)).toBe('Claude Code · step 3 of 4 · waiting for your approval since 12:28');
    const rows = stage.querySelector('[aria-label="Requests of this run in Approvals, 1"]')!;
    expect(rows.querySelector('a')!.getAttribute('href')).toBe('/approvals/ap_1');
    // The conversation says that they wait, without a second set of rows.
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    await click(chat.querySelector('[aria-controls="tk-chat"]'));
    expect(text('.gw-card__description', chat)).toBe('Latest: waiting for your approval · 12:28');
    expect(text('.gw-timeline__item:last-child .gw-timeline__meta', chat)).toBe(
      '1 request of this run is in Approvals. Claude Code can\'t go on until you decide.',
    );
    expect(chat.querySelector('[gwApprovalRequestCompact]')).toBeNull();

    api['runApprovals'].mockResolvedValue([]);
    emit('approval.resolved', { id: 'ap_1', status: 'approved', via: 'ui' });
    await settle();
    expect(el.querySelector('#tk-waiting')).toBeNull();
    expect(stage.querySelector('[aria-label^="Requests of this run"]')).toBeNull();
  });

  it('keeps the latest message and current work visible as a collapsed conversation updates', async () => {
    const currentRun = run({ pipeline: pipeline('implementation') });
    api['runs'].mockResolvedValue([currentRun]);
    const agent = item(2, 'text', { text: 'I found the missing retry.' });
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', items: [
      ITEMS[0], agent, item(3, 'tool', { kind: 'execute', command: 'git status' }),
    ], seq: 3, more: false });
    const { el, text, click, emit, settle } = await open();
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    const expectWork = (activity: string) => {
      const rows = chat.querySelectorAll('#tk-working');
      expect(rows).toHaveLength(1);
      expect(rows[0].closest('[hidden]')).toBeNull();
      expect(text('.gw-timeline__title', rows[0])).toBe('Claude Code is working');
      expect(text('.gw-timeline__meta', rows[0])).toBe(activity);
    };
    const preview = () => el.querySelector<HTMLElement>('#tk-chat-preview');
    const toggle = el.querySelector<HTMLElement>('[aria-controls="tk-chat"]')!;
    const history = el.querySelector<HTMLElement>('#tk-chat')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(history.hidden).toBe(true);
    expect(preview()?.closest('[hidden]')).toBeNull();
    expect(text('.tk-chat-preview__text', preview()!)).toBe('I found the missing retry.');
    expect(text('#tk-chat-preview')).toContain('Claude Code');
    expect(preview()?.querySelector('time')?.getAttribute('datetime')).toBe(agent.at);
    expect(text('time', preview()!)).toBe('12:07');
    expectWork('Ran git status');

    const reply = item(4, 'user', { text: 'Cover the timeout case too.' });
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', items: [
      reply, item(5, 'tool', { kind: 'read', paths: ['src/retry.ts'], status: 'in_progress' }),
    ], seq: 5, more: false });
    emit('development.run', { runId: 'run_1', state: 'working', seq: 5 });
    await settle();
    expect(history.hidden).toBe(true);
    expect(text('.tk-chat-preview__text', preview()!)).toBe('Cover the timeout case too.');
    expect(text('#tk-chat-preview')).toContain('You');
    expect(preview()?.querySelector('time')?.getAttribute('datetime')).toBe(reply.at);
    expectWork('Reading retry.ts');
    await click(toggle);
    expect(history.hidden).toBe(false);
    expect(preview()).toBeNull();
    expect(text('ol[gwRunTimeline]', history)).toContain('Cover the timeout case too.');
    expectWork('Reading retry.ts');
    await click(toggle);
    expect(history.hidden).toBe(true);
    expect(text('.tk-chat-preview__text', preview()!)).toBe('Cover the timeout case too.');
    expectWork('Reading retry.ts');

    api['runs'].mockResolvedValue([{ ...currentRun, state: 'idle' }]);
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(chat.querySelector('#tk-working')).toBeNull();
    expect(text('.tk-chat-preview__text', preview()!)).toBe('Cover the timeout case too.');
  });

  it('keeps the activity summary when the collapsed conversation has no messages to preview', async () => {
    api['runs'].mockResolvedValue([run({ pipeline: pipeline('implementation') })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      ITEMS[0], item(4, 'tool', { kind: 'execute', command: 'npm test' }),
    ], seq: 4, more: false });
    const { el, text } = await open();
    expect(el.querySelector('#tk-chat-preview')).toBeNull();
    expect(text('[aria-labelledby="tk-chat-t"] .gw-card__description')).toBe('Latest: ran a command · 12:09');
    expect(el.querySelector<HTMLElement>('#tk-chat')?.hidden).toBe(true);
  });

  it('restores a previously expanded conversation and remembers collapsing it', async () => {
    localStorage.setItem('gw-toggle-task-conversation', 'open');
    api['runs'].mockResolvedValue([run({ pipeline: pipeline('implementation') })]);
    const { el, click } = await open();
    const toggle = el.querySelector<HTMLElement>('[aria-controls="tk-chat"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector<HTMLElement>('#tk-chat')?.hidden).toBe(false);
    await click(toggle);
    expect(localStorage.getItem('gw-toggle-task-conversation')).toBe('closed');
    expect(el.querySelector<HTMLElement>('#tk-chat')?.hidden).toBe(true);
    expect(el.querySelector('#tk-chat-preview')).not.toBeNull();
  });

  it('shows current work when there are no conversation entries to open', async () => {
    localStorage.setItem('gw-toggle-task-conversation', 'open');
    api['runs'].mockResolvedValue([run({ state: 'working', pipeline: pipeline('implementation', [], { done: 3 }) })]);
    let deliver!: (page: unknown) => void;
    api['runItems'].mockReturnValueOnce(new Promise((done) => (deliver = done)));
    const { el, text, settle } = await open();
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    expect(text('.gw-card__description', chat)).toBe('Loading the conversation…');
    expect(chat.querySelector('.gw-card__description')!.getAttribute('role')).toBe('status');
    expect(chat.querySelector('.gw-card__actions button')).toBeNull();
    expect(el.querySelector('#tk-chat')).toBeNull();
    // The stage card's steps come from the conversation too: until it is read, it doesn't say there are none.
    const stage = el.querySelector<HTMLElement>('[gwRunStageCard]')!;
    expect(text('.gw-card__body > p', stage)).toBe('Loading the steps…');

    deliver({ runId: 'run_1', items: [], seq: 0, more: false });
    await settle();
    expect(text('.gw-card__description', chat)).toBe('Nothing yet');
    expect(chat.querySelector('.gw-card__actions button, [role="alert"]')).toBeNull();
    expect(el.querySelector('#tk-chat')).toBeNull();
    expect(text('#tk-working .gw-timeline__title', chat)).toBe('Claude Code is working');
    expect(chat.querySelector('#tk-working')!.closest('[hidden]')).toBeNull();
    expect(text('.gw-card__body > p', stage)).toBe(
      'Claude Code hasn’t listed its steps yet. They show here as it marks them with its plan or to-do tool.',
    );
  });

  it('says in view that the folded conversation didn’t load, and reads it again with Try again', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'working', waiting: 'question', pipeline: pipeline('implementation', [], { done: 3 }),
    })]);
    api['runItems'].mockRejectedValueOnce(
      new ApiError('server', 503, { title: 'The core is unavailable', detail: 'The conversation couldn’t be read.' }),
    );
    const { el, text, button, click, squash } = await open();
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    // No "Nothing yet", and no number of entries it doesn't know.
    expect(chat.querySelector('.gw-card__description')).toBeNull();
    expect(chat.querySelector('.gw-card__actions button')).toBeNull();
    const failed = chat.querySelector<HTMLElement>('[role="alert"]')!;
    expect(failed.closest('[hidden]')).toBeNull();
    expect(text('.gw-alert__body', failed)).toBe('The conversation couldn’t be read.');
    expect(el.querySelector('#tk-waiting')).toBeNull();
    const stage = el.querySelector<HTMLElement>('[gwRunStageCard]')!;
    expect(text('.gw-card__body > p', stage)).toBe('Couldn’t read the steps: the conversation didn’t load.');

    await click(button('Try again', chat));
    expect(api['runItems']).toHaveBeenCalledTimes(2);
    expect(chat.querySelector('[role="alert"]')).toBeNull();
    expect(squash(el.querySelector('[gwRunStageCard] .gw-card__body')!.textContent)).not.toContain('Couldn’t read');
    expect(text('#tk-chat-preview .tk-chat-preview__text', chat)).toBe('Retry 3 times or 5 times?');
    expect(squash(chat.querySelector('.gw-card__actions button')!.textContent)).toBe('4 entries');
    // The question it couldn't show now asks in the alert.
    expect(text('#tk-waiting .gw-alert__title')).toBe('Claude Code asks you');
  });

  it('keeps the conversation of a run before stages open, with its answers in it', async () => {
    const { el, button } = await open();
    expect(el.querySelector('[gwRunAsks]')).toBeNull();
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    expect(chat.querySelector('.gw-card__description')).toBeNull();
    expect(el.querySelector('ol[gwRunTimeline]')!.closest<HTMLElement>('.gw-card__body')!.hidden).toBe(false);
    expect(button('3 times', chat)).not.toBeNull();
  });

  it('says why the plan wasn’t approved, and keeps the alert', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: waitingApproval() })]);
    api['approvePlan'] = vi.fn().mockRejectedValue(new ApiError('conflict', 409, {
      title: 'Nothing to approve', detail: 'The plan doesn’t wait for your approval now.',
    }));
    const { el, button, click, lastToast } = await open();
    await click(button('Approve plan'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Nothing to approve' });
    expect(el.querySelector('#tk-asked')).not.toBeNull();
    expect(button('Approve plan')?.getAttribute('aria-busy')).toBeNull();
  });

  it('asks the agent for a brief it didn’t report, in one click', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: pipeline('brief', [], { waiting: 'brief' }) })]);
    const asked = run({ state: 'working', mode: 'plan', pipeline: pipeline('brief') });
    api['askForStage'] = vi.fn().mockResolvedValue(asked);
    const { el, text, button, click, lastToast } = await open();
    expect(text('#tk-asked .gw-alert__title')).toBe('Claude Code didn’t report the brief');
    expect(text('#tk-asked .gw-text-caption')).toBe('or write to Claude Code below');
    expect(text('#tk-stage-t')).toBe('Brief');
    expect(text('[data-stage="brief"]', card(el))).toBe('Brief, not reported Not reported · waits for you');
    api['runs'].mockResolvedValue([asked]);
    await click(button('Ask for the brief'));
    expect(api['askForStage']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(lastToast()).toMatchObject({ title: 'Asked for the brief', body: 'Claude Code gets GateRook’s message now.' });
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(text('[data-stage="brief"]', card(el))).toBe('Brief, in progress Claude Code is writing it');
  });

  it('opens the task file at a finished stage from the Stages card', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: waitingApproval() })]);
    const { el, text, click } = await open();
    await click(card(el).querySelector('[data-stage="plan"] .gw-timeline__title button'));
    const file = el.querySelector<HTMLDialogElement>('dialog#tk-file')!;
    expect(file.open).toBe(true);
    expect(document.activeElement?.id).toBe('tk-file-plan');
    expect(text('#tk-file-plan .gw-text-caption')).toBe('Written by Claude Code at 12:10');
  });

  it('shows what the stages left from the run’s own read, which goes again as the run moves on', async () => {
    // The list says where the stages are and nothing of what they left.
    const bare = (p: RunPipeline): RunPipeline =>
      ({ ...p, stages: p.stages.map(({ id, state, changeable }) => ({ id, state, changeable })) });
    const reviewed = waitingApproval();
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: bare(reviewed) })]);
    api['run'] = vi.fn().mockResolvedValue(run({ state: 'idle', mode: 'plan', pipeline: reviewed }));
    const { el, text, click, settle, squash } = await open();
    expect(api['run']).toHaveBeenCalledWith('run_1');
    expect(text('[data-stage="brief"]', card(el))).toBe('Brief, done: open its result 2 criteria · medium risk 12:07');
    // The alert has the review's verdict, and the stage's card the plan.
    expect(text('#tk-asked .gw-alert__body')).toBe(
      'Medium risk, so nothing changes in a file until you approve. The review found no blockers and left 1 note.',
    );

    // Approved elsewhere: the work starts, and the names of the three stages it went through open what each left.
    const moved = pipeline('implementation', [], { risk: 'medium', done: 3 });
    const left = reviewed.stages.reduce((p, s) => withStage(p, s.id, {
      summary: s.summary, rounds: s.rounds, outcome: s.outcome, endedAt: s.endedAt, report: s.report,
    }), moved);
    api['runs'].mockResolvedValue([run({ state: 'working', seq: 12, pipeline: bare(moved) })]);
    api['run'].mockResolvedValue(run({ state: 'working', seq: 12, pipeline: left }));
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(api['run']).toHaveBeenCalledTimes(2);
    const links = [...card(el).querySelectorAll('.gw-timeline button.gw-btn--link')];
    expect(links.map((b) => squash(b.textContent))).toEqual([
      'Brief, done: open its result', 'Plan, done: open its result', 'Plan review, done: open its result',
    ]);
    await click(links[1]);
    expect(el.querySelector<HTMLDialogElement>('dialog#tk-file')!.open).toBe(true);
    expect(text('#tk-file-plan .gw-text-caption')).toBe('Written by Claude Code at 12:10');
  });

  const anotherAccount = () => api['agents'].mockResolvedValue(AGENTS.map(a => a.id === 'codex'
    ? { ...a, accounts: a.accounts.map(acc => ({ ...acc, signIn: 'signedIn' })) } : a));

  it('tries the plan review again that stopped at the usage limit, or switches the agent, in one click', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: limitedReview() })]);
    anotherAccount();
    const reviewing = withStage(limitedReview(), 'plan-review', { outcome: 'working', endedAt: null });
    const again = run({ state: 'idle', mode: 'plan', pipeline: { ...reviewing, waiting: null } });
    api['retryStages'] = vi.fn().mockResolvedValue(again);
    const { el, text, button, click, lastToast } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(text('.gw-alert__title', alert)).toBe('The plan review stopped at Claude Code’s usage limit');
    expect(text('.gw-alert__body', alert)).toBe('Usage resets at 16:00. Try the review again or use the saved plan to start work.');
    expect(button('Try again', alert)!.classList).toContain('gw-btn--primary');
    expect(button('Switch agent', alert)!.classList).not.toContain('gw-btn--primary');
    // One alert says it: not the usage limit's own besides.
    expect(el.querySelector('#tk-usage-limit')).toBeNull();
    expect(text('#tk-stage-t')).toBe('Plan review');
    expect(text('[data-stage="plan-review"]', card(el))).toBe(
      'Plan review, stopped at the usage limit Usage limit, back at 16:00 · waits for you',
    );
    // A message changes the plan, which goes back to Plan: the box says so, and Send isn't the primary action.
    expect(el.querySelector('#tk-reply-text')?.getAttribute('placeholder')).toBe('Tell Claude Code what to change in its plan');
    expect(el.querySelector('form[gwRunComposer] button[type="submit"]')?.classList).not.toContain('gw-btn--primary');

    await click(button('Switch agent', alert));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-switch')!;
    expect(dialog.open).toBe(true);
    await click(button('Cancel', dialog));

    api['runs'].mockResolvedValue([again]);
    await click(button('Try again', alert));
    expect(api['retryStages']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(lastToast()).toMatchObject({ title: 'Trying the plan review again', body: 'A separate session of Claude Code starts on it.' });
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(text('[data-stage="plan-review"]', card(el))).toBe('Plan review, in progress A separate session is checking it');
  });

  it('says why the review wasn’t tried again, and offers no switch without another account', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: limitedReview() })]);
    // The run's own account is the only one signed in.
    api['agents'].mockResolvedValue(AGENTS.map(a => a.id === 'claude-code'
      ? { ...a, accounts: a.accounts.filter(acc => acc.id === 'ac_cc_2') } : a));
    api['retryStages'] = vi.fn().mockRejectedValue(new ApiError('conflict', 409, {
      title: 'Nothing to try again', detail: 'No stage of this run waits for another try.',
    }));
    const { el, button, click, lastToast } = await open();
    expect(button('Switch agent', el.querySelector('#tk-asked')!)).toBeNull();
    await click(button('Try again'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Nothing to try again' });
    expect(el.querySelector('#tk-asked')).not.toBeNull();
    expect(button('Try again')?.getAttribute('aria-busy')).toBeNull();
  });

  it('tries the test plan again beside the work, when the usage limit stopped it or it ended without one', async () => {
    const working = pipeline('implementation', [], { risk: 'medium', done: 3 });
    api['runs'].mockResolvedValue([run({
      state: 'working', pipeline: withStage(working, 'test-plan', { outcome: 'limited', endedAt: '2026-10-22T16:00:00Z' }),
    })]);
    anotherAccount();
    // No question of the agent waits, which would take the alert's place until it is answered.
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: ITEMS.filter((i) => i.kind !== 'question'), seq: 9, more: false });
    const written = run({ state: 'working', pipeline: withStage(working, 'test-plan', { outcome: 'working' }) });
    api['retryStages'] = vi.fn().mockResolvedValue(written);
    const { el, text, button, click, settle, lastToast } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(text('.gw-alert__title', alert)).toBe('The test plan stopped at Claude Code’s usage limit');
    expect(text('.gw-alert__body', alert)).toBe(
      'Usage resets at 16:00. The work goes on meanwhile, but the checks test by the test plan.',
    );
    expect(button('Switch agent', alert)).not.toBeNull();
    // Only the action answers it: a message goes to the work, not to the test plan.
    expect(alert.querySelector('.gw-text-caption')).toBeNull();
    expect(text('[data-stage="test-plan"]', card(el))).toBe('Test plan, stopped at the usage limit Usage limit, back at 16:00');

    api['runs'].mockResolvedValue([written]);
    await click(button('Try again', alert));
    expect(api['retryStages']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(lastToast()).toMatchObject({ title: 'Trying the test plan again' });
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(text('[data-stage="test-plan"]', card(el))).toBe('Test plan, in progress Alongside the work');

    // Its session ended without one: Try again, with no switch, as no limit stands in the way.
    api['runs'].mockResolvedValue([run({ state: 'working', pipeline: withStage(working, 'test-plan', { outcome: 'ended' }) })]);
    await TestBed.inject(DevelopmentStore).refreshRuns();
    await settle();
    expect(text('#tk-asked .gw-alert__title')).toBe('The test plan’s session ended without one');
    expect(button('Switch agent', el.querySelector('#tk-asked')!)).toBeNull();
  });

  it('tries again where the agent’s turn stopped at its usage limit, with the test plan the limit stopped too', async () => {
    const p = withStage(pipeline('implementation', [], { done: 3 }), 'test-plan', { outcome: 'limited' });
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: p })]);
    api['runItems'].mockResolvedValue({
      items: [...ITEMS.slice(0, 6), item(8, 'usage', { limitReached: true, limitScope: 'account' })], seq: 8, more: false,
    });
    api['retryStages'] = vi.fn().mockResolvedValue(run({ state: 'idle', pipeline: p }));
    api['sendMessage'].mockResolvedValue({ run: run({ state: 'working', pipeline: p }), masked: 0, warnings: [], queued: false });
    const { el, button, click, lastToast } = await open();
    // One alert for the limit: the test plan's is in it.
    expect(el.querySelector('#tk-asked')).toBeNull();
    const again = button('Try again', el.querySelector('#tk-usage-limit')!)!;
    expect(again.classList).toContain('gw-btn--primary');
    expect(el.querySelector('form[gwRunComposer] button[type="submit"]')?.classList).not.toContain('gw-btn--primary');
    await click(again);
    expect(api['retryStages']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(
      'run_1', 'Continue working on PAY-311 from where you stopped.', [], 0, { resumeIfNeeded: false },
    );
    expect(lastToast()).toMatchObject({ title: 'Trying again', body: 'Claude Code goes on where it stopped.' });
  });

  it('asks for the brief that a turn stopped by the usage limit didn’t report, from the limit’s alert', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: pipeline('brief', [], { waiting: 'brief' }) })]);
    api['runItems'].mockResolvedValue({ items: [item(8, 'usage', { limitReached: true, limitScope: 'account' })], seq: 8, more: false });
    api['askForStage'] = vi.fn().mockResolvedValue(run({ state: 'working', mode: 'plan', pipeline: pipeline('brief') }));
    const { el, button, click } = await open();
    expect(el.querySelector('#tk-asked')).toBeNull();
    await click(button('Try again', el.querySelector('#tk-usage-limit')!));
    expect(api['askForStage']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('keeps Approve plan the one action when the agent’s turn stopped at its usage limit too', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: waitingApproval() })]);
    api['runItems'].mockResolvedValue({ items: [item(8, 'usage', { limitReached: true, limitScope: 'account' })], seq: 8, more: false });
    const { el, button } = await open();
    expect(button('Approve plan', el.querySelector('#tk-asked')!)?.classList).toContain('gw-btn--primary');
    expect(el.querySelector('#tk-usage-limit')).not.toBeNull();
    expect(button('Try again', el.querySelector('#tk-usage-limit')!)).toBeNull();
  });

  it('shows the round’s checks between the agent’s turns, with nothing to answer and a message that asks for changes', async () => {
    const going = { outcome: 'working', report: null, summary: null, endedAt: null } as const;
    const p = withStage(afterWork('checks'), 'checks', { parts: checks(1, { security: going }), summary: '2 of 3 in', outcome: 'working' });
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: p })]);
    api['sendMessage'].mockResolvedValue({
      run: run({ state: 'working', pipeline: pipeline('implementation', [], { round: 2 }) }), masked: 0, warnings: [], queued: false,
    });
    const { el, text, click, settle, lastToast } = await open();
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(text('#tk-stage-t')).toBe('Checks');
    expect(text('[aria-labelledby="tk-stage-t"] .gw-card__description')).toBe(
      'Three separate sessions of Claude Code, at the same time · round 1 of 3',
    );
    expect(el.querySelectorAll('[aria-labelledby="tk-stage-t"] tbody tr')).toHaveLength(3);
    // The work isn't for review before its checks: no Review card, no Hand off.
    expect(el.querySelector('#tk-review')).toBeNull();
    expect(text('[data-stage="checks"]', card(el))).toBe('Checks, in progress 2 of 3 in');
    // A message stops the checks and takes the run back to the work: the box and the toast say so.
    const composer = el.querySelector('form[gwRunComposer]')!;
    expect(composer.getAttribute('aria-label')).toBe('Ask Claude Code for changes');
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = 'Log the order at info';
    box.dispatchEvent(new Event('input'));
    await settle();
    await click(composer.querySelector('button[type="submit"]'));
    expect(api['sendMessage']).toHaveBeenCalledOnce();
    expect(lastToast()).toMatchObject({
      title: 'Message sent', body: 'Claude Code continues PAY-311 with your message. The run is back on Implementation.',
    });
  });

  it('follows each check from the run’s own read as it starts and ends, while the run’s state stays', async () => {
    // The list says where the stages are; how far each check is, only the run's own read.
    const bare = (p: RunPipeline): RunPipeline =>
      ({ ...p, stages: p.stages.map(({ id, state, changeable }) => ({ id, state, changeable })) });
    const going = { outcome: 'working', report: null, summary: null, endedAt: null } as const;
    const at = (summary: string, parts: ReturnType<typeof checks>) =>
      withStage(afterWork('checks'), 'checks', { summary, parts, outcome: 'working' });
    api['runs'].mockResolvedValue([run({ state: 'idle', seq: 20, pipeline: bare(afterWork('checks')) })]);
    api['run'] = vi.fn().mockResolvedValue(
      run({ state: 'idle', seq: 20, pipeline: at('0 of 3 in', checks(1, { tests: going, 'code-review': going, security: going })) }),
    );
    const { el, text, emit, settle } = await open();
    expect(text('[data-stage="checks"]', card(el))).toBe('Checks, in progress 0 of 3 in');
    expect(el.querySelectorAll('[aria-labelledby="tk-stage-t"] tbody tr')).toHaveLength(3);
    // Two checks end in sessions of their own: the run's state and its conversation stay as they were.
    api['run'].mockResolvedValue(run({ state: 'idle', seq: 20, pipeline: at('2 of 3 in', checks(1, { tests: going })) }));
    emit('development.run', { runId: 'run_1', state: 'idle', waiting: null, seq: 20 });
    await settle();
    expect(text('[data-stage="checks"]', card(el))).toBe('Checks, in progress 2 of 3 in');
    // Another run's change reads nothing again.
    emit('development.run', { runId: 'run_9', state: 'working', waiting: null, seq: 3 });
    await settle();
    expect(api['run']).toHaveBeenCalledTimes(2);
  });

  it('tries a check again that ended without a verdict, in one click', async () => {
    const ended = { outcome: 'ended', report: null, summary: null } as const;
    const p = withStage(afterWork('checks', [], { waiting: 'check' }), 'checks', {
      parts: checks(1, { security: ended }), outcome: 'ended', summary: 'A check ended without a verdict · round 1 of 3',
    });
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: p })]);
    const again = run({
      state: 'idle',
      pipeline: withStage(afterWork('checks'), 'checks', { parts: checks(1, { security: { outcome: 'working', report: null } }) }),
    });
    api['retryStages'] = vi.fn().mockResolvedValue(again);
    const { el, text, button, click, lastToast } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(alert.classList).toContain('gw-alert--warning');
    expect(text('.gw-alert__title', alert)).toBe('The security check ended without a verdict');
    expect(text('.gw-alert__body', alert)).toBe('2 of 3 checks are in, so the round can’t end. Try it again.');
    expect(button('Try again', alert)!.classList).toContain('gw-btn--primary');
    // No usage limit stands in the way, so another agent isn't the answer.
    expect(button('Switch agent', alert)).toBeNull();
    expect(text('[data-stage="checks"]', card(el))).toBe(
      'Checks, a check ended without a verdict A check ended without a verdict · round 1 of 3 · waits for you',
    );
    api['runs'].mockResolvedValue([again]);
    await click(button('Try again', alert));
    expect(api['retryStages']).toHaveBeenCalledExactlyOnceWith('run_1');
    // Only the check without a verdict starts again: the two that passed keep theirs.
    expect(lastToast()).toMatchObject({ title: 'Trying the security check again', body: 'A separate session of Claude Code starts on it.' });
    expect(el.querySelector('#tk-asked')).toBeNull();
  });

  const stuck = () => {
    const open = { round: 3, findings: [{ finding: 'The order is logged at debug', cause: 'implementation', from: 'code-review' }] } as const;
    return withStage(afterWork('findings', [], { waiting: 'rounds', round: 3 }), 'findings', {
      state: 'current', outcome: 'waiting', summary: 'Stopped after 3 rounds · 1 finding left', report: open,
      parts: [{ round: 3, part: 'main', outcome: 'waiting', startedAt: '2026-10-22T13:05:00Z', endedAt: null, report: open }],
    });
  };

  it.each(['checks', 'findings'] as const)('skips the displayed %s round from the conversation and opens Hand off', async stage => {
    const checking = withStage(afterWork('checks'), 'checks', {
      parts: checks(1, { security: { outcome: 'working', report: null } }), outcome: 'working',
    });
    const before = run({ state: 'idle', pipeline: stage === 'checks' ? checking : stuck() });
    api['runs'].mockResolvedValue([before]);
    let finish!: (r: Run) => void;
    api['skipVerification'] = vi.fn().mockReturnValue(new Promise<Run>(resolve => { finish = resolve; }));
    const { el, click, settle, text } = await open();
    const chat = el.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    if (stage === 'findings') await click(chat.querySelector('[aria-controls="tk-chat"]'));
    const buttons = [...chat.querySelectorAll('button')].filter(b => b.textContent?.includes(`Skip ${stage}`));
    expect(buttons).toHaveLength(1);
    const skip = buttons[0];
    expect(skip.closest('[hidden]')).toBeNull();
    expect(!!skip.closest('#tk-chat')).toBe(stage === 'findings');
    await click(skip);
    expect(skip.getAttribute('aria-busy')).toBe('true');
    await click(skip);
    expect(api['skipVerification']).toHaveBeenCalledExactlyOnceWith(before.id, stage, before.pipeline!.round);
    const next = run({ state: 'idle', version: before.version + 1, pipeline: afterWork('hand-off') });
    api['runs'].mockResolvedValue([next]);
    finish(next);
    await settle();
    expect(text('#tk-stage-t')).toBe('Hand off');
    expect(chat.textContent).not.toContain(`Skip ${stage}`);
    expect(el.querySelector<HTMLDialogElement>('#tk-handoff')!.open).toBe(false);
    expect(api['handOff']).not.toHaveBeenCalled();
  });

  it('binds an exception decision to the snapshot the person reviewed and keeps cancellation side-effect free', async () => {
    const current = run({state: 'idle', pipeline: {...stuck(), workPolicy: preview().workPolicy}});
    const next = run({state: 'idle', pipeline: afterWork('hand-off')});
    api['runs'].mockResolvedValue([current]);
    api['verificationRecord'] = vi.fn().mockResolvedValue({tree: 'snapshot-one', repositories: [{id: 'repo'}], criteria: ['storage'],
      criterionLabels: {storage: 'Recall a stored record'}, checks: [], workProfile: 'standard', round: 3, mode: 'edit'});
    api['skipVerification'] = vi.fn().mockResolvedValue(next);
    const {el, button, click} = await open();
    const chat = el.querySelector('[aria-labelledby="tk-chat-t"]')!;
    await click(chat.querySelector('[aria-controls="tk-chat"]'));
    await click(button('Review hand-off exceptions', chat));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-exceptions')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Recall a stored record · missing passing evidence');
    expect(dialog.textContent).toContain('snapshot-one');
    await click(button('Cancel', dialog));
    expect(api['skipVerification']).not.toHaveBeenCalled();
    await click(button('Review hand-off exceptions', chat));
    await click(button('Hand off with exceptions', dialog));
    expect(api['skipVerification']).toHaveBeenCalledExactlyOnceWith(current.id, 'findings', 3, 'snapshot-one');
    expect(api['handOff']).not.toHaveBeenCalled();
  });

  it('refreshes the conversation after the displayed verification round changes before the click arrives', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: stuck() })]);
    api['skipVerification'] = vi.fn().mockRejectedValue(new ApiError('conflict', 409, {
      title: 'Verification changed', detail: 'Review the current stage.',
    }));
    const { el, click, text, lastToast } = await open();
    const skip = [...el.querySelectorAll<HTMLButtonElement>('[gwRunTimeline] button')].find(b => b.textContent?.includes('Skip findings'))!;
    const current = run({ state: 'working', pipeline: pipeline('implementation', [], { round: 4 }) });
    api['runs'].mockResolvedValue([current]);
    await click(skip);
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Verification changed', body: 'Review the current stage.' });
    expect(text('#tk-stage-t')).toBe('Implementation');
    expect(skip.isConnected).toBe(false);
  });

  it('after the last round of checks, sends the run back to Plan in one click, beside one more round', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: stuck() })]);
    const back = run({ state: 'working', mode: 'plan', pipeline: pipeline('plan', [], { round: 4, limit: 4 }) });
    api['sendBackToPlan'] = vi.fn().mockResolvedValue(back);
    const { el, text, button, click, lastToast } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(text('.gw-alert__title', alert)).toBe('Stopped after 3 rounds');
    expect(button('Send back to Plan', alert)!.classList).toContain('gw-btn--primary');
    expect(button('Allow one more round', alert)!.classList).not.toContain('gw-btn--primary');
    expect(el.querySelector('form[gwRunComposer] button[type="submit"]')?.classList).not.toContain('gw-btn--primary');
    expect(text('#tk-stage-t')).toBe('Findings');
    expect(text('[data-stage="findings"]', card(el))).toBe(
      'Findings, stopped after its rounds of checks Stopped after 3 rounds · 1 finding left · waits for you',
    );
    api['runs'].mockResolvedValue([back]);
    await click(button('Send back to Plan', alert));
    expect(api['sendBackToPlan']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(lastToast()).toMatchObject({
      title: 'Sent back to Plan', body: 'Claude Code revises the plan with the findings. Every later stage runs again.',
    });
    expect(el.querySelector('#tk-asked')).toBeNull();
  });

  it('allows one more round after the last, and says why it wasn’t allowed', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: stuck() })]);
    const more = run({ state: 'working', pipeline: pipeline('implementation', [], { round: 4, limit: 4 }) });
    api['allowRound'] = vi.fn()
      .mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'Nothing to decide', detail: 'The run doesn’t wait for a decision now.' }))
      .mockResolvedValueOnce(more);
    const { el, button, click, lastToast } = await open();
    await click(button('Allow one more round'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Nothing to decide' });
    expect(el.querySelector('#tk-asked')).not.toBeNull();
    expect(button('Allow one more round')?.getAttribute('aria-busy')).toBeNull();
    api['runs'].mockResolvedValue([more]);
    await click(button('Allow one more round'));
    expect(api['allowRound']).toHaveBeenCalledTimes(2);
    expect(lastToast()).toMatchObject({
      title: 'Round 4 allowed', body: 'Claude Code fixes the findings once more, then all three checks run again.',
    });
  });

  it('at the hand-off, has the package to read in the stage’s card and opens Hand off from the alert', async () => {
    const ready = withStage(afterWork('hand-off'), 'checks', { parts: checks(1), summary: 'All 3 passed', outcome: 'done' });
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: ready })]);
    const { el, text, button, click } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(alert.classList).toContain('gw-alert--success');
    expect(text('.gw-alert__title', alert)).toBe('Ready for review');
    expect(text('.gw-alert__body', alert)).toBe('All 3 checks passed. Nothing has left this computer.');
    const handOff = button('Hand off PAY-311', alert)!;
    expect(handOff.getAttribute('aria-controls')).toBe('tk-handoff');
    // The stage's card is the package: what changed, the files with their diff, how it was checked, what is open.
    expect(text('#tk-stage-t')).toBe('Hand off');
    const stage = el.querySelector<HTMLElement>('[aria-labelledby="tk-stage-t"]')!;
    expect(stage.querySelectorAll('[aria-label="Changed files"] li')).toHaveLength(1);
    expect(button('View diff', stage)).not.toBeNull();
    // One primary action on the page, and no second card with a Hand off of its own.
    expect(el.querySelector('#tk-review')).toBeNull();
    expect([...el.querySelectorAll('.gw-btn--primary')].filter((b) => !b.closest('dialog')).map((b) => b.textContent?.trim()))
      .toEqual(['Hand off PAY-311']);
    expect(text('[data-stage="hand-off"]', card(el))).toBe('Hand off, ready for your review Ready for your review');
    await click(handOff);
    expect(el.querySelector<HTMLDialogElement>('#tk-handoff')!.open).toBe(true);
  });

  it('after the hand-off, waits on Close with its pull request a click away, and no card of the old flow', async () => {
    const done = PULL_REQUEST_OPENED;
    api['runs'].mockResolvedValue([run({
      state: 'handed-off', handoff: done, prUrl: done.pullRequestUrl, endedAt: done.at, pipeline: handedOff(done),
    })]);
    const { el, text, button, click, squash } = await open();
    // Nothing is asked of the person: Close waits for the merge.
    expect(el.querySelector('#tk-asked')).toBeNull();
    expect(el.querySelector('#tk-done-t')).toBeNull();
    expect(text('#tk-stage-t')).toBe('Close');
    expect(text('[data-stage="close"]', card(el))).toBe('Close, waiting Waits for the merge');
    expect(text('[data-stage="hand-off"]', card(el))).toBe('Hand off, done: open its result By you · pull request #214 12:40');
    await click(button('Open pull request #214 (opens in your browser)', el.querySelector<HTMLElement>('[aria-labelledby="tk-stage-t"]')!));
    expect(desktop['openCompareUrl']).toHaveBeenCalledWith('run_1', 'repo_1', 'pull-request');
    // The message box continues the run; Send is the page's one primary action.
    expect(el.querySelector('form[gwRunComposer]')?.getAttribute('aria-label')).toBe('Message Claude Code');
    expect([...el.querySelectorAll('.gw-btn--primary')].filter((b) => !b.closest('dialog')).map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim()))
      .toEqual(['Send to Claude Code']);
    // Hand off's name opens the task file at what GateRook did.
    await click(el.querySelector('[data-stage="hand-off"] .gw-timeline__title button'));
    expect(text('#tk-file-hand-off .gw-text-caption')).toBe('Handed off by you at 12:40');
    expect([...el.querySelectorAll('#tk-file-hand-off li')].map((li) => squash(li.textContent))).toEqual([
      'Pushed gaterook/pay-311, done', 'Opened pull request #214, done', 'Commented on PAY-311, done', 'Moved it to In Review, done',
    ]);
  });

  it('after a hand-off that left the pull request out, stays on Hand off with a quiet way to open one', async () => {
    api['runs'].mockResolvedValue([run({
      state: 'handed-off', handoff: LEFT_OUT, endedAt: LEFT_OUT.at, pipeline: handedOff(LEFT_OUT),
    })]);
    const { el, text, button, click } = await open();
    const alert = el.querySelector<HTMLElement>('#tk-asked')!;
    expect(alert.classList).toContain('gw-alert--info');
    expect(text('.gw-alert__title', alert)).toBe('No pull request is open yet');
    const merge = button('Merge or open a pull request', alert)!;
    // It can wait: Send stays the page's primary action.
    expect(merge.classList).not.toContain('gw-btn--primary');
    expect(text('#tk-stage-t')).toBe('Hand off');
    expect(text('[data-stage="hand-off"]', card(el))).toBe('Hand off, waits for you Pushed by you · no pull request yet 12:40');
    await click(merge);
    expect(el.querySelector<HTMLDialogElement>('#tk-handoff')!.open).toBe(true);
  });

  describe('on Close', () => {
    const FAILED_CASE = closePartOf('environment', {
      summary: '1 case failed on the test environment', endedAt: '2026-10-22T13:21:00Z',
      report: { cases: [{ case: 'A refund on stage reaches the customer after a failure', result: 'failed', evidence: 'The webhook went out once' }] },
    });
    const RULE = closePartOf('retro', {
      endedAt: '2026-10-22T13:28:00Z', report: { rule: 'Run the refund tests against the stage database', why: 'the stage case caught it' },
    });
    const onClose = (p: Parameters<typeof withStage>[0], more: Parameters<typeof run>[0] = {}) => run({
      state: 'handed-off', handoff: PULL_REQUEST_OPENED, prUrl: PULL_REQUEST_OPENED.pullRequestUrl, endedAt: PULL_REQUEST_OPENED.at,
      pipeline: p, ...more,
    });
    /** The buttons outside dialogs with the primary look: one at most on the page. */
    const primaries = (el: HTMLElement) => [...el.querySelectorAll('.gw-btn--primary')].filter((b) => !b.closest('dialog'))
      .map((b) => b.getAttribute('aria-label') ?? b.textContent?.replace(/\s+/g, ' ').trim());

    it('after a failure, sends the work back to Implementation in one click, beside Close anyway', async () => {
      api['runs'].mockResolvedValue([onClose(closing([MERGED, FAILED_CASE], { waiting: 'failed' }))]);
      const back = run({ state: 'working', pipeline: afterWork('implementation', [], { round: 2 }) });
      api['sendBackFromClose'] = vi.fn().mockResolvedValue(back);
      const { el, text, button, click, lastToast } = await open();
      const alert = el.querySelector<HTMLElement>('#tk-asked')!;
      expect(alert.classList).toContain('gw-alert--warning');
      expect(text('.gw-alert__title', alert)).toBe('1 case failed on the test environment');
      expect(text('.gw-alert__body', alert)).toBe('Back on Implementation, Claude Code gets what failed and fixes it, and all three checks run again.');
      // Close anyway sets the failure aside: no icon, and not the primary action.
      const anyway = button('Close anyway', alert)!;
      expect(anyway.querySelector('svg')).toBeNull();
      expect(primaries(el)).toEqual(['Send back to Implementation']);
      expect(text('#tk-stage-t')).toBe('Close');
      expect(text('.gw-card__description', el.querySelector<HTMLElement>('[aria-labelledby="tk-stage-t"]')!))
        .toBe('Close failed · waits for your decision');
      expect(text('[data-stage="close"]', card(el))).toBe(
        'Close, failed: waits for your decision 1 case failed on the test environment · waits for you',
      );

      api['runs'].mockResolvedValue([back]);
      await click(button('Send back to Implementation', alert));
      expect(api['sendBackFromClose']).toHaveBeenCalledExactlyOnceWith('run_1');
      expect(lastToast()).toMatchObject({
        title: 'Sent back to Implementation', body: 'Claude Code fixes what failed, then all three checks run again.',
      });
      expect(el.querySelector('#tk-asked')).toBeNull();
    });

    it('closes the task as it is after a failure, and says why it couldn’t when it can’t', async () => {
      const failed = onClose(closing([MERGED, FAILED_CASE], { waiting: 'failed' }));
      api['runs'].mockResolvedValue([failed]);
      const closed = onClose(closing([MERGED, FAILED_CASE, closePartOf('main', { report: { outcome: 'anyway' } })], {}, { state: 'done', outcome: 'done' }));
      api['closeAnyway'] = vi.fn()
        .mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'Nothing to decide', detail: 'Close doesn’t wait for a decision now.' }))
        .mockResolvedValueOnce(closed);
      const { el, button, click, lastToast } = await open();
      await click(button('Close anyway'));
      expect(lastToast()).toMatchObject({ tone: 'danger', title: 'Nothing to decide' });
      expect(button('Close anyway')?.getAttribute('aria-busy')).toBeNull();
      api['runs'].mockResolvedValue([closed]);
      await click(button('Close anyway'));
      expect(lastToast()).toMatchObject({ tone: 'success', title: 'Task closed', body: 'PAY-311 is closed as it is.' });
      expect(el.querySelector('#tk-asked')).toBeNull();
    });

    it('after the merge, starts the check on the test environment in one click', async () => {
      api['runs'].mockResolvedValue([onClose(closing([MERGED], { waiting: 'environment' }))]);
      const checking = onClose(closing([MERGED, closePartOf('environment', { outcome: 'working' })]), { state: 'working' });
      api['checkEnvironment'] = vi.fn().mockResolvedValue(checking);
      const { el, text, button, click, lastToast } = await open();
      const alert = el.querySelector<HTMLElement>('#tk-asked')!;
      expect(alert.classList).toContain('gw-alert--info');
      expect(text('.gw-alert__title', alert)).toBe('Ready for the test environment');
      expect(primaries(el)).toEqual(['Check on the test environment']);
      api['runs'].mockResolvedValue([checking]);
      await click(button('Check on the test environment', alert));
      expect(api['checkEnvironment']).toHaveBeenCalledExactlyOnceWith('run_1');
      expect(lastToast()).toMatchObject({
        title: 'Checking on the test environment', body: 'Claude Code runs the case of the test plan through the run’s endpoints.',
      });
      expect(el.querySelector('#tk-asked')).toBeNull();
      expect(text('[data-stage="close"]', card(el))).toBe('Close, in progress Checking on the test environment');
    });

    it('marks the merge GateRook can’t read in one click; it can wait, so Send stays primary', async () => {
      const unread = closePartOf('merge', {
        outcome: 'waiting', report: { pulls: [], via: 'cli', problem: 'GitHub answered 401: the token was revoked', failures: 3 },
      });
      api['runs'].mockResolvedValue([onClose(closing([unread], { waiting: 'merge' }))]);
      api['markMerged'] = vi.fn().mockResolvedValue(onClose(closing([MERGED], { waiting: 'environment' })));
      const { el, text, button, click, lastToast } = await open();
      expect(text('#tk-asked .gw-alert__body')).toBe('GitHub answered 401: the token was revoked. Mark the work merged once it is, and Close goes on.');
      expect(primaries(el)).toEqual(['Send to Claude Code']);
      await click(button('Mark as merged'));
      expect(api['markMerged']).toHaveBeenCalledExactlyOnceWith('run_1');
      expect(lastToast()).toMatchObject({ title: 'Marked as merged', body: 'The check on the test environment is next.' });
    });

    it('adds the rule the retrospective suggests in one click, or skips it, with no message box while it waits', async () => {
      api['runs'].mockResolvedValue([onClose(closing([MERGED, RULE], { waiting: 'rule' }))]);
      const closedWith = (outcome: 'added' | 'skipped') => onClose(closing(
        [MERGED, RULE, closePartOf('main', { report: { outcome, rule: 'Run the refund tests against the stage database' } })], {},
        { state: 'done', outcome: 'done' },
      ));
      api['addRule'] = vi.fn().mockResolvedValue(closedWith('added'));
      api['skipRule'] = vi.fn().mockResolvedValue(closedWith('skipped'));
      const { el, text, button, click, lastToast } = await open();
      const alert = el.querySelector<HTMLElement>('#tk-asked')!;
      expect(alert.classList).toContain('gw-alert--brand');
      expect(text('.gw-alert__title', alert)).toBe('1 rule suggested for the project');
      expect(text('.gw-alert__body', alert)).toBe('“Run the refund tests against the stage database.” From this task: the stage case caught it.');
      expect(primaries(el)).toEqual(['Add to project rules']);
      expect(button('Skip', alert)!.querySelector('svg')).toBeNull();
      // The decision is the person's alone: no message box, and nothing to send the agent.
      expect(el.querySelector('form[gwRunComposer]')).toBeNull();

      api['runs'].mockResolvedValue([closedWith('added')]);
      await click(button('Add to project rules', alert));
      expect(api['addRule']).toHaveBeenCalledExactlyOnceWith('run_1');
      // The project by its name, as the issue has it.
      expect(lastToast()).toMatchObject({
        tone: 'success', title: 'Rule added', body: 'Agents get it at the start of every run on Payments. PAY-311 is closed.',
      });
      expect(el.querySelector('#tk-asked')).toBeNull();
    });

    it('after GateRook’s own turn on Close, keeps the agent’s summary without next messages to send', async () => {
      // The retrospective resumed the run's conversation: it is idle again, and its last reply is the summary.
      api['runs'].mockResolvedValue([onClose(closing([MERGED, RULE], { waiting: 'rule' }), { state: 'idle' })]);
      api['runItems'].mockResolvedValue({
        runId: 'run_1', items: [...ITEMS.slice(0, 6), item(7, 'text', { text: 'Retries now back off 3 times.\n\nTests pass.' })],
        seq: 7, more: false,
      });
      const { el, text, click } = await open();
      await click(el.querySelector('[aria-controls="tk-chat"]'));
      const history = el.querySelector('ol[gwRunTimeline]')!;
      expect(text('#tk-summary gw-chat-markdown', history)).toBe('Retries now back off 3 times. Tests pass.');
      // The work is merged: testing it or walking through it again isn't the next step, and a message would take
      // the work back from Close.
      expect(history.querySelector('#tk-summary [role="group"]')).toBeNull();
      expect(primaries(el)).toEqual(['Add to project rules']);
      // Nothing on Close opens Hand off again: its plan isn't read.
      expect(api['handOffPlan']).not.toHaveBeenCalled();
    });

    it('skips the rule, and the task closes without it', async () => {
      api['runs'].mockResolvedValue([onClose(closing([MERGED, RULE], { waiting: 'rule' }))]);
      api['skipRule'] = vi.fn().mockResolvedValue(onClose(closing([MERGED, RULE], {}, { state: 'done', outcome: 'done' })));
      const { button, click, lastToast } = await open();
      await click(button('Skip'));
      expect(api['skipRule']).toHaveBeenCalledExactlyOnceWith('run_1');
      expect(lastToast()).toMatchObject({ tone: 'success', title: 'Task closed', body: 'PAY-311 is closed without a new rule.' });
    });

    it('closes a task whose project has the rule already in one click, and says nothing was added', async () => {
      // Only the run's own read has the project's rules, as the core gives them.
      const waiting = onClose(closing([MERGED, RULE], { waiting: 'rule' }));
      const kept = onClose(closing(
        [MERGED, RULE, closePartOf('main', { report: { outcome: 'added', rule: 'Run the refund tests against the stage database', already: true } })], {},
        { state: 'done', outcome: 'done' },
      ));
      api['runs'].mockResolvedValue([waiting]);
      api['run'] = vi.fn().mockResolvedValue({ ...waiting, projectRules: { count: 3, max: 30, has: true } });
      api['addRule'] = vi.fn().mockResolvedValue(kept);
      const { el, text, button, click, lastToast } = await open();
      const alert = el.querySelector<HTMLElement>('#tk-asked')!;
      expect(text('.gw-alert__title', alert)).toBe('The project has this rule already');
      expect(text('.gw-alert__body', alert)).toBe(
        '“Run the refund tests against the stage database.” Payments gives it to every new run, so there is nothing to add.',
      );
      expect(primaries(el)).toEqual(['Close task']);
      expect(button('Skip', alert)).toBeNull();

      api['runs'].mockResolvedValue([kept]);
      api['run'].mockResolvedValue(kept);
      await click(button('Close task', alert));
      expect(api['addRule']).toHaveBeenCalledExactlyOnceWith('run_1');
      expect(lastToast()).toMatchObject({
        tone: 'success', title: 'Task closed', body: 'PAY-311 is closed. Payments has this rule already, so nothing was added.',
      });
    });

    it('at as many rules as a project keeps, opens its settings in Ticket systems, and Skip still closes the task', async () => {
      const waiting = onClose(closing([MERGED, RULE], { waiting: 'rule' }));
      api['runs'].mockResolvedValue([waiting]);
      api['run'] = vi.fn().mockResolvedValue({ ...waiting, projectRules: { count: 30, max: 30, has: false } });
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const { el, text, button, click } = await open();
      const alert = el.querySelector<HTMLElement>('#tk-asked')!;
      expect(text('.gw-alert__body', alert)).toContain('Payments has 30 rules for agents, as many as a project keeps. Remove one in Ticket systems to add this one.');
      expect(primaries(el)).toEqual(['Open Ticket systems']);
      expect(button('Skip', alert)).not.toBeNull();
      await click(button('Open Ticket systems', alert));
      expect(navigate).toHaveBeenCalledExactlyOnceWith(['/tasks/trackers'], { queryParams: { connection: 'tc_1', edit: 'PAY' } });
      expect(api['addRule']).toBeUndefined();
    });

    it('once closed, takes nothing more: no message box, no Continue run, no Switch agent; Discard run stays', async () => {
      const main = closePartOf('main', { endedAt: '2026-10-22T13:30:00Z', report: { outcome: 'none' } });
      api['runs'].mockResolvedValue([onClose(closing([MERGED, main], {}, { state: 'done', outcome: 'done', summary: 'Closed', endedAt: '2026-10-22T13:30:00Z' }))]);
      const { el, text, button } = await open();
      expect(el.querySelector('#tk-asked')).toBeNull();
      expect(el.querySelector('form[gwRunComposer]')).toBeNull();
      expect(text('.gw-card__description', el.querySelector<HTMLElement>('[aria-labelledby="tk-stage-t"]')!)).toBe('Closed at 13:30');
      const menu = [...el.querySelectorAll('.gw-page-header [role="menuitem"]')].map((m) => m.textContent?.replace(/\s+/g, ' ').trim() ?? '');
      expect(menu.some((m) => m.startsWith('Continue run'))).toBe(false);
      expect(menu.some((m) => m.startsWith('Switch agent'))).toBe(false);
      expect(menu.some((m) => m.startsWith('Discard run'))).toBe(true);
      expect(button('Send to Claude Code')).toBeNull();
    });
  });

  it('keeps the agent’s usage limit out of the way once the work is reported: the hand-off doesn’t wait for it', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', pipeline: withStage(afterWork('hand-off'), 'checks', { parts: checks(1) }) })]);
    api['runItems'].mockResolvedValue({
      items: [...ITEMS.slice(0, 6), item(8, 'usage', { limitReached: true, limitScope: 'account' })], seq: 8, more: false,
    });
    const { el, button } = await open();
    // Try again there would send a message, which takes the run back to Implementation.
    expect(el.querySelector('#tk-usage-limit')).toBeNull();
    expect(button('Hand off PAY-311', el.querySelector('#tk-asked')!)?.classList).toContain('gw-btn--primary');
  });

  it('takes the keyboard to the alert from Review plan on Tasks', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', mode: 'plan', pipeline: waitingApproval() })]);
    await open('/tasks/task?connection=tc_1&key=PAY-311#tk-asked');
    expect(document.activeElement?.id).toBe('tk-asked');
  });
});
