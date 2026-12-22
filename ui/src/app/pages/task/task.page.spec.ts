import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { ApiError } from '../../core/api/api-error';
import { ChangedFile, DevelopmentApi, QueuedMessage, Run, RunActions, RunDiff, RunFileDiff, RunItem } from '../../core/api/development.api';
import { DesktopBridge, RunBrowserPick } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { KnownIssues } from '../../core/stores/known-issues.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { ClipboardWriter } from '../../kit/clipboard';
import { provideKitIcons } from '../../kit/icons';
import { selectFromFragment } from '../../kit/tabs';
import { ToastService } from '../../kit/toast.service';
import { GITHUB_SETTINGS, JIRA_SETTINGS } from '../tasks/run-settings.fixtures';
import { RunMessageDrafts } from './run-message-drafts';
import { GwTaskIssueReader } from './task-issue-reader';
import { TaskStartAttachments } from './task-start-attachments';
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

const resumeWork = { id: '21', label: 'Resume work', status: 'In progress', statusCategory: 'indeterminate' };

const completedRetryItems = ITEMS.slice(0, 6).map(i => i.kind === 'plan'
  ? item(i.seq, 'plan', { steps: [{ text: 'Implement and verify retries', status: 'completed' }] }) : i);

const waiting = (id: string, text: string): QueuedMessage => ({
  id,
  text,
  attachments: [],
  at: '2026-10-22T12:20:00Z',
});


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
    issueTransitions: vi.fn().mockResolvedValue([]),
    transitionIssue: vi.fn().mockResolvedValue(resumeWork),
    issueDetails: vi.fn().mockResolvedValue({ acceptanceCriteria: 'Retry at most three times.',
      comments: [{ author: 'Sam Rivera', at: '2026-10-22T11:00:00Z', body: 'Keep the original event ID.' }],
      images: [], leftOut: [] }),
    runDelivery: vi.fn().mockResolvedValue({ pullRequests: [], requests: [] }),
    runSettings: vi.fn().mockResolvedValue(JIRA_SETTINGS),
    runItems: vi.fn().mockResolvedValue({ runId: 'run_1', items: ITEMS, seq: 9, more: false }),
    suggestReply: vi.fn().mockResolvedValue({ text: null }),
    runDiff: vi.fn().mockResolvedValue(ONE_FILE),
    runFileDiff: vi.fn(),
    runApprovals: vi.fn().mockResolvedValue([]),
    runActions: vi.fn().mockResolvedValue(PLAN),
    publishWithAgent: vi.fn(),
    repositoryPull: vi.fn().mockResolvedValue({ pull: null, compareUrl: null }),
    mergePull: vi.fn(),
    draftPull: vi.fn(),
    accountModels: vi.fn().mockResolvedValue({ models: [], message: null }),
    scopeBranches: vi.fn().mockResolvedValue({ branches: ['main', 'master', 'release'], defaultBranch: 'main' }),
    recommendSkills: vi.fn().mockResolvedValue({ recommended: [] }),
    previewRun: vi.fn().mockResolvedValue(preview({ key: 'ORD-485' })),
    startRun: vi.fn(),
    rememberRunMode: vi.fn().mockResolvedValue({ mode: 'edit' }),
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
    openChatLink: vi.fn().mockResolvedValue(undefined),
    openWorktree: vi.fn().mockResolvedValue(undefined),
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

async function open(url = '/tasks/task?connection=tc_1&key=PAY-311', waitForWorkspaceRuns = true) {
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
  if (url.includes('workspace=true')) {
    const store = TestBed.inject(DevelopmentStore);
    const runs = store.loadRuns();
    await store.load();
    if (waitForWorkspaceRuns) await runs;
  }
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
  const emit = (type: string, e: unknown) =>
    handlers.filter(([t]) => t === type).forEach(([, fn]) => fn(e));
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { harness, el, settle, squash, text, button, click, searchFiles, kv, emit, lastToast };
}

function browserTab() {
  const tab = { id: 't1', title: 'Sign in', url: 'http://localhost:5173/login', loading: false, crashed: false };
  api['runBrowser'] = vi.fn().mockResolvedValue({ enabled: true, available: true, sites: [] });
  desktop['runBrowserAvailable'] = true;
  desktop['runBrowserPreview'] = vi.fn().mockResolvedValue('/9j/2Q==');
  desktop['showRunBrowser'] = vi.fn().mockResolvedValue({ runId: 'run_1', tabs: [tab], current: tab.id, owner: 'agent' });
  return tab;
}

describe('Task: the agent at work', () => {
  it('shows app access and macOS permissions together in chat, with a separate Stop for each active app', async () => {
    const apps = [
      { token: 'app-1', name: 'Notes', bundleId: 'com.apple.Notes' },
      { token: 'app-2', name: 'TextEdit', bundleId: 'com.apple.TextEdit' },
    ];
    const computerAppDecision = vi.fn().mockResolvedValue(undefined);
    const computerAppState = vi.fn().mockResolvedValueOnce({ pending: null, active: apps })
      .mockResolvedValue({ pending: null, active: apps.slice(0, 1) });
    Object.assign(desktop, {
      computerUseAvailable: true, computerAppsAvailable: true, computerAppState, computerAppDecision,
      computerUseAccess: vi.fn().mockResolvedValue('screen'), onComputerUseAccess: () => () => undefined,
    });
    const { el, button, click } = await open();
    const access = el.querySelector('#tk-chat gw-computer-use-access')!;
    expect(button('Grant access', access)).not.toBeNull();
    expect(access.textContent).toContain('com.apple.Notes');
    expect(access.textContent).toContain('com.apple.TextEdit');
    const stops = Array.from(access.querySelectorAll('button')).filter(b => b.textContent.trim() === 'Stop');
    expect(stops).toHaveLength(2);
    expect(stops[1].getAttribute('aria-label')).toContain('TextEdit');
    await click(stops[1]);
    expect(computerAppDecision.mock.calls).toEqual([['stop', 'run_1', 'app-2']]);
    expect(access.textContent).toContain('com.apple.Notes');
    expect(access.textContent).not.toContain('com.apple.TextEdit');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('removes Grant access when the desktop closes the task during a retry', async () => {
    let update!: (id: string) => void;
    const pending = vi.fn().mockResolvedValueOnce('control').mockImplementationOnce(async () => {
      update('run_1');
      throw new Error('Task closed');
    }).mockResolvedValueOnce(null);
    Object.assign(desktop, {
      computerUseAvailable: true,
      computerUseAccess: pending,
      onComputerUseAccess: (cb: (id: string) => void) => { update = cb; return () => undefined; },
    });
    const { el, button, click } = await open();
    expect(el.querySelector('#tk-chat')?.textContent).toContain('window control');
    await click(button('Grant access'));
    expect(button('Grant access')).toBeNull();
    expect(el.querySelector('#tk-chat')?.textContent).not.toContain('Access granted');
  });

  it('offers Grant access in the matching chat and reopens setup only from the button', async () => {
    let update!: (id: string) => void;
    const pending = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('screen')
      .mockResolvedValueOnce('screen').mockResolvedValueOnce(null);
    Object.assign(desktop, {
      computerUseAvailable: true,
      computerUseAccess: pending,
      onComputerUseAccess: (cb: (id: string) => void) => { update = cb; return () => undefined; },
    });
    const { el, button, click, settle } = await open();
    expect(button('Grant access')).toBeNull();
    update('run_2');
    await settle();
    expect(button('Grant access')).toBeNull();
    update('run_1');
    await settle();
    expect(el.querySelector('#tk-chat')?.textContent).toContain('Screen Recording');
    await click(button('Grant access'));
    expect(button('Grant access')).not.toBeNull();
    await click(button('Grant access'));
    expect(button('Grant access')).toBeNull();
    expect(pending.mock.calls).toEqual([['run_1', 'pending'], ['run_1', 'pending'], ['run_1', 'grant'], ['run_1', 'grant']]);
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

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
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      item(1, 'user', { text: 'Update the handler' }),
      item(2, 'text', { text: 'The handler now retries failed requests.' }),
    ], seq: 2, more: false });
    api['runs'].mockResolvedValue([run({ state: 'idle', queue: [message] })]);
    api['sendQueuedNow'].mockResolvedValue(run({ queue: [], version: 4 }));
    const { el, click } = await open();
    expect(el.querySelector('#tk-review')).not.toBeNull();
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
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

  it('updates usage below the input and returns focus on Escape without sending a message', async () => {
    api['runs'].mockResolvedValue([run()]);
    const context = item(1, 'usage', { agentGeneration: 0, contextUsed: 72000, contextWindow: 200000 });
    const quota = item(2, 'usage', { agentGeneration: 0, windows: [{ label: 'Weekly limit', usedPercent: 71 }] });
    api['runItems'].mockResolvedValue({ items: [context, quota], seq: 2, more: false });
    const { el, click, text, emit, settle } = await open();
    const limits = el.querySelector<HTMLButtonElement>('.gw-composer__options > :last-child > [aria-controls="tk-reply-limits"]')!;
    const trigger = el.querySelector<HTMLButtonElement>('gw-model-picker + .gw-menu-host > [aria-controls="tk-reply-context"]')!;
    const controls = trigger.closest('.gw-toolbar');
    expect(controls?.querySelector('gw-model-picker')).toBeTruthy();
    expect(trigger.closest('.gw-btn-group')).toBeNull();
    expect(limits.textContent?.trim()).toBe('');
    expect(trigger.textContent?.trim()).toBe('');
    expect(trigger.getAttribute('aria-label')).toContain('128,000 tokens left');
    const ring = limits.querySelector('circle[stroke-dasharray]')!;
    const bar = trigger.querySelector<HTMLElement>('.gw-progress')!;
    expect(ring.getAttribute('stroke-dasharray')).toBe('0.71 1');
    expect(bar.style.getPropertyValue('--gw-progress')).toBe('0.36');
    await click(limits);
    expect(text('#tk-reply-limits')).toContain('71% used');
    expect(text('#tk-reply-limits')).not.toContain('tokens');
    expect(el.querySelector('#tk-usage-limit')).toBeNull();
    await click(trigger);
    expect(limits.getAttribute('aria-expanded')).toBe('false');
    const panel = el.querySelector<HTMLElement>('#tk-reply-context')!;
    expect(panel.hidden).toBe(false);
    expect(panel.querySelectorAll('[role="meter"]')).toHaveLength(1);

    api['runItems'].mockResolvedValue({ items: [{ ...context, seq: 3, payload: { ...context.payload, contextUsed: 1000 } }],
      seq: 3, more: false });
    emit('development.run', { runId: 'run_1', seq: 3 });
    await settle();
    expect(trigger.textContent?.trim()).toBe('');
    expect(ring.getAttribute('stroke-dasharray')).toBe('0.71 1');
    expect(bar.style.getPropertyValue('--gw-progress')).toBe('0.005');
    expect(text('#tk-reply-context')).toContain('199,000 tokens left');
    expect(text('#tk-reply-context')).toContain('1,000 of 200,000 tokens used');
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('matches the context bar and the plan ring to their meters as usage changes', async () => {
    api['runs'].mockResolvedValue([run()]);
    const context = item(1, 'usage', { agentGeneration: 0, contextUsed: 244351, contextWindow: 258400 });
    const quota = item(2, 'usage', { agentGeneration: 0, windows: [
      { label: '5-hour limit', usedPercent: 32 }, { label: 'Weekly limit', usedPercent: 90 },
    ] });
    api['runItems'].mockResolvedValue({ items: [context, quota], seq: 2, more: false });
    const { el, click, emit, settle } = await open();
    const trigger = el.querySelector<HTMLButtonElement>('[aria-controls="tk-reply-context"]')!;
    await click(trigger);
    const bar = trigger.querySelector<HTMLElement>('.gw-progress')!;
    const meter = el.querySelector<HTMLElement>('#tk-reply-context [role="meter"]')!;
    expect(trigger.getAttribute('aria-label')).toContain('14,049 tokens left');
    expect(bar.classList.contains('gw-progress--warning')).toBe(true);
    expect(meter.dataset['level']).toBe('warn');
    expect(bar.style.getPropertyValue('--gw-progress')).toBe(String(244351 / 258400));
    expect(bar.style.getPropertyValue('--gw-progress')).toBe(meter.style.getPropertyValue('--gw-meter'));

    const ring = el.querySelector('[aria-controls="tk-reply-limits"] svg')!;
    const weekly = el.querySelector<HTMLElement>('#tk-reply-limits .gw-stack:last-child [role="meter"]')!;
    expect(ring.classList.contains('gw-fg-warning')).toBe(true);
    expect(weekly.dataset['level']).toBe('warn');
    expect(ring.querySelector('[stroke-dasharray]')?.getAttribute('stroke-dasharray')).toBe(weekly.style.getPropertyValue('--gw-meter') + ' 1');

    for (const [seq, used, tone, level] of [[3, 100, 'danger', 'critical'], [4, 89, 'brand', null]] as const) {
      api['runItems'].mockResolvedValue({ items: [item(seq, 'usage', { agentGeneration: 0, contextUsed: used, contextWindow: 100 })], seq, more: false });
      emit('development.run', { runId: 'run_1', seq });
      await settle();
      expect(bar.classList.contains('gw-progress--' + tone)).toBe(true);
      expect(meter.getAttribute('data-level')).toBe(level);
      expect(bar.style.getPropertyValue('--gw-progress')).toBe(String(used / 100));
      expect(bar.style.getPropertyValue('--gw-progress')).toBe(meter.style.getPropertyValue('--gw-meter'));
    }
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

  it('shows each TurboCode worker once and updates its model, result and disposition from run events', async () => {
    api['runs'].mockResolvedValue([run({ turboCode: true, turboConcurrency: 4 })]);
    const job = (seq: number, id: string, status: string, result = '', disposition = '') => item(seq, 'turbo_worker', {
      jobId: id, title: id === 'app' ? 'Implement the handler' : 'Check the API build',
      repository: id, status, model: 'worker-model', result, disposition,
    });
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', seq: 3, items: [
      job(1, 'app', 'queued'), job(2, 'api', 'queued'), job(3, 'app', 'running'),
    ], more: false });
    const { el, emit, settle } = await open();
    const panel = el.querySelector('[gwTurboWorkers]')!;
    const rows = () => [...panel.querySelectorAll('li')].map(row => row.textContent?.replace(/\s+/g, ' ').trim());
    expect(panel.textContent).toContain('Up to 4 in parallel');
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain('Running');
    expect(rows()[0]).toContain('worker-model');
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', seq: 8, items: [
      job(4, 'app', 'completed', 'Compilation succeeded'),
      job(5, 'app', 'processed', 'Compilation succeeded', 'integrated'),
      job(6, 'api', 'failed', 'Build error <unsafe-element>'),
      job(7, 'other', 'cancelled'),
      job(8, 'review', 'processed', 'Review was interrupted', 'discarded'),
    ], more: false });
    emit('development.run', { runId: 'run_1' });
    await settle();
    expect(rows()).toHaveLength(4);
    expect(rows()[0]).toMatch(/Integrated.*Compilation succeeded/);
    expect(rows()[1]).toMatch(/Failed.*Build error <unsafe-element>/);
    expect(rows()[2]).toContain('Cancelled');
    const badges = [...panel.querySelectorAll('.gw-badge')];
    expect(badges[0].classList.contains('gw-badge--success')).toBe(true);
    expect(badges[3].textContent?.trim()).toBe('Discarded');
    expect(badges[3].classList.contains('gw-badge--neutral')).toBe(true);
    expect(panel.querySelector('unsafe-element')).toBeNull();
    expect(panel.querySelector('[role="status"]')?.textContent).toContain('4 of 4 finished');
  });

  it('groups assignments by name and role and keeps verification verdicts visible after processing', async () => {
    api['runs'].mockResolvedValue([run({ turboCode: true })]);
    const job = (seq: number, jobId: string, title: string, group: string, role: string, status: string,
        details: Record<string, string> = {}) => item(seq, 'turbo_worker', { jobId, title, group, role, status, ...details });
    const jobs = [
      job(1, 'edit', 'Implement storage', 'memory-api', 'implement', 'processed', { disposition: 'integrated' }),
      job(2, 'unit', 'Exercise serialization', 'memory-api', 'verify', 'completed',
        { verdict: 'fail', sourceJobId: 'edit', result: 'Unexpected serialized value' }),
      job(3, 'smoke', 'Verify foreign keys', 'memory-api', 'verify', 'processed',
        { verdict: 'blocked', sourceJobId: 'edit', disposition: 'reviewed', result: 'Fixture unavailable' }),
      job(4, 'other', 'Review the docs', 'docs', 'review', 'running'),
      job(5, 'legacy', 'Compile the extension', '', '', 'queued'),
      job(6, 'edit2', 'Correct serialized output', 'memory-api', 'implement', 'completed', { sourceJobId: 'edit' }),
    ];
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', seq: 6, items: jobs, more: false });
    const { el, emit, settle } = await open();
    const panel = el.querySelector('[gwTurboWorkers]')!;
    const groups = () => [...panel.querySelectorAll('.worker-group')];
    expect(groups().map(group => group.querySelector('h3')?.textContent?.trim()))
      .toEqual(['memory-api', 'docs', 'Other assignments']);
    const memory = groups()[0];
    expect(memory.querySelector('.group-heading')?.textContent).toContain('4 of 4 finished');
    expect([...memory.querySelectorAll('.role-label')].map(role => role.textContent)).toEqual(['Implementation', 'Verification']);
    const candidate = memory.querySelectorAll('[aria-label="Implementation"] li')[1];
    expect(candidate.querySelector('.gw-badge--neutral')?.textContent).toBe('Awaiting checks');
    expect(candidate.textContent).toContain('Revises Implement storage');
    const checks = memory.querySelectorAll('[aria-label="Verification"] li');
    expect(checks).toHaveLength(2);
    expect(checks[0].querySelector('.gw-badge--danger')?.textContent).toBe('Failed');
    expect(checks[1].querySelector('.gw-badge--warning')?.textContent).toBe('Blocked');
    expect(checks[1].textContent).toContain('Checks Implement storage');
    expect(checks[1].textContent).toContain('Reviewed');
    expect(checks[1].textContent).toContain('Fixture unavailable');
    api['runItems'].mockResolvedValueOnce({ runId: 'run_1', seq: 7, items: [
      job(7, 'other', 'Review the docs', 'docs', 'review', 'processed', { verdict: 'pass', disposition: 'reviewed' }),
    ], more: false });
    emit('development.run', { runId: 'run_1' });
    await settle();
    expect(groups()[1].querySelector('.gw-badge--success')?.textContent).toBe('Passed');
    expect(groups()[1].textContent).toContain('Reviewed');
    expect(panel.querySelector('[role="status"]')?.textContent).toContain('5 of 6 finished');
  });

  it('updates the base branch of the selected repository in the open Run card', async () => {
    const repository = (id: string) => ({
      id, folder: '/code/' + id, worktree: '/worktrees/' + id,
      branch: 'gaterook/pay-311', baseBranch: 'main', baseSha: 'abc123',
    });
    const app = repository('1-app');
    const docs = repository('2-docs');
    const initial = run({ repositories: [app, docs] });
    api['runs'].mockResolvedValue([initial]);
    const { kv, emit } = await open();
    expect(kv('tk-run-t')['1-app task branch']).toBe('gaterook/pay-311 from main');

    api['runs'].mockResolvedValue([{ ...initial, baseBranch: 'develop', baseSha: 'def456',
      repositories: [{ ...app, baseBranch: 'develop', baseSha: 'def456' }, docs] }]);
    emit('development.run', { runId: initial.id, state: initial.state, waiting: null, seq: initial.seq });

    await vi.waitFor(() => expect(kv('tk-run-t')['1-app task branch']).toBe('gaterook/pay-311 from develop'));
    expect(kv('tk-run-t')['2-docs task branch']).toBe('gaterook/pay-311 from main');
  });

  it.each([
    { live: false, allowOther: true },
    { live: true, allowOther: false },
  ])('answers a coordinator question with workers running (live=$live, Other=$allowOther)', async ({ live, allowOther }) => {
    let current = run({ agent: 'codex', accountId: 'ac_cx_1', turboCode: true, turboConcurrency: 2,
      waiting: live ? null : 'question', seq: live ? 1 : 2 });
    const worker = item(1, 'turbo_worker', { jobId: 'active', title: 'Compile source', status: 'running' });
    const question = { ...item(2, 'question', { text: 'Which checks should I run?', state: 'waiting',
      header: 'Checks', choices: ['Compile', 'Lint'], descriptions: ['Check types', 'Check style'], allowOther }),
      itemId: '1@question:checks' };
    const items = live ? [worker] : [worker, question];
    api['runs'].mockImplementation(async () => [current]);
    api['runItems'].mockImplementation(async (id: string, after: number) =>
      ({ runId: id, seq: current.seq, items: items.filter(i => i.seq > after), more: false }));
    api['answer'].mockImplementation(async (_runId: string, _itemId: string, answer: string) => {
      current = { ...current, seq: 3, version: current.version + 1, waiting: null };
      items.push({ ...question, seq: 3, payload: { ...question.payload, answer, state: 'answered' } });
      return current;
    });

    const { el, click, button, emit, settle } = await open();
    if (live) {
      expect(button('Compile')).toBeNull();
      items.push(question);
      current = { ...current, seq: 2, version: current.version + 1, waiting: 'question' };
      emit('development.run', { runId: current.id, state: current.state, waiting: current.waiting, seq: current.seq });
      await settle();
    }
    const callout = el.querySelector('#tk-waiting')!;
    expect(callout.textContent).toContain('Which checks should I run?');
    expect(button('Compile', callout)).not.toBeNull();
    if (allowOther) {
      await click(button('Other (write your own answer)', callout));
      const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      expect(document.activeElement).toBe(box);
      box.value = 'Run both checks';
      box.dispatchEvent(new Event('input'));
      await settle();
      await click(el.querySelector('#tk-reply button[type=submit]'));
    } else {
      expect(el.querySelector('#tk-reply-text')).toBeNull();
      expect(button('Other (write your own answer)', callout)).toBeNull();
      await click(button('Compile', callout));
    }
    const answer = allowOther ? 'Run both checks' : 'Compile';
    expect(api['answer']).toHaveBeenCalledExactlyOnceWith(current.id, question.itemId, answer);
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(el.querySelector('#tk-waiting')).toBeNull();
    expect(el.querySelector('.gw-timeline')?.textContent).toContain('Your answer');
    expect(el.querySelector('.gw-timeline blockquote')?.textContent).toContain(answer);
    expect(el.querySelector('#tk-reply-text')).not.toBeNull();
  });

  it('sends a saved Codex choice immediately without sending or clearing the draft and its files', async () => {
    const title = 'Do you approve implementing shared memory through the managed task agents’ MCP server, with access scoped to the run’s project and selected repositories?';
    const choices = ['Approve the plan', 'Revise the plan or access scope'];
    const question = { ...item(2, 'text', { text: [title, ...choices.map(s => '- ' + s)].join('\n') }), itemId: 'call_test' };
    const items = [ITEMS[0], question, item(3, 'tool', { kind: 'execute', command: 'npm test' }), item(4, 'text', { text: 'Checking the tests.' })];
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 4 });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockImplementation(async (id: string, after: number) =>
      ({ runId: id, seq: items.at(-1)!.seq, items: items.filter(i => i.seq > after), more: false }));
    api['sendMessage'].mockImplementation(async (_id: string, text: string) => {
      items.push(item(5, 'user', { text }));
      return { run: { ...current, seq: 5 }, queued: false };
    });
    desktop['agentFilesPickerAvailable'] = true;
    desktop['chooseAgentFiles'] = vi.fn().mockResolvedValue([{ token: 'gr_1', display: 'notes.md' }]);
    const { el, button, click, text } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = 'Keep the existing tests.';
    box.dispatchEvent(new Event('input'));
    await click(el.querySelector('#tk-reply-add [role=menuitem]'));
    expect(text('#tk-reply .gw-tag__label')).toBe('notes.md');
    await click(button(choices[0]));
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, choices[0], [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
    expect(api['answer']).not.toHaveBeenCalled();
    expect(api['decide']).not.toHaveBeenCalled();
    expect(box.value).toBe('Keep the existing tests.');
    expect(text('#tk-reply .gw-tag__label')).toBe('notes.md');
    expect(text('.gw-timeline__item--outgoing gw-chat-markdown')).toBe(choices[0]);
    expect(button(choices[0])).toBeNull();
  });

  it('sends a numbered Cursor choice as a normal message and shows it in the queue', async () => {
    const title = 'Which local base should I use?';
    const choices = ['`develop` (recommended)', '`main`'];
    const text = [title, '1. ' + choices[0], '2. ' + choices[1], '', 'Reply with **1** or **2**.'].join('\n');
    const current = run({ agent: 'cursor', accountId: 'ac_cursor', seq: 1 });
    api['agents'].mockResolvedValue([
      ...AGENTS,
      { ...AGENTS[1], id: 'cursor', name: 'Cursor', accounts: [{ ...AGENTS[1].accounts[0], id: 'ac_cursor' }] },
    ]);
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [item(1, 'text', { text })], more: false });
    api['sendMessage'].mockResolvedValue({ run: { ...current, queue: [waiting('q1', choices[0])] }, queued: true });
    const { el, button, click } = await open();
    expect(el.querySelector('.chat-answer-options')?.getAttribute('aria-label')).toBe(title);
    await click(button(choices[0]));
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, choices[0], [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
    expect(el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!.value).toBe('');
    expect(el.querySelector('.queued-actions')).not.toBeNull();
    expect(button(choices[0])).toBeNull();
  });

  it.each(['idle', 'ready'] as const)('sends a single highlighted choice once from the %s summary and allows retry on failure', async state => {
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', agentGeneration: 2, seq: 1, state });
    const question = { title: 'Which scope?', options: ['Project', 'Repository'] };
    const prompt = { ...item(1, 'text', { text: 'Which scope?\n- Project\n- Repository', questions: [question] }), itemId: '2@call_scope' };
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [prompt], more: false });
    let fail!: () => void;
    api['sendMessage'].mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error()); }))
      .mockResolvedValue({ run: { ...current, state: 'working', seq: 2 }, queued: false });
    const { el, button, click, settle, lastToast } = await open();
    const summary = el.querySelector('#tk-summary')!;
    const choice = button('Project', summary)!;
    choice.click();
    button('Repository', summary)!.click();
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, 'Project', [], 2, { onlyAfterSwitch: false, resumeIfNeeded: state === 'ready' });
    expect(choice.closest('.gw-alert--brand')).not.toBeNull();
    expect(choice.getAttribute('aria-label')).toBe('Send answer: Project');
    expect(choice.getAttribute('aria-disabled')).toBe('true');
    fail();
    await settle();
    expect(lastToast()?.tone).toBe('danger');
    await click(button('Repository', summary));
    expect(api['sendMessage']).toHaveBeenCalledTimes(2);
    expect(button('Project')).toBeNull();
  });

  it('drops a stale chat suggestion if another question arrives while a setting saves', async () => {
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 1 });
    const prompt = item(1, 'text', { text: 'Which scope?', questions: [{ title: 'Which scope?', options: ['Project'] }] });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [prompt], more: false });
    const { button, click, emit, settle } = await open();
    const draft = TestBed.inject(RunMessageDrafts).for(current);
    let save!: (run: Run) => void;
    draft.saveSettings({ model: 'new-model' }, () => new Promise(resolve => { save = resolve; }));
    await click(button('Project'));
    expect(api['sendMessage']).not.toHaveBeenCalled();
    const next = item(2, 'text', { text: 'Which checks?', questions: [{ title: 'Which checks?', options: ['Lint'] }] });
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 2, items: [next], more: false });
    emit('development.run', { runId: current.id, state: current.state, waiting: null, seq: 2 });
    await settle();
    expect(button('Lint')).not.toBeNull();
    save(current);
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(button('Lint')?.getAttribute('aria-disabled')).toBeNull();
  });

  it('focuses the composer for a custom chat answer without sending', async () => {
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 1 });
    const prompt = item(1, 'text', { text: 'Which scope?\n- Project', questions: [{ title: 'Which scope?', options: ['Project'] }] });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [prompt], more: false });
    const { el, button, click } = await open();
    await click(button('Write your own answer'));
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('> Which scope?\n\n');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it.each(['idle', 'ready'] as const)('steps through Codex questions and sends one reply from the %s summary', async state => {
    const first = { title: 'Which scope?', options: ['Project', 'Repository'] };
    const second = { title: 'Which checks?', options: [] };
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 1, state });
    const question = item(1, 'text', { text: 'Which scope?\n- Project\n- Repository\n\nWhich checks?', questions: [first, second] });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [question], more: false });
    const { el, click, button, settle } = await open();
    const summary = el.querySelector('#tk-summary')!;
    expect(summary.querySelector('#tk-chat-actions')).toBeNull();
    expect(summary.textContent?.match(/Which scope\?/g)).toHaveLength(1);
    expect(summary.textContent).not.toContain(second.title);
    expect(button('Send All')).toBeNull();
    await click(button('Project', summary));
    expect(summary.textContent).not.toContain(first.title);
    expect(summary.textContent).toContain(second.title);
    const custom = summary.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(document.activeElement).toBe(custom);
    custom.value = ' \n ';
    custom.dispatchEvent(new Event('input'));
    await settle();
    await click(button('Next', summary));
    expect(button('Send All')).toBeNull();
    custom.value = 'Lint\nUnit tests';
    custom.dispatchEvent(new Event('input'));
    await settle();
    await click(button('Next', summary));
    expect(el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!.value).toBe('');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    api['sendMessage'].mockResolvedValue({ run: current, queued: false });
    await click(button('Send All', summary));
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, '> Which scope?\n\nProject\n\n> Which checks?\n\nLint\nUnit tests',
      [], 0, { onlyAfterSwitch: false, resumeIfNeeded: state === 'ready' });
    expect(button('Send All')).toBeNull();
  });

  it('keeps grouped answers separate from the draft and its files, including on retry and queueing', async () => {
    const questions = [
      { title: 'Which scope?', options: ['Project', 'Repository'] },
      { title: 'Check now?', options: ['Yes', 'No'] },
    ];
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 2 });
    const prompt = item(2, 'text', { text: 'Before I start', questions });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 2, items: [ITEMS[0], prompt], more: false });
    desktop['agentFilesPickerAvailable'] = true;
    desktop['chooseAgentFiles'] = vi.fn().mockResolvedValue([{ token: 'gr_1', display: 'notes.md' }]);
    const { el, click, button, text, settle, lastToast } = await open();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = 'Keep this for later.';
    box.dispatchEvent(new Event('input'));
    await click(el.querySelector('#tk-reply-add [role=menuitem]'));
    expect(text('#tk-chat')).toContain('Before I start');
    expect(el.querySelectorAll('.chat-answer-options')).toHaveLength(1);
    await click(button('Write your own answer'));
    const custom = el.querySelector<HTMLTextAreaElement>('#tk-chat textarea')!;
    expect(document.activeElement).toBe(custom);
    custom.value = 'Only';
    custom.dispatchEvent(new Event('input'));
    custom.value = 'Only the UI';
    custom.dispatchEvent(new Event('input'));
    await settle();
    expect(custom.value).toBe('Only the UI');
    await click(button('Next'));
    expect(button('Project')).toBeNull();
    expect(button('Send All')).toBeNull();
    await click(button('Back', el.querySelector('#tk-chat')!));
    expect(el.querySelector<HTMLTextAreaElement>('#tk-chat textarea')!.value).toBe('Only the UI');
    await click(button('Next'));
    await click(button('Yes'));
    expect(box.value).toBe('Keep this for later.');
    expect(api['sendMessage']).not.toHaveBeenCalled();
    const reply = '> Which scope?\n\nOnly the UI\n\n> Check now?\n\nYes';
    let fail!: () => void;
    api['sendMessage'].mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error()); }))
      .mockResolvedValue({ run: { ...current, queue: [waiting('q1', reply)] }, queued: true });
    const send = button('Send All')!;
    send.click();
    send.click();
    await settle();
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, reply, [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(button('Back', el.querySelector('#tk-chat')!)?.matches('button.gw-btn--link:disabled')).toBe(true);
    fail();
    await settle();
    expect(lastToast()?.tone).toBe('danger');
    await click(button('Send All'));
    expect(api['sendMessage']).toHaveBeenCalledTimes(2);
    expect(api['sendMessage'].mock.calls[1]).toEqual(api['sendMessage'].mock.calls[0]);
    expect(button('Send All')).toBeNull();
    expect(el.querySelector('.queued-actions')).not.toBeNull();
    expect(box.value).toBe('Keep this for later.');
    expect(text('#tk-reply .gw-tag__label')).toBe('notes.md');
    expect(api['answer']).not.toHaveBeenCalled();
    expect(api['decide']).not.toHaveBeenCalled();
  });

  it('discards a completed group if the questions change while a setting saves', async () => {
    const current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 1 });
    const questions = [{ title: 'Which scope?', options: ['Project'] }, { title: 'Which checks?', options: ['Lint'] }];
    const prompt = item(1, 'text', { text: 'Two decisions', questions });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [prompt], more: false });
    const { button, click, emit, settle } = await open();
    await click(button('Project'));
    await click(button('Lint'));
    let save!: (run: Run) => void;
    TestBed.inject(RunMessageDrafts).for(current).saveSettings({ model: 'new-model' }, () => new Promise(resolve => { save = resolve; }));
    await click(button('Send All'));
    expect(api['sendMessage']).not.toHaveBeenCalled();
    const next = { ...prompt, seq: 2, payload: { ...prompt.payload, questions: [questions[0], { title: 'Deploy?', options: ['Later'] }] } };
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 2, items: [next], more: false });
    emit('development.run', { runId: current.id, state: current.state, waiting: null, seq: 2 });
    await settle();
    save(current);
    await settle();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(button('Send All')).toBeNull();
    await click(button('Project'));
    expect(button('Later')).not.toBeNull();
  });

  it('lets the person revisit Cursor choices and keeps the question order across conversation updates', async () => {
    const text = 'Two decisions\nWhich base?\n1. Main\n2. Develop\n\nWhich checks?\n- Lint\n- Build';
    const current = run({ agent: 'cursor', accountId: 'ac_cursor', seq: 1 });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 1, items: [item(1, 'text', { text })], more: false });
    api['sendMessage'].mockResolvedValue({ run: current, queued: false });
    const { el, button, click, emit, settle } = await open();
    const chat = el.querySelector('#tk-chat')!;
    expect(chat.textContent).toContain('Two decisions');
    await click(button('Main', chat));
    expect(api['sendMessage']).not.toHaveBeenCalled();
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 2, items: [item(2, 'tool', { kind: 'read', path: 'src' })], more: false });
    emit('development.run', { runId: current.id, state: current.state, waiting: null, seq: 2 });
    await settle();
    await click(button('Build', chat));
    expect(button('Send All', chat)).not.toBeNull();
    await click(button('Back', chat));
    expect(button('Build', chat)?.getAttribute('aria-pressed')).toBe('true');
    expect(button('Back', chat)?.classList.contains('gw-btn--link')).toBe(true);
    await click(button('Back', chat));
    expect(button('Main', chat)?.getAttribute('aria-pressed')).toBe('true');
    await click(button('Develop', chat));
    expect(button('Build', chat)?.getAttribute('aria-pressed')).toBe('true');
    await click(button('Build', chat));
    expect(api['sendMessage']).not.toHaveBeenCalled();
    await click(button('Send All', chat));
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, '> Which base?\n\nDevelop\n\n> Which checks?\n\nBuild',
      [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
  });

  it('distinguishes refusal notes by the requested paths before falling back to the tool title', async () => {
    const request = (seq: number, fields: Record<string, unknown>) => item(seq, 'permission', {
      state: 'waiting', options: [{ id: 'deny', label: 'Reject', kind: 'reject_once' }], ...fields,
    });
    const items = [
      request(1, { kind: 'edit', title: 'Change files', paths: ['src/a.ts'] }),
      request(2, { kind: 'edit', title: 'Change files', paths: ['src/b.ts'] }),
      request(3, { kind: 'other', title: 'GateRook: get_ticket' }),
    ];
    api['runs'].mockResolvedValue([run({ waiting: 'permission' })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items, seq: 3, more: false });
    const { el, click, text, button } = await open();
    const requests = el.querySelectorAll('ol[gwRunTimeline] > li');
    for (const [index, label] of ['src/a.ts', 'src/b.ts', 'GateRook: get_ticket'].entries()) {
      await click(button('Write a refusal note', requests[index]));
      expect(text('label[for="tk-reply-text"]')).toBe(`Refusal note for “${label}”`);
    }
  });

  it('addresses a custom answer or refusal to the chosen item and returns to the remaining question', async () => {
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'In Review' });
    api['issueTransitions'].mockResolvedValue([resumeWork]);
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
    expect(api['transitionIssue']).not.toHaveBeenCalled();
  });

  it('shows a waiting question, the agent plan, the run and the answer box', async () => {
    const { el, text, button, click, kv, squash } = await open();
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
    expect(status.textContent?.trim()).toBe('In Progress');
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
    });
    await click(button('Details of the run'));
    expect(el.querySelector<HTMLElement>('#tk-run')!.hidden).toBe(false);
    // Only what a start does: the ticket system isn't asked for its statuses.
    expect(api['runSettings']).toHaveBeenCalledWith('tc_1', false);
    expect(api['runItems']).toHaveBeenCalledWith('run_1', 0);

    // The page scrolls whole; the answer box is the first column's last child, sticky. What the person checks comes last.
    const composer = el.querySelector<HTMLFormElement>(
      '.gw-split--sticky > .gw-split__detail > form.gw-composer',
    )!;
    expect(composer.parentElement).toBe(el.querySelector('.gw-split')?.firstElementChild);
    const sidebar = composer.parentElement!.nextElementSibling!;
    expect(sidebar.getAttribute('aria-label')).toBe('Task and run');
    const cards = Array.from(sidebar.querySelectorAll(':scope > section'));
    expect(cards.map((card) => card.getAttribute('aria-labelledby')))
      .toEqual(['tk-review-t', 'tk-plan-t', 'tk-changes-t', 'tk-run-t']);
    expect(button('View question', sidebar)).not.toBeNull();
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
    expect(text('#tk-changes-t')).toBe('Changes');
    expect(text('.gw-card__description', panel)).toBe('2 files, +14 −3');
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

  it('opens the whole-run diff from Changes so far with every file collapsed and restores focus after searching', async () => {
    api['runDiff'].mockResolvedValue(DIFF);
    const { el, click, button, searchFiles, squash } = await open();
    expect(el.querySelector('#tk-diff [gwRunDiff]')).toBeNull();
    const opener = button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!)!;
    await click(opener);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-diff')!;
    expect(dialog.open).toBe(true);
    const names = () => Array.from(dialog.querySelectorAll('.gw-diff__filename'), (name) => name.textContent);
    expect(names()).toEqual(DIFF.files.map((f) => f.path));
    const headers = Array.from(dialog.querySelectorAll('[gwRunDiff] > button[aria-expanded]'));
    expect(headers.map((h) => [squash(h.textContent), h.getAttribute('aria-expanded')])).toEqual([
      ['src/refunds/retry.ts +12 −2', 'false'],
      ['src/refunds/webhook.test.ts +2 −1', 'false'],
    ]);
    expect(dialog.querySelector('.gw-diff__line')).toBeNull();
    await searchFiles(dialog, 'refunds/webhook');
    expect(names()).toEqual([DIFF.files[1].path]);
    await searchFiles(dialog, '');
    expect(names()).toEqual(DIFF.files.map((f) => f.path));
    await click(dialog.querySelector('button[aria-label="Close"]'));
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('keeps each file of the whole-run diff at its full height so the drawer scrolls through them', async () => {
    api['runDiff'].mockResolvedValue(DIFF);
    const { el, click, button } = await open();
    await click(button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!));
    const files = Array.from(el.querySelectorAll<HTMLElement>('#tk-diff-results > [gwRunDiff]'));
    expect(files).toHaveLength(DIFF.files.length);
    expect(files.map((f) => getComputedStyle(f).flexShrink)).toEqual(DIFF.files.map(() => '0'));
  });

  it('expands one file of the whole-run diff on click and opens the drawer collapsed again', async () => {
    api['runDiff'].mockResolvedValue(DIFF);
    const { el, click, button, text, searchFiles } = await open();
    const opener = button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!)!;
    await click(opener);
    const dialog = el.querySelector<HTMLDialogElement>('#tk-diff')!;
    const headers = () => Array.from(dialog.querySelectorAll<HTMLButtonElement>('[gwRunDiff] > button[aria-expanded]'));
    const expanded = () => headers().map((h) => h.getAttribute('aria-expanded'));
    await click(headers()[0]);
    expect(expanded()).toEqual(['true', 'false']);
    const lines = dialog.querySelector<HTMLElement>('#' + headers()[0].getAttribute('aria-controls'))!;
    expect(lines.hidden).toBe(false);
    expect(text('.gw-diff__line--add .gw-diff__text', lines)).toBe('retry(limit);');
    expect(dialog.querySelectorAll('[gwRunDiff]')[1].querySelector('.gw-diff__line')).toBeNull();

    await searchFiles(dialog, 'refunds/');
    expect(expanded()).toEqual(['true', 'false']);
    await click(headers()[0]);
    expect(expanded()).toEqual(['false', 'false']);
    expect(dialog.querySelector('.gw-diff__line')).toBeNull();

    await click(headers()[1]);
    await click(dialog.querySelector('button[aria-label="Close"]'));
    await click(opener);
    expect(expanded()).toEqual(['false', 'false']);
    expect(dialog.querySelector('.gw-diff__line')).toBeNull();
  });

  it('expands and collapses every shown file of the whole-run diff at once', async () => {
    api['runDiff'].mockResolvedValue(DIFF);
    const { el, click, button } = await open();
    await click(button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-diff')!;
    const headers = () => Array.from(dialog.querySelectorAll<HTMLButtonElement>('[gwRunDiff] > button[aria-expanded]'));
    const expanded = () => headers().map((h) => h.getAttribute('aria-expanded'));
    await click(headers()[1]);
    await click(button('Expand all', dialog));
    expect(expanded()).toEqual(['true', 'true']);
    expect(dialog.querySelectorAll('.gw-diff__line--add')).toHaveLength(2);
    expect(button('Expand all', dialog)).toBeNull();
    await click(button('Collapse all', dialog));
    expect(expanded()).toEqual(['false', 'false']);
    expect(dialog.querySelector('.gw-diff__line')).toBeNull();
    expect(button('Expand all', dialog)).not.toBeNull();
  });

  it('expands the only file a search of the whole-run diff finds and leaves it as the person sets it', async () => {
    api['runDiff'].mockResolvedValue(DIFF);
    const { el, click, button, text, searchFiles } = await open();
    await click(button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-diff')!;
    const headers = () => Array.from(dialog.querySelectorAll<HTMLButtonElement>('[gwRunDiff] > button[aria-expanded]'));
    const expanded = () => headers().map((h) => h.getAttribute('aria-expanded'));
    await searchFiles(dialog, 'refunds/');
    expect(expanded()).toEqual(['false', 'false']);
    await searchFiles(dialog, 'webhook');
    expect(expanded()).toEqual(['true']);
    expect(text('.gw-diff__line--add .gw-diff__text', dialog)).toBe('b');
    await searchFiles(dialog, '');
    expect(expanded()).toEqual(['false', 'true']);

    await searchFiles(dialog, 'webhook');
    await click(headers()[0]);
    await searchFiles(dialog, 'webhook.test');
    expect(expanded()).toEqual(['false']);
  });

  it('shows the whole-run diff a hundred files at a time', async () => {
    const files = Array.from({ length: 150 }, (_, index) => file(`packages/${index}/webhook.test.ts`, 1, 0));
    api['runDiff'].mockResolvedValue({ ...DIFF, files, insertions: 150, deletions: 0 });
    const { el, click, button } = await open();
    await click(button('View diff', el.querySelector('[aria-labelledby="tk-changes-t"]')!));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-diff')!;
    const shown = () => dialog.querySelectorAll('[gwRunDiff]').length;
    expect(shown()).toBe(100);
    await click(button('Expand all', dialog));
    await click(button('Show more files', dialog));
    expect(shown()).toBe(150);
    expect(button('Show more files', dialog)).toBeNull();
    expect(dialog.querySelectorAll('[gwRunDiff] > button[aria-expanded="true"]')).toHaveLength(100);
    expect(button('Expand all', dialog)).not.toBeNull();
  });

  it('says a start leaves the status as it is when the connection names no move', async () => {
    api['runSettings'].mockResolvedValue({ ...JIRA_SETTINGS, startStatus: null });
    const { kv } = await open();
    expect(kv('tk-run-t')['On start']).toBe('Leaves the status as it is');
  });

  it('shows the local GitHub tracking status used at start', async () => {
    api['runs'].mockResolvedValue([run({ trackerKind: 'github' })]);
    api['runSettings'].mockResolvedValue(GITHUB_SETTINGS);
    const { kv } = await open();
    expect(kv('tk-run-t')['On start']).toBe('Moves the ticket to In progress');
  });

  it('shows progress from the run summary until its detailed plan arrives', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [], seq: 0, more: false });
    api['runs'].mockResolvedValue([run({ plan: { done: 1, total: 3, current: 'Update the branch' } })]);
    const { el, text } = await open();
    expect(text('#tk-plan-n')).toBe('1 of 3 steps done');
    expect(el.querySelector('[aria-current="step"]')?.textContent).toContain('Update the branch');
  });

  it('shows no plan until the agent reports one', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [], seq: 0, more: false });
    api['runs'].mockResolvedValue([run({ state: 'working' })]);
    const { el } = await open();
    expect(el.querySelector('#tk-plan-t')).toBeNull();
  });

  it('reads only the items after the last one when the run changes; the conversation opens on the messages and says what the agent does now', async () => {
    const { el, emit, settle, squash, button } = await open();
    const titles = () =>
      Array.from(
        el.querySelectorAll('ol[gwRunTimeline] > li > .gw-timeline__content > .gw-timeline__title'),
      ).map((t) => squash(t.textContent));
    expect(button('Messages only')).toBeNull();
    // The question waits for the person: nothing says that the agent works.
    expect(titles()).toEqual(['You started the run', 'Read 2 files, changed a file and ran a command', 'Claude Code', 'Claude Code asks you']);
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
      'Read 2 files, changed a file and ran a command',
      'Claude Code',
      'Claude Code asked you',
      'Claude Code is working',
    ]);
    expect(squash(el.querySelector('#tk-working .gw-timeline__meta')!.textContent)).toBe('Ran npm test -- refunds');
    expect(el.querySelector('#tk-working .gw-spinner')).not.toBeNull();
  });

  it('replaces a merge wait tool name with live coordinator progress until the wait ends', async () => {
    const mergeQueue = 'ORD-490 is running unit tests for develop.';
    api['runs'].mockResolvedValue([run({ waiting: null, mergeQueue })]);
    const wait = item(2, 'tool', { kind: 'other', title: 'gaterook_tickets: wait_for_merge', status: 'in_progress' });
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [ITEMS[0], wait], seq: 2, more: false });
    const { el, settle, text } = await open();
    const store = TestBed.inject(DevelopmentStore);
    expect(text('#tk-working [role="status"]')).toBe(mergeQueue);
    expect(text('#tk-working')).not.toContain('wait_for_merge');
    const next = 'Checks passed. Verifying the branches before updating develop.';
    api['runs'].mockResolvedValue([run({ waiting: null, mergeQueue: next })]);
    await store.refreshRuns();
    await settle();
    expect(text('#tk-working [role="status"]')).toBe(next);
    api['runs'].mockResolvedValue([run({ waiting: 'permission', mergeQueue: next })]);
    await store.refreshRuns();
    await settle();
    expect(el.querySelector('#tk-working')).toBeNull();
    api['runs'].mockResolvedValue([run({ waiting: null, mergeQueue: null })]);
    await store.refreshRuns();
    await settle();
    expect(el.querySelector('#tk-working [role="status"]')).toBeNull();
    expect(text('#tk-working')).not.toContain(next);
    expect(text('#tk-working')).toContain('Waiting for a merge update');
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
    await open('/tasks/task?connection=tc_1&key=SUP-1182#tk-waiting');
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

  it('reveals Staging only inside the inspector and keeps the chat pinned', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready' })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: completedRetryItems, seq: 9, more: false });
    const { el, click, button } = await open('/tasks/task?workspace=true&connection=tc_1&key=PAY-311');
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    const content = { height: 1800 };
    layout(thread, content);
    resize(thread);
    const inspector = el.querySelector<HTMLElement>('#work-inspector')!;
    const row = el.querySelector<HTMLElement>('#tk-staging')!;
    layout(inspector, { height: 2000 });
    inspector.getBoundingClientRect = () => new DOMRect(0, 72, 360, 800);
    row.getBoundingClientRect = () => new DOMRect(0, 280 - inspector.scrollTop, 360, 28);
    row.scrollIntoView = vi.fn();
    const staging = async () => {
      await click(el.querySelector('[aria-controls="tk-more"]'));
      await click(button('Staging options', el.querySelector('#tk-more')!));
    };
    await staging();
    expect(row.scrollIntoView).not.toHaveBeenCalled();
    expect(inspector.scrollTop).toBe(0);
    expect(document.activeElement).toBe(row);
    inspector.scrollTop = 700;
    await staging();
    expect(inspector.scrollTop).toBe(208);
    row.getBoundingClientRect = () => new DOMRect(0, 1000 - inspector.scrollTop, 360, 160);
    await staging();
    expect(inspector.scrollTop).toBe(288);
    expect(thread.scrollTop).toBe(1000);
    content.height += 100;
    resize(thread);
    expect(thread.scrollTop).toBe(1100);
  });

  it.each(['before', 'during'])('restores scrolling and the draft when a question arrives %s browser collapse', async when => {
    const tab = browserTab();
    const items = Array.from({ length: 30 }, (_, i) => item(i + 1, 'text', { text: 'Earlier message ' + i }));
    items.push(item(31, 'browser', { ...tab, tabId: tab.id }));
    let current = run({ agent: 'codex', accountId: 'ac_cx_1', seq: 31 });
    api['runs'].mockImplementation(async () => [current]);
    api['runItems'].mockImplementation(async (runId: string, after: number) =>
      ({ runId, items: items.filter(i => i.seq > after), seq: current.seq, more: false }));
    const { el, click, button, text, settle } = await open('/tasks/task?workspace=true&pane=chat&connection=tc_1&key=PAY-311');
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    const scroll = layout(thread, { get height() { return thread.querySelectorAll('.gw-timeline__item').length * 60; } });
    resize(thread);
    const draft = () => el.querySelector<HTMLTextAreaElement>('.work-composition #tk-reply-text')!;
    draft().value = 'Keep this draft';
    draft().dispatchEvent(new Event('input'));
    const collapse = () => click(el.querySelector('#tk-browser [aria-label="Collapse the browser"]'));

    await click(button('View in browser'));
    // The conversation misses its event. The list can see the question before or during the refresh on collapse.
    const takeover = { ...item(32, 'question', { text: 'Take over the browser?', state: 'waiting',
      choices: ["I'm done", 'Decline'] }), itemId: 'question:browser-takeover-2', done: false };
    let finishList!: () => void;
    if (when === 'during') {
      api['runs'].mockImplementationOnce(() => new Promise(resolve => { finishList = () => resolve([current]); }));
      await collapse();
    }
    items.push(takeover);
    current = { ...current, seq: 32, waiting: 'question' };
    if (when === 'before') {
      await TestBed.inject(DevelopmentStore).refreshRuns();
      await collapse();
    } else {
      finishList();
      await settle();
    }
    expect(draft()).not.toBeNull();
    expect(text('#tk-waiting')).toContain('Take over the browser?');
    expect(thread.scrollTop).toBe(thread.scrollHeight - thread.clientHeight);
    expect(draft().value).toBe('');
    draft().focus();
    expect(document.activeElement).toBe(draft());

    scroll(180);
    await click(el.querySelector('.browser-preview'));
    // This time both the question timeout and the new message arrived without a notification.
    items.push({ ...takeover, seq: 33, done: true, payload: { ...takeover.payload, state: 'ended' } },
      item(34, 'text', { text: 'The request expired.' }));
    current = { ...current, seq: 34, waiting: null };
    await collapse();
    expect(el.querySelector('#tk-waiting')).toBeNull();
    expect(thread.scrollTop).toBe(180);
    scroll(thread.scrollHeight);
    expect(thread.scrollTop).toBe(thread.scrollHeight - thread.clientHeight);
    expect(text('#tk-chat')).toContain('The request expired.');
    expect(draft().value).toBe('Keep this draft');
    expect(api['runItems']).toHaveBeenLastCalledWith(current.id, 32);
  });

  it('keeps a workspace conversation pinned when browser scroll anchoring runs before ResizeObserver', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready' })]);
    const { el, click } = await open('/tasks/task?workspace=true&pane=chat&connection=tc_1&key=PAY-311');
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    const transcript = thread.querySelector<HTMLElement>('[aria-labelledby="tk-chat-t"]')!;
    const content = { height: 2600, width: 560 };
    const scroll = layout(thread, content);
    Object.defineProperty(thread, 'clientWidth', { get: () => content.width });
    resize(thread);
    expect(thread.scrollTop).toBe(1800);
    content.width = 435;
    content.height = 3100;
    scroll(2279.5); // Layout moved the browser's anchor, leaving a gap before the next observer notification.
    resize(transcript);
    expect(thread.scrollTop).toBe(2300);
    content.width = 393;
    scroll(2270); // A second frame rewraps text without changing total height.
    resize(thread);
    expect(thread.scrollTop).toBe(2300);
    content.height = 3300;
    scroll(2440); // A late image can change the height alone.
    resize(transcript);
    expect(thread.scrollTop).toBe(2500);
    scroll(2110);
    content.width = 351;
    content.height = 3900;
    scroll(2110);
    resize(thread);
    expect(thread.scrollTop).toBe(2110);
    await click(el.querySelector('#work-tab-issue'));
    resize(thread);
    expect(thread.scrollTop).toBe(2110);
  });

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
      .mockResolvedValueOnce({ items: completedRetryItems, seq: 9, more: true })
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
    const { el, emit, settle, text } = await open(
      '/tasks/task?connection=tc_1&key=SUP-1182#tk-waiting',
    );
    expect(api['runApprovals']).toHaveBeenCalledWith('run_1');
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

describe('Task: completed agent turn', () => {
  const idle = (more: Partial<Run> = {}) =>
    run({
      key: 'ORD-482',
      branch: 'gaterook/ord-482',
      state: 'idle',
      updatedAt: '2026-10-22T12:23:00Z',
      ...more,
    });
  const finished = [
    ...completedRetryItems,
    item(7, 'text', { text: 'Retries now back off 3 times.\n\nTests pass.' }),
  ];

  beforeEach(() => {
    api['runs'].mockResolvedValue([idle()]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: finished, seq: 9, more: false });
    api['runDiff'].mockResolvedValue(DIFF);
  });

  const workspace = '/tasks/task?workspace=true&connection=tc_1&key=ORD-482';
  const repositories = ['app', 'web'].map(id => ({
    id, folder: '/projects/' + id, worktree: '/tasks/' + id, branch: 'gaterook/ord-482',
    baseBranch: 'develop', baseSha: 'base',
  }));
  const plans = repositories.map(repo => {
    const targetBranch = repo.id === 'web' ? 'main' : 'master';
    return {
      ...PLAN.repositories[0], ...repo, folderDisplay: repo.id, defaultTarget: targetBranch,
      targetBranches: { [targetBranch]: 'remote-tip', develop: 'wrong-tip' }, targetBranchOrder: ['develop', targetBranch],
      pr: { headSha: 'head-' + repo.id, treeSha: 'tree-' + repo.id, repository: 'github.com/acme/' + repo.id,
        targetBranch, problem: null },
    };
  });
  const pull = { number: 42, url: 'https://github.com/acme/web/pull/42', base: 'main',
    title: 'fix(search): keep broader titles on mobile', additions: 686, deletions: 39,
    headSha: 'b'.repeat(40), draft: false, state: 'open' };
  const pullMenu = (row: Element, n = 42) => row.querySelector('button[aria-label^="Actions for PR #' + n + ' "]');
  const workspaceDiff = {
    ...DIFF,
    files: DIFF.files.map((file, index) => ({ ...file, path: repositories[index].id + '/' + file.path })),
    repositoryPatches: [
      { id: 'app', prefix: 'app', offset: 0, length: RETRY_PATCH.length, insertions: 12, deletions: 2 },
      { id: 'web', prefix: 'web', offset: RETRY_PATCH.length, length: TEST_PATCH.length, insertions: 2, deletions: 1 },
    ],
  } satisfies RunDiff;
  const cleanDiff: RunDiff = {
    ...DIFF, files: [], diff: '', uncommitted: false, insertions: 0, deletions: 0,
    repositoryPatches: workspaceDiff.repositoryPatches.map(({ id, prefix }) =>
      ({ id, prefix, offset: 0, length: 0, insertions: 0, deletions: 0 })),
  };
  const changes = '[aria-labelledby="tk-changes-t"]:not([hidden])';
  const setupRepos = () => {
    api['runs'].mockResolvedValue([idle({ repositories })]);
    api['runDiff'].mockResolvedValue(workspaceDiff);
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: plans });
    api['publishWithAgent'].mockResolvedValue({ run: idle({ repositories, state: 'working' }), warnings: [] });
  };

  it.each(['working', 'idle'] as const)('links to a question while %s and allows a reviewed PR after the answer at 3/4', async state => {
    setupRepos();
    const plan = { current: null, done: 3, total: 4 };
    const current = idle({ repositories, agent: 'codex', accountId: 'ac_cx_1', plan, state, waiting: 'question' });
    const question = item(1, 'question', {
      text: 'Which account should I use?', choices: ['Test account'], allowOther: false, state: 'waiting',
    });
    const reply = item(2, 'text', { text: 'Local tests passed.' });
    api['runs'].mockResolvedValue([current]);
    api['runItems'].mockResolvedValue({ runId: current.id, items: [question, reply], seq: 2, more: false });
    const { el, click, button, text, settle } = await open(workspace);
    const create = el.querySelector('gw-repository-pr .gw-btn-group button')!;
    expect(create.getAttribute('aria-disabled')).toBe('true');
    expect(text('#' + create.getAttribute('aria-describedby'))).toMatch(/answer.*question/i);
    expect(el.querySelector('#tk-review gw-issue-status')).not.toBeNull();
    expect(el.querySelector('#tk-review-pr, #tk-review-merge, #tk-chat-actions')).toBeNull();
    await click(create);
    await click(button('View question', el.querySelector('#tk-review')!));
    expect(document.activeElement?.id).toBe('tk-waiting');
    await click(button('Open conversation', el.querySelector('gw-task-delivery')!));
    expect(document.activeElement?.id).toBe('tk-waiting');
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    expect(api['answer']).not.toHaveBeenCalled();
    expect(api['runActions']).not.toHaveBeenCalled();

    const working: Run = { ...current, state: 'working', waiting: null, version: 4 };
    api['runs'].mockResolvedValue([working]);
    api['answer'].mockResolvedValue(working);
    api['runItems'].mockResolvedValue({ runId: current.id, seq: 3, more: false, items: [
      { ...question, seq: 3, payload: { ...question.payload, state: 'answered', answer: 'Test account' } },
    ] });
    await click(button('Test account', el.querySelector('#tk-waiting')!));
    expect(api['answer']).toHaveBeenCalledExactlyOnceWith(current.id, question.itemId, 'Test account');
    expect(text('#' + create.getAttribute('aria-describedby'))).toContain('finish');
    expect(api['publishWithAgent']).not.toHaveBeenCalled();

    TestBed.inject(DevelopmentStore).setRun({ ...working, state: 'idle', version: 5 });
    await settle();
    expect(text('#tk-plan-n')).toBe('3 / 4');
    expect(el.querySelector('#tk-review-merge')?.hasAttribute('aria-disabled')).toBe(false);
    expect(el.querySelector('#tk-review-pr')?.hasAttribute('aria-disabled')).toBe(false);
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
    expect(create.hasAttribute('aria-disabled')).toBe(false);
    expect(create.hasAttribute('aria-describedby')).toBe(false);
    await click(create);
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith(current.id, {
      action: 'pr', prMode: 'regular', agentGeneration: 0, headSha: 'head-app', treeSha: 'tree-app',
      targets: { app: { branch: 'master', sha: 'remote-tip' } },
    });
  });

  it('checks the branches again when an approval clears without a run revision change', async () => {
    setupRepos();
    const { el, click, text, settle } = await open(workspace);
    const store = TestBed.inject(DevelopmentStore);
    const create = el.querySelector('gw-repository-pr .gw-btn-group button')!;
    store.setRun(idle({ repositories, approvals: 1 }));
    await settle();
    expect(text('#tk-review')).toContain('Review request');
    let resolve!: (plan: RunActions) => void;
    api['runActions'].mockImplementationOnce(() => new Promise<RunActions>(done => resolve = done));
    store.setRun(idle({ repositories }));
    await settle();
    expect(text('#' + create.getAttribute('aria-describedby'))).toMatch(/checking/i);
    await click(create);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    resolve({ ...PLAN, repositories: plans });
    await settle();
    expect(create.hasAttribute('aria-disabled')).toBe(false);
  });

  it('ignores a late approval list after the last approval clears on an idle run', async () => {
    setupRepos();
    api['runs'].mockResolvedValue([idle({ repositories, approvals: 1 })]);
    let finish!: (rows: unknown[]) => void;
    api['runApprovals'].mockImplementationOnce(() => new Promise<unknown[]>(resolve => finish = resolve));
    const { el, settle } = await open(workspace);
    api['runApprovals'].mockRejectedValue(new Error('offline'));
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories }));
    await settle();
    finish([{ id: 'ap_late', tool: 'deploy', endpoint: 'default', env: 'dev', summary: 'Staging' }]);
    await settle();
    expect(el.querySelector('#tk-waiting')).toBeNull();
    expect(el.querySelector('#tk-review-pr')?.hasAttribute('aria-disabled')).toBe(false);
  });

  it('takes the person to a question that is still loading when they select View question', async () => {
    setupRepos();
    api['runs'].mockResolvedValue([idle({ repositories, waiting: 'question' })]);
    const question = item(1, 'question', { text: 'Which target?', state: 'waiting', choices: ['Test'] });
    let finish!: () => void;
    api['runItems'].mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ runId: 'run_1', items: [question], seq: 1, more: false });
    })).mockResolvedValue({ runId: 'run_1', items: [], seq: 1, more: false });
    const { el, button, click, settle } = await open(workspace);
    await click(button('View question', el.querySelector('#tk-review')!));
    finish();
    await settle();
    expect(document.activeElement?.id).toBe('tk-waiting');
    expect(api['answer']).not.toHaveBeenCalled();
  });

  it('keeps a reviewed PR blocked while a real request, work or queued message is pending', async () => {
    setupRepos();
    const { el, text, click, settle } = await open(workspace);
    const store = TestBed.inject(DevelopmentStore);
    const create = el.querySelector('gw-repository-pr .gw-btn-group button')!;
    for (const [change, explanation] of [
      [{ waiting: 'permission' }, /approval/i],
      [{ approvals: 1 }, /approval/i],
      [{ background: 1 }, /background/i],
      [{ queue: [waiting('message', 'Run checks')] }, /queued/i],
      [{ needsContext: true }, /message/i],
      [{ pendingWork: true }, /work/i],
    ] as const) {
      store.setRun(idle({ repositories, ...change }));
      await settle();
      expect(create.getAttribute('aria-disabled')).toBe('true');
      expect(text('#' + create.getAttribute('aria-describedby'))).toMatch(explanation);
      expect(el.querySelector('#tk-review-pr, #tk-chat-pr')).toBeNull();
      await click(create);
    }
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    api['runActions'].mockClear();
    store.setRun(idle({ repositories, state: 'ready', plan: { done: 1, total: 2, current: 'Check' } }));
    await settle();
    expect(api['runActions']).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(create.hasAttribute('aria-disabled')).toBe(false);
  });

  it('explains a failed branch review in Changes and recovers on refresh', async () => {
    setupRepos();
    api['runActions'].mockRejectedValueOnce(new Error('Unavailable'));
    const { el, text, button, click } = await open(workspace);
    const create = el.querySelector('gw-repository-pr .gw-btn-group button')!;
    expect(text('#' + create.getAttribute('aria-describedby'))).toContain('Refresh branches');
    await click(button('Refresh branches', el.querySelector('#tk-review')!));
    expect(create.hasAttribute('aria-disabled')).toBe(false);
    expect(create.hasAttribute('aria-describedby')).toBe(false);
  });

  it('reviews newly edited files when returning from an editor without an agent turn', async () => {
    setupRepos();
    api['runDiff'].mockResolvedValueOnce({ ...cleanDiff, treeSha: 'no-edits' });
    api['runActions'].mockResolvedValueOnce({ ...PLAN, repositories: plans.map(p => ({
      ...p, changed: false, pr: { ...p.pr, problem: 'No changes to publish.' },
    })) });
    const { el, settle } = await open(workspace);
    expect(el.querySelector(changes)).toBeNull();
    window.dispatchEvent(new Event('focus'));
    await settle();
    const create = el.querySelector(changes + ' gw-repository-pr .gw-btn-group button')!;
    expect(create.hasAttribute('aria-disabled')).toBe(false);
    expect(el.querySelector('#tk-review-pr')?.hasAttribute('aria-disabled')).toBe(false);
  });

  it.each([1, 2])('hides workspace Changes when all repositories are clean and no PR is open (count: %i)', async count => {
    setupRepos();
    api['runs'].mockResolvedValue([idle({ repositories: repositories.slice(0, count) })]);
    api['runDiff'].mockResolvedValue(count === 1 ? { ...cleanDiff, repositoryPatches: [] } : cleanDiff);
    api['repositoryPull'].mockImplementation(async (_id, repo) =>
      ({ pull: repo === 'web' ? { ...pull, state: 'merged' } : null }));
    const { el } = await open(workspace);
    expect(el.querySelector(changes)).toBeNull();
    expect(el.querySelector('gw-repository-pr .gw-btn-group')).toBeNull();
    expect(el.querySelector('#tk-review-merge')).not.toBeNull();
  });

  it('updates workspace Changes by changed file, including a binary file with zero line counts', async () => {
    setupRepos();
    api['runDiff'].mockResolvedValue({
      ...cleanDiff, files: [{ ...file('web/app/icon.png', 0, 0), binary: true }], uncommitted: true,
    });
    const { el, click, text, settle } = await open(workspace);
    const rows = () => el.querySelectorAll(changes + ' li:not([hidden]) gw-repository-pr');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].querySelector('.gw-btn-group')?.getAttribute('aria-label')).toContain('acme/web');
    expect(text('.gw-fg-success', rows()[0])).toBe('+0');
    expect(text('.gw-fg-danger', rows()[0])).toBe('−0');
    await click(rows()[0].querySelector('[aria-controls="tk-diff"]'));
    expect(text('#tk-diff .gw-diff__filename')).toContain('icon.png');
    await click(el.querySelector('#tk-diff button[aria-label="Close"]'));
    api['runDiff'].mockResolvedValue(cleanDiff);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(el.querySelector(changes)).toBeNull();
    api['runDiff'].mockResolvedValue(workspaceDiff);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(rows()).toHaveLength(2);
  });

  it.each(['Dismiss', 'Merge PR'])('keeps only the verified PR in workspace Changes without files until %s', async action => {
    setupRepos();
    api['runDiff'].mockResolvedValue(cleanDiff);
    const verified = { ...pull, base: 'release/2.4', draft: action === 'Dismiss' };
    api['mergePull'].mockResolvedValue({ ...verified, state: 'merged' });
    let finish!: (value: unknown) => void;
    api['repositoryPull'].mockImplementation(async (_id, repo) => repo === 'web'
      ? new Promise(resolve => { finish = resolve; }) : { pull: null });
    const { el, click, button, settle } = await open(workspace);
    expect(el.querySelector(changes)).toBeNull();
    finish({ pull: verified,
      otherPulls: [{ ...pull, number: 43, url: pull.url.replace('/42', '/43'), state: 'closed' }] });
    await settle();
    const section = el.querySelector(changes)!;
    expect(section.querySelectorAll('article')).toHaveLength(1);
    expect(section.querySelector('article')?.closest('[hidden]')).toBeNull();
    expect(section.querySelector('[role="status"]')?.textContent).toContain(verified.draft ? 'Draft' : 'Open');
    expect(section.querySelector('[aria-controls="tk-diff"], .gw-btn-group')).toBeNull();
    await click(pullMenu(section));
    await click(button(action, section));
    if (action === 'Merge PR') await click(section.querySelector('dialog[open] .gw-btn--danger'));
    expect(el.querySelector(changes)).toBeNull();
    expect(document.activeElement?.id).toBe('tk-review-t');
  });

  it('returns focus to the remaining repository after dismissing a PR without files', async () => {
    setupRepos();
    api['runDiff'].mockResolvedValue({ ...workspaceDiff, files: [workspaceDiff.files[0]] });
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({ pull: repo === 'web' ? pull : null }));
    const { el, click, button } = await open(workspace);
    const section = el.querySelector(changes)!;
    await click(pullMenu(section));
    await click(button('Dismiss', section));
    expect(document.activeElement).toBe(section.querySelector('[aria-controls="tk-diff"]'));
  });

  it.each(['regular', 'draft', 'manual'] as const)('requests a %s PR for only the chosen Changes repository', async mode => {
    setupRepos();
    const { el, click, text, settle } = await open(workspace);
    const rows = el.querySelectorAll('[aria-labelledby="tk-changes-t"] gw-repository-pr');
    expect(rows.length).toBe(2);
    const primary = '.gw-btn-group button:first-child';
    const labels = ['Create PR', 'Create draft PR', 'Manually create PR'];
    const index = ['regular', 'draft', 'manual'].indexOf(mode);
    const web = rows[1];
    await click(web.querySelector('[aria-haspopup="menu"]'));
    const options = [...web.querySelectorAll('[role="menuitemradio"]')];
    expect(options.map(item => item.textContent?.trim())).toEqual(labels);
    await click(options[index]);
    expect(options.filter(item => item.getAttribute('aria-checked') === 'true')).toEqual([options[index]]);
    expect(text(primary, rows[0])).toBe('Create PR');
    expect(text(primary, web)).toBe(labels[index]);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    await click(web.querySelector(primary));
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
      action: 'pr', prMode: mode, agentGeneration: 0, headSha: 'head-web', treeSha: 'tree-web',
      targets: { web: { branch: 'main', sha: 'remote-tip' } },
    });
    expect(desktop['openChatLink']).not.toHaveBeenCalled();
    const compareUrl = 'https://github.com/acme/web/compare/main...gaterook/ord-482?expand=1';
    api['repositoryPull'].mockImplementation(async (_id, repo, manualTree) => ({
      pull: repo === 'web' && mode !== 'manual' ? { ...pull, draft: mode === 'draft' } : null,
      compareUrl: repo === 'web' && manualTree === 'tree-web' ? compareUrl : null,
    }));
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories, version: 3, seq: 15 }));
    await settle();
    if (mode === 'manual') {
      expect(desktop['openChatLink']).toHaveBeenCalledExactlyOnceWith(compareUrl);
      api['repositoryPull'].mockImplementation(async (_id, repo) => ({ pull: repo === 'web' ? pull : null }));
      window.dispatchEvent(new Event('focus'));
      await settle();
      expect(desktop['openChatLink']).toHaveBeenCalledTimes(1);
    }
    expect(web.textContent).toContain('#42');
    expect(web.textContent).toContain(mode === 'draft' ? 'Draft' : 'Open');
    expect(rows[0].textContent).not.toContain('#42');
    expect(text(primary, rows[0])).toBe('Create PR');
  });

  it('shows only the split action and colored totals per repository and opens just its diff', async () => {
    setupRepos();
    api['runDiff'].mockResolvedValue({
      ...DIFF, insertions: 17100, deletions: 1498, truncated: true,
      files: [file('1-app/src/refunds/retry.ts', 12, 2), file('1-app-web/src/refunds/webhook.test.ts', 17088, 1496)],
      repositoryPatches: [
        { id: 'web', prefix: '1-app-web', offset: RETRY_PATCH.length, length: 0, insertions: 17088, deletions: 1496 },
        { id: 'app', prefix: '1-app', offset: 0, length: RETRY_PATCH.length, insertions: 12, deletions: 2 },
      ],
    });
    const { el, click, button, text } = await open(workspace);
    const section = el.querySelector('[aria-labelledby="tk-changes-t"]')!;
    const rows = section.querySelectorAll('gw-repository-pr');
    expect(rows).toHaveLength(2);
    expect(section.querySelector('details, gw-branch-badge, [aria-label^="Refresh"]')).toBeNull();
    expect(section.textContent).not.toMatch(/Repositories|acme|develop|gaterook\/ord-482|files|Refresh/);
    expect(button('View diff', section)).toBeNull();
    for (const [i, row] of [...rows].entries()) {
      expect(text('.gw-fg-success', row)).toBe(i ? '+17,088' : '+12');
      expect(text('.gw-fg-danger', row)).toBe(i ? '−1,496' : '−2');
      expect(row.querySelector('[aria-controls="tk-diff"]')?.getAttribute('aria-label')).toContain(repositories[i].id);
      expect(row.querySelectorAll('.gw-btn-group button')).toHaveLength(2);
      expect(row.querySelectorAll('button:not([role])')).toHaveLength(3);
    }
    const openApp = rows[0].querySelector('[aria-controls="tk-diff"]');
    await click(openApp);
    expect(el.querySelectorAll('#tk-diff .gw-diff__filename')).toHaveLength(1);
    expect(text('#tk-diff .gw-dialog__description .gw-fg-success')).toBe('+12');
    expect(text('#tk-diff .gw-dialog__description .gw-fg-danger')).toBe('−2');
    expect(text('#tk-diff .gw-diff__summary .gw-fg-success')).toBe('+12');
    expect(text('#tk-diff .gw-diff__summary .gw-fg-danger')).toBe('−2');
    await click(el.querySelector('#tk-diff button[aria-label="Close"]'));
    expect(document.activeElement).toBe(openApp);
    await click(rows[1].querySelector('[aria-controls="tk-diff"]'));
    expect(el.querySelectorAll('#tk-diff .gw-diff__filename')).toHaveLength(1);
    expect(text('#tk-diff .gw-diff__filename')).toContain('webhook.test.ts');
    expect(text('#tk-diff .gw-dialog__description .gw-fg-success')).toBe('+17,088');
    await click(el.querySelector('#tk-diff button[aria-label="Close"]'));
    await click(button('Create PR', rows[0]));
    expect(api['publishWithAgent']).toHaveBeenCalledWith('run_1', expect.objectContaining({
      targets: { app: { branch: 'master', sha: 'remote-tip' } },
    }));
  });

  it('keeps every PR control unavailable for an unsupported target without blocking local merge', async () => {
    setupRepos();
    const repo = plans[0];
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [{
      ...repo, defaultTarget: 'develop', pr: { ...repo.pr, targetBranch: 'develop' },
    }, plans[1]] });
    const { el, click, text } = await open(workspace);
    const create = el.querySelector('gw-repository-pr .gw-btn-group button')!;
    expect(text('#' + create.getAttribute('aria-describedby'))).toContain('Fetch main or master');
    expect(el.querySelectorAll('gw-repository-pr')[1].textContent).not.toContain('Fetch main or master');
    for (const selector of ['gw-repository-pr .gw-btn-group button', '#tk-review-pr', '#tk-chat-pr']) {
      const control = el.querySelector(selector);
      expect(control?.getAttribute('aria-disabled')).toBe('true');
      await click(control);
    }
    expect(el.querySelector('#tk-review-merge')?.hasAttribute('aria-disabled')).toBe(false);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('offers only the reviewed main or master per repository for quick PR actions', async () => {
    setupRepos();
    const { el, click } = await open(workspace);
    const { trigger, fields, panel, confirm } = branchAction(el, 'pr');
    await click(trigger);
    expect(fields()).toHaveLength(0);
    expect(panel.textContent).not.toContain('develop');
    expect(panel.textContent).toMatch(/app.*master.*web.*main/s);
    await click(confirm());
    expect(api['publishWithAgent']).toHaveBeenCalledWith('run_1', expect.objectContaining({
      targets: { app: { branch: 'master', sha: 'remote-tip' }, web: { branch: 'main', sha: 'remote-tip' } },
    }));
  });

  it('uses the whole diff for a single repository and keeps the task base out of manual GitHub links', async () => {
    const single = [repositories[0]];
    api['runs'].mockResolvedValue([idle({ repositories: single })]);
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [plans[0]] });
    api['publishWithAgent'].mockResolvedValue({ run: idle({ repositories: single, state: 'working' }), warnings: [] });
    const { el, click, settle, text } = await open(workspace);
    const app = el.querySelector('gw-repository-pr')!;
    expect(text('.gw-fg-success', app)).toBe('+14');
    expect(text('.gw-fg-danger', app)).toBe('−3');
    await click(app.querySelector('[aria-haspopup="menu"]'));
    await click(app.querySelector('[data-value="manual"]'));
    await click(app.querySelector('.gw-btn-group button'));
    api['repositoryPull'].mockResolvedValue({ pull: null,
      compareUrl: 'https://github.com/acme/app/compare/develop...gaterook/ord-482?expand=1' });
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories: single, version: 3, seq: 15 }));
    await settle();
    expect(desktop['openChatLink']).not.toHaveBeenCalled();
    expect(app.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('rejects a PR from a different origin even when the branch and number match', async () => {
    setupRepos();
    api['repositoryPull'].mockResolvedValue({ pull });
    const { el, button } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    expect(app.querySelector('a')).toBeNull();
    expect(button('Merge PR', app)).toBeNull();
    expect(button('Merge PR', web)).not.toBeNull();
  });

  it('retries manual verification without another push and only opens a matching GitHub form once', async () => {
    setupRepos();
    const { el, click, settle } = await open(workspace);
    const web = el.querySelectorAll('gw-repository-pr')[1];
    await click(web.querySelector('[aria-haspopup="menu"]'));
    await click(web.querySelector('[data-value="manual"]'));
    await click(web.querySelector('.gw-btn-group button'));
    const compareUrl = 'https://github.com/acme/web/compare/main...gaterook/ord-482?expand=1';
    api['repositoryPull'].mockImplementation(async (_id, repo) => {
      if (repo === 'web') throw new ApiError('conflict', 409, { title: 'Check the push' });
      return { pull: null };
    });
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories, version: 5, seq: 22 }));
    await settle();
    expect(web.textContent).toContain('Check the push');
    expect(desktop['openChatLink']).not.toHaveBeenCalled();
    api['repositoryPull'].mockResolvedValue({ pull: null, compareUrl });
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['repositoryPull']).toHaveBeenLastCalledWith('run_1', 'web', 'tree-web');
    expect(desktop['openChatLink']).toHaveBeenCalledExactlyOnceWith(compareUrl);
    expect(api['publishWithAgent']).toHaveBeenCalledTimes(1);
    // Publishing another repository must not discard the form the person has yet to submit.
    const appPull = { ...pull, base: 'master', url: 'https://github.com/acme/app/pull/42' };
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({ pull: repo === 'app' ? appPull : null }));
    api['publishWithAgent'].mockResolvedValue({ run: idle({ repositories, state: 'working', version: 6, seq: 23 }), warnings: [] });
    await click(el.querySelector('gw-repository-pr .gw-btn-group button'));
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories, version: 7, seq: 25 }));
    await settle();
    expect(el.querySelector('gw-repository-pr article a')?.getAttribute('href')).toBe(appPull.url);
    expect(web.querySelector('a')).toBeNull();
    api['repositoryPull'].mockClear().mockResolvedValue({ pull });
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['repositoryPull']).toHaveBeenCalledExactlyOnceWith('run_1', 'web', undefined);
    expect(pullMenu(web)).not.toBeNull();
    expect(desktop['openChatLink']).toHaveBeenCalledTimes(1);
  });

  it('verifies a manual form again before reopening and never replays a failed manual request as a draft', async () => {
    setupRepos();
    const { el, click, settle } = await open(workspace);
    const web = el.querySelectorAll('gw-repository-pr')[1];
    const act = () => click(web.querySelector('.gw-btn-group button'));
    await click(web.querySelector('[aria-haspopup="menu"]'));
    await click(web.querySelector('[data-value="manual"]'));
    await act();
    const compareUrl = 'https://github.com/acme/web/compare/main...gaterook/ord-482?expand=1';
    api['repositoryPull'].mockImplementation(async (_run, _repo, tree) => ({ pull: null, compareUrl: tree ? compareUrl : null }));
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories, version: 4, seq: 19 }));
    await settle();
    expect(desktop['openChatLink']).toHaveBeenCalledExactlyOnceWith(compareUrl);
    api['repositoryPull'].mockClear().mockRejectedValue(new Error('Remote changed'));
    await act();
    expect(api['repositoryPull']).toHaveBeenCalledExactlyOnceWith('run_1', 'web', 'tree-web');
    expect(desktop['openChatLink']).toHaveBeenCalledTimes(1);
    expect(api['publishWithAgent']).toHaveBeenCalledTimes(1);
    await click(web.querySelector('[aria-haspopup="menu"]'));
    await click(web.querySelector('[data-value="draft"]'));
    await act();
    expect(api['publishWithAgent']).toHaveBeenLastCalledWith('run_1', expect.objectContaining({ prMode: 'draft' }));
    expect(desktop['openChatLink']).toHaveBeenCalledTimes(1);
  });

  it('detects an AI-created PR without a button click and takes its title and totals from GitHub', async () => {
    setupRepos();
    const { el, text, settle, emit } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    expect(web.querySelector('article')).toBeNull();
    api['repositoryPull'].mockClear().mockResolvedValue({ pull: { ...pull, base: 'release/2.4' } });
    const announce = (seq: number, message: string) => {
      api['runItems'].mockResolvedValue({ runId: 'run_1', items: [item(seq, 'text', { text: message })], seq, more: false });
      emit('development.run', { runId: 'run_1', seq });
    };
    announce(14, 'See https://github.com/acme/other/pull/42');
    await settle();
    expect(api['repositoryPull']).not.toHaveBeenCalled();
    announce(15, 'Created [untrusted label](' + pull.url + ').');
    await settle();
    expect(api['repositoryPull']).toHaveBeenCalledExactlyOnceWith('run_1', 'web', undefined);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    expect(desktop['openChatLink']).not.toHaveBeenCalled();
    expect(app.querySelector('article')).toBeNull();
    expect(web.querySelector('.gw-card, .gw-card--muted')).toBeNull();
    expect(text('article a.gw-truncate', web)).toBe(pull.title);
    expect(text('article .gw-fg-success.gw-tabular', web)).toBe('+686');
    expect(text('article .gw-fg-danger.gw-tabular', web)).toBe('−39');
    expect(text('article [role="status"]', web)).toBe('Open');
    expect(web.querySelector('article .gw-status__dot')).not.toBeNull();
    expect(web.textContent).not.toMatch(/release\/2.4|develop|acme|Refresh PR/);
    expect(web.querySelector('gw-branch-badge, .gw-btn-group')).toBeNull();
    expect(web.textContent).not.toContain('untrusted label');
    expect(pullMenu(web)).not.toBeNull();
    announce(16, 'Checked the tests.');
    await settle();
    expect(api['repositoryPull']).toHaveBeenCalledTimes(1);
  });

  it('shows a verified AI-created PR while the agent works and waits for review before changes', async () => {
    setupRepos();
    api['runs'].mockResolvedValue([idle({ repositories, state: 'working' })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [item(10, 'text', { text: pull.url })], seq: 10, more: false });
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({
      repository: 'github.com/acme/' + repo, pull: repo === 'web' ? pull : null,
    }));
    const { el, click, button, settle, emit } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    expect(web.closest('details')).toBeNull();
    expect(web.querySelector('article')?.textContent).toContain(pull.title);
    expect(app.querySelector('article')).toBeNull();
    api['repositoryPull'].mockClear();
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      item(11, 'tool', { kind: 'execute', output: 'Created ' + pull.url }),
    ], seq: 11, more: false });
    emit('development.run', { runId: 'run_1', seq: 11 });
    await settle();
    expect(api['repositoryPull']).toHaveBeenCalledExactlyOnceWith('run_1', 'web', undefined);
    await click(pullMenu(web));
    expect(button('Merge PR', web)?.getAttribute('aria-disabled')).toBe('true');
    expect(button('Convert to draft', web)?.getAttribute('aria-disabled')).toBe('true');
    expect(api['mergePull']).not.toHaveBeenCalled();
    expect(api['draftPull']).not.toHaveBeenCalled();
  });

  it('finds an AI-created PR on opening a working task without a chat link or review', async () => {
    setupRepos();
    api['runs'].mockResolvedValue([idle({ repositories, state: 'working' })]);
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({
      repository: 'github.com/acme/' + repo, pull: repo === 'web' ? pull : null,
    }));
    const { el } = await open(workspace);
    const web = el.querySelectorAll('gw-repository-pr')[1];
    expect(web.querySelector('article')?.textContent).toContain(pull.title);
    expect(web.closest('details')).toBeNull();
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    expect(api['repositoryPull']).toHaveBeenCalledTimes(2);
  });

  it('discards a late AI-created PR lookup and never uses a chat URL for an action', async () => {
    setupRepos();
    let finish!: (status: { pull: typeof pull }) => void;
    api['repositoryPull'].mockImplementation(async (_run, repo) => repo === 'web'
      ? new Promise(resolve => { finish = resolve; }) : { pull: null });
    const { el, settle, emit } = await open(workspace);
    const web = el.querySelectorAll('gw-repository-pr')[1];
    const current = { ...pull, number: 88, url: 'https://github.com/acme/web/pull/88' };
    api['repositoryPull'].mockResolvedValue({ repository: 'github.com/acme/web', pull: current });
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [
      item(20, 'text', { text: 'I opened ' + pull.url + '?untrusted=true' }),
    ], seq: 20, more: false });
    emit('development.run', { runId: 'run_1', seq: 20 });
    await settle();
    finish({ pull });
    await settle();
    expect(pullMenu(web, 88)).not.toBeNull();
    expect(pullMenu(web)).toBeNull();
    expect(web.querySelector('a')?.getAttribute('href')).toBe(current.url);
    expect(desktop['openChatLink']).not.toHaveBeenCalled();
  });

  it('rejects a mismatched repository or foreign additional AI-created PR before showing any actions', async () => {
    setupRepos();
    api['repositoryPull'].mockImplementation(async (_run, repo) => repo === 'app'
      ? { repository: 'github.com/acme/web', pull }
      : { repository: 'github.com/acme/web', pull, otherPulls: [{ ...pull, url: 'https://example.test/pull/42' }] });
    const { el } = await open(workspace);
    expect(el.querySelector('gw-repository-pr article')).toBeNull();
    expect(el.querySelectorAll('gw-repository-pr [role="alert"]')).toHaveLength(2);
    expect(desktop['openChatLink']).not.toHaveBeenCalled();
  });

  it('finds AI-created PRs by branch on return, without any link in the conversation', async () => {
    setupRepos();
    const other = { ...pull, base: 'release/next', title: 'Backport', number: 43, url: pull.url.replace('/42', '/43') };
    api['repositoryPull'].mockImplementation(async (_id, repo) => repo === 'web'
      ? { pull, otherPulls: [other] } : { pull: null });
    const { el, click, button, text } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    expect(web.querySelectorAll('article')).toHaveLength(2);
    expect(app.querySelector('article')).toBeNull();
    const row = web.querySelectorAll('article')[1];
    expect(text('a.gw-truncate', row)).toBe('Backport');
    const copy = vi.spyOn(TestBed.inject(ClipboardWriter), 'write').mockResolvedValue(true);
    await click(pullMenu(web, 43));
    expect([...row.querySelectorAll('[role="menuitem"]')].map(option => option.textContent?.trim())).toEqual([
      'Open on GitHub', 'Copy link', 'View changes', 'Merge PR', 'Convert to draft', 'Dismiss',
    ]);
    await click(button('Copy link', row));
    expect(copy).toHaveBeenCalledExactlyOnceWith(other.url);
    await click(pullMenu(web, 43));
    await click(button('View changes', row));
    expect(desktop['openChatLink']).toHaveBeenCalledWith(other.url + '/files');
    await click(pullMenu(web, 43));
    await click(button('Open on GitHub', row));
    expect(desktop['openChatLink']).toHaveBeenLastCalledWith(other.url);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('dismisses only this PR locally until restored, even with the same number in both repositories', async () => {
    setupRepos();
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({
      pull: { ...pull, url: pull.url.replace('/web/', '/' + repo + '/') },
    }));
    const { el, click, button, settle } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    await click(pullMenu(web));
    await click(button('Dismiss', web));
    expect(pullMenu(web)).toBeNull();
    expect(document.activeElement).toBe(button('Show PR', web));
    expect(button('Create PR', web)).toBeNull();
    expect(pullMenu(app)).not.toBeNull();
    expect(api['mergePull']).not.toHaveBeenCalled();
    expect(api['draftPull']).not.toHaveBeenCalled();
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories, state: 'working', version: 3 }));
    await settle();
    TestBed.inject(DevelopmentStore).setRun(idle({ repositories, version: 4 }));
    await settle();
    expect(pullMenu(web)).toBeNull();
    api['repositoryPull'].mockClear();
    await click(button('Show PR', web));
    expect(api['repositoryPull']).toHaveBeenCalledExactlyOnceWith('run_1', 'web', undefined);
    expect(pullMenu(web)).not.toBeNull();
  });

  it('converts only the confirmed PR to a draft and keeps a rejected request actionable', async () => {
    setupRepos();
    const selected = { ...pull, base: 'release/2.4' };
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({ pull: repo === 'web' ? selected : null }));
    api['draftPull'].mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'PR changed' }))
      .mockResolvedValueOnce({ ...selected, draft: true });
    const { el, click, button } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    const ask = async () => {
      await click(pullMenu(web));
      await click(button('Convert to draft', web));
      return el.querySelector('dialog[open]')!;
    };
    const dialog = await ask();
    expect(dialog.textContent).toContain('acme/web');
    expect(dialog.textContent).toContain('release/2.4');
    await click(button('Cancel', dialog));
    expect(api['draftPull']).not.toHaveBeenCalled();
    await click((await ask()).querySelector('.gw-btn--danger'));
    expect(web.textContent).toContain('PR changed');
    expect(button('Convert to draft', web)).not.toBeNull();
    await click((await ask()).querySelector('.gw-btn--danger'));
    expect(api['draftPull']).toHaveBeenLastCalledWith('run_1', 'web', {
      agentGeneration: 0, number: 42, url: pull.url, headSha: pull.headSha, base: selected.base,
    });
    expect(web.textContent).toContain('Draft');
    expect(button('Convert to draft', web)).toBeNull();
    expect(button('Merge PR', web)).toBeNull();
    expect(button('Create PR', app)).not.toBeNull();
    expect(api['mergePull']).not.toHaveBeenCalled();
  });

  it('confirms only the displayed PR and refreshes only its row after merge', async () => {
    setupRepos();
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({ pull: repo === 'web' ? pull : null }));
    api['mergePull'].mockResolvedValue({ ...pull, state: 'merged' });
    const { el, click, button } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    await click(web.querySelector('a'));
    expect(desktop['openChatLink']).toHaveBeenCalledWith(pull.url);
    await click(pullMenu(web));
    await click(button('Merge PR', web));
    const dialog = el.querySelector('dialog[open]')!;
    expect(dialog.textContent).toContain('acme/web');
    expect(dialog.textContent).toContain('main');
    expect(api['mergePull']).not.toHaveBeenCalled();
    await click(button('Cancel', dialog));
    expect(api['mergePull']).not.toHaveBeenCalled();
    await click(pullMenu(web));
    await click(button('Merge PR', web));
    await click(dialog.querySelector('.gw-btn--danger'));
    expect(api['mergePull']).toHaveBeenCalledExactlyOnceWith('run_1', 'web', {
      agentGeneration: 0, number: 42, url: pull.url, headSha: pull.headSha, base: 'main',
    });
    expect(web.textContent).toContain('Merged');
    expect(button('Merge PR', web)).toBeNull();
    expect(button('Create PR', app)).not.toBeNull();
  });

  it('keeps the confirmed PR when a draft response contains another revision', async () => {
    setupRepos();
    api['repositoryPull'].mockImplementation(async (_id, repo) => ({ pull: repo === 'web' ? pull : null }));
    api['draftPull'].mockResolvedValue({ ...pull, draft: true, headSha: 'c'.repeat(40) });
    const { el, click, button, text } = await open(workspace);
    const web = el.querySelectorAll('gw-repository-pr')[1];
    await click(pullMenu(web));
    await click(button('Convert to draft', web));
    await click(web.querySelector('dialog[open] .gw-btn--danger'));
    expect(text('article [role="status"]', web)).toBe('Open');
    expect(text('[role="alert"]', web)).toContain('changed');
    expect(api['mergePull']).not.toHaveBeenCalled();
  });

  it('keeps a draft and a failed status read separate and retries just the failed row', async () => {
    setupRepos();
    api['repositoryPull'].mockImplementation(async (_id, repo) => {
      if (repo === 'app') throw new ApiError('conflict', 409, { title: 'Sign in to GitHub' });
      return { pull: { ...pull, draft: true } };
    });
    const { el, settle, button } = await open(workspace);
    const [app, web] = el.querySelectorAll('gw-repository-pr');
    expect(web.textContent).toContain('Draft');
    expect(button('Merge PR', web)).toBeNull();
    expect(app.textContent).toContain('Sign in to GitHub');
    api['repositoryPull'].mockClear().mockResolvedValue({ pull: null });
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['repositoryPull']).toHaveBeenCalledTimes(1);
    expect(app.textContent).not.toContain('Sign in');
    expect(web.textContent).toContain('Draft');
  });

  it.each(['merge', 'pr'] as const)('offers %s under the finished chat and waits for confirmation there', async action => {
    api['runs'].mockResolvedValue([idle({ state: 'ready', agentGeneration: 2 })]);
    api['publishWithAgent'].mockResolvedValue({ run: idle({ state: 'working', agentGeneration: 2 }), warnings: [] });
    const { el, click, button } = await open('/tasks/task?workspace=true&connection=tc_1&key=ORD-482');
    const summary = el.querySelector('#tk-summary')!;
    const group = summary.querySelector('#tk-chat-actions')!;
    expect(group?.getAttribute('aria-label')).toBe('Quick actions');
    expect(button('Change task status', group)).not.toBeNull();
    expect(summary.textContent).not.toContain('Draft guide');
    const ids = [...el.querySelectorAll('[id]')].map(node => node.id).filter(id => id.startsWith('tk-'));
    expect(new Set(ids).size).toBe(ids.length);
    const opener = group.querySelector<HTMLButtonElement>(`#tk-chat-${action}`)!;
    expect(opener.textContent).toBe(el.querySelector(`#tk-review-${action}`)!.textContent);
    await click(opener);
    const chooser = group.querySelector<HTMLElement>(`#${opener.getAttribute('aria-controls')}`)!;
    expect(chooser.hidden).toBe(false);
    if (action === 'merge') {
      expect(chooser.textContent).toContain('merges directly');
      expect(chooser.textContent).toContain('commit reviewed changes locally');
    } else {
      expect(chooser.textContent).not.toContain('one test run');
    }
    expect(el.querySelector<HTMLElement>(`#tk-review-${action}-chooser`)!.hidden).toBe(true);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    await click(chooser.querySelector('.gw-popover__footer button'));
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
      action, headSha: action === 'merge' ? PLAN.localMergeHeadSha : PLAN.headSha, treeSha: PLAN.treeSha,
      targets: { app: { branch: action === 'merge' ? 'develop' : 'main', sha: action === 'merge' ? 'local-tip' : 'remote-tip' } },
      agentGeneration: 2,
    });
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
  });

  it.each(['In Review', 'Peer review', 'Ready for QA'])('hides chat actions while the ticket status is %s', async status => {
    const ticket = { ...ISSUE, key: 'ORD-482' };
    api['issue'].mockResolvedValue({ ...ticket, status });
    const { el, emit, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const summary = el.querySelector('#tk-summary')!;
    expect(summary.textContent).toContain('Tests pass.');
    expect(summary.querySelector('#tk-chat-actions')).toBeNull();
    expect(summary.querySelector('.gw-alert, gw-review-branch-action, gw-issue-status')).toBeNull();
    expect(el.querySelector('#tk-review-merge')).not.toBeNull();
    api['issue'].mockResolvedValue(ticket);
    emit('development.issue-status', ticket);
    await settle();
    expect(summary.querySelector('#tk-chat-actions')).not.toBeNull();
  });

  it('drafts a single editable walkthrough from More actions and sends it only through the selected chat', async () => {
    api['runs'].mockResolvedValue([idle({ state: 'ready', agentGeneration: 2 })]);
    const { el, click, button } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const more = el.querySelector('#tk-more')!;
    expect(button('Staging options', more)).toBeNull();
    const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    box.value = 'Focus on timeouts.';
    box.dispatchEvent(new Event('input'));
    await click(el.querySelector('[aria-controls="tk-more"]'));
    const draft = button('Draft guide', more);
    await click(draft);
    expect(document.activeElement).toBe(box);
    const prompt = box.value;
    expect(prompt).toMatch(/^Focus on timeouts\.\n\nWalk me through/);
    expect(prompt).toContain('expected results');
    expect(prompt).toContain('Do not edit, merge, publish or deploy');
    await click(el.querySelector('[aria-controls="tk-more"]'));
    await click(draft);
    expect(box.value).toBe(prompt);
    expect(api['sendMessage']).not.toHaveBeenCalled();
    box.value += ' Include a slow response.';
    box.dispatchEvent(new Event('input'));
    api['sendMessage'].mockResolvedValue({ run: idle({ state: 'working', agentGeneration: 2 }) });
    await click(el.querySelector('form[gwRunComposer] button[type="submit"]'));
    expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith('run_1', prompt + ' Include a slow response.', [], 2,
      { onlyAfterSwitch: false, resumeIfNeeded: true });
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
  });

  it('opens the real diff and moves to the workspace staging row without sending a request', async () => {
    const { el, click, button, harness } = await open('/tasks/task?workspace=true&connection=tc_1&key=ORD-482');
    const pane = vi.fn();
    (harness.routeDebugElement!.componentInstance as TaskPage).paneChange.subscribe(pane);
    const opener = el.querySelector('[aria-labelledby="tk-changes-t"] [aria-controls="tk-diff"]');
    await click(opener);
    expect(el.querySelectorAll('#tk-diff[open] .gw-diff__filename')).toHaveLength(2);
    await click(el.querySelector('#tk-diff button[aria-label="Close"]'));
    expect(document.activeElement).toBe(opener);
    await click(el.querySelector('[aria-controls="tk-more"]'));
    await click(button('Staging options', el.querySelector('#tk-more')!));
    expect(pane).toHaveBeenCalledWith('details');
    expect(document.activeElement?.textContent).toContain('Staging');
    expect(document.activeElement?.closest('gw-task-delivery')).toBeTruthy();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it.each(['empty', 'error'])('keeps the guide available with an %s diff without suggesting staging', async state => {
    if (state === 'error') api['runDiff'].mockRejectedValue(new Error('Unavailable'));
    else api['runDiff'].mockResolvedValue(cleanDiff);
    const { el, click, button } = await open('/tasks/task?workspace=true&connection=tc_1&key=ORD-482');
    if (state === 'empty') expect(el.querySelector(changes)).toBeNull();
    else expect(el.querySelector(changes + ' [role="alert"]')?.textContent).toContain('The changes didn’t load');
    expect(el.querySelector(changes + ' [aria-controls="tk-diff"]')).toBeNull();
    await click(el.querySelector('[aria-controls="tk-more"]'));
    const more = el.querySelector('#tk-more')!;
    expect(button('Staging options', more)).toBeNull();
    await click(button('Draft guide', more));
    expect(el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!.value).toContain('available evidence');
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('clears the previous task’s review errors while the new review loads', async () => {
    api['runs'].mockResolvedValue([idle(), idle({ id: 'run_2', key: 'ORD-483' })]);
    const read = (id: string) => id === 'run_1'
      ? Promise.reject(new Error('Worktree unavailable'))
      : new Promise(() => undefined);
    api['runDiff'].mockImplementation(read);
    api['runActions'].mockImplementation(read);
    const { harness, el, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('[aria-labelledby="tk-changes-t"] [role="alert"]')?.textContent).toContain('The changes didn’t load');
    expect(el.textContent).toContain('The available actions couldn’t be loaded');
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=ORD-483', TaskPage);
    await settle();
    expect(el.textContent).not.toContain('The changes didn’t load');
    expect(el.textContent).not.toContain('The available actions couldn’t be loaded');
  });

  it('marks a file in a protected place in the list and in its diff', async () => {
    const protectedFile = { ...DIFF.files[1], protectedPlace: true };
    api['runDiff'].mockResolvedValue({
      ...DIFF,
      files: [DIFF.files[0], protectedFile],
    });
    api['runFileDiff'].mockResolvedValue({ file: protectedFile, diff: TEST_PATCH, truncated: false, masked: 0 });
    const { el, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const panel = el.querySelector('gw-run-changes')!;
    const row = panel.querySelector('[aria-label="Changed files"] li:nth-child(2) button')!;
    expect(row.textContent).toContain('Protected');
    await click(row);
    expect(panel.querySelector('dialog[open]')?.textContent).toContain('Protected');
    expect(api['runFileDiff']).toHaveBeenCalledWith('run_1', protectedFile.path, DIFF.treeSha);
  });

  /** A branch action of Quick actions (GR-46): the button that opens its chooser, the chooser, its fields and its button. */
  const branchAction = (el: HTMLElement, kind: 'merge' | 'pr') => {
    const trigger = el.querySelector<HTMLButtonElement>(`#tk-review-${kind}`)!;
    const panel = el.querySelector<HTMLElement>(`#tk-review-${kind}-chooser`)!;
    const fields = () => [...panel.querySelectorAll<HTMLInputElement>('[role="combobox"]')];
    const label = (field: HTMLInputElement) => panel.querySelector(`label[for="${field.id}"]`)?.textContent?.trim();
    const confirm = () => panel.querySelector<HTMLButtonElement>('.gw-popover__footer button')!;
    const options = (field: HTMLInputElement) =>
      [...el.querySelectorAll<HTMLElement>(`#${field.getAttribute('aria-controls')} [role="option"]`)];
    return { trigger, panel, fields, label, confirm, options };
  };

  it('shows the approved merge in both Quick actions locations and refreshes a waiting participant on completion', async () => {
    setupRepos();
    const queued = { ...idle({ repositories }), mergeQueue: 'Waiting to merge into develop.' };
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [plans[0]] });
    api['publishWithAgent'].mockResolvedValue({ run: queued, queued: true, warnings: [] });
    const { el, text, click, lastToast, settle } = await open(workspace);
    const merge = branchAction(el, 'merge');
    await click(merge.trigger);
    expect(merge.panel.textContent).toContain('merges directly');
    expect(merge.panel.textContent).not.toContain('one test run');
    api['runs'].mockResolvedValue([queued]);
    await click(merge.confirm());
    expect(lastToast()).toMatchObject({ tone: 'info', title: 'Merge queued', body: queued.mergeQueue });
    expect(text('#tk-review [role="status"]')).toBe(queued.mergeQueue);
    expect(text('#tk-chat-actions [role="status"]')).toBe(queued.mergeQueue);
    expect(el.querySelector('gw-review-branch-action')).toBeNull();
    const create = el.querySelector('gw-repository-pr .gw-btn-group button')!;
    expect(create.getAttribute('aria-disabled')).toBe('true');
    await click(create);
    expect(api['publishWithAgent']).toHaveBeenCalledTimes(1);

    // Another agent ran the tests. The participant itself never left idle.
    const store = TestBed.inject(DevelopmentStore);
    const testing = { ...queued, mergeQueue: 'Checking the combined merge for develop.' };
    api['runs'].mockResolvedValue([testing]);
    await store.refreshRuns();
    await settle();
    expect(text('#tk-review [role="status"]')).toBe(testing.mergeQueue);
    api['runActions'].mockResolvedValue({ ...PLAN, localMergeProblems: ['There are no changes to merge.'] });
    api['runs'].mockResolvedValue([{ ...queued, mergeQueue: null }]);
    await store.refreshRuns();
    await settle();
    expect(text('#tk-review-merge-reason')).toBe('There are no changes to merge.');
    expect(branchAction(el, 'pr').trigger.getAttribute('aria-disabled')).toBeNull();
  });

  it('offers a local merge only for repositories that still differ from the target', async () => {
    const unchanged = {
      id: 'web', folderDisplay: 'web', branch: 'gaterook/ord-482', baseBranch: 'develop',
      changed: true, localMergeChanged: false, defaultTarget: 'master', pushDestinations: ['origin'],
      targetBranches: { master: 'remote-tip' }, localTargetBranches: { develop: 'local-tip' },
      targetBranchOrder: ['master'], localTargetBranchOrder: ['develop'],
    };
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [PLAN.repositories[0], unchanged] });
    api['publishWithAgent'].mockResolvedValue({ run: idle(), warnings: [] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const merge = branchAction(page.el, 'merge');
    const pr = branchAction(page.el, 'pr');
    expect(page.squash(merge.trigger.textContent)).toBe('Merge into… · Claude Code');
    expect(page.squash(pr.trigger.textContent)).toBe('Create pull request… · Claude Code');
    expect(merge.panel.hidden).toBe(true);
    await page.click(merge.trigger);
    expect(merge.panel.hidden).toBe(false);
    expect(merge.fields().map(merge.label)).toEqual(['Branch']);
    expect(merge.panel.textContent).not.toContain('web');
    await page.click(pr.trigger);
    expect(merge.panel.hidden).toBe(true);
    expect(pr.panel.textContent).toMatch(/app.*main.*web.*master/s);
    await page.click(merge.trigger);
    expect(page.squash(merge.confirm().textContent)).toBe('Merge into develop · Claude Code');
    await page.click(merge.confirm());
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
      action: 'merge', headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha,
      targets: { app: { branch: 'develop', sha: 'local-tip' } },
      agentGeneration: idle().agentGeneration ?? 0,
    });
  });

  it.each(['merge', 'pr'] as const)('asks the current agent for the %s action into the branch confirmed in its chooser', async action => {
    api['issue'].mockResolvedValue({ ...ISSUE, key: 'ORD-482', status: 'In Review' });
    api['issueTransitions'].mockResolvedValue([resumeWork]);
    api['publishWithAgent'].mockResolvedValue({ run: idle(), warnings: [] });
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, panel, fields, confirm } = branchAction(page.el, action);
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.getAttribute('aria-disabled')).toBeNull();
    await page.click(trigger);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(document.activeElement).toBe(action === 'merge' ? fields()[0] : confirm());
    expect(fields().map(field => field.value)).toEqual(action === 'merge' ? ['develop'] : []);
    expect(page.squash(confirm().textContent))
      .toBe((action === 'merge' ? 'Merge into develop' : 'Create pull request into main') + ' · Claude Code');
    await page.click(confirm());
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
      action, headSha: action === 'merge' ? PLAN.localMergeHeadSha : PLAN.headSha, treeSha: PLAN.treeSha,
      targets: {app: {branch: action === 'merge' ? 'develop' : 'main', sha: action === 'merge' ? 'local-tip' : 'remote-tip'}},
      agentGeneration: idle().agentGeneration ?? 0,
    });
    expect(panel.hidden).toBe(true);
    expect(api['transitionIssue']).not.toHaveBeenCalled();
  });

  it('sends the branch chosen in the chooser at its tip, once the search names a branch', async () => {
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [{
      ...PLAN.repositories[0], localTargetBranches: { develop: 'local-tip', main: 'main-tip', 'release/2.1': 'release-tip' },
      localTargetBranchOrder: ['develop', 'main', 'release/2.1'],
    }] });
    api['publishWithAgent'].mockResolvedValue({ run: idle(), warnings: [] });
    const { el, click, squash, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, fields, confirm, options } = branchAction(el, 'merge');
    await click(trigger);
    const [field] = fields();
    await click(field);
    expect(options(field).map(option => option.dataset['value'])).toEqual(['develop', 'main', 'release/2.1']);
    expect(options(field).map(option => option.querySelector('.gw-menu__hint')?.textContent ?? null))
      .toEqual(['Task base', null, null]);

    field.value = 'ma';
    field.dispatchEvent(new Event('input'));
    await settle();
    expect(confirm().getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector(`#${confirm().getAttribute('aria-describedby')}`)?.textContent).toContain('Select a branch from the list.');
    await click(confirm());
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    await click(options(field).find(option => option.dataset['value'] === 'main')!);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(field.value).toBe('main');
    expect(confirm().getAttribute('aria-disabled')).toBeNull();
    expect(squash(confirm().textContent)).toBe('Merge into main · Claude Code');
    await click(confirm());
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
      action: 'merge', headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha,
      targets: { app: { branch: 'main', sha: 'main-tip' } },
      agentGeneration: idle().agentGeneration ?? 0,
    });
  });

  it('keeps the local branch order when the task base is missing and the PR target exists locally', async () => {
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [{
      ...PLAN.repositories[0], baseBranch: 'remote-only', defaultTarget: 'main',
      localTargetBranches: { main: 'main-tip', develop: 'develop-tip' }, localTargetBranchOrder: ['develop', 'main'],
    }] });
    const { el, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, fields } = branchAction(el, 'merge');
    await click(trigger);
    expect(fields().map(field => field.value)).toEqual(['develop']);
  });

  it('asks for a branch in each repository the merge covers and names both in its button', async () => {
    const web = {
      id: 'web', folderDisplay: 'web', branch: 'gaterook/ord-482', baseBranch: 'main',
      changed: true, localMergeChanged: true, defaultTarget: 'main', pushDestinations: ['origin'],
      targetBranches: { main: 'web-remote' }, localTargetBranches: { develop: 'web-develop', main: 'web-main' },
      targetBranchOrder: ['main'], localTargetBranchOrder: ['develop', 'main'],
    };
    api['runActions'].mockResolvedValue({ ...PLAN, repositories: [PLAN.repositories[0], web] });
    api['publishWithAgent'].mockResolvedValue({ run: idle(), warnings: [] });
    const { el, click, squash } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, fields, label, confirm } = branchAction(el, 'merge');
    await click(trigger);
    expect(fields().map(label)).toEqual(['app', 'web']);
    expect(el.querySelector('#tk-review-merge-hint')?.textContent).toContain('each repository');
    expect(el.querySelector('#tk-review-merge-hint')?.textContent).not.toContain('one test run');
    expect(fields().map(field => field.value)).toEqual(['develop', 'main']);
    expect(squash(confirm().textContent)).toBe('Merge into develop and main · Claude Code');
    await click(confirm());
    expect(api['publishWithAgent']).toHaveBeenCalledExactlyOnceWith('run_1', {
      action: 'merge', headSha: PLAN.localMergeHeadSha, treeSha: PLAN.treeSha,
      targets: { app: { branch: 'develop', sha: 'local-tip' }, web: { branch: 'main', sha: 'web-main' } },
      agentGeneration: idle().agentGeneration ?? 0,
    });
  });

  it('closes the branch list, then the chooser, on Escape without sending anything', async () => {
    const { el, click, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, panel, fields } = branchAction(el, 'merge');
    const escape = async () => {
      fields()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await settle();
    };
    await click(trigger);
    const [field] = fields();
    const list = el.querySelector<HTMLElement>(`#${field.getAttribute('aria-controls')}`)!;
    await click(field);
    expect(list.hidden).toBe(false);
    await escape();
    expect(list.hidden).toBe(true);
    expect(panel.hidden).toBe(false);
    await escape();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('closes on a click outside or on its button and opens again on the branch chosen, not on a search', async () => {
    const { el, click, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, panel, fields, confirm } = branchAction(el, 'merge');
    await click(trigger);
    fields()[0].value = 'ma';
    fields()[0].dispatchEvent(new Event('input'));
    await settle();
    expect(confirm().getAttribute('aria-disabled')).toBe('true');
    await click(el.querySelector('#tk-review-t'));
    expect(panel.hidden).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    await click(trigger);
    expect(fields().map(field => field.value)).toEqual(['develop']);
    expect(confirm().getAttribute('aria-disabled')).toBeNull();
    await click(trigger);
    expect(panel.hidden).toBe(true);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('closes the chooser when a refreshed plan makes the action unavailable while it is open', async () => {
    const { el, click, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const { trigger, panel } = branchAction(el, 'merge');
    await click(trigger);
    expect(panel.hidden).toBe(false);
    api['runActions'].mockResolvedValue({ ...PLAN, localMergeProblems: ['Finish the pending merge in app first.'] });
    TestBed.inject(DevelopmentStore).runs.update(runs => runs?.map(r => ({ ...r, seq: r.seq + 1 })) ?? []);
    await settle();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector(`#${trigger.getAttribute('aria-describedby')}`)?.textContent?.trim())
      .toBe('Finish the pending merge in app first.');
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('keeps Merge unavailable with its reason once the task’s base holds the work', async () => {
    api['runActions'].mockResolvedValue({
      ...PLAN, localMergeProblems: ['There are no changes to merge.'],
      repositories: [{ ...PLAN.repositories[0], localMergeChanged: false }],
    });
    const { el, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const inline = el.querySelector<HTMLButtonElement>('#tk-chat-merge')!;
    expect(inline.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector(`#tk-summary #${inline.getAttribute('aria-describedby')}`)?.textContent?.trim())
      .toBe('There are no changes to merge.');
    await click(inline);
    expect(el.querySelector<HTMLElement>('#tk-chat-merge-chooser')!.hidden).toBe(true);
    const merge = branchAction(el, 'merge');
    expect(merge.trigger.getAttribute('aria-disabled')).toBe('true');
    expect(el.querySelector(`#${merge.trigger.getAttribute('aria-describedby')}`)?.textContent?.trim())
      .toBe('There are no changes to merge.');
    await click(merge.trigger);
    expect(merge.panel.hidden).toBe(true);
    expect(merge.trigger.getAttribute('aria-expanded')).toBe('false');
    const pr = branchAction(el, 'pr');
    expect(pr.trigger.getAttribute('aria-disabled')).toBeNull();
    await click(pr.trigger);
    expect(pr.panel.hidden).toBe(false);
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  describe('next steps the agent offered', () => {
    const offered = (seq: number, more: Record<string, unknown> = {}) => ({
      ...item(seq, 'next-steps', {
        stage: 'review',
        agentGeneration: 2,
        title: 'What should I do next?',
        actions: [
          { label: 'Merge into develop (Recommended)', detail: 'A local merge with --no-ff; nothing is pushed.' },
          { label: 'Open a pull request into develop' },
        ],
        ...more,
      }),
      itemId: `next-steps-1-${seq}`,
    });
    const ticket = { ...ISSUE, key: 'ORD-482', status: 'In Review' };

    function serve(items: RunItem[], current: Run) {
      api['runs'].mockResolvedValue([current]);
      api['runItems'].mockImplementation(async (id: string, after: number) =>
        ({ runId: id, seq: items.at(-1)!.seq, items: items.filter(i => i.seq > after), more: false }));
    }

    it('shows them under the finished turn and sends the one picked as it reads, leaving the ticket where it is', async () => {
      api['issue'].mockResolvedValue(ticket);
      const current = idle({ agentGeneration: 2, seq: 8 });
      const items = [...completedRetryItems, offered(7), item(8, 'text', { text: 'Retries now back off 3 times.' })];
      serve(items, current);
      api['sendMessage'].mockImplementation(async (_id: string, text: string) => {
        items.push(item(9, 'user', { text }));
        return { run: idle({ agentGeneration: 2, state: 'working', seq: 9 }), queued: false };
      });
      const { el, button, click, text } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      const steps = el.querySelector<HTMLElement>('#tk-summary #tk-next-steps')!;
      expect(text('#tk-next-steps-t')).toBe('Next steps · Ready for review');
      expect(steps.textContent).toContain('What should I do next?');
      expect(steps.querySelector('[role=list]')?.getAttribute('aria-label')).toBe('Next steps Claude Code suggests');
      const merge = button('Merge into develop Recommended', steps)!;
      expect(merge.getAttribute('aria-describedby')).toBe('tk-next-step-0');
      expect(text('#tk-next-step-0', steps)).toBe('A local merge with --no-ff; nothing is pushed.');
      expect(button('Open a pull request into develop', steps)!.getAttribute('aria-describedby')).toBeNull();
      // Quick actions may already have read the choices for a suggested next status.
      api['issueTransitions'].mockClear();
      await click(merge);
      // The step as it reads, without the agent's mark; a merge or a deployment isn't more work on the ticket.
      expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, 'Merge into develop', [], 2,
        { onlyAfterSwitch: false, resumeIfNeeded: false });
      expect(api['issueTransitions']).not.toHaveBeenCalled();
      expect(api['transitionIssue']).not.toHaveBeenCalled();
      expect(el.querySelector('#tk-next-steps')).toBeNull();
    });

    it('lets the person write their own instead, keeping the steps until they send it', async () => {
      const current = idle({ agentGeneration: 2, seq: 7 });
      serve([...completedRetryItems, offered(7)], current);
      const { el, button, click } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      box.value = 'Keep the draft.';
      box.dispatchEvent(new Event('input'));
      await click(button('Write your own', el.querySelector('#tk-next-steps')!));
      expect(document.activeElement).toBe(box);
      expect(box.value).toBe('Keep the draft.');
      expect(api['sendMessage']).not.toHaveBeenCalled();
      expect(el.querySelector('#tk-next-steps')).not.toBeNull();
    });

    it.each([
      ['an earlier agent', [], { agentGeneration: 3 }],
      ['the person who wrote since', [item(8, 'user', { text: 'Wait, check the cap first.' })], {}],
      ['an agent still at work', [], { state: 'working' as const }],
    ])('offers nothing for %s', async (_case, later, more) => {
      serve([...completedRetryItems, offered(7), ...later], idle({ agentGeneration: 2, seq: 8, ...more }));
      const { el } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      expect(el.querySelector('#tk-summary')?.textContent ?? '').not.toContain('Next steps');
      expect(el.querySelector('#tk-next-steps')).toBeNull();
    });
  });

  describe('follow-up messages', () => {
    const ticket = { ...ISSUE, key: 'ORD-482', status: 'In Review' };
    const header = '.gw-page-header__meta .gw-badge';

    beforeEach(() => {
      api['issue'].mockResolvedValue(ticket);
      api['issueTransitions'].mockResolvedValue([resumeWork]);
      api['sendMessage'].mockResolvedValue({ run: idle({ state: 'working' }), queued: false });
    });

    async function followUp() {
      const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
      // Quick actions may already have read the choices for a suggested next status.
      api['issueTransitions'].mockClear();
      const box = page.el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      box.value = 'Please check the retry cap.';
      box.dispatchEvent(new Event('input'));
      await page.settle();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await page.settle();
      expect(api['sendMessage']).toHaveBeenCalledOnce();
      return { ...page, draft: () => page.el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!.value };
    }

    it.each([
      ['idle', 'In Review'], ['working', 'Ready for QA'], ['ready', 'Code review'],
    ] as const)('moves the reviewed ticket only after the %s run accepts a follow-up', async (state, status) => {
      api['runs'].mockResolvedValue([idle({ state })]);
      api['issue'].mockResolvedValue({ ...ticket, status });
      let accept!: () => void;
      api['sendMessage'].mockReturnValue(new Promise(resolve => {
        accept = () => resolve({ run: idle({ state: 'working' }), queued: state !== 'idle' });
      }));
      const { text, settle, draft } = await followUp();
      expect(api['issueTransitions']).not.toHaveBeenCalled();
      accept();
      await settle();
      expect(api['transitionIssue']).toHaveBeenCalledExactlyOnceWith('tc_1', ticket.key, '21', status, 'In progress');
      expect(text(header)).toBe('In progress');
      expect(draft()).toBe('');
    });

    it('checks the run’s own ticket if the first issue read is still pending', async () => {
      api['issue'].mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValueOnce(ticket)
        .mockResolvedValue({ ...ticket, status: 'In Progress' });
      const move = { ...resumeWork, status: 'In Progress' };
      api['issueTransitions'].mockResolvedValue([move]);
      api['transitionIssue'].mockResolvedValue(move);
      const { text } = await followUp();
      expect(api['transitionIssue']).toHaveBeenCalledExactlyOnceWith('tc_1', ticket.key, '21', ticket.status, move.status);
      expect(text(header)).toBe(move.status);
    });

    it('uses the fresh status when a cached ticket is refreshed during send', async () => {
      TestBed.inject(DevelopmentStore).connections.set([JIRA]);
      TestBed.inject(KnownIssues).remember({ ...ticket, status: 'In Progress' });
      let read!: (issue: typeof ticket) => void;
      let accept!: (result: unknown) => void;
      api['issue'].mockReturnValueOnce(new Promise(resolve => { read = resolve; }));
      api['sendMessage'].mockReturnValue(new Promise(resolve => { accept = resolve; }));
      const { text, settle } = await followUp();
      expect(text(header)).toBe('In Progress');
      read(ticket);
      await settle();
      expect(text(header)).toBe('In Review');
      accept({ run: idle({ state: 'working' }), queued: false });
      await settle();
      expect(api['transitionIssue']).toHaveBeenCalledExactlyOnceWith('tc_1', ticket.key, '21', ticket.status, resumeWork.status);
    });

    it('keeps a rejected message in the draft and leaves the ticket alone', async () => {
      api['sendMessage'].mockRejectedValue(new Error('Not accepted'));
      const { draft } = await followUp();
      expect(draft()).toBe('Please check the retry cap.');
      expect(api['issueTransitions']).not.toHaveBeenCalled();
    });

    it.each([{ status: 'In Progress', statusCategory: 'indeterminate' }, { status: 'QA complete', statusCategory: 'done' }])(
      'leaves a ticket in $status alone even when the run is ready for review', async issue => {
        api['issue'].mockResolvedValue({ ...ticket, ...issue });
        await followUp();
        expect(api['issueTransitions']).not.toHaveBeenCalled();
      });

    it.each(['unavailable', 'changed'])('keeps the message sent when the transition is %s', async reason => {
      if (reason === 'unavailable') {
        api['issueTransitions'].mockResolvedValue([{ ...resumeWork, label: 'In progress', status: 'Blocked' }]);
      } else {
        api['transitionIssue'].mockRejectedValue(new ApiError('conflict', 409, { detail: 'The status changed.' }));
      }
      const { draft, lastToast, text } = await followUp();
      expect(api['transitionIssue']).toHaveBeenCalledTimes(reason === 'unavailable' ? 0 : 1);
      expect(draft()).toBe('');
      expect(text(header)).toBe(ticket.status);
      expect(lastToast()).toMatchObject({ tone: 'warning', title: expect.stringContaining(ticket.key) });
    });

    it('keeps the transition with the original ticket across navigation during send', async () => {
      let accept!: (result: unknown) => void;
      api['sendMessage'].mockReturnValue(new Promise(resolve => { accept = resolve; }));
      const { harness, settle, text } = await followUp();
      api['issue'].mockResolvedValue({ ...ticket, key: 'ORD-483', status: 'Open', statusCategory: 'new' });
      await harness.navigateByUrl('/tasks/task?connection=tc_1&key=ORD-483', TaskPage);
      await settle();
      accept({ run: idle({ state: 'working' }), queued: false });
      await settle();
      expect(api['transitionIssue']).toHaveBeenCalledExactlyOnceWith('tc_1', ticket.key, '21', ticket.status, 'In progress');
      expect(text(header)).toBe('Open');
    });
  });

  it.each(['quick actions', 'finished chat', 'header without a run'])('changes the Jira status directly from the %s', async entry => {
    const ticket = { ...ISSUE, key: 'ORD-482' };
    const move = { id: '31', label: 'Send for review', status: 'Peer Review', statusCategory: 'indeterminate' };
    api['issue'].mockResolvedValue(ticket);
    const done = { id: '11', label: 'Resolve', status: 'Done', statusCategory: 'done' };
    api['issueTransitions'].mockResolvedValue([done, move]);
    let accept!: (result: typeof move) => void;
    api['transitionIssue'] = vi.fn(() => new Promise(resolve => { accept = resolve; }));
    if (entry === 'header without a run') api['runs'].mockResolvedValue([]);

    const { el, text, click, button, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const header = '.gw-page-header__meta .gw-badge';
    expect(text(header)).toBe('In Progress');
    if (entry !== 'header without a run') {
      const quick = el.querySelector(entry === 'finished chat' ? '#tk-chat-actions' : '#tk-review')!;
      const next = button('Move to Peer Review', quick);
      expect(next).toBeTruthy();
      expect(api['transitionIssue']).not.toHaveBeenCalled();
      await click(next);
      expect(next?.getAttribute('aria-disabled')).toBe('true');
      await click(next);
      await click(quick.querySelector('gw-issue-status [aria-haspopup="menu"]'));
    } else {
      expect(api['issueTransitions']).not.toHaveBeenCalled();
      await click(el.querySelector(header));
      const option = document.querySelector<HTMLElement>('[role="menuitem"][data-value="31"]');
      expect(option?.textContent).toContain(move.status);
      await click(option);
    }
    expect(api['issueTransitions']).toHaveBeenCalledExactlyOnceWith(ticket.connectionId, ticket.key);

    expect(api['transitionIssue']).toHaveBeenCalledExactlyOnceWith(ticket.connectionId, ticket.key, '31', 'In Progress', 'Peer Review');
    expect(text(header)).toBe('In Progress');
    await click(el.querySelector(header));
    expect(api['issueTransitions']).toHaveBeenCalledOnce();
    api['issue'].mockResolvedValue({ ...ticket, status: move.status, statusCategory: move.statusCategory });
    api['issueTransitions'].mockResolvedValue([done]);
    accept(move);
    await settle();
    expect(text(header)).toBe(move.status);
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
    if (entry === 'finished chat') expect(document.activeElement).toBe(el.querySelector('#tk-reply-text'));
    if (entry !== 'header without a run') expect(button('Move to Done', el.querySelector('#tk-review')!)).toBeTruthy();
    expect(api['startRun']).not.toHaveBeenCalled();
    expect(api['resumeRun']).not.toHaveBeenCalled();
    expect(api['sendMessage']).not.toHaveBeenCalled();
    expect(api['publishWithAgent']).not.toHaveBeenCalled();
  });

  it('waits for the TurboCode coordinator to process worker results before showing quick actions', async () => {
    api['runs'].mockResolvedValue([idle({ turboCode: true, turboConcurrency: 25 })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 10, more: false, items: [
      ...finished, item(10, 'turbo_worker', { jobId: 'test-job', status: 'completed', title: 'Compile', model: 'haiku' }),
    ] });
    const { el } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('#tk-review')).toBeNull();
    expect(el.textContent).toContain('TurboCode workers');
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
  });

  it('keeps an unanswered message visible with its incomplete plan between agent turns', async () => {
    api['runs'].mockResolvedValue([idle({ plan: { done: 0, total: 1, current: 'Update the branch' } })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 4, more: false, items: [
      item(1, 'user', { text: 'Update the branch.' }),
      item(3, 'plan', { steps: [{ text: 'Update the branch', status: 'in_progress' }] }),
      item(4, 'text', { text: 'Which base should I use?' }),
    ] });
    const { el } = await open('/tasks/task?connection=tc_1&key=ORD-482');
    expect(el.querySelector('#tk-plan-t')).not.toBeNull();
    expect(el.querySelector('#tk-review-pr')?.hasAttribute('aria-disabled')).toBe(false);
    expect(el.querySelector('#tk-chat-actions')).toBeNull();
    expect(el.textContent).toContain('Which base should I use?');
    expect(el.textContent).toContain('Waiting for your reply');
    expect(el.textContent).not.toContain('Plan incomplete');
    expect(el.textContent).not.toContain('Codex finished');
  });

  describe('a turn that ended at an open plan step', () => {
    const gate = 'Gate 2: confirm diff summary and commit message';
    const steps = (last: 'in_progress' | 'completed') => [
      ...['Research', 'Plan', 'Implement', 'Review'].map(text => ({ text, status: 'completed' })),
      { text: gate, status: last },
    ];
    const asked = [
      item(1, 'user', { text: 'Fix the retry cap.' }),
      item(3, 'plan', { steps: steps('in_progress') }),
      item(4, 'text', { text: 'Proposed commit: fix(retry): cap retries at 3. Reply to confirm.' }),
    ];

    beforeEach(() => {
      api['runs'].mockResolvedValue([idle({ plan: { done: 4, total: 5, current: gate } })]);
      api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 4, more: false, items: asked });
    });

    it('shows where to read the request and how to answer it', async () => {
      const { el, text, button } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      const summary = el.querySelector('#tk-summary')!;
      expect(summary.getAttribute('aria-current')).toBe('step');
      expect(text('#tk-summary h3')).toBe('Claude Code is waiting for your reply');
      expect(text('#tk-summary')).toContain(`Its turn ended at “${gate}”. Read its last message and the changes, then reply in the message box to go on.`);
      expect(text('#tk-summary')).toContain('Its last message, unverified');
      expect(text('#tk-summary gw-chat-markdown')).toContain('Proposed commit: fix(retry): cap retries at 3.');
      expect(button('View diff', summary)).not.toBeNull();
      expect(text('[aria-current="step"] .gw-sr-only', el.querySelector('#tk-plan')!)).toBe(', waiting for your reply');
      expect(text('#tk-plan-waiting')).toBe('Claude Code is waiting for your reply in the conversation.');
      expect(el.textContent).not.toContain(', in progress');
      expect(el.querySelector('#tk-review-merge')?.hasAttribute('aria-disabled')).toBe(false);
      expect(el.querySelector('#tk-chat-actions')).toBeNull();
      expect(el.querySelector('form[gwRunComposer]')).not.toBeNull();
    });

    const approval = { title: 'Do you approve this plan?', options: ['Implement and test', 'Revise the plan'] };
    const prompt = item(4, 'text', { text: approval.title, questions: [approval] });
    const codex = (state: 'idle' | 'ready', seq: number) => idle({
      agent: 'codex', accountId: 'ac_cx_1', state, seq, replySeq: seq, plan: { done: 4, total: 5, current: gate },
    });

    it.each(['idle', 'ready'] as const)('brings the structured question to the %s wait after a separate final message', async state => {
      const current = codex(state, 6);
      const summaryText = 'The plan is ready. Choose **“Implement and test”** or tell me what to change.';
      const items = [...asked.slice(0, 2), prompt, item(5, 'notice', { text: 'Saved a workflow note.' }),
        item(6, 'text', { text: summaryText })];
      api['runs'].mockResolvedValue([current]);
      api['runItems'].mockImplementation(async (runId: string, after: number) =>
        ({ runId, seq: items.at(-1)!.seq, items: items.filter(i => i.seq > after), more: false }));
      api['sendMessage'].mockImplementation(async (_id: string, text: string) => {
        items.push(item(7, 'user', { text }));
        return { run: { ...current, state: 'working', seq: 7 }, queued: false };
      });
      const { el, button, click, text } = await open(workspace);
      const summary = el.querySelector('#tk-summary')!;
      expect(text('#tk-summary h3')).toBe('Codex is waiting for your reply');
      expect(text('#tk-summary gw-chat-markdown')).toContain('The plan is ready.');
      expect(text('#tk-summary .gw-alert__title')).toBe(approval.title);
      expect(el.querySelectorAll('.chat-answer-options')).toHaveLength(1);
      expect(text('#tk-chat')?.match(/Do you approve this plan\?/g)).toHaveLength(1);
      for (const label of [...approval.options, 'Write your own answer']) expect(button(label, summary)).not.toBeNull();
      await click(button(approval.options[0], summary));
      expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, approval.options[0], [], 0,
        { onlyAfterSwitch: false, resumeIfNeeded: state === 'ready' });
      expect(api['answer']).not.toHaveBeenCalled();
      expect(el.querySelector('.chat-answer-options')).toBeNull();
      expect(text('#tk-chat')).toContain(approval.title);
    });

    it('preserves the active answer and selection when the grouped questions move to the wait', async () => {
      const current = codex('idle', 5);
      api['runs'].mockResolvedValue([{ ...current, state: 'working', seq: 4, replySeq: null }]);
      const questions = [approval, { title: 'Which tests?', options: [] }];
      const items = [...asked.slice(0, 2), item(4, 'text', { text: '', questions })];
      api['runItems'].mockImplementation(async (runId: string, after: number) =>
        ({ runId, seq: items.at(-1)!.seq, items: items.filter(i => i.seq > after), more: false }));
      const { el, button, click, settle, emit } = await open(workspace);
      await click(button(approval.options[0]));
      const box = el.querySelector<HTMLTextAreaElement>('#tk-chat textarea')!;
      expect(document.activeElement).toBe(box);
      box.value = 'Include tests';
      box.dispatchEvent(new Event('input'));
      await settle();
      box.setSelectionRange(8, 13);
      items.push(item(5, 'text', { text: 'Please review.' }));
      api['runs'].mockResolvedValue([current]);
      await TestBed.inject(DevelopmentStore).refreshRuns();
      emit('development.run', { runId: current.id, state: 'idle', waiting: null, seq: 5 });
      await settle();
      const moved = el.querySelector<HTMLTextAreaElement>('#tk-summary textarea')!;
      expect(moved.value).toBe('Include tests');
      expect(document.activeElement === moved).toBe(true);
      expect([moved.selectionStart, moved.selectionEnd]).toEqual([8, 13]);
      expect(api['sendMessage']).not.toHaveBeenCalled();
    });

    it('keeps a structured question with no text at the wait after a tool and accepts a custom reply', async () => {
      const current = codex('idle', 5);
      api['runs'].mockResolvedValue([current]);
      api['runItems'].mockResolvedValue({ runId: current.id, seq: 5, more: false, items: [
        ...asked.slice(0, 2), item(4, 'text', { text: '', questions: [approval] }), item(5, 'tool', { kind: 'mcp' }),
      ] });
      const { el, button, click, text, settle } = await open(workspace);
      expect(text('#tk-summary .gw-alert__title')).toBe(approval.title);
      expect(text('#tk-summary')).not.toContain('without a message');
      await click(button('Write your own answer', el.querySelector('#tk-summary')!));
      const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      expect(document.activeElement).toBe(box);
      expect(api['sendMessage']).not.toHaveBeenCalled();
      box.value += 'Include a timeout test.';
      box.dispatchEvent(new Event('input'));
      await settle();
      api['sendMessage'].mockResolvedValue({ run: { ...current, state: 'working' }, queued: false });
      await click(el.querySelector('#tk-reply button[type=submit]'));
      expect(api['sendMessage']).toHaveBeenCalledExactlyOnceWith(current.id, '> Do you approve this plan?\n\nInclude a timeout test.',
        [], 0, { onlyAfterSwitch: false, resumeIfNeeded: false });
    });

    it('leaves an ordinary request in the last message as text without inventing buttons', async () => {
      api['runs'].mockResolvedValue([codex('idle', 4)]);
      api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 4, more: false, items: [
        ...asked.slice(0, 2), item(4, 'text', { text: 'Choose **“Implement and test”** or tell me what to change.' }),
      ] });
      const { el, text } = await open(workspace);
      expect(text('#tk-summary')).toContain('Implement and test');
      expect(el.querySelector('.chat-answer-options')).toBeNull();
    });

    it('offers a draft only for the active reply wait and drops it when the wait is marked solved', async () => {
      const current = codex('idle', 4);
      api['runs'].mockResolvedValue([current]);
      const suggestion = 'Please add a timeout test.';
      api['suggestReply'].mockResolvedValue({ text: suggestion });
      const { el, button, click, settle } = await open(workspace);
      const box = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      expect(api['suggestReply']).toHaveBeenCalledExactlyOnceWith(current.id, 0, { replySeq: 4 });
      expect(box.placeholder).toBe(suggestion);
      expect(box.value).toBe('');
      await click(el.querySelector('[aria-label="More actions"][aria-haspopup="menu"]'));
      await click(button('Mark as solved'));
      expect(box.placeholder).toBe('Message Codex');
      api['runs'].mockResolvedValue([idle({ state: 'ready', plan: { done: 5, total: 5, current: null } })]);
      api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 6, more: false, items: [
        item(5, 'plan', { steps: steps('completed') }), item(6, 'text', { text: 'All done.' }),
      ] });
      await TestBed.inject(DevelopmentStore).refreshRuns();
      await settle();
      expect(api['suggestReply']).toHaveBeenCalledTimes(1);
      expect(api['sendMessage']).not.toHaveBeenCalled();
    });

    it('marks only the displayed reply wait as solved and can restore it without sending anything', async () => {
      const plan = { done: 4, total: 5, current: gate };
      api['transitionIssue'] = vi.fn();
      api['issue'].mockResolvedValue({ ...ISSUE, key: 'ORD-482', status: 'Done', statusCategory: 'done' });
      api['runs'].mockResolvedValue([idle({ plan }), idle({ id: 'other', state: 'ready', plan })]);
      const { el, text, button, click, settle } = await open('/tasks/task?workspace=true&pane=chat&connection=tc_1&key=ORD-482');
      const more = el.querySelector('[aria-label="More actions"][aria-haspopup="menu"]')!;
      await click(more);
      const solve = button('Mark as solved');
      expect(solve).not.toBeNull();
      await click(solve);
      expect(document.activeElement).toBe(more);
      expect(text('.work-status-line .work-source')).toContain('Solved');
      expect(text('#tk-run-run_1[aria-selected=true]')).toContain('Solved');
      expect(TestBed.inject(Router).url).toContain('run=run_1');
      expect(text('#tk-run-other')).toContain('Waiting for your reply');
      expect(el.querySelector('#tk-plan-waiting')).toBeNull();
      expect(text('#tk-plan-n')).toContain('4 of 5 done');
      expect(text('ol[gwRunTimeline]')).toContain('Proposed commit: fix(retry): cap retries at 3.');
      expect(text('ol[gwRunTimeline]')).not.toContain('waiting for your reply');
      expect(el.querySelector('#tk-review-pr')?.hasAttribute('aria-disabled')).toBe(false);
      expect(el.querySelector('#tk-chat-actions')).toBeNull();
      expect(el.querySelector('form[gwRunComposer]')).not.toBeNull();
      const store = TestBed.inject(DevelopmentStore);
      await store.refreshRuns();
      await settle();
      expect(store.runs()?.[0].plan).toEqual(plan);
      expect(text('#tk-run-run_1')).toContain('Solved');
      await click(more);
      await click(button('Mark as unsolved'));
      expect(text('#tk-run-run_1')).toContain('Waiting for your reply');
      expect(text('#tk-plan-waiting')).toContain('waiting for your reply');
      for (const action of ['sendMessage', 'stopRun', 'transitionIssue', 'resumeRun', 'answer', 'decide']) {
        expect(api[action]).not.toHaveBeenCalled();
      }
    });

    it('offers no way to dismiss live requests, pending work or a completed plan', async () => {
      const { button, settle } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      const store = TestBed.inject(DevelopmentStore);
      expect(button('Mark as solved')).not.toBeNull();
      for (const change of [
        { waiting: 'permission' }, { waiting: 'question' }, { approvals: 1 }, { background: 1 },
        { pendingWork: true }, { queue: [waiting('next', 'Next turn')] }, { needsContext: true },
        { state: 'working' }, { plan: { done: 5, total: 5, current: null } },
      ] satisfies Partial<Run>[]) {
        api['runs'].mockResolvedValue([idle({ plan: { done: 4, total: 5, current: gate }, ...change })]);
        await store.refreshRuns();
        await settle();
        expect(button('Mark as solved')).toBeNull();
      }
    });

    it('says the agent goes on by itself while work it left running in the background goes on', async () => {
      api['runs'].mockResolvedValue([idle({ background: 1, plan: { done: 4, total: 5, current: gate } })]);
      const { el, text } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      const summary = el.querySelector('#tk-summary')!;
      expect(summary.getAttribute('aria-current')).toBe('step');
      expect(text('#tk-summary h3')).toBe('Claude Code is working in the background');
      expect(text('#tk-summary')).toContain('It goes on by itself when the work it left running in the background ends. You can still send a message.');
      expect(text('#tk-summary')).toContain('Its last message, unverified');
      expect(text('#tk-summary gw-chat-markdown')).toContain('Proposed commit: fix(retry): cap retries at 3.');
      expect(text('[aria-current="step"] .gw-sr-only', el.querySelector('#tk-plan')!)).toBe(', working in the background');
      expect(text('#tk-plan-background')).toBe('Claude Code is working in the background and goes on by itself.');
      expect(el.querySelector('#tk-plan-waiting')).toBeNull();
      expect(el.textContent).toContain('Working in the background');
      expect(el.textContent?.toLowerCase()).not.toContain('waiting for your reply');
      expect(el.querySelector('#tk-review')).toBeNull();
      expect(el.querySelector('form[gwRunComposer]')).not.toBeNull();
    });

    it('says so when the turn ended without a message or changes', async () => {
      api['runs'].mockResolvedValue([idle({ plan: { done: 4, total: 5, current: null } })]);
      api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 3, more: false, items: [
        item(1, 'user', { text: 'Fix the retry cap.' }),
        item(3, 'plan', { steps: [...steps('completed').slice(0, 4), { text: gate, status: 'pending' }] }),
      ] });
      api['runDiff'].mockResolvedValue({ ...DIFF, files: [], insertions: 0, deletions: 0 });
      const { el, text, button } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      expect(text('#tk-summary')).toContain('Its turn ended before its plan was done. Read its last message, then reply in the message box to go on.');
      expect(text('#tk-summary')).toContain('This turn ended without a message.');
      expect(button('View diff', el.querySelector('#tk-summary')!)).toBeNull();
    });

    it('stops waiting once the person replies, and finishes when the agent completes the step', async () => {
      const { el, text, settle, emit } = await open('/tasks/task?connection=tc_1&key=ORD-482');
      expect(text('#tk-summary h3')).toBe('Claude Code is waiting for your reply');

      const replied = [...asked, item(5, 'user', { text: 'Confirmed, commit it.' })];
      api['runs'].mockResolvedValue([idle({ state: 'working', seq: 5, plan: { done: 4, total: 5, current: gate } })]);
      await TestBed.inject(DevelopmentStore).refreshRuns();
      api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 5, more: false, items: replied });
      emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq: 5 });
      await settle();
      expect(el.querySelector('#tk-summary')).toBeNull();
      expect(el.querySelector('#tk-plan-waiting')).toBeNull();
      expect(el.textContent).not.toContain('waiting for your reply');
      expect(text('[aria-current="step"] .gw-sr-only', el.querySelector('#tk-plan')!)).toBe(', in progress');

      api['runs'].mockResolvedValue([idle({ seq: 7, plan: { done: 5, total: 5, current: null } })]);
      await TestBed.inject(DevelopmentStore).refreshRuns();
      api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 7, more: false, items: [
        ...replied, item(6, 'plan', { steps: steps('completed') }), item(7, 'text', { text: 'Committed fix(retry): cap retries at 3.' }),
      ] });
      emit('development.run', { runId: 'run_1', state: 'idle', waiting: null, seq: 7 });
      await settle();
      expect(text('#tk-summary h3')).toBe('Claude Code finished');
      expect(el.querySelector('#tk-summary')!.getAttribute('aria-current')).toBeNull();
      expect(el.textContent).not.toContain('waiting for your reply');
      expect(el.textContent).toContain('Ready for review');
    });
  });

  it('refreshes the selected ticket after the agent applies a tracker transition', async () => {
    const page = await open('/tasks/task?connection=tc_1&key=ORD-482');
    const badge = () => page.text('.gw-page-header__meta .gw-badge');
    expect(badge()).toBe('In Progress');
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'Released' });
    page.emit('development.issue-status', { connectionId: 'tc_1', key: 'another' });
    await page.settle();
    expect(badge()).toBe('In Progress');
    page.emit('development.issue-status', { connectionId: 'tc_1', key: 'ORD-482' });
    await page.settle();
    expect(badge()).toBe('Released');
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
      'Discard removes the local worktree. Published branches, pull requests and the ticket stay on their servers.',
    );
    await click(button('Discard run on ORD-482', dialog));
    expect(api['discardRun']).toHaveBeenCalledWith('run_1', 'gaterook/ord-482');
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({ title: 'Run on ORD-482 discarded' });
  });
});

describe('Task: a run that ended', () => {
  it('includes outstanding worker changes when confirming discard of a stopped TurboCode run', async () => {
    api['runs'].mockResolvedValue([run({ state: 'stopped', turboCode: true })]);
    const { el, click, button } = await open();
    await click(button('Discard run'));
    const dialog = el.querySelector<HTMLDialogElement>('#tk-discard')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("this run's TurboCode workers");
    expect(dialog.textContent).toContain('unmerged changes');
    await click(button('Discard run on PAY-311', dialog));
    expect(api['discardRun']).toHaveBeenCalledExactlyOnceWith('run_1', 'gaterook/pay-311');
  });

  it('offers to switch after a reported limit and keeps the original conversation attributed to its author', async () => {
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'In Review' });
    api['issueTransitions'].mockResolvedValue([resumeWork]);
    const source = run({ state: 'failed' });
    const summary = 'The refund test fails.\nNext step: check rounding in the webhook.';
    api['switchContext'].mockResolvedValue({ text: summary, digest: 'previewed-summary' });
    const limited = [...ITEMS.slice(0, 6), item(8, 'usage', { limitReached: true, limitScope: 'account' })];
    api['runs'].mockResolvedValue([source]);
    api['runItems'].mockResolvedValue({ items: limited, seq: 8, more: false });
    api['agents'].mockResolvedValue(AGENTS.map(a => a.id === 'codex'
      ? { ...a, accounts: a.accounts.map(acc => ({ ...acc, signIn: 'signedIn' })) } : a));
    const { el, click, button, text, settle } = await open();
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
    expect(api['transitionIssue']).not.toHaveBeenCalled();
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
    expect(api['resumeRun']).toHaveBeenCalledWith('run_1');
    expect(lastToast()).toMatchObject({
      title: 'Run continued',
      body: 'Claude Code picks up the same conversation.',
    });
  });

  it.each(['interrupted', 'ready', 'failed', 'stopped'] as const)(
    'keeps the draft and sends a follow-up directly to the same %s run', async state => {
      const source = run({ agentGeneration: 2 });
      api['runs'].mockResolvedValue([source]);
      api['runItems'].mockResolvedValue({ runId: source.id, items: completedRetryItems, seq: 9, more: false });
      const { el, text, settle, lastToast } = await open();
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
      }
      if (state === 'ready') {
        expect(el.querySelector('ol[gwRunTimeline] #tk-summary')).not.toBeNull();
        expect(el.querySelector('aside #tk-review')).not.toBeNull();
        expect(api['runActions']).toHaveBeenCalledWith(source.id);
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
      expect(lastToast()).toBeUndefined();
      expect(box.value).toBe('');
    },
  );

  it('opens a switched agent’s first message after its session ended with the worktree ready', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready', needsContext: true, agentGeneration: 2 })]);
    const { el, button } = await open();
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
    const { el, text, button, squash } = await open();
    expect(text('.gw-alert--danger')).toBe('The run failed The agent could not start.');
    expect(button('Continue run')).not.toBeNull();
    expect(button('Discard run')).not.toBeNull();
  });

  it('a run changed outside GateRook offers nothing to do', async () => {
    api['runs'].mockResolvedValue([run({ state: 'changed' })]);
    const { el, text } = await open();
    expect(text('.gw-alert--danger')).toBe(
      "Changed outside GateRook This run was changed outside GateRook, so GateRook doesn't act on it. Its worktree stays where it is.",
    );
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
    expect(el.querySelector('ol.gw-timeline')).toBeNull();
    expect(api['runDiff']).not.toHaveBeenCalled();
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
    const { el } = await open();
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
    expect(api['runItems']).toHaveBeenCalledExactlyOnceWith('run_1', 0);
  });

  it('switches runs from their tabs, by click or arrow key, and keeps the one in view in the address', async () => {
    const { el, click, settle, squash } = await open();
    await click(el.querySelector('#tk-run-run_2'));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'true'], ['tk-run-new', 'false']]);
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-run_2');
    expect(api['runItems']).toHaveBeenLastCalledWith('run_2', 0);
    expect([...el.querySelectorAll('.gw-alert__title')].map((t) => squash(t.textContent))).toContain('You stopped the run');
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
    expect(issueCard.nextElementSibling?.id).toBe('tk-start');
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    expect(api['previewRun']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-311', undefined, undefined, undefined, undefined, undefined);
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
    const { el, click, settle, squash } = await open();
    await click(el.querySelector('#tk-run-new'));
    expect(tabs(el)).toEqual([['tk-run-run_1', 'false'], ['tk-run-run_2', 'false'], ['tk-run-new', 'true']]);
    expect(el.querySelector('[role="tabpanel"]')!.getAttribute('aria-labelledby')).toBe('tk-run-new');
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    expect(url()).toContain('run=new');
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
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
});

describe('Task: not started', () => {
  beforeEach(() => api['runs'].mockResolvedValue([]));

  const repositoryTrigger = (page: Element) => page.querySelector<HTMLButtonElement>('#tk-repositories-button')!;
  const repoCheckbox = (panel: Element, id: string) =>
    panel.querySelector<HTMLInputElement>(`input[name="tk-run-repos"][value="${id}"]`)!;

  const extra = { id: 'pf_web', folder: '/Users/alex/code/web', folderDisplay: '~/code/web', baseBranch: 'develop' };
  function enablePicker() {
    desktop['projectFolderPickerAvailable'] = true;
    const pick = vi.fn().mockResolvedValue({ token: 'ft_web', display: 'alias' });
    desktop['chooseProjectFolder'] = pick;
    api['scopeBranches'].mockResolvedValue({ folder: extra, branches: ['develop', 'release'], defaultBranch: 'develop' });
    return pick;
  }

  it('adds a Git folder for one run, shares its branches with Options and keeps an unchecked row without sending its grant', async () => {
    enablePicker();
    const project = preview().folders[0];
    const ids = [project.id, extra.id];
    const added = { ...preview(), folderSource: 'manual', folders: [project, extra], folderIds: ids, previewId: 'pv_added' };
    api['previewRun'].mockResolvedValueOnce(preview()).mockResolvedValueOnce(added)
      .mockResolvedValueOnce({ ...added, previewId: 'pv_release' }).mockResolvedValueOnce(preview())
      .mockResolvedValueOnce({ ...added, previewId: 'pv_final' });
    api['startRun'].mockResolvedValue({ run: run(), masked: 0, warnings: [] });
    const { el, click, button, kv } = await open();
    const form = el.querySelector('form#tk-start')!;
    const instructions = form.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
    instructions.value = 'Preserve the API.';
    instructions.dispatchEvent(new Event('input'));
    await click(repositoryTrigger(form));
    await click(button('Add folder', form));
    expect(api['scopeBranches']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY', { folderToken: 'ft_web' });
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', ids, undefined, 'pv_1', ['ft_web']);
    expect(kv('tk-setup-t')['Works in']).toContain('2 repositories');
    expect(repoCheckbox(form, extra.id).checked).toBe(true);
    const branch = form.querySelectorAll<HTMLInputElement>('gw-run-base-branch [role=combobox]')[1];
    expect(branch.value).toBe('develop');
    await click(branch);
    await click(form.querySelector(`#${branch.getAttribute('aria-controls')} [data-value="release"]`));
    expect(api['scopeBranches']).toHaveBeenCalledTimes(1);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', ids,
      { pf_web: 'release' }, 'pv_added', ['ft_web']);
    await click(button('Change', el.querySelector('aside')!));
    const drawer = el.querySelector('#tk-options')!;
    expect(drawer.querySelectorAll<HTMLInputElement>('gw-run-base-branch [role=combobox]')[1].value).toBe('release');
    const box = drawer.querySelector<HTMLInputElement>('input[name=tk-folders][value=pf_web]')!;
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [project.id], undefined, 'pv_release');
    expect(repoCheckbox(form, extra.id).checked).toBe(false);
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', ids,
      { pf_web: 'release' }, 'pv_1', ['ft_web']);
    expect(el.outerHTML).not.toContain('ft_web');
    await click(button('Done', drawer));
    await click(button('Start agent', form));
    expect(api['startRun']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      previewId: 'pv_final', message: preview().message + '\n\nPreserve the API.',
    }));
    expect(api['startRun'].mock.lastCall?.[0]).not.toHaveProperty('attachments');
  });

  it('adds the first Git folder without project defaults and replaces a stale grant without adding a duplicate', async () => {
    const pick = enablePicker();
    const empty = preview({ folderSource: null, folders: [], folderIds: [], folderId: null, folder: null,
      folderDisplay: null, baseBranch: null, problems: ['Choose a repository.'] });
    api['previewRun'].mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(new ApiError('unprocessable', 422, { field: '/folderToken', detail: 'Choose the folder again.' }))
      .mockResolvedValue({ ...preview(), folderSource: 'manual', folders: [extra], folderIds: [extra.id], previewId: 'pv_fixed' });
    const { el, button, click } = await open();
    const form = el.querySelector('form#tk-start')!;
    expect(repositoryTrigger(form)?.textContent).toContain('Add repository');
    await click(repositoryTrigger(form));
    await click(button('Add folder', form));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [extra.id], undefined, 'pv_1', ['ft_web']);
    expect(button('Start agent', form)?.getAttribute('aria-disabled')).toBe('true');
    pick.mockResolvedValue({ token: 'ft_new', display: 'web' });
    await click(button('Change', el.querySelector('aside')!));
    await click(button('Add folder', el.querySelector('#tk-options')!));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [extra.id], undefined, 'pv_1', ['ft_new']);
    expect(form.querySelectorAll('input[name=tk-run-repos]')).toHaveLength(1);
    expect(button('Start agent', form)?.getAttribute('aria-disabled')).toBeNull();
  });

  it('keeps the GitHub clone in a manual selection and returns to its implicit preview when it is alone', async () => {
    enablePicker();
    const remote = { ...preview().folders[0], id: 'remote' };
    const p = preview({ trackerKind: 'github', folderSource: 'remote', folders: [], folderIds: [], folderId: null,
      remoteBranches: ['main', 'release'] });
    const ids = ['remote', extra.id];
    api['previewRun'].mockResolvedValueOnce(p).mockResolvedValueOnce({
      ...p, folderSource: 'manual', folders: [remote, extra], folderIds: ids, previewId: 'pv_both',
    }).mockResolvedValue(p);
    const { el, click, button } = await open();
    const form = el.querySelector('form#tk-start')!;
    await click(repositoryTrigger(form));
    await click(button('Add folder', form));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', ids, undefined, 'pv_1', ['ft_web']);
    await click(repoCheckbox(form, extra.id));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, undefined, 'pv_both');
    expect(repoCheckbox(form, 'remote').checked).toBe(true);
    expect(button('Start agent', form)?.getAttribute('aria-disabled')).toBeNull();
  });

  it('keeps the current selection on cancellation, invalid Git folders and an already selected project folder', async () => {
    const pick = enablePicker().mockResolvedValueOnce(null);
    api['scopeBranches'].mockRejectedValueOnce(new ApiError('unprocessable', 422, {
      title: 'Project branches', detail: 'Choose a Git repository.', field: '/folders',
    })).mockResolvedValueOnce({ folder: preview().folders[0], branches: ['main'], defaultBranch: 'main' });
    api['previewRun'].mockResolvedValue(preview());
    const { el, button, click, lastToast } = await open();
    const form = el.querySelector('form#tk-start')!;
    await click(repositoryTrigger(form));
    const add = button('Add folder', form);
    await click(add);
    expect(api['scopeBranches']).not.toHaveBeenCalled();
    await click(add);
    expect(lastToast()?.body).toContain('Choose a Git repository.');
    await click(add);
    expect(pick).toHaveBeenCalledTimes(3);
    expect(api['previewRun']).toHaveBeenCalledTimes(1);
    expect(form.querySelectorAll('input[name=tk-run-repos]:checked')).toHaveLength(1);
  });

  it('blocks Start during folder selection and discards a result that arrived after opening another issue', async () => {
    let finish!: () => void;
    enablePicker().mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ token: 'ft_old', display: 'web' });
    }));
    api['previewRun'].mockResolvedValueOnce(preview()).mockResolvedValue(preview({ key: 'ORD-485' }));
    const { el, click, button, harness, settle } = await open();
    const form = el.querySelector('form#tk-start')!;
    await click(repositoryTrigger(form));
    await click(button('Add folder', form));
    expect(button('Start agent', form)?.getAttribute('aria-disabled')).toBe('true');
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await harness.navigateByUrl('/tasks/task?connection=tc_1&key=ORD-485', TaskPage);
    await settle();
    finish();
    await settle();
    expect(api['scopeBranches']).not.toHaveBeenCalled();
    expect(api['previewRun']).toHaveBeenCalledTimes(2);
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  it('attaches a read-only folder to the first message separately from editable repositories', async () => {
    const pick = enablePicker();
    desktop['agentFolderPickerAvailable'] = true;
    desktop['chooseAgentFolder'] = vi.fn().mockResolvedValue({ token: 'ft_notes', display: '~/notes' });
    api['previewRun'].mockResolvedValue(preview());
    api['startRun'].mockResolvedValue({ run: run(), warnings: [] });
    const { el, click, text, kv, button } = await open();
    await click(el.querySelector('[aria-controls="tk-start-add"]'));
    await click(el.querySelector('#tk-start-add [role=menuitem]'));
    expect(text('#tk-start .gw-tag__label')).toContain('~/notes · read only');
    expect(kv('tk-setup-t')['Gets']).toContain('1 read-only folder');
    expect(pick).not.toHaveBeenCalled();
    expect(api['previewRun']).toHaveBeenCalledTimes(1);
    await click(button('Start agent'));
    expect(api['startRun']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      previewId: 'pv_1', attachments: ['ft_notes'],
    }));
  });

  it('waits for the saved mode before starting with a restored folder', async () => {
    TestBed.inject(TaskStartAttachments).set(ISSUE.connectionId, ISSUE.key, [
      { attachment: 'ft_notes', display: '~/notes', folder: true, preview: null },
    ]);
    let finish!: (value: ReturnType<typeof preview>) => void;
    api['previewRun'].mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { el, click, button, text, settle } = await open();
    expect(text('#tk-start .gw-tag__label')).toBe('~/notes');
    const start = button('Start agent')!;
    expect(start.getAttribute('aria-disabled')).toBe('true');
    await click(start);
    finish(preview({ mode: 'bypass' }));
    await settle();
    expect(api['startRun']).not.toHaveBeenCalled();
    expect(el.querySelector('#tk-start .gw-composer__box [role=status]')?.textContent).toContain('Bypass');
    expect(start.hasAttribute('aria-disabled')).toBe(false);
  });

  it('warns about attached folders instead of promising read-only access with Bypass permissions', async () => {
    desktop['agentFolderPickerAvailable'] = true;
    desktop['chooseAgentFolder'] = vi.fn().mockResolvedValue({ token: 'ft_notes', display: '~/notes' });
    let finish!: (value: ReturnType<typeof preview>) => void;
    api['previewRun'].mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { el, click, text, kv, settle } = await open();
    await click(el.querySelector('[aria-controls="tk-start-add"]'));
    const folder = el.querySelector<HTMLButtonElement>('#tk-start-add [role=menuitem]')!;
    expect(folder.disabled).toBe(true);
    expect(folder.textContent).not.toMatch(/read.only/i);
    finish(preview({ mode: 'bypass' }));
    await settle();
    expect(folder.disabled).toBe(false);
    expect(folder.textContent).toContain('Bypass');
    await click(el.querySelector('#tk-start-add [role=menuitem]'));
    expect(text('#tk-start .gw-tag__label')).toBe('~/notes');
    expect(text('#tk-start .gw-composer__box [role=status]')).toContain('changes outside the workspace');
    expect(kv('tk-setup-t')['Gets']).toContain('1 attached folder');
  });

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
    const { el, text, button } = await open('/tasks/task?connection=tc_1&key=ORD-485');
    expect(api['previewRun']).toHaveBeenCalledWith('tc_1', 'ORD-485', undefined, undefined, undefined, undefined, undefined);
    expect(el.querySelector('form#tk-start')).not.toBeNull();
    // Reading and keyboard order before a run starts.
    const detail = el.querySelector('.gw-split__detail')!;
    expect([...detail.children].map(c => c.id || c.getAttribute('aria-labelledby'))).toEqual(['tk-issue-t', 'tk-start']);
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
    expect(el.querySelector('.gw-page-header__actions')).toBeNull();
    const aside = el.querySelector('aside')!;
    expect([...aside.querySelectorAll(':scope > section')].map((s) => s.getAttribute('aria-labelledby')))
      .toEqual(['tk-setup-t']);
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', selected, undefined, 'pv_1');
    el.querySelector('form#tk-start')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(api['startRun']).not.toHaveBeenCalled();
    await click(button('Try again'));
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', selected, undefined, 'pv_1');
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [folder.id], undefined, 'pv_1');
    expect(start.getAttribute('aria-disabled')).toBeNull();
    expect(box.checked).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(trigger.textContent).toContain('payments-api');
  });

  it.each(['main', 'release/archived'])('preserves the branch order and selected base %s during search', async base => {
    const branches = ['develop', 'main', 'master', 'fix/z', 'fix/long', 'dependabot/npm/fix-a'];
    api['previewRun'].mockResolvedValue(preview({ folders: [{ ...preview().folders[0], baseBranch: base }] }));
    api['scopeBranches'].mockResolvedValue({ branches, defaultBranch: 'develop' });
    const { el, click, settle } = await open();
    const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
    await click(repositoryTrigger(composer));
    const field = composer.querySelector<HTMLInputElement>('gw-run-base-branch [role="combobox"]')!;
    await click(field);
    const list = composer.querySelector(`#${field.getAttribute('aria-controls')}`)!;
    const options = () => [...list.querySelectorAll<HTMLElement>('[role="option"]')].map(o => o.dataset['value']);
    expect(options()).toEqual(base === 'main' ? branches : [...branches, base]);
    expect(list.querySelector('[aria-selected="true"]')?.getAttribute('data-value')).toBe(base);

    field.value = 'fix';
    field.dispatchEvent(new Event('input'));
    await settle();
    expect(options()).toEqual(['fix/z', 'fix/long', 'dependabot/npm/fix-a']);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(field.value).toBe(base);
    expect(api['previewRun']).toHaveBeenCalledTimes(1);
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { [folder.id]: 'master' }, 'pv_1');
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { [folder.id]: 'release' }, 'pv_1');
    // The new base is prepared in the background: Start agent and the selection stay open meanwhile.
    expect(composer.querySelector('[type="submit"]')?.getAttribute('aria-disabled')).toBeNull();
    const box = repoCheckbox(repositories, folder.id);
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [docs.id], undefined, 'pv_1');
    expect(branches().map(field => field.value)).toEqual(['master']);
    await click(box);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', all, { [folder.id]: 'release' }, 'pv_docs');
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { remote: 'release' }, 'pv_1');
    expect(search.value).toBe('release');
    await click(box);
    composer.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(api['startRun']).not.toHaveBeenCalled();
    expect(api['previewRun']).toHaveBeenCalledTimes(2);
    await click(box);
    expect(api['previewRun']).toHaveBeenCalledTimes(3);
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', undefined, { remote: 'release' }, 'pv_1');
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'ORD-486', undefined, undefined, undefined, undefined, undefined);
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
      'Claude Code can run commands in other folders, on the network and in containers without asking. Your services keep their approvals, policies and limits.',
    );
    await click(button('Cancel', dialog));
    expect(dialog.open).toBe(false);
    expect(mode()).toBe('edit');
    expect(api['rememberRunMode']).not.toHaveBeenCalled();

    await pick('bypass');
    await click(button('Bypass permissions', dialog));
    expect(dialog.open).toBe(false);
    expect(mode()).toBe('bypass');
    // The confirmed mode is the one every later task starts in.
    expect(api['rememberRunMode']).toHaveBeenCalledExactlyOnceWith('bypass');
  });

  it('shows the chosen agent at once and takes the model and effort from its own preview', async () => {
    let finish!: (value: ReturnType<typeof preview>) => void;
    api['agents'].mockResolvedValue([
      AGENTS[0],
      {
        ...AGENTS[1],
        accounts: [{ ...AGENTS[1].accounts[0], signIn: 'signedIn', signedInAs: 'alex@acme.example' }],
      },
    ]);
    api['accountModels'].mockResolvedValue({
      models: [{ id: 'old', label: 'Old model' }, { id: 'astra', label: 'Astra' }],
      recentModelIds: ['old'], message: null,
    });
    api['previewRun']
      .mockResolvedValueOnce(preview({ key: 'ORD-485', model: 'old', effort: 'low' }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { el, harness, settle, squash } = await open('/tasks/task?connection=tc_1&key=ORD-485');
    const trigger = el.querySelector('#tk-agent')!.closest('.gw-menu-host')!
      .querySelector<HTMLButtonElement>('[aria-haspopup]')!;
    const box = el.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
    const model = () => squash(el.querySelector('#tk-model')!.textContent);
    expect(model()).toBe('Model and effort: Old model · Low');
    expect(squash(trigger.textContent)).toContain('Claude Code · Work');
    expect(box.placeholder).toBe('Add instructions for Claude Code (optional)');

    trigger.click();
    await settle();
    el.querySelector<HTMLElement>('#tk-agent [data-value="codex:ac_cx_1"]')!.click();
    harness.fixture.detectChanges();
    await Promise.resolve();
    harness.fixture.detectChanges();

    expect(squash(trigger.textContent)).toContain('Codex · Work');
    expect(box.placeholder).toBe('Add instructions for Codex (optional)');
    expect(model()).toContain('Default effort');
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'ORD-485', 'codex', 'ac_cx_1', undefined, undefined, 'pv_1');

    finish(preview({
      key: 'ORD-485', agent: 'codex', agentName: 'Codex', accountId: 'ac_cx_1', accountName: 'Work',
      model: 'astra', effort: 'max',
    }));
    await settle();
    expect(model()).toBe('Model and effort: Astra · Max');
    expect(squash(trigger.textContent)).toContain('Codex · Work');
    expect(box.placeholder).toBe('Add instructions for Codex (optional)');
  });

  it('keeps the mode you picked when you then choose another agent, and starts the run in it', async () => {
    let finish!: (value: ReturnType<typeof preview>) => void;
    api['agents'].mockResolvedValue([
      AGENTS[0],
      { ...AGENTS[1], accounts: [{ ...AGENTS[1].accounts[0], signIn: 'signedIn', signedInAs: 'alex@acme.example' }] },
    ]);
    api['previewRun']
      .mockResolvedValueOnce(preview({ key: 'ORD-485', mode: 'bypass' }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    api['startRun'].mockResolvedValue({ run: run(), masked: 0, warnings: [] });
    const { el, harness, settle } = await open('/tasks/task?connection=tc_1&key=ORD-485');
    const trigger = (menu: string) =>
      el.querySelector(`#${menu}`)!.closest('.gw-menu-host')!.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
    const mode = () => el.querySelector('#tk-mode [aria-selected="true"]')?.getAttribute('data-value');
    expect(mode()).toBe('bypass');
    trigger('tk-mode').click();
    el.querySelector<HTMLElement>('#tk-mode [data-value="ask"]')!.click();
    await settle();
    expect(api['rememberRunMode']).toHaveBeenCalledExactlyOnceWith('ask');

    trigger('tk-agent').click();
    await settle();
    el.querySelector<HTMLElement>('#tk-agent [data-value="codex:ac_cx_1"]')!.click();
    harness.fixture.detectChanges();
    await Promise.resolve();
    harness.fixture.detectChanges();
    // Codex shows at once on the preview on screen, read while Bypass was the mode chosen last.
    expect(mode()).toBe('ask');

    finish(preview({
      key: 'ORD-485', previewId: 'pv_codex', agent: 'codex', agentName: 'Codex', accountId: 'ac_cx_1',
      accountName: 'Work', mode: 'ask',
    }));
    await settle();
    expect(mode()).toBe('ask');
    el.querySelector('form#tk-start')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(api['startRun']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previewId: 'pv_codex', mode: 'ask' }));
  });

  describe('while the run is prepared again for a changed choice', () => {
    const folder = preview().folders[0];
    const docs = { id: 'pf_docs', folder: '/code/docs', folderDisplay: '/code/docs', baseBranch: 'master' };
    const both = () => preview({ folders: [folder, docs], folderIds: [folder.id, docs.id], folderId: null });
    const apiOnly = (more: Partial<ReturnType<typeof preview>>) =>
      ({ ...both(), folderIds: [folder.id], folderId: folder.id, ...more });
    /** A preview the core answers only when the test says so. */
    const later = () => {
      let answer!: { resolve: (p: ReturnType<typeof preview>) => void; reject: (e: Error) => void };
      const promise = new Promise<ReturnType<typeof preview>>((resolve, reject) => { answer = { resolve, reject }; });
      return { promise, ...answer };
    };

    it('keeps the agent and the other choices usable, and the last choice wins', async () => {
      api['agents'].mockResolvedValue([
        AGENTS[0],
        { ...AGENTS[1], accounts: [{ ...AGENTS[1].accounts[0], signIn: 'signedIn', signedInAs: 'alex@acme.example' }] },
      ]);
      const folders = later();
      const agent = later();
      api['previewRun'].mockResolvedValueOnce(both()).mockReturnValueOnce(folders.promise).mockReturnValueOnce(agent.promise);
      const { el, click, settle, squash } = await open();
      const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
      const start = composer.querySelector<HTMLButtonElement>('[type="submit"]')!;
      await click(repositoryTrigger(composer));
      await click(repoCheckbox(composer, docs.id));
      // The core may reuse what it read for the preview on screen.
      expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [folder.id], undefined, 'pv_1');
      // Nothing waits for it: the repositories, the model, Start agent and the agent menu answer at once.
      expect(repoCheckbox(composer, folder.id).disabled).toBe(false);
      expect(composer.querySelector<HTMLButtonElement>('#tk-model')!.disabled).toBe(false);
      expect(composer.querySelector('[aria-label="Who works on it and how"]')!.getAttribute('aria-busy')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBeNull();
      const picker = composer.querySelector('#tk-agent')!.closest('.gw-menu-host')!.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
      await click(picker);
      const codex = composer.querySelector<HTMLElement>('#tk-agent [data-value="codex:ac_cx_1"]')!;
      expect(codex.getAttribute('aria-disabled')).toBeNull();
      await click(codex);
      expect(squash(picker.textContent)).toContain('Codex · Work');
      expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'codex', 'ac_cx_1', [folder.id], undefined, 'pv_1');
      // The answer for the earlier choice comes in late and changes nothing.
      folders.resolve(apiOnly({ previewId: 'pv_folders' }));
      await settle();
      expect(squash(picker.textContent)).toContain('Codex · Work');
      agent.resolve(apiOnly({ previewId: 'pv_codex', agent: 'codex', agentName: 'Codex', accountId: 'ac_cx_1' }));
      await settle();
      expect(squash(picker.textContent)).toContain('Codex · Work');
      expect(repoCheckbox(composer, docs.id).checked).toBe(false);
      expect(start.getAttribute('aria-disabled')).toBeNull();
    });

    it('starts with the new preview when Start agent is pressed before it arrives', async () => {
      const next = later();
      api['previewRun'].mockResolvedValueOnce(both()).mockReturnValueOnce(next.promise);
      api['startRun'].mockResolvedValue({ run: run(), masked: 0, warnings: [] });
      const { el, click, settle } = await open();
      const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
      const start = composer.querySelector<HTMLButtonElement>('[type="submit"]')!;
      await click(repositoryTrigger(composer));
      const box = repoCheckbox(composer, docs.id);
      await click(box);
      await click(start);
      // It waits for the preview of what the person chose, held as a start is.
      expect(api['startRun']).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBe('true');
      expect(box.disabled).toBe(true);
      next.resolve(apiOnly({ previewId: 'pv_subset' }));
      await settle();
      expect(api['startRun']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previewId: 'pv_subset' }));
    });

    it('drops that start when the new preview fails or can’t start', async () => {
      const failing = later();
      const blocked = later();
      api['previewRun'].mockResolvedValueOnce(both()).mockReturnValueOnce(failing.promise).mockReturnValueOnce(blocked.promise);
      const { el, click, settle, button, text } = await open();
      const composer = el.querySelector<HTMLFormElement>('form#tk-start')!;
      const start = composer.querySelector<HTMLButtonElement>('[type="submit"]')!;
      await click(repositoryTrigger(composer));
      await click(repoCheckbox(composer, docs.id));
      await click(start);
      failing.reject(new Error('Folder unavailable.'));
      await settle();
      expect(api['startRun']).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBe('true');
      await click(button('Try again'));
      expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'PAY-311', 'claude-code', 'ac_cc_1', [folder.id], undefined, 'pv_1');
      await click(start);
      blocked.resolve(apiOnly({ previewId: 'pv_subset', problems: ['Claude Code isn’t installed on this computer.'] }));
      await settle();
      expect(api['startRun']).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBe('true');
      expect(text('#tk-start-problems')).toContain('Claude Code isn’t installed on this computer.');
    });
  });

  it('starts with the agent and account Tasks asked for', async () => {
    await open('/tasks/task?connection=tc_1&key=ORD-485&agent=codex&account=ac_cx_1');
    expect(api['previewRun']).toHaveBeenCalledWith('tc_1', 'ORD-485', 'codex', 'ac_cx_1', undefined, undefined, undefined);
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
    expect(api['previewRun']).toHaveBeenLastCalledWith('tc_1', 'ORD-485', 'claude-code', 'ac_cc_1', undefined, undefined, undefined);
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


describe('Task workspace', () => {
  const page = '/tasks/task?workspace=true&pane=chat&connection=tc_1&key=';

  for (const workspace of [true, false]) {
    it('opens the browser from its preview and the timeline without changing the ' + (workspace ? 'workspace' : 'standalone split'), async (ctx) => {
      vi.stubGlobal('IntersectionObserver', class {
        constructor(private readonly cb: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
        observe() { this.cb([{ isIntersecting: true }]); }
        disconnect() {}
      });
      ctx.onTestFinished(() => { vi.unstubAllGlobals(); });
      const tab = browserTab();
      api['runs'].mockResolvedValue([run({ state: 'idle', plan: null })]);
      api['runItems'].mockResolvedValue({ runId: 'run_1', items: [item(1, 'browser', { ...tab, tabId: tab.id })], seq: 1, more: false });
      let pick!: (element: RunBrowserPick) => void;
      desktop['onRunBrowserPick'] = (cb: typeof pick) => {
        pick = cb;
        return () => undefined;
      };
      const { el, click, button, harness } = await open(workspace ? page + ISSUE.key : undefined);
      const details = el.querySelector<HTMLElement>(workspace ? '.work-inspector' : '.gw-split__list')!;
      const chat = el.querySelector('.gw-split__detail');
      const pane = vi.spyOn((harness.routeDebugElement!.componentInstance as TaskPage).paneChange, 'emit');
      const preview = details.querySelector('button[aria-haspopup="dialog"] img');
      expect(preview?.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/2Q==');
      for (const opener of [preview, button('View in browser')]) {
        await click(opener);
        const drawer = el.querySelector('dialog.gw-drawer--resizable[open]');
        expect(drawer?.querySelector('[aria-label="Address"]')).toBeTruthy();
        expect(details.contains(drawer)).toBe(false);
        expect(details.contains(preview)).toBe(true);
        expect(el.querySelector('.gw-split__detail')).toBe(chat);
        expect(el.querySelector('.work-inspector--browser, .tk-split--browser, .gw-split--50')).toBeNull();
        expect(pane).not.toHaveBeenCalled();
        if (opener !== preview) {
          pick({ runId: 'run_1', tabId: tab.id, ref: 'e1', label: 'button "Sign in"', url: tab.url + '?token=omit' });
          expect(pane).not.toHaveBeenCalled();
          expect(drawer?.hasAttribute('open')).toBe(true);
        }
        await click(drawer!.querySelector('[aria-label="Collapse the browser"]'));
        expect(el.querySelector('dialog.gw-drawer[open]')).toBeNull();
      }
      const draft = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
      expect(draft.value).toBe('[button "Sign in" · ref e1 in browser tab t1 · localhost:5173/login]');
      expect(document.activeElement).toBe(draft);
    });
  }

  it('opens the Jira issue from the key in the workspace header during a run', async () => {
    const { el, click } = await open(page + ISSUE.key);
    const link = el.querySelector<HTMLAnchorElement>('.work-identity a.gw-link')!;
    expect(link?.textContent?.trim()).toBe(ISSUE.key);
    expect(link.href).toBe(ISSUE.url);
    expect(link.getAttribute('aria-label')).toBe('Open PAY-311 in Jira (opens in your browser)');
    expect(link.querySelector('svg[lucideIcon="external-link"]')).not.toBeNull();
    await click(link);
    expect(desktop['openTrackerLink']).toHaveBeenCalledExactlyOnceWith(ISSUE.connectionId, ISSUE.url);
  });

  it('updates the finished agent on Jira closure and reopening without changing the draft or Jira itself', async () => {
    api['runs'].mockResolvedValue([run({ state: 'idle', plan: null })]);
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: completedRetryItems, seq: 6, more: false });
    const { el, text, settle } = await open(page + ISSUE.key + '&tab=issue');
    const badge = () => text('.work-status-line gw-issue-status button');
    const draft = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    draft.value = 'Keep this draft';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    expect(badge()).toBe('In Progress');
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'In Review' });
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(badge()).toBe('In Review');
    expect(text('#work-issue-reader')).toContain('In Review');
    expect(text('.work-status-line')).toContain('Jira');
    expect(text('.work-status-line')).toContain('Agent');
    expect(text('.work-status-line')).toContain('Ready for review');
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'Done', statusCategory: 'done' });
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(badge()).toBe('Done');
    expect(text('.work-status-line .work-source')).toBe('Agent Completed');
    expect(text('#tk-run-run_1')).toContain('Completed');
    expect(el.textContent).not.toContain('Ready for review');
    api['issue'].mockResolvedValue(ISSUE);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(badge()).toBe('In Progress');
    expect(text('.work-status-line .work-source')).toBe('Agent Ready for review');
    expect(text('#tk-run-run_1')).toContain('Ready for review');
    expect(el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!.value).toBe('Keep this draft');
    expect(api['transitionIssue']).not.toHaveBeenCalled();
  });

  it('shows Completed only for finished runs when the person closes the issue from the header', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready' }), run({ id: 'other', state: 'working' })]);
    const closed = { id: '11', label: 'Resolve', status: 'Delivered', statusCategory: 'done' };
    api['issueTransitions'].mockResolvedValue([closed]);
    api['transitionIssue'].mockResolvedValue(closed);
    const { el, text, click } = await open(page + ISSUE.key + '&run=run_1');
    await click(el.querySelector('.work-status-line gw-issue-status button'));
    await click(document.querySelector('#tk-status-menu [data-value="11"]'));
    expect(api['transitionIssue']).toHaveBeenCalledExactlyOnceWith(JIRA.id, ISSUE.key, '11', 'In Progress', 'Delivered');
    expect(text('.work-status-line gw-issue-status button')).toBe('Delivered');
    expect(text('.work-status-line .work-source')).toBe('Agent Completed');
    expect(text('#tk-run-run_1')).toContain('Completed');
    expect(text('#tk-run-other')).toContain('Working');
  });

  it('coalesces focus reads and ignores a late Jira response after switching tasks', async () => {
    const { harness, text, settle } = await open(page + ISSUE.key);
    let release!: (ticket: typeof ISSUE) => void;
    api['issue'].mockClear().mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
    expect(api['issue']).toHaveBeenCalledExactlyOnceWith(JIRA.id, ISSUE.key);
    api['issue'].mockResolvedValue({ ...ISSUE, key: 'ORD-485', status: 'To Do' });
    await harness.navigateByUrl(page + 'ORD-485', TaskPage);
    await settle();
    release({ ...ISSUE, status: 'Done' });
    await settle();
    expect(text('.work-status-line gw-issue-status button')).toBe('To Do');
  });

  it('drops a refused Jira status and recovers on the next refresh without applying a transition', async () => {
    const { el, text, settle } = await open(page + ISSUE.key);
    api['issue'].mockRejectedValueOnce(new ApiError('not-found', 404, { detail: 'Issue unavailable' }));
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(el.querySelector('.work-status-line gw-issue-status')).toBeNull();
    expect(TestBed.inject(KnownIssues).issue(ISSUE)).toBeNull();
    api['issue'].mockResolvedValue({ ...ISSUE, status: 'Done', statusCategory: 'done' });
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(text('.work-status-line gw-issue-status button')).toBe('Done');
    expect(api['transitionIssue']).not.toHaveBeenCalled();
  });

  it('does not poll GitHub issues on window focus', async () => {
    api['connections'].mockResolvedValue([{ ...JIRA, kind: 'github', label: 'GitHub' }]);
    api['runs'].mockResolvedValue([run({ trackerKind: 'github' })]);
    const { settle } = await open(page + ISSUE.key);
    api['issue'].mockClear();
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(api['issue']).not.toHaveBeenCalled();
  });

  it('opens the fragment’s run after a cold load, preserves the recipient for reply anchors, and opens New run from its anchor', async () => {
    let resolve!: (runs: Run[]) => void;
    api['runs'].mockReturnValue(new Promise(done => { resolve = done; }));
    api['runItems'].mockImplementation(async (id: string) => ({
      runId: id, items: [item(1, 'text', { text: 'Conversation of ' + id })], seq: 1, more: false,
    }));
    const base = page + ISSUE.key;
    const { el, harness, settle } = await open(base + '&run=run_1#tk-run-run_2', false);
    expect(el.querySelector('#tk-run-run_2')).toBeNull();
    resolve([run(), run({ id: 'run_2' })]);
    await settle();
    const chat = el.querySelector<HTMLElement>('#work-chat')!;
    expect(chat.getAttribute('aria-labelledby')).toBe('tk-run-run_2');
    expect(chat.textContent).toContain('Conversation of run_2');
    expect(TestBed.inject(Router).url).toContain('run=run_2');

    await harness.navigateByUrl(base + '&run=run_2#tk-reply', TaskPage);
    await settle();
    expect(selectFromFragment(document, 'tk-reply')).toBe(true);
    expect(chat.getAttribute('aria-labelledby')).toBe('tk-run-run_2');
    expect(document.activeElement?.id).toBe('tk-reply-text');

    expect(selectFromFragment(document, 'tk-run-run_1')).toBe(true);
    await settle();
    expect(chat.getAttribute('aria-labelledby')).toBe('tk-run-run_1');
    expect(chat.textContent).toContain('Conversation of run_1');

    await harness.navigateByUrl(base + '&run=run_2#tk-run-new', TaskPage);
    await settle();
    expect(chat.getAttribute('aria-labelledby')).toBe('tk-run-new');
    expect(chat.querySelector('form#tk-start')).not.toBeNull();
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  it('keeps an explicit New run choice when the existing runs finish loading', async () => {
    let resolve!: (runs: Run[]) => void;
    api['runs'].mockReturnValue(new Promise(done => { resolve = done; }));
    const { el, click, settle } = await open(page + ISSUE.key, false);
    await click(el.querySelector('#tk-run-new'));
    resolve([run()]);
    await settle();
    expect(el.querySelector('#tk-run-new')?.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('#work-chat form#tk-start')).not.toBeNull();
    expect(TestBed.inject(Router).url).toContain('run=new');
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  it('keeps the first run’s account and draft when the issue has no other runs', async () => {
    let resolve!: (runs: Run[]) => void;
    api['runs'].mockReturnValue(new Promise(done => { resolve = done; }));
    const { el, click, settle } = await open(page + ISSUE.key + '&agent=codex&account=ac_work', false);
    await click(el.querySelector('#tk-run-new'));
    resolve([]);
    await settle();
    expect(el.querySelector('#work-chat .work-start-issue')?.textContent).toContain('Retry them a few times.');
    expect(api['previewRun']).toHaveBeenCalledWith('tc_1', ISSUE.key, 'codex', 'ac_work', undefined, undefined, undefined);
    const prompt = el.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
    prompt.value = 'Check webhook retries first';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    await click(el.querySelector('#work-tab-issue'));
    await click(el.querySelector('#tk-run-new'));
    expect(el.querySelector<HTMLTextAreaElement>('#tk-start-text')?.value).toBe('Check webhook retries first');
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  describe('a task without a run (GR-62)', () => {
    /** An answer of the core that comes only when the test says so. */
    const later = <T,>() => {
      let answer!: { resolve: (value: T) => void; reject: (e: Error) => void };
      const promise = new Promise<T>((resolve, reject) => { answer = { resolve, reject }; });
      return { promise, ...answer };
    };
    beforeEach(() => api['runs'].mockResolvedValue([]));

    it('keeps the new key as plain text until its own URL is known in the workspace header', async () => {
      api['previewRun'].mockReturnValue(new Promise(() => undefined));
      const { harness, el, settle, text, click } = await open(page + ISSUE.key);
      const link = () => el.querySelector<HTMLAnchorElement>('.work-identity a');
      expect(link()?.href).toBe(ISSUE.url);

      const next = { ...ISSUE, key: 'PAY-312', url: 'https://acme.atlassian.net/browse/PAY-312' };
      const reading = later<typeof ISSUE>();
      api['issue'].mockReturnValueOnce(reading.promise);
      await harness.navigateByUrl(page + next.key, TaskPage);
      await settle();
      expect(text('.work-identity')).toContain(next.key);
      expect(link()).toBeNull();

      reading.resolve(next);
      await settle();
      expect(link()?.href).toBe(next.url);
      await click(link());
      expect(desktop['openTrackerLink']).toHaveBeenCalledExactlyOnceWith(next.connectionId, next.url);
    });

    it('opens on its description and a start box that doesn’t wait for the run to be prepared', async () => {
      const first = later<ReturnType<typeof preview>>();
      api['previewRun'].mockReturnValue(first.promise);
      api['startRun'].mockResolvedValue({ run: run({ id: 'run_9' }), masked: 0, warnings: [] });
      const { el, click, settle, text } = await open(page + ISSUE.key);
      expect(text('.work-start-issue h3')).toBe('Description');
      expect(el.querySelectorAll('.work-start-issue gw-ticket-description p')).toHaveLength(2);
      expect(text('.work-start-issue')).toContain('Refund webhooks that fail are lost.');
      expect(text('.work-start-issue')).toContain('Retry them a few times.');
      expect(el.textContent).not.toContain('Preparing the run');
      expect(el.querySelector('#work-chat .gw-spinner, #work-chat .gw-empty')).toBeNull();
      // The box is where the message box will be, under the issue, and takes instructions at once.
      const form = el.querySelector<HTMLFormElement>('#work-chat > .work-composition > form#tk-start')!;
      const start = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      const instructions = form.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
      expect(el.querySelector('.work-thread form')).toBeNull();
      expect(instructions.disabled).toBe(false);
      expect(instructions.placeholder).toBe('Add instructions for the agent (optional)');
      expect(start.getAttribute('aria-disabled')).toBeNull();
      // The run's choices and its card come with the core's preview: none shows a value it may not have.
      expect(form.querySelector('#tk-agent, #tk-model, #tk-mode, #tk-repositories-button')).toBeNull();
      expect(el.querySelector('#tk-setup-t, #tk-options')).toBeNull();
      instructions.value = 'Check the retry limit first.';
      instructions.dispatchEvent(new Event('input', { bubbles: true }));
      await click(start);
      // Held as a start is until the preview is in.
      expect(api['startRun']).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBe('true');
      first.resolve(preview());
      await settle();
      expect(api['startRun']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        previewId: 'pv_1', mode: 'edit', message: 'Work on PAY-311: Retry failed refund webhooks.\n\nCheck the retry limit first.',
      }));
    });

    it('keeps the instructions and the focus where they are when the run’s choices come in', async () => {
      const first = later<ReturnType<typeof preview>>();
      api['previewRun'].mockReturnValue(first.promise);
      const { el, settle, text, squash } = await open(page + ISSUE.key);
      const instructions = el.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
      instructions.focus();
      instructions.value = 'Check the retry limit first.';
      instructions.dispatchEvent(new Event('input', { bubbles: true }));
      first.resolve(preview());
      await settle();
      expect(el.querySelector('#tk-start-text')).toBe(instructions);
      expect(document.activeElement).toBe(instructions);
      expect(instructions.value).toBe('Check the retry limit first.');
      expect(instructions.placeholder).toBe('Add instructions for Claude Code (optional)');
      const agent = el.querySelector('#tk-agent')!.closest('.gw-menu-host')!;
      expect(squash(agent.textContent)).toContain('Claude Code · Work');
      expect(text('#tk-setup-t')).toBe('Run');
      expect(api['startRun']).not.toHaveBeenCalled();
    });

    it('reads an issue opened for the first time beside the box, and shows one read before at once', async () => {
      const reading = later<typeof ISSUE>();
      api['issue'].mockReturnValueOnce(reading.promise);
      const { harness, el, settle, text } = await open(page + ISSUE.key);
      expect(text('.work-start-issue [role="status"]')).toBe('Reading PAY-311…');
      expect(el.querySelector('#tk-start-text')).not.toBeNull();
      reading.resolve(ISSUE);
      await settle();
      expect(text('.work-start-issue')).toContain('Retry them a few times.');

      await harness.navigateByUrl(page + 'ORD-485', TaskPage);
      await settle();
      api['issue'].mockReturnValue(new Promise(() => undefined));
      await harness.navigateByUrl(page + ISSUE.key, TaskPage);
      await settle();
      expect(text('.work-start-issue')).toContain('Retry them a few times.');
      expect(el.querySelector('.work-start-issue [role="status"]')).toBeNull();
    });

    it('names the description’s pictures until the run’s preview brings them, never their markup', async () => {
      api['issue'].mockResolvedValue({ ...ISSUE, description: '!shot.png|thumbnail!Retry them a few times.' });
      const first = later<ReturnType<typeof preview>>();
      api['previewRun'].mockReturnValue(first.promise);
      const { el, settle, text } = await open(page + ISSUE.key);
      const description = () => el.querySelector<HTMLElement>('.work-start-issue gw-ticket-description')!;
      expect(text('.picture-name', description())).toBe('Picture: shot.png');
      expect(description().textContent).not.toContain('!shot.png');
      first.resolve(preview({ images: [{ id: 'att_1', name: 'shot.png', mimeType: 'image/png', size: 4, data: 'iVBORw==' }] }));
      await settle();
      expect(description().querySelector('.picture-name')).toBeNull();
      expect(description().querySelector('gw-attachment-image img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw==');
    });

    it('drops a start pressed before the run is prepared when the core can’t prepare it, and says why by the box', async () => {
      const first = later<ReturnType<typeof preview>>();
      api['previewRun'].mockReturnValueOnce(first.promise).mockResolvedValueOnce(preview());
      const { el, click, settle, button, text } = await open(page + ISSUE.key);
      const footer = el.querySelector<HTMLElement>('#work-chat > .work-composition')!;
      const start = footer.querySelector<HTMLButtonElement>('form#tk-start [type="submit"]')!;
      await click(start);
      first.reject(new ApiError('server', 500, { title: 'The core didn’t answer', detail: 'Try again.' }));
      await settle();
      expect(api['startRun']).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBe('true');
      expect(text('[role="alert"] .gw-alert__title', footer)).toBe('The core didn’t answer');
      await click(button('Try again', footer));
      expect(api['previewRun']).toHaveBeenCalledTimes(2);
      expect(footer.querySelector('[role="alert"]')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBeNull();
      expect(api['startRun']).not.toHaveBeenCalled();
    });

    it('says when the issue couldn’t be read, and reads it again', async () => {
      api['issue'].mockRejectedValueOnce(new ApiError('server', 502, { title: 'Jira didn’t answer', detail: 'Try again later.' }));
      const { el, click, text } = await open(page + ISSUE.key);
      const section = el.querySelector<HTMLElement>('.work-start-issue')!;
      expect(text('[role="alert"] .gw-alert__title', section)).toBe('Jira didn’t answer');
      expect(el.querySelector('#tk-start-text')).not.toBeNull();
      await click(section.querySelector('button'));
      expect(text('.work-start-issue')).toContain('Retry them a few times.');
    });
  });

  it('places the review controls on the conversation surface and associates the recipient with the composer', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready' })]);
    const { el } = await open(page + ISSUE.key);
    const footer = el.querySelector('.work-composition')!;
    const form = footer.querySelector('form[gwRunComposer]')!;
    expect(form.classList).not.toContain('gw-composer--sticky');
    const recipient = footer.querySelector('.gw-sr-only#' + form.getAttribute('aria-describedby'));
    expect(recipient?.textContent).toContain(ISSUE.key);
    expect(recipient?.textContent).toContain('Claude Code');
    for (const selector of ['#tk-reply-agent', '#tk-reply-model']) {
      expect(form.querySelector(selector)).not.toBeNull();
    }
  });

  it('offers a new independent run next to the first one and creates it only when Start agent is pressed', async () => {
    const original = run({ waiting: null });
    const another = run({ id: 'run_2', branch: 'gaterook/pay-311-2', createdAt: '2026-10-22T12:45:00Z' });
    api['runs'].mockResolvedValue([original]);
    api['previewRun'].mockResolvedValue(preview({ key: ISSUE.key }));
    api['startRun'].mockImplementation(async () => {
      api['runs'].mockResolvedValue([original, another]);
      return { run: another, masked: 0, warnings: [] };
    });
    const { el, click, button, settle } = await open(page + ISSUE.key);
    const lists = el.querySelectorAll('[role="tablist"]');
    expect(lists.length).toBe(1);
    const tabs = () => Array.from(lists[0].querySelectorAll<HTMLElement>('[role="tab"]'));
    const tab = (id: string) => el.querySelector<HTMLElement>('#' + id)!;
    const chat = el.querySelector<HTMLElement>('#work-chat')!;
    expect(tabs().map(tab => tab.id)).toEqual(['work-tab-issue', 'tk-run-run_1', 'tk-run-new']);
    expect(chat.getAttribute('aria-labelledby')).toBe('tk-run-run_1');
    tab('tk-run-run_1').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(tab('tk-run-new'));
    expect(tab('tk-run-new').getAttribute('aria-selected')).toBe('true');
    expect(chat.hidden).toBe(false);
    const setup = el.querySelector('form#tk-start')!;
    expect(setup.classList).not.toContain('gw-composer--sticky');
    expect(setup.querySelector('#tk-model')?.textContent).toContain('Default model');
    expect(setup.querySelector('#tk-model')?.textContent).toContain('Default effort');
    expect(api['startRun']).not.toHaveBeenCalled();
    const instructions = () => el.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
    instructions().value = 'Keep using the sandbox account.';
    instructions().dispatchEvent(new Event('input'));
    tab('tk-run-new').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(tab('work-tab-issue'));
    expect(tab('work-tab-issue').getAttribute('aria-selected')).toBe('true');
    expect(chat.hidden).toBe(true);
    tab('work-tab-issue').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(tab('tk-run-run_1'));
    expect(chat.hidden).toBe(false);
    expect(el.querySelector('form#tk-start')).toBeNull();
    expect(api['startRun']).not.toHaveBeenCalled();
    await click(tab('tk-run-new'));
    expect(instructions().value).toBe('Keep using the sandbox account.');
    await click(button('Start agent'));
    expect(api['startRun']).toHaveBeenCalledOnce();
    expect(api['startRun']).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('\n\nKeep using the sandbox account.'),
    }));
    expect(tabs().map(tab => tab.id)).toEqual(['work-tab-issue', 'tk-run-run_1', 'tk-run-run_2', 'tk-run-new']);
    expect(tab('tk-run-run_2').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('tk-run-run_2'));
    expect(chat.getAttribute('aria-labelledby')).toBe('tk-run-run_2');
    expect(tabs().filter(tab => tab.tabIndex === 0)).toEqual([tab('tk-run-run_2')]);
    await click(tab('tk-run-new'));
    expect(instructions().value).toBe('');
    expect(api['startRun']).toHaveBeenCalledOnce();
  });

  it.each(['ready', 'stopped'] as const)('opens a %s conversation at the newest message as its history pages arrive', async state => {
    api['runs'].mockResolvedValue([run({ state })]);
    let first!: (p: unknown) => void, last!: (p: unknown) => void;
    api['runItems'].mockReturnValueOnce(new Promise(resolve => { first = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { last = resolve; }));
    const { el, settle, emit, harness } = await open(page + ISSUE.key);
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    // jsdom has no layout. Give each rendered timeline entry one message-height.
    const transcriptHeight = () => Math.max(300, thread.querySelectorAll('.gw-timeline__item').length * 52);
    Object.defineProperties(thread, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, get: transcriptHeight },
    });
    const history = (from: number, count: number, tail: string, more = false) => {
      const items = Array.from({ length: count }, (_, i) => ({
        ...item(from + i, 'text', { text: i === count - 1 ? tail : 'Review note ' + (from + i) }),
        at: '2026-10-22T12:00:00Z',
      }));
      return { runId: 'run_1', items, seq: from + count - 1, more };
    };
    const older = history(1, 40, 'Older work', true);
    const latest = history(41, 40, 'Latest result');
    first(older);
    await settle();
    expect(thread.scrollTop).toBeGreaterThan(1_500);
    expect(thread.scrollTop).toBe(transcriptHeight() - 300);
    last(latest);
    await settle();
    expect(thread.scrollTop).toBeGreaterThan(3_500);
    expect(thread.scrollTop).toBe(transcriptHeight() - 300);
    thread.scrollTop = 180;
    thread.dispatchEvent(new Event('scroll'));
    const update = history(81, 1, 'Later update');
    api['runItems'].mockImplementation(async (_id: string, after: number) => after > 0 ? update
      : { ...update, items: [...older.items, ...latest.items, ...update.items] });
    emit('development.run', { runId: 'run_1', state, seq: update.seq });
    await settle();
    expect(thread.scrollTop).toBe(180);
    await harness.navigateByUrl(page + 'ORD-485', TaskPage);
    await settle();
    await harness.navigateByUrl(page + ISSUE.key, TaskPage);
    await settle();
    expect(thread.scrollTop).toBe(transcriptHeight() - 300);
    expect(thread.scrollTop).toBeGreaterThan(3_500);
  });

  it('opens history loaded behind the Jira tab at the end, and keeps the reading position on a later tab switch', async () => {
    api['runs'].mockResolvedValue([run({ state: 'ready' })]);
    const { el, click } = await open(page + ISSUE.key + '&tab=issue');
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    Object.defineProperties(thread, { scrollHeight: { value: 900 }, clientHeight: { value: 200 } });
    expect(thread.scrollTop).toBe(0);
    await click(el.querySelector('#tk-run-run_1'));
    expect(thread.scrollTop).toBe(700);
    thread.scrollTop = 220;
    thread.dispatchEvent(new Event('scroll'));
    await click(el.querySelector('#work-tab-issue'));
    await click(el.querySelector('#tk-run-run_1'));
    expect(thread.scrollTop).toBe(220);
  });

  it('lands at the end of the archived conversation, with the next run’s setup where the message box goes', async () => {
    api['runs'].mockResolvedValue([run({ state: 'discarded' })]);
    let finish!: (page: unknown) => void;
    api['runItems'].mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { el, settle } = await open(page + ISSUE.key);
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    Object.defineProperties(thread, { clientHeight: { value: 300 }, scrollHeight: { value: 1700 } });
    finish({ runId: 'run_1', items: [item(1, 'text', { text: 'Archived message' })], seq: 1, more: false });
    await settle();
    expect(thread.textContent).toContain('Archived message');
    // The archived conversation takes the description's place.
    expect(thread.querySelector('.work-start-issue, form#tk-start')).toBeNull();
    expect(el.querySelector('#work-chat > .work-composition > form#tk-start')).not.toBeNull();
    expect(thread.scrollTop).toBe(1400);
  });

  it('keeps an explicit conversation destination in focus when the initial history arrives', async () => {
    let finish!: (page: unknown) => void;
    api['runs'].mockResolvedValue([run({ state: 'ready' })]);
    api['runItems'].mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { el, settle } = await open(page + ISSUE.key + '#tk-reply');
    const thread = el.querySelector<HTMLElement>('.work-thread')!;
    Object.defineProperties(thread, { clientHeight: { value: 300 }, scrollHeight: { value: 1500 } });
    finish({ runId: 'run_1', items: ITEMS, seq: 9, more: false });
    await settle();
    expect(document.activeElement?.id).toBe('tk-reply-text');
    expect(thread.scrollTop).toBe(0);
  });

  it('replaces an open chat and its inspector when selecting a task without a run, even during a history refresh', async () => {
    const unstarted = { ...ISSUE, key: 'ORD-485', title: 'Billing history' };
    api['issue'].mockImplementation(async (_connection: string, key: string) => key === unstarted.key ? unstarted : ISSUE);
    api['previewRun'].mockResolvedValue(preview({ key: unstarted.key, title: unstarted.title }));
    const { harness, el, settle, text, emit } = await open(page + ISSUE.key);
    expect(text('#work-chat')).toContain('The handler drops a webhook');
    expect(text('#work-inspector')).toContain('Choose the retry limit');
    const reply = el.querySelector<HTMLTextAreaElement>('#tk-reply-text')!;
    reply.value = 'Use three retries for the webhook.';
    reply.dispatchEvent(new Event('input'));
    let finish!: (value: unknown) => void;
    api['runItems'].mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    emit('development.run', { runId: 'run_1' });

    await harness.navigateByUrl(page + unstarted.key, TaskPage);
    await settle();
    finish({ runId: 'run_1', seq: 10, more: false, items: [item(10, 'text', { text: 'Late entry for the previous task' })] });
    await settle();
    expect(text('#work-title')).toBe(unstarted.title);
    expect(text('#work-details-title')).toBe('Run setup');
    expect(text('#work-chat .work-start-issue')).toContain('Retry them a few times.');
    expect(text('#tk-start-t')).toContain(unstarted.key);
    expect(el.querySelector<HTMLTextAreaElement>('#tk-start-text')?.value).toBe('');
    expect(el.querySelector('#tk-reply-text, ol[gwRunTimeline], gw-task-delivery')).toBeNull();
    expect(text('#work-chat')).not.toContain('Late entry');
    expect(text('#work-inspector')).not.toContain('Choose the retry limit');
    expect(text('#work-inspector')).not.toContain(ISSUE.key);

    await harness.navigateByUrl(page + ISSUE.key, TaskPage);
    await settle();
    expect(text('#work-chat')).toContain('The handler drops a webhook');
    expect(el.querySelector<HTMLTextAreaElement>('#tk-reply-text')?.value).toBe(reply.value);
    expect(el.querySelector('#tk-start-text')).toBeNull();
  });

  it('keeps the active run while opening the original Jira fields, description, criteria and comments', async () => {
    api['issue'].mockResolvedValue({ ...ISSUE, description: [ISSUE.description, 'h2. Verification',
      '{quote}', 'Use *_the same_* {{eventId}}.', '{quote}'].join('\n\n') });
    const { click, el, text } = await open(page + 'PAY-311');
    expect(api['issueDetails']).not.toHaveBeenCalled();
    const composer = el.querySelector('#tk-reply-text');
    expect(composer).not.toBeNull();
    expect(text('.work-inspector')).toContain('AI plan');
    expect(text('.work-inspector')).toContain('Delivery');
    await click(el.querySelector('#work-tab-issue'));

    const reader = el.querySelector<HTMLElement>('#work-issue-reader')!;
    expect(reader.hidden).toBe(false);
    expect(el.querySelector<HTMLElement>('#work-chat')!.hidden).toBe(true);
    expect(api['issueDetails']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-311');
    expect(reader.textContent).toContain(ISSUE.assignee);
    expect(reader.textContent).toContain('Retry them a few times.');
    expect(reader.querySelector('[role=heading]')?.textContent).toBe('Verification');
    expect(reader.querySelector('blockquote strong em')?.textContent).toBe('the same');
    expect(reader.querySelector('blockquote code')?.textContent).toBe('eventId');
    expect(reader.textContent).toContain('Retry at most three times.');
    expect(reader.textContent).toContain('Recent Jira comments');
    expect(reader.textContent).toContain('Sam Rivera');
    expect(reader.textContent).toContain('Keep the original event ID.');
    expect(reader.querySelector('a')?.getAttribute('href')).toBe(ISSUE.url);
    expect(TestBed.inject(Router).url).toContain('tab=issue');

    await click(el.querySelector('#tk-run-run_1'));
    expect(reader.hidden).toBe(true);
    expect(el.querySelector('#tk-reply-text')).toBe(composer);
    await click(el.querySelector('#work-tab-issue'));
    expect(api['issueDetails']).toHaveBeenCalledOnce();
    expect(api['sendMessage']).not.toHaveBeenCalled();
  });

  it('retains the issue tab and ignores a late conversation and tracker read when another issue is chosen', async () => {
    const another = { ...ISSUE, key: 'ORD-470', title: 'Release order updates', description: 'Release this change after staging.' };
    let finishIssue!: (value: typeof ISSUE) => void;
    let finishChat!: (value: unknown) => void;
    api['runs'].mockResolvedValue([run(), run({ id: 'release_run', key: another.key, title: another.title })]);
    api['issue'].mockReturnValueOnce(new Promise(resolve => { finishIssue = resolve; })).mockResolvedValue(another);
    api['runItems'].mockReturnValueOnce(new Promise(resolve => { finishChat = resolve; }))
      .mockResolvedValue({ runId: 'release_run', seq: 1, more: false, items: [item(1, 'user', { text: 'Read the release plan' })] });
    const { harness, el, settle, text, click } = await open(page + 'PAY-311&tab=issue');
    expect(el.querySelector('#work-tab-issue')?.getAttribute('aria-selected')).toBe('true');
    await harness.navigateByUrl(page + 'ORD-470&tab=issue', TaskPage);
    await settle();
    finishIssue(ISSUE);
    finishChat({ runId: 'run_1', seq: 1, more: false, items: [item(1, 'user', { text: 'Message from the old issue' })] });
    await settle();
    expect(text('#work-title')).toBe(another.title);
    expect(text('#work-issue-reader')).toContain(another.description);
    expect(api['issueDetails']).toHaveBeenCalledExactlyOnceWith('tc_1', another.key);
    await click(el.querySelector('#tk-run-release_run'));
    expect(text('#tk-chat')).toContain('Read the release plan');
    expect(text('#tk-chat')).not.toContain('Message from the old issue');
  });

  it('discards late Jira comments and images for the previous selection', async () => {
    let finish!: (data: unknown) => void;
    api['issueDetails'].mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ acceptanceCriteria: 'Criteria for the second issue.', comments: [], images: [], leftOut: [] });
    const fixture = TestBed.createComponent(GwTaskIssueReader);
    fixture.componentRef.setInput('issue', ISSUE);
    fixture.componentRef.setInput('tracker', 'Jira');
    fixture.componentRef.setInput('jira', true);
    fixture.detectChanges();
    await new Promise(resolve => setTimeout(resolve));
    expect(api['issueDetails']).toHaveBeenCalledWith('tc_1', 'PAY-311');
    fixture.componentRef.setInput('issue', { ...ISSUE, key: 'ORD-470' });
    fixture.detectChanges();
    await new Promise(resolve => setTimeout(resolve));
    finish({ acceptanceCriteria: null, comments: [{ author: 'Sam', at: null, body: 'Old comment' }],
      images: [{ id: '1', name: 'Old attachment.png', mimeType: 'image/png', data: 'YWJj' }], leftOut: [] });
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('Criteria for the second issue.');
    expect(host.textContent).not.toContain('Old comment');
    expect(host.querySelector('img')).toBeNull();
    expect(api['issueDetails']).toHaveBeenCalledWith('tc_1', 'ORD-470');
  });

  function editableTitle(kind = 'text') {
    const summary = { id: 'summary', name: 'Summary', kind, required: true, text: ISSUE.title, values: [],
      options: [], maxLength: 255 };
    api['trackers'].mockResolvedValue([{ kind: 'jira', label: 'Jira', capabilities: { transitions: true, editing: true },
      connectForm: { baseUrlHint: '', baseUrlRequired: true, fields: [] } }]);
    api['issueFields'] = vi.fn().mockResolvedValue({ key: ISSUE.key, fields: [summary] });
    api['editIssueField'] = vi.fn().mockResolvedValue({ field: { ...summary, text: 'Retry refund webhooks' }, masked: 0 });
  }

  it('edits a Jira title from a run without switching tabs and shares the saved summary', async () => {
    editableTitle();
    const { el, text, click, settle } = await open(page + ISSUE.key);
    const title = () => el.querySelector<HTMLButtonElement>('#work-title button');
    const input = () => el.querySelector<HTMLInputElement>('.work-chat-head #tk-edit-summary')!;
    expect(api['issueFields']).not.toHaveBeenCalled();
    await click(title());
    expect(input().value).toBe(ISSUE.title);
    input().value = 'Discard this title';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(api['editIssueField']).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(title());

    await click(title());
    input().value = 'Retry refund webhooks';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    api['issue'].mockResolvedValue({ ...ISSUE, title: input().value });
    input().closest('form')!.requestSubmit();
    await settle();
    expect(api['editIssueField']).toHaveBeenCalledExactlyOnceWith({ connection: 'tc_1', key: ISSUE.key,
      field: 'summary', from: ISSUE.title, to: 'Retry refund webhooks' });
    expect(text('#work-title')).toBe('Retry refund webhooks');
    expect(el.querySelector<HTMLElement>('#work-chat')!.hidden).toBe(false);
    await click(el.querySelector('#work-tab-issue'));
    expect(text('[aria-labelledby="tk-source-summary"] p')).toBe('Retry refund webhooks');
  });

  it('prevents simultaneous Summary edits and drops the title draft on issue navigation', async () => {
    editableTitle();
    const { el, click, button, harness, settle, text } = await open(page + ISSUE.key + '&tab=issue');
    await click(el.querySelector('#work-title button'));
    expect(button('Edit Summary')?.hasAttribute('disabled')).toBe(true);
    const input = el.querySelector<HTMLInputElement>('#tk-edit-summary')!;
    input.value = 'Only for this issue';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    api['issue'].mockResolvedValue({ ...ISSUE, key: 'ORD-470', title: 'Release order updates' });
    await harness.navigateByUrl(page + 'ORD-470&tab=issue', TaskPage);
    await settle();
    expect(el.querySelector('#tk-edit-summary')).toBeNull();
    expect(text('#work-title')).toBe('Release order updates');
    expect(api['editIssueField']).not.toHaveBeenCalled();
  });

  it('keeps a read-only Jira summary out of the title editor', async () => {
    editableTitle('readonly');
    const { el } = await open(page + ISSUE.key + '&tab=issue');
    expect(el.querySelector('#work-title button')).toBeNull();
  });

  it('changes a Jira field in the issue tab and reads the issue again, so the title follows', async () => {
    editableTitle();
    const { el, text, click, settle, button } = await open(page + 'PAY-311&tab=issue');
    const reader = el.querySelector<HTMLElement>('#work-issue-reader')!;
    expect(api['issueFields']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-311');
    expect(reader.querySelector('gw-issue-status')).not.toBeNull();
    const reads = api['issue'].mock.calls.length;

    await click(button('Edit Summary', reader));
    const input = reader.querySelector<HTMLInputElement>('#tk-edit-summary')!;
    input.value = 'Retry refund webhooks';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    api['issue'].mockResolvedValue({ ...ISSUE, title: 'Retry refund webhooks' });
    await click(button('Save Summary', reader));
    await settle();

    expect(api['editIssueField']).toHaveBeenCalledExactlyOnceWith({ connection: 'tc_1', key: 'PAY-311',
      field: 'summary', from: ISSUE.title, to: 'Retry refund webhooks' });
    expect(api['issue'].mock.calls.length).toBeGreaterThan(reads);
    expect(text('#work-title')).toBe('Retry refund webhooks');
    expect(text('[aria-labelledby="tk-source-summary"] p', reader)).toBe('Retry refund webhooks');
  });

  it('keeps the active plan step, Delivery and compact Changes visible while the full plan is folded', async () => {
    const { el, text, click } = await open(page + ISSUE.key);
    const inspector = el.querySelector('#work-inspector')!;
    const steps = inspector.querySelector<HTMLElement>('#tk-plan')!;
    const toggle = inspector.querySelector('button[aria-controls="tk-plan"]');
    expect(steps.hidden).toBe(true);
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(text('.work-plan-current', inspector)).toContain('Choose the retry limit');
    const delivery = inspector.querySelector('gw-task-delivery')!;
    expect(delivery.compareDocumentPosition(inspector.querySelector('#tk-changes-t')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const changes = inspector.querySelector('[aria-labelledby="tk-changes-t"]')!;
    expect(changes.querySelector('details')).toBeNull();
    expect(changes.querySelector('button[aria-controls="tk-diff"]')).not.toBeNull();
    await click(toggle);
    expect(steps.hidden).toBe(false);
    expect(steps.textContent).toContain('Find where failures are dropped');
    expect(inspector.querySelector('.work-plan-current')).toBeNull();
  });

  it.each([
    [['completed', 'in_progress', 'pending', 'pending', 'pending', 'pending'], '2 / 6', 'Plan, step 2 of 6 in progress', '1'],
    [['completed', 'completed', 'completed'], '3 / 3', 'Plan steps, 3 of 3 done', '3'],
    [['completed', 'pending', 'pending'], '1 / 3', 'Plan steps, 1 of 3 done', '1'],
    [['pending', 'pending'], '0 / 2', 'Plan steps, 0 of 2 done', '0'],
  ])('numbers the AI plan header by the step in progress, not by the steps done (%j)', async (statuses, shown, spoken, done) => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', seq: 1, more: false,
      items: [item(1, 'plan', { steps: statuses.map((status, i) => ({ text: `Step ${i + 1}`, status })) })] });
    const { el } = await open(page + ISSUE.key);
    const header = el.querySelector('#tk-plan-n')!;
    expect(header.querySelector('[aria-hidden="true"]')?.textContent?.trim()).toBe(shown);
    expect(header.querySelector('.gw-sr-only')?.textContent?.trim()).toBe(spoken);
    expect(el.querySelector('[role="progressbar"][aria-labelledby="tk-plan-t"]')?.getAttribute('aria-valuenow')).toBe(done);
  });

  it('numbers the AI plan header by the summary’s step in progress until the detailed plan arrives', async () => {
    api['runItems'].mockResolvedValue({ runId: 'run_1', items: [], seq: 0, more: false });
    api['runs'].mockResolvedValue([run({ plan: { done: 1, total: 6, current: 'Add a regression test' } })]);
    const { text } = await open(page + ISSUE.key);
    expect(text('#tk-plan-n')).toBe('2 / 6');
  });

  it('keeps an opened AI plan expanded when the agent refreshes its steps', async () => {
    api['runs'].mockResolvedValue([run()]);
    const { el, click, emit, settle } = await open(page + ISSUE.key);
    const inspector = el.querySelector('#work-inspector')!;
    const toggle = inspector.querySelector<HTMLButtonElement>('button[aria-controls="tk-plan"]')!;
    const steps = () => inspector.querySelector<HTMLElement>('#tk-plan')!;
    expect(steps().hidden).toBe(true);
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(steps().hidden).toBe(false);
    api['runItems'].mockResolvedValueOnce({
      runId: 'run_1',
      items: [item(10, 'plan', {
        steps: [
          { text: 'Read the webhook handler', status: 'completed' },
          { text: 'Find where failures are dropped', status: 'completed' },
          { text: 'Choose the retry limit', status: 'completed' },
          { text: 'Add the retries and tests', status: 'in_progress' },
        ],
      })],
      seq: 10,
      more: false,
    });
    api['runs'].mockResolvedValue([run({ seq: 10 })]);
    await TestBed.inject(DevelopmentStore).refreshRuns();
    emit('development.run', { runId: 'run_1', state: 'working', waiting: null, seq: 10 });
    await settle();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(steps().hidden).toBe(false);
    expect(steps().textContent).toContain('Add the retries and tests');
    expect(inspector.querySelector('.work-plan-current')).toBeNull();
  });

  it('opens the selected unstarted task’s setup from Delivery and focuses the form', async () => {
    api['runs'].mockResolvedValue([]);
    api['previewRun'].mockResolvedValue(preview({ key: ISSUE.key }));
    const { el, button, click } = await open(page + ISSUE.key + '&tab=issue');
    const setup = button('Set up run', el.querySelector('#work-inspector')!);
    expect(setup).not.toBeNull();
    await click(setup);
    expect(Array.from(el.querySelectorAll('[role="tab"]'), tab => tab.id)).toEqual(['work-tab-issue', 'tk-run-new']);
    expect(el.querySelector('#tk-run-new')?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement?.id).toBe('tk-start-text');
    expect(api['startRun']).not.toHaveBeenCalled();
  });

  it('shows an issue read before at once when it opens again, reads it again, and forgets it when a read fails', async () => {
    const { el, harness, settle, text } = await open(page + 'PAY-311&tab=issue');
    const status = () => text('.work-status-line gw-issue-status');
    expect(status()).toContain(ISSUE.status);
    let answer!: (value: typeof ISSUE) => void;
    api['issue'].mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await harness.navigateByUrl(page + 'ORD-470&tab=issue', TaskPage);
    await settle();
    // Nothing is known of this one yet.
    expect(el.querySelector('.work-status-line gw-issue-status')).toBeNull();
    expect(text('#work-issue-reader')).toContain('Reading ORD-470');
    await harness.navigateByUrl(page + 'PAY-311&tab=issue', TaskPage);
    await settle();
    expect(status()).toContain(ISSUE.status);
    expect(text('#work-title')).toBe(ISSUE.title);
    expect(text('#work-issue-reader')).toContain(ISSUE.description?.split('\n')[0]);
    expect(api['issue']).toHaveBeenLastCalledWith('tc_1', 'PAY-311');
    answer({ ...ISSUE, status: 'In Review' });
    await settle();
    expect(status()).toContain('In Review');

    api['issue'].mockRejectedValue(new Error('Tracker offline'));
    await harness.navigateByUrl(page + 'ORD-470&tab=issue', TaskPage);
    await settle();
    await harness.navigateByUrl(page + 'PAY-311&tab=issue', TaskPage);
    await settle();
    // The earlier read is shown until this one fails. Then the failure is, and a later opening shows nothing of it.
    expect(text('[role="alert"]', el.querySelector('#work-issue-reader')!)).toContain('The issue didn’t load');
    expect(el.querySelector('.work-status-line gw-issue-status')).toBeNull();
    await harness.navigateByUrl(page + 'ORD-470&tab=issue', TaskPage);
    await settle();
    await harness.navigateByUrl(page + 'PAY-311&tab=issue', TaskPage);
    await settle();
    expect(el.querySelector('.work-status-line gw-issue-status')).toBeNull();
  });

  it('shows a run’s changes read before at once when it opens again, reads them again, and forgets them after a failed read', async () => {
    api['runs'].mockResolvedValue([run(), run({ id: 'run_2', key: 'ORD-470', title: 'Release order updates' })]);
    const { harness, settle, text } = await open(page + 'PAY-311');
    const changes = () => text('[aria-labelledby="tk-changes-t"]');
    const visit = async (key: string) => {
      await harness.navigateByUrl(page + key, TaskPage);
      await settle();
    };
    expect(changes()).toContain('+12 −2');
    let answer!: (diff: RunDiff) => void;
    api['runDiff'].mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await visit('ORD-470');
    // Nothing was read for this run yet.
    expect(changes()).toContain('Reading changes…');
    await visit('PAY-311');
    expect(changes()).toContain('+12 −2');
    expect(changes()).not.toContain('Reading changes…');
    expect(api['runDiff']).toHaveBeenLastCalledWith('run_1');
    answer(DIFF);
    await settle();
    expect(changes()).toContain('+14 −3');

    api['runDiff'].mockRejectedValue(new Error('Worktree unavailable'));
    await visit('ORD-470');
    await visit('PAY-311');
    // The changes kept from the last visit are shown until this read fails. Then the failure is.
    expect(changes()).toContain('The changes didn’t load');
    expect(changes()).not.toContain('+14 −3');
    api['runDiff'].mockImplementation(() => new Promise(() => undefined));
    await visit('ORD-470');
    await visit('PAY-311');
    expect(changes()).toContain('Reading changes…');
  });

  it('offers another read of an unavailable source while keeping the run and its inspector available', async () => {
    api['issue'].mockRejectedValueOnce(new Error('Tracker offline'));
    const { el, text, button, click } = await open(page + 'PAY-311&tab=issue');
    const reader = el.querySelector('#work-issue-reader')!;
    expect(text('[role="alert"]', reader)).toContain('The issue didn’t load');
    expect(text('#work-title')).toBe(ISSUE.title);
    expect(el.querySelector('#work-inspector')).not.toBeNull();
    await click(button('Try again', reader));
    expect(text('#work-issue-reader')).toContain(ISSUE.description?.split('\n')[0]);
    expect(api['issueDetails']).toHaveBeenCalledOnce();
  });
});
