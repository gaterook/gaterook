import { Component, computed, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { ApprovalItem } from '../../core/api/approvals.api';
import { DevelopmentApi, Run, RunStagePart } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { CoreStore } from '../../core/stores/core.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { ClipboardWriter } from '../../kit/clipboard';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunTimeline } from './run-timeline';
import { verificationProgress, VerificationTarget } from './run-verification';
import { Entry, Working, conversation } from './task.data';
import { BRIEF_REPORT, ITEMS, check, checks, item, pipeline, run, withStage } from './task.fixtures';

const PERMISSION = item(8, 'permission', {
  kind: 'execute',
  state: 'waiting',
  command: 'curl https://billing.acme.example/health',
  options: [
    { id: 'allow_once', label: 'Allow once', kind: 'allow_once' },
    { id: 'reject_once', label: 'Deny', kind: 'reject_once' },
  ],
});

@Component({
  imports: [GwRunTimeline],
  template: `<ol
    gwRunTimeline
    [entries]="entries()"
    [run]="run()"
    agent="Claude Code"
    account="Personal"
    [messagesOnly]="messagesOnly()"
    [canReply]="canReply()"
    (replyToQuestion)="replies.push($event)"
    [working]="working()"
    [verification]="verification()"
    [skipping]="skipping()"
    (skipVerification)="skips.push($event)"
    [calls]="calls()"
    [answeredAbove]="answeredAbove()"
    (diff)="diffs = diffs + 1"
    (queueChanged)="changed = $event"
    (viewBrowser)="browsed.push($event)"
  ></ol>`,
})
class Host {
  readonly entries = signal<readonly Entry[]>(conversation(ITEMS, 'edit', null));
  readonly run = signal(run({ waiting: 'question' }));
  readonly messagesOnly = signal(false);
  readonly canReply = signal(false);
  readonly replies: string[] = [];
  readonly working = signal<Working | null>(null);
  readonly verification = computed(() => verificationProgress(this.run()));
  readonly skips: VerificationTarget[] = [];
  readonly skipping = signal(false);
  readonly calls = signal<readonly ApprovalItem[]>([]);
  readonly answeredAbove = signal(false);
  diffs = 0;
  changed: Run | null = null;
  readonly browsed: { tabId: string; url?: string }[] = [];
}

let api: Record<string, ReturnType<typeof vi.fn>>;
const desktop = {
  available: true,
  runBrowserAvailable: true,
  openTrackerLink: vi.fn(),
  openExternal: vi.fn(),
  openChatLink: vi.fn().mockResolvedValue(true),
};

function pendingDocument() {
  let resolve!: (document: { text: string }) => void;
  const promise = new Promise<{ text: string }>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  api = { answer: vi.fn().mockResolvedValue(run()), decide: vi.fn().mockResolvedValue(run()) };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideKitIcons(),
      { provide: DesktopBridge, useValue: desktop },
      { provide: CoreStore, useValue: { address: () => '127.0.0.1:7475' } },
      { provide: DevelopmentApi, useValue: api },
      {
        provide: TimeService,
        useValue: {
          clock: (t: string) => t?.slice(11, 16) ?? '',
          iso: (t: string) => t,
          absolute: (t: string) => t,
          secondsUntil: () => 180,
        },
      },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(setup: (h: Host) => void = () => undefined) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  setup(fixture.componentInstance);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  /** The rows of the conversation itself; the steps inside a folded row are `steps()`. */
  const titles = (within = 'ol[gwRunTimeline]') =>
    Array.from(
      el.querySelectorAll(`${within} > .gw-timeline__item > .gw-timeline__content > .gw-timeline__title`),
    ).map((t) => squash(t.textContent));
  const steps = () => titles('ol[gwRunTimeline] ol.gw-timeline');
  const button = (label: string) =>
    Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => squash(b.textContent) === label,
    )!;
  return { fixture, el, settle, titles, steps, button, squash, host: fixture.componentInstance };
}

describe('Conversation', () => {
  it('shows the live check names, current-round progress and reported findings between turns', async () => {
    const names = ['<b>Missing rollback</b>', 'Retries never stop', 'Missing ownership check', 'Deadline ignored'];
    const parts = [
      check('tests', { report: { verdict: 'findings', evidence: [], findings: [{ finding: 'Old finding', cause: 'plan' }] } }),
      ...checks(2, {
        tests: { outcome: 'working', report: null },
        'code-review': { outcome: 'queued', report: null },
        security: { report: { verdict: 'findings', evidence: [], findings: names.map(finding => ({ cause: 'plan', finding })) } },
      }),
    ];
    const p = withStage(pipeline('checks', [], { round: 2 }), 'checks', { parts });
    const { el, host, settle, button } = await render(h => {
      h.messagesOnly.set(true);
      h.entries.set([]);
      h.run.set(run({ state: 'idle', pipeline: p }));
    });
    const status = () => el.querySelector('[role="status"]')!;
    expect(status().textContent).toContain('1 of 3 checks complete');
    expect(status().textContent).toContain('Running tests');
    expect(status().textContent).toContain('Waiting to start code review');
    expect(el.querySelector('.gw-timeline__marker .gw-spinner')).not.toBeNull();
    expect(Array.from(el.querySelectorAll('[aria-label="Findings"] li'), li => li.textContent)).toEqual(
      names.slice(0, 3).map(f => 'Security review · ' + f),
    );
    expect(el.querySelector('b')).toBeNull();
    expect(el.textContent).not.toContain('Old finding');
    expect(el.querySelector('summary')?.textContent).toBe('1 more finding');
    host.run.set(run({ state: 'idle', pipeline: withStage(p, 'checks', {
      parts: parts.map(c => c.part === 'code-review' ? { ...c, outcome: 'working' } : c),
    }) }));
    await settle();
    expect(status().textContent).toContain('Running tests and code review');
    const skip = button('Skip checks and continue to hand-off');
    skip.click();
    expect(host.skips).toEqual([{ runId: 'run_1', stage: 'checks', round: 2 }]);
    host.skipping.set(true);
    await settle();
    expect(skip.getAttribute('aria-busy')).toBe('true');
    skip.click();
    expect(host.skips.length).toBe(1);
    host.run.set(run({ state: 'stopped', pipeline: p }));
    await settle();
    expect(el.querySelector('button, .gw-spinner')).toBeNull();
  });

  it('keeps showing the active check while its peers wait at the usage limit', async () => {
    const p = pipeline('checks', [], { waiting: 'limit' });
    const limited = { outcome: 'limited', report: null } as const;
    const at = (security: Partial<RunStagePart>) => run({ state: 'idle', pipeline: withStage(p, 'checks', {
      parts: checks(1, { tests: limited, 'code-review': limited, security }),
    }) });
    const { el, host, settle } = await render(h => {
      h.entries.set([]);
      h.run.set(at({ outcome: 'working', report: null }));
    });
    const status = () => el.querySelector('[role="status"]')!.textContent;
    expect(status()).toContain('Checking the work');
    expect(status()).toContain('Running security review');
    expect(status()).toContain('Usage limit reached for tests and code review');
    expect(el.querySelector('.gw-timeline__marker .gw-spinner')).not.toBeNull();
    host.run.set(at({}));
    await settle();
    expect(status()).toContain('Verification paused at the usage limit');
    expect(el.querySelector('.gw-timeline__marker .gw-spinner')).toBeNull();
  });

  it('shows open findings, including GateRook’s, without a work spinner while awaiting a decision', async () => {
    const p = withStage(pipeline('findings', [], { round: 3, waiting: 'rounds' }), 'findings', {
      report: { round: 3, findings: [{ finding: 'Files changed during checks', from: 'gaterook', cause: 'implementation' }] },
    });
    const { el, host, button } = await render(h => {
      h.entries.set([]);
      h.run.set(run({ state: 'idle', pipeline: p }));
    });
    expect(el.querySelector('.gw-spinner')).toBeNull();
    expect(el.textContent).toContain('Findings need your decision');
    expect(el.querySelector('[aria-label="Findings"] li')?.textContent).toBe('GateRook · Files changed during checks');
    button('Skip findings and continue to hand-off').click();
    expect(host.skips).toEqual([{ runId: 'run_1', stage: 'findings', round: 3 }]);
  });

  it('keeps past check previews with their own reports and omits ambiguous legacy matches', async () => {
    const event = (seq: number, round?: number) => item(seq, 'stage', {
      stage: 'checks', text: 'Security review found 1 finding', tone: 'warning',
      ...(round ? { checkRound: round, checkPart: 'security' } : {}),
    });
    const report = (round: number, finding: string) => check('security', {
      round, endedAt: event(round).at, report: { verdict: 'findings', evidence: [], findings: [{ cause: 'plan', finding }] },
    });
    const past = (parts: RunStagePart[]) => run({ state: 'ready', pipeline: withStage(pipeline('hand-off'), 'checks', { parts }) });
    const first = report(1, 'First-round finding');
    const second = report(2, 'Second-round finding');
    const { el, host, settle } = await render(h => {
      h.entries.set(conversation([event(1)], 'edit', null));
      h.run.set(past([first]));
    });
    const findings = () => Array.from(el.querySelectorAll('[aria-label="Findings"] li'), li => li.textContent);
    expect(findings()).toEqual(['First-round finding']);
    host.entries.set(conversation([event(1), event(2, 2)], 'edit', null));
    host.run.set(past([second, first]));
    await settle();
    expect(findings()).toEqual(['Second-round finding']);
    host.entries.set(conversation([event(1, 1), event(2, 2)], 'edit', null));
    await settle();
    expect(findings()).toEqual(['First-round finding', 'Second-round finding']);
  });

  it('keeps historical stderr out of the exit title and shows plain text on demand', async () => {
    const { el, titles } = await render((h) => h.entries.set(conversation([
      item(1, 'notice', { level: 'error', text: "The agent's program ended with exit code 130: \x1b[31mERROR\x1b[0m <b>MCP HTTP headers helper exited with status 2</b>" }),
      item(2, 'notice', { level: 'error', text: "The agent's program ended with exit code 3.", detail: 'bad arguments' }),
    ], 'edit', null)));
    expect(titles()).toEqual(['The agent was interrupted (exit code 130).', "The agent's program ended with exit code 3."]);
    const details = el.querySelectorAll('details');
    expect(details[0].open).toBe(false);
    expect(details[0].textContent).toContain('check the connection under AI apps');
    expect(details[0].querySelector('pre')?.textContent).toBe('ERROR <b>MCP HTTP headers helper exited with status 2</b>');
    expect(details[0].querySelector('b')).toBeNull();
    expect(details[1].querySelector('pre')?.textContent).toBe('bad arguments');
  });

  it('offers to apply a mode chosen during a turn at once, under the notice of the latest one', async () => {
    const applied = run({ mode: 'bypass' });
    api['applyRunMode'] = vi.fn().mockResolvedValue(applied);
    const { el, button, settle, host } = await render((h) => {
      h.entries.set(conversation([
        item(1, 'notice', { level: 'info', text: 'Mode: Plan only.', apply: true }),
        item(2, 'notice', { level: 'info', text: 'Mode: Bypass permissions.', apply: true }),
        item(3, 'notice', { level: 'info', text: 'Model: Opus.' }),
      ], 'bypass', null));
      h.run.set(applied);
    });
    // The agent already works in the run's mode.
    expect(button('Apply now')).toBeUndefined();
    host.run.set(run({ mode: 'bypass', modePending: true, state: 'idle' }));
    await settle();
    expect(button('Apply now')).toBeUndefined();
    host.run.set(run({ mode: 'bypass', modePending: true }));
    await settle();
    const offers = Array.from(el.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Apply now');
    expect(offers).toHaveLength(1);
    expect(offers[0].title).toBe('Interrupt this turn and continue it in this mode');
    expect(offers[0].closest('.gw-timeline__content')!.querySelector('.gw-timeline__title')!.textContent).toBe('Mode: Bypass permissions.');
    offers[0].click();
    await settle();
    expect(api['applyRunMode']).toHaveBeenCalledWith('run_1');
    expect(host.changed).toBe(applied);

    api['applyRunMode'].mockRejectedValueOnce(new ApiError('conflict', 409, { title: 'Nothing to apply' }));
    button('Apply now').click();
    await settle();
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({ tone: 'danger', title: 'Nothing to apply' });
    expect(button('Apply now').hasAttribute('aria-disabled')).toBe(false);

    // A mode that came with an approved plan: the agent already goes on with it.
    host.entries.update((now) => [
      ...now,
      ...conversation([item(4, 'notice', { level: 'info', text: 'Mode: Edit in its worktree.', apply: false })], 'edit', null),
    ]);
    await settle();
    expect(button('Apply now')).toBeUndefined();
  });

  it('shows what you sent and what the agent said and did, and keeps raw HTML inert', async () => {
    const { el, titles, steps, button, host, settle, squash } = await render();
    expect(titles()).toEqual([
      'You started the run',
      'Read 2 files, changed a file and ran a command',
      'Claude Code',
      'Claude Code asks you',
    ]);
    expect(squash(el.querySelector('.gw-timeline__meta')!.textContent)).toBe(
      'Claude Code · Personal, here in GateRook, from PAY-311 in Jira',
    );
    // Tool calls in a row are one row that opens to them.
    const fold = button('Read 2 files, changed a file and ran a command');
    const folded = el.querySelector<HTMLElement>(`#${fold.getAttribute('aria-controls')}`)!;
    expect(steps()).toEqual(['Read 2 files', 'Changed 1 file', 'Ran a command in its worktree']);
    expect([fold.getAttribute('aria-expanded'), folded.hidden]).toEqual(['false', true]);
    fold.click();
    await settle();
    expect([fold.getAttribute('aria-expanded'), folded.hidden]).toEqual(['true', false]);
    el.querySelector<HTMLButtonElement>('.gw-timeline__meta .gw-btn--link')!.click();
    expect(host.diffs).toBe(1);

    // One more call joins the open row, which stays open and counts what failed.
    host.entries.set(
      conversation(
        [...ITEMS.slice(0, 5), item(9, 'tool', { kind: 'execute', command: 'npm run lint', status: 'failed' }), ...ITEMS.slice(5)],
        'edit',
        null,
      ),
    );
    await settle();
    expect(titles()[1]).toBe('Read 2 files, changed a file and ran 2 commands');
    expect(steps()).toHaveLength(4);
    expect(folded.isConnected && !folded.hidden).toBe(true);
    expect(squash(folded.parentElement!.querySelector(':scope > .gw-timeline__meta')!.textContent)).toBe('1 failed');

    // Markup in a message stays text.
    host.entries.set([
      { id: 'x', at: '2026-10-22T12:00:00Z', kind: 'agent', text: '<img src=x onerror=alert(1)>' },
    ]);
    await settle();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('.gw-text-body')!.textContent).toBe('<img src=x onerror=alert(1)>');

    host.entries.set(conversation(ITEMS, 'edit', null));
    host.messagesOnly.set(true);
    await settle();
    expect(titles()).toEqual(['You started the run', 'Claude Code', 'Claude Code asks you']);
  });

  it('shows a stage’s event with what it left, and GateRook’s messages to the agent, which Messages only hides', async () => {
    const queued = {
      id: 'user-5',
      afterSeq: 4,
      at: '2026-10-22T12:05:00Z',
      text: 'Fix the blocker.',
      attachments: [],
      gateRook: true,
      later: true,
    };
    const stages = conversation(
      [
        item(1, 'user', { text: 'Work on PAY-311' }),
        item(2, 'stage', { stage: 'brief', text: 'Brief written', summary: '2 criteria · medium risk', tone: 'success' }),
        item(3, 'user', { text: 'GateRook has the brief. Next, the plan.', by: 'gaterook' }),
        item(4, 'stage', { stage: 'plan-review', text: 'Plan reviewed', summary: '1 blocker', tone: 'warning' }),
      ],
      'plan',
      null,
      [],
      [queued],
    );
    const { el, titles, host, settle, squash } = await render((h) => h.entries.set(stages));
    expect(titles()).toEqual([
      'You started the run',
      'Brief written',
      'GateRook to Claude Code',
      'Plan reviewed',
      'GateRook to Claude Code',
    ]);
    const rows = Array.from(el.querySelectorAll('ol[gwRunTimeline] > .gw-timeline__item'));
    const meta = (i: number) => squash(rows[i].querySelector('.gw-timeline__meta')?.textContent);
    expect([meta(1), meta(3), meta(4)]).toEqual([
      '2 criteria · medium risk',
      '1 blocker',
      'Goes to Claude Code when its turn ends',
    ]);
    expect(rows[1].querySelector('.gw-timeline__marker')!.className).toContain('gw-timeline__marker--success');
    expect(rows[3].querySelector('.gw-timeline__marker')!.className).toContain('gw-timeline__marker--warning');
    // A message GateRook delivered says only what it told the agent.
    expect(squash(rows[2].querySelector('gw-chat-markdown')?.textContent)).toBe('GateRook has the brief. Next, the plan.');
    expect(rows[2].querySelector('.gw-timeline__meta')).toBeNull();

    host.messagesOnly.set(true);
    await settle();
    expect(titles()).toEqual(['You started the run', 'Brief written', 'Plan reviewed']);
  });

  it('keeps the questions from each brief in the conversation and replies to the selected question', async () => {
    const brief = (seq: number, questions: string[]) => item(seq, 'stage', {
      stage: 'brief', text: 'Brief written', summary: 'Medium risk', questions,
    });
    const first = 'Which endpoint should receive the report?';
    const second = 'Should we keep the <original> file?';
    const { el, host, settle } = await render(h => {
      h.messagesOnly.set(true);
      h.canReply.set(true);
      h.entries.set(conversation([brief(1, [first, second]), brief(2, [])], 'plan', null));
    });
    const lists = el.querySelectorAll('[aria-label="Questions in the brief"]');
    expect(lists).toHaveLength(1);
    expect(Array.from(lists[0].querySelectorAll('li > span'), q => q.textContent)).toEqual([first, second]);
    expect(lists[0].querySelector('original')).toBeNull();
    const replies = lists[0].querySelectorAll('button');
    expect(replies[1].getAttribute('aria-label')).toBe(`Reply to: ${second}`);
    replies[1].click();
    expect(host.replies).toEqual([second]);
    host.canReply.set(false);
    await settle();
    expect(lists[0].querySelector('button')).toBeNull();
    expect(lists[0].textContent).toContain(first);
  });

  it('recovers questions for an older brief only when its report is unambiguous', async () => {
    const old = item(1, 'stage', { stage: 'brief', text: 'Brief written', summary: '2 criteria · medium risk · 1 question that can wait' });
    const stage = { rounds: 1, outcome: 'done' as const, endedAt: old.at, summary: String(old.payload['summary']), report: BRIEF_REPORT };
    const { el, host, settle } = await render(h => {
      h.entries.set(conversation([old], 'plan', null));
      h.run.set(run({ pipeline: withStage(pipeline('plan'), 'brief', stage) }));
    });
    const list = () => el.querySelector('[aria-label="Questions in the brief"]');
    expect(list()?.textContent).toContain(BRIEF_REPORT.questions![0]);
    host.run.set(run({ pipeline: withStage(pipeline('plan'), 'brief', { ...stage, rounds: 2 }) }));
    await settle();
    expect(list()).toBeNull();
    host.run.set(run({ pipeline: withStage(pipeline('plan'), 'brief', stage) }));
    host.entries.set(conversation([old, item(2, 'stage', old.payload)], 'plan', null));
    await settle();
    expect(list()).toBeNull();
  });

  it('matches questions from older brief revisions to their own events and drops an ambiguous match', async () => {
    const summary = '2 criteria · medium risk · 1 question that can wait';
    const old = (seq: number) => item(seq, 'stage', { stage: 'brief', text: 'Brief written', summary, tone: 'success' });
    const first = old(1);
    const revised = old(3);
    const firstQuestion = 'Which service receives the report?';
    const revisedQuestion = 'When should the webhook retry?';
    const part = (round: number, endedAt: string, question: string): RunStagePart => ({
      round, endedAt, part: 'main', outcome: 'done', summary, report: { ...BRIEF_REPORT, questions: [question] },
    });
    const p = withStage(pipeline('plan'), 'brief', {
      rounds: 2, parts: [part(2, revised.at, revisedQuestion), part(1, first.at, firstQuestion)],
    });
    const { el, host, settle } = await render(h => {
      h.entries.set(conversation([first, revised], 'plan', null));
      h.run.set(run({ pipeline: p }));
    });
    const visible = () => Array.from(el.querySelectorAll('[aria-label="Questions in the brief"] li > span'), q => q.textContent);
    expect(visible()).toEqual([firstQuestion, revisedQuestion]);
    host.entries.set(conversation([revised], 'plan', null));
    await settle();
    expect(visible()).toEqual([]);
    // Counts and summaries still fit, but the first event is too late to belong to round one.
    host.entries.set(conversation([{ ...first, at: revised.at }, revised], 'plan', null));
    await settle();
    expect(visible()).toEqual([]);
  });

  it('previews blockers and opens the full report of the selected plan review round', async () => {
    const completed = (seq: number, round?: number) => item(seq, 'stage', {
      stage: 'plan-review', text: 'Plan reviewed', tone: 'warning', summary: '4 blockers',
      ...(round === undefined ? {} : { reviewRound: round }),
    });
    const old = completed(1);
    const recent = completed(2, 2);
    const part = (round: number, endedAt: string, first: string): RunStagePart => ({
      round, endedAt, part: 'main', outcome: 'done', summary: '4 blockers',
      report: { verdict: 'blockers', blockers: [first, 'Missing tests', 'No rollback', 'Unbounded retries'], notes: [`Note for round ${round}`] },
    });
    const first = part(1, old.at, '<b>Missing authorization</b>');
    const second = part(2, recent.at, 'Missing migration');
    const { el, host, settle } = await render(h => {
      h.messagesOnly.set(true);
      h.entries.set(conversation([old, recent], 'plan', null));
      h.run.set(run({ pipeline: withStage(pipeline('plan-review'), 'plan-review', { parts: [second, first] }) }));
    });
    const rows = () => el.querySelectorAll<HTMLElement>('ol[gwRunTimeline] > li');
    expect(Array.from(rows()[0].querySelectorAll('ul[aria-label="Blockers"] li'), li => li.textContent))
      .toEqual(['<b>Missing authorization</b>', 'Missing tests', 'No rollback']);
    expect(rows()[0].querySelector('b')).toBeNull();
    expect(rows()[1].querySelector('li')?.textContent).toBe('Missing migration');
    const opener = rows()[0].querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    opener.click();
    await settle();
    const drawer = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(drawer.querySelector('h2')?.textContent).toBe('Plan review · Round 1');
    expect(drawer.textContent).toContain('Unbounded retries');
    expect(drawer.textContent).toContain('Note for round 1');
    expect(drawer.textContent).not.toContain('Note for round 2');
    drawer.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    await settle();
    expect(drawer.open).toBe(false);
    expect(document.activeElement).toBe(opener);

    // An additional unnumbered event makes ordinal matching ambiguous. The numbered event still owns round 2.
    host.entries.set(conversation([old, recent, completed(3)], 'plan', null));
    await settle();
    expect(rows()[0].querySelector('[aria-haspopup="dialog"]')).toBeNull();
    expect(rows()[1].querySelector('li')?.textContent).toBe('Missing migration');
    expect(rows()[2].querySelector('[aria-haspopup="dialog"]')).toBeNull();
  });

  it('says last what the agent does now, in Messages only too, with each subagent that still works', async () => {
    const { el, titles, host, settle, squash } = await render((h) => {
      h.messagesOnly.set(true);
      h.working.set({ starting: true, now: null, agents: [] });
    });
    const lines = () =>
      Array.from(el.querySelectorAll('#tk-working .gw-timeline__meta')).map((m) => squash(m.textContent));
    expect(titles().at(-1)).toBe('Claude Code is starting');
    expect(lines()).toEqual([]);
    expect(el.querySelector('#tk-working .gw-timeline__marker .gw-spinner')!.getAttribute('aria-hidden')).toBe('true');

    host.working.set({
      starting: false,
      now: { text: 'Running', code: 'npm test', isCommand: true },
      agents: [
        { id: 'it_3', title: 'Find the tests', now: { text: 'Reading', code: 'retry.test.ts' } },
        { id: 'it_7', title: 'Read the docs', now: null },
      ],
    });
    await settle();
    expect(titles().at(-1)).toBe('Claude Code is working');
    expect(lines()).toEqual([
      'Running npm test',
      'Subagent: Find the tests · Reading retry.test.ts',
      'Subagent: Read the docs',
    ]);
    const previews = el.querySelectorAll('#tk-working .gw-truncate');
    expect(previews).toHaveLength(1);
    expect(previews[0].getAttribute('title')).toBe('npm test');
    expect(previews[0].querySelector('code')!.textContent).toBe('npm test');

    host.working.set(null);
    await settle();
    expect(el.querySelector('#tk-working')).toBeNull();
  });

  it('shows a subagent as one step: what it was asked, how far it is and how it ended', async () => {
    const subagent = (status: string, steps: number): Entry => ({
      id: `s_${status}`,
      at: '2026-10-22T12:00:00Z',
      kind: 'subagent',
      title: 'Find the tests',
      status,
      steps,
      last: steps ? { text: 'Ran', code: 'rg retry', isCommand: true } : null,
    });
    const { el, titles, host, settle, squash } = await render((h) =>
      h.entries.set([subagent('in_progress', 2), subagent('completed', 1), subagent('failed', 0), subagent('pending', 0)]),
    );
    expect(titles()).toEqual(Array(4).fill('Subagent: Find the tests'));
    expect(Array.from(el.querySelectorAll('.gw-timeline__meta')).map((m) => squash(m.textContent))).toEqual([
      '2 steps so far · Ran rg retry',
      'Finished after 1 step',
      'Failed',
    ]);

    host.messagesOnly.set(true);
    await settle();
    expect(titles()).toEqual([]);
  });

  it('renders Markdown as a message streams, with links to this core and the tracker', async () => {
    const id = 'ap_0123456789ab';
    const at = '2026-10-22T12:00:00Z';
    const text = 'Review **the following**.';
    const { el, host, settle } = await render((h) => h.entries.set([{ id: 'one', at, kind: 'agent', text }]));
    expect(el.querySelector('strong')?.textContent).toBe('the following');
    host.entries.set([{ id: 'one', at, kind: 'agent', text: [
      text, '', '## Checks', '', '1. Read `status`', '2. *Verify* the result', '',
      '```sh', 'git status', '```', '',
      `[Review](http://127.0.0.1:7475/approvals/${id})`,
      '[Issue](https://acme.atlassian.net/browse/PAY-311)', '[Docs](https://modelcontextprotocol.io/docs)',
    ].join('\n') }]);
    await settle();
    expect(el.querySelector('[role=heading]')?.textContent).toBe('Checks');
    expect(el.querySelector('ol ol li code')?.textContent).toBe('status');
    expect(el.querySelector('ol ol li em')?.textContent).toBe('Verify');
    expect(el.querySelector('pre')?.textContent).toContain('git status');
    const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links.map((a) => a.textContent)).toEqual(['Review', 'Issue', 'Docs']);
    expect(links[0].getAttribute('href')).toBe('/approvals/' + id);
    links[1].click();
    expect(desktop.openTrackerLink).toHaveBeenCalledWith('tc_1', links[1].href);
    links[2].click();
    expect(desktop.openChatLink).toHaveBeenLastCalledWith(links[2].href);
    expect(desktop.openExternal).not.toHaveBeenCalled();
  });

  it('opens any web link once main has the person confirm it, and shows a file link as its name', async () => {
    const text = [
      '[Preview](http://localhost:4200/orders)',
      'The PR: https://github.com/acme/web/pull/7',
      '[Comment](https://acme.atlassian.net/browse/PAY-311#comment-7)',
      '[task.data.ts:42](ui/src/app/pages/task/task.data.ts#L42)',
    ].join('\n\n');
    const { el, settle, squash } = await render((h) =>
      h.entries.set([{ id: 'one', at: '', kind: 'agent', text }]),
    );
    const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links.map((a) => a.textContent)).toEqual([
      'Preview',
      'https://github.com/acme/web/pull/7',
      'Comment',
    ]);
    expect(links[0].title).toBe('http://localhost:4200/orders');
    links[0].click();
    expect(desktop.openChatLink).toHaveBeenLastCalledWith('http://localhost:4200/orders');
    const middleClick = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
    links[1].dispatchEvent(middleClick);
    expect(middleClick.defaultPrevented).toBe(true);
    expect(desktop.openChatLink).toHaveBeenLastCalledWith(links[1].href);
    const calls = desktop.openChatLink.mock.calls.length;
    const rightClick = new MouseEvent('auxclick', { button: 2, bubbles: true, cancelable: true });
    links[1].dispatchEvent(rightClick);
    expect(rightClick.defaultPrevented).toBe(false);
    expect(desktop.openChatLink).toHaveBeenCalledTimes(calls);
    links[2].click();
    expect(desktop.openChatLink).toHaveBeenLastCalledWith('https://acme.atlassian.net/browse/PAY-311#comment-7');
    const file = el.querySelector('span[title="ui/src/app/pages/task/task.data.ts#L42"]');
    expect(file?.textContent).toBe('task.data.ts:42');
    expect(squash(el.textContent)).not.toContain('](');

    desktop.openChatLink.mockRejectedValueOnce(
      new Error('GateRook could not open the link. Try again.'),
    );
    links[1].click();
    await settle();
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      tone: 'danger',
      title: 'The page didn’t open',
      body: 'GateRook could not open the link. Try again.',
    });
  });

  it('opens the run’s browser from a page the agent opened, its site request and its take-over question', async () => {
    const browserItems = [
      item(1, 'browser', { url: 'http://localhost:5173/login', title: 'Sign in', tabId: 't2' }),
      item(2, 'permission', { kind: 'mcp', state: 'waiting', title: 'Let the agent’s browser open https://docs.example.com',
        toolItemId: '4@browser-2', options: [{ id: 'allow', label: 'Allow for this run', kind: 'allow_once' }] }),
      { ...item(3, 'question', { text: 'Take over its browser.', choices: ['I’m done', 'Decline'], state: 'waiting' }),
        itemId: '4@question:browser-takeover-3' },
      item(4, 'permission', { ...PERMISSION.payload, toolItemId: '4@bash-1' }),
    ];
    const { el, titles, host } = await render((h) => h.entries.set(conversation(browserItems, 'edit', null)));
    expect(titles()[0]).toBe('Claude Code opened Sign in');
    expect(el.textContent).toContain('http://localhost:5173/login');
    const opens = Array.from(el.querySelectorAll<HTMLButtonElement>('button'))
      .filter((b) => /^(View in browser|Open the browser)$/.test(b.textContent?.trim() ?? ''));
    expect(opens.map((b) => b.textContent?.trim())).toEqual(['View in browser', 'View in browser', 'Open the browser']);
    opens.forEach((b) => b.click());
    expect(host.browsed).toEqual([{ tabId: 't2', url: 'http://localhost:5173/login' }, { tabId: '' }, { tabId: '' }]);

    // Without the desktop app's browser there is nothing to open.
    desktop.runBrowserAvailable = false;
    try {
      const without = await render((h) => h.entries.set(conversation(browserItems, 'edit', null)));
      expect(without.el.textContent).not.toMatch(/View in browser|Open the browser/);
      expect(without.titles()[0]).toBe('Claude Code opened Sign in');
    } finally {
      desktop.runBrowserAvailable = true;
    }
  });

  it('copies a message as its Markdown, yours and the agent’s', async () => {
    const write = vi.spyOn(TestBed.inject(ClipboardWriter), 'write').mockResolvedValue(true);
    const { el, settle } = await render((h) =>
      h.entries.set([
        { id: 'one', at: '', kind: 'you', text: 'Use **3** retries', attachments: [] },
        { id: 'two', at: '', kind: 'agent', text: 'Done: see `retry.ts`.' },
      ]),
    );
    const copies = Array.from(el.querySelectorAll<HTMLButtonElement>('button[aria-label^="Copy"]'));
    expect(copies.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Copy your message',
      'Copy the message of Claude Code',
    ]);
    for (const button of copies) {
      expect(button.closest('.message-controls')?.querySelector('time')).toBeTruthy();
      expect(button.nextElementSibling?.textContent).toBe('Copied');
      expect(button.hasAttribute('data-copied')).toBe(false);
    }
    copies[1].click();
    await settle();
    expect(write).toHaveBeenCalledWith('Done: see `retry.ts`.');
    expect(copies[1].hasAttribute('data-copied')).toBe(true);
  });

  it('keeps active markup, images, unsafe schemes and other local instances inert', async () => {
    const text = [
      '[Action](javascript:alert(1))', '[File](file:///tmp/x)', '[Auth](https://user:password@github.com)',
      '[Wrong port](http://127.0.0.1:7465/approvals/ap_0123456789ab)', '[Private](/api/settings)',
      '[Fake](//other.example/approvals/ap_0123456789ab)', '![pixel](https://other.example/pixel)',
      ...['../plan.md', '//plan.md', 'file:///tmp/plan.md', 'https:plan.md', 'docs/%2e%2e/plan.md',
        'docs%2fplan.md', 'docs/%5cplan.md', '.git/plan.md', 'NUL.md', 'a.md?x.md', 'a.md#b.md', 'notes.txt',
        '../shot.png', '/tmp/../shot.png', '.cache/shot.png', '/tmp/.cache/shot.png', 'logo.svg', 'a.png?x.png',
        'C:shot.png', 'C:\\\\shot.png', '//server/share/shot.png',
      ].map(path => '[File](' + path + ')'),
      '<script>bad()</script>',
    ].join('\n\n');
    const { el } = await render((h) => h.entries.set([{ id: 'one', at: '', kind: 'you', text, attachments: [] }]));
    expect(el.querySelector('a,img,script,button[aria-haspopup="dialog"]')).toBeNull();
    expect(el.textContent).toContain('<script>bad()</script>');
  });

  it('shows the run’s pictures that Markdown images and links name, and no other picture', async () => {
    const text = [
      '![Settings page](2-web/ai/shots/settings%20page.png) and [Before](./ai/before.JPG)',
      '![Home](/private/tmp/gaterook-501/run_1/screenshot-1.jpg) ![Login](C:/Users/a/AppData/Local/Temp/gaterook/run_1/login.png)',
      '![remote](https://other.example/pixel.png) ![outside](../shot.png) ![hidden](.cache/shot.png) ![vector](a.svg)',
    ].join('\n\n');
    const { el, host, settle } = await render(h => h.entries.set([{ id: 'one', at: '', kind: 'agent', text }]));
    const pictures = Array.from(el.querySelectorAll<HTMLButtonElement>('gw-chat-markdown button[aria-haspopup="dialog"]'));
    expect(pictures.map(b => b.getAttribute('aria-label'))).toEqual(['Preview Settings page', 'Preview Before',
      'Preview Home', 'Preview Login']);
    expect(pictures.map(b => b.querySelector('img')?.getAttribute('src'))).toEqual([
      '/api/development/runs/run_1/image?path=2-web%2Fai%2Fshots%2Fsettings%20page.png',
      '/api/development/runs/run_1/image?path=ai%2Fbefore.JPG',
      '/api/development/runs/run_1/image?path=%2Fprivate%2Ftmp%2Fgaterook-501%2Frun_1%2Fscreenshot-1.jpg',
      '/api/development/runs/run_1/image?path=C%3A%2FUsers%2Fa%2FAppData%2FLocal%2FTemp%2Fgaterook%2Frun_1%2Flogin.png',
    ]);
    expect(el.querySelectorAll('img')).toHaveLength(4);
    expect(el.textContent).toContain('remote outside hidden vector');
    host.run.set(run({ state: 'discarded' }));
    await settle();
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('Settings page and Before');
  });

  it('groups consecutive pictures as a message streams and keeps the text between galleries', async () => {
    const entry = { id: 'one', at: '', kind: 'agent' as const, text: 'Changes:\n![First](first.png)' };
    const { el, host, settle } = await render(h => h.entries.set([entry]));
    expect(el.querySelector('gw-attachment-image[picture]')).toBeTruthy();
    const gallery = '[role="group"][aria-label="Image gallery"]';
    expect(el.querySelector(gallery)).toBeNull();
    host.entries.set([{ ...entry, text: [
      entry.text, '', '[Second](second.jpg)', '![Third](third.webp)', 'Explanation.',
      '![Fourth](fourth.gif) ![Fifth](fifth.png)', '![Remote](https://outside.example/image.png)',
      '![Last](last.png)',
    ].join('\n') }]);
    await settle();
    const body = el.querySelector('gw-chat-markdown')!;
    const galleries = Array.from(body.querySelectorAll(gallery));
    expect(galleries.map(gallery => Array.from(gallery.querySelectorAll('img'), image =>
      new URL(image.src).searchParams.get('path')))).toEqual([
      ['first.png', 'second.jpg', 'third.webp'], ['fourth.gif', 'fifth.png'],
    ]);
    expect(body.querySelector('gw-attachment-image[picture] img')?.getAttribute('src')).toContain('last.png');
    expect(body.textContent).toContain('Explanation.');
    expect(body.textContent).toContain('Remote');
    expect(body.querySelectorAll('img')).toHaveLength(6);
  });

  it('opens the plan from a chat message in its run, preserving its label and surrounding text', async () => {
    const text = '[Open plan GR-4](ai/gr4-plan.md). All tests passed.';
    const { el, button, settle } = await render(h => h.entries.set([{ id: 'one', at: '', kind: 'agent', text }]));
    const opener = button('Open plan GR-4');
    expect(opener.parentElement?.textContent).toBe('Open plan GR-4. All tests passed.');
    const read = pendingDocument();
    api['runDocument'] = vi.fn().mockReturnValue(read.promise);
    opener.click();
    await settle();
    expect(api['runDocument']).toHaveBeenCalledWith('run_1', 'ai/gr4-plan.md');
    const dialog = el.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect(dialog.getAttribute('aria-label')).toBe('ai/gr4-plan.md');
    expect(dialog.querySelector('[role=status]')?.textContent).toContain('Loading');
    read.resolve({ text: '# GR-4\n\n- [x] Check the plan\n\n<script>no()</script>\n\n![external](https://other.example/image)\n\n![Local](one.png) [Second](two.png)\n\n[Another file](other.md)' });
    await settle();
    expect(dialog.querySelector('[role=heading]')?.textContent).toBe('GR-4');
    expect(dialog.querySelector<HTMLInputElement>('li input')?.checked).toBe(true);
    expect(dialog.textContent).toContain('<script>no()</script>');
    expect(dialog.querySelector('a,script,img,button[aria-haspopup]')).toBeNull();
    dialog.querySelector<HTMLButtonElement>('[gwDialogClose]')!.click();
    await settle();
    expect(el.querySelector('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('reopens a document after an error and discards replies from a closed dialog or a previous run', async () => {
    const text = '[First](./docs/first%20plan.md) [Second](second.md)';
    const { el, button, host, settle } = await render(h => h.entries.set([{ id: 'one', at: '', kind: 'agent', text }]));
    const late = pendingDocument();
    const previousRun = pendingDocument();
    api['runDocument'] = vi.fn()
      .mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(new ApiError('not-found', 404, { title: 'Document unavailable', detail: 'The file was removed.' }))
      .mockReturnValueOnce(previousRun.promise);
    button('First').click();
    await settle();
    expect(api['runDocument']).toHaveBeenCalledWith('run_1', 'docs/first plan.md');
    button('Close').click();
    await settle();
    button('Second').click();
    await settle();
    late.resolve({ text: 'Stale document' });
    await settle();
    expect(el.querySelector('dialog [role=alert]')?.textContent).toContain('The file was removed.');
    expect(el.textContent).not.toContain('Stale document');
    button('Close').click();
    await settle();
    button('Second').click();
    await settle();
    host.run.set(run({ id: 'run_other' }));
    await settle();
    previousRun.resolve({ text: 'Previous run' });
    await settle();
    expect(el.querySelector('dialog')).toBeNull();
    expect(el.textContent).not.toContain('Previous run');
  });

  it('opens the stored image by its original attachment index when the conversation is reopened', async () => {
    const { el, settle } = await render(h => h.entries.set(conversation([
      item(1, 'user', { text: 'Start' }),
      item(2, 'user', { text: 'Look here', attachments: [
        null, { kind: 'image', name: 'Old.png' }, { kind: 'image', name: 'Screenshot.png', preview: true },
        { kind: 'file', name: 'Notes.md', preview: true }, { kind: 'image', name: 'Other.png', preview: 'https://example.org' },
      ] }),
    ], 'edit', null)));
    const list = el.querySelector('[aria-label="Added to your message"]')!;
    const opener = list.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(list.querySelectorAll('img')).toHaveLength(1);
    const src = '/api/development/runs/run_1/items/it_2/attachments/2/image';
    expect(opener.querySelector('img')?.getAttribute('src')).toBe(src);
    opener.click();
    await settle();
    expect(el.querySelector('dialog[open] img')?.getAttribute('src')).toBe(src);
  });

  it('groups consecutive stored previews and keeps file attachments in their original positions', async () => {
    const screenshot = (name: string) => ({ kind: 'image', name, preview: true });
    const { el } = await render(h => h.entries.set(conversation([
      item(1, 'user', { text: 'Start' }),
      item(2, 'user', { text: 'See the captures', attachments: [
        null, screenshot('Before.png'), screenshot('After.png'), { kind: 'file', name: 'Notes.md' }, screenshot('Detail.png'),
      ] }),
    ], 'edit', null)));
    const rows = el.querySelectorAll('[aria-label="Added to your message"] > li');
    expect(rows).toHaveLength(3);
    const gallery = rows[0].querySelector('[role="group"][aria-label="Image gallery"]')!;
    expect(Array.from(gallery.querySelectorAll('img'), img => img.getAttribute('src'))).toEqual([
      '/api/development/runs/run_1/items/it_2/attachments/1/image',
      '/api/development/runs/run_1/items/it_2/attachments/2/image',
    ]);
    expect(rows[1].textContent).toContain('Notes.md');
    expect(rows[2].querySelector('img')?.getAttribute('src'))
      .toBe('/api/development/runs/run_1/items/it_2/attachments/4/image');
  });

  it('lists what went with your message, and ends with the calls that wait in Approvals', async () => {
    const { el, squash } = await render((h) => {
      h.entries.set(
        conversation(
          [
            item(1, 'user', { text: 'Work on SUP-1182' }),
            item(2, 'user', {
              text: 'See the log',
              attachments: [
                { kind: 'file', name: 'error.log' },
                { kind: 'folder', name: '~/code/shared' },
              ],
            }),
            item(3, 'text', { text: 'I will check the log.' }),
          ],
          'edit',
          null,
        ),
      );
      h.calls.set([
        {
          id: 'ap_1',
          tool: 'sql_execute',
          connection: 'orders-db',
          env: 'dev',
          endpoint: 'default',
          client: 'claude-code',
          tokenLabel: null,
          requestedAt: '2026-10-22T12:28:00Z',
          expiresAt: '2026-10-22T12:33:00Z',
          status: 'pending',
          summary: 'UPDATE orders SET state = 1',
          decidedVia: null,
          decidedAt: null,
          commentPolicy: 'optional',
        },
      ]);
    });
    const bubbles = el.querySelectorAll('.gw-timeline__item--outgoing > .gw-timeline__content');
    expect(bubbles).toHaveLength(1);
    const bubble = bubbles[0];
    expect(squash(bubble.querySelector('.gw-timeline__title')?.textContent)).toBe('You');
    expect(bubble.querySelector('time')?.textContent).toBe('12:07');
    expect(bubble.querySelector('gw-chat-markdown')?.textContent?.trim()).toBe('See the log');
    const added = bubble.querySelector('[aria-label="Added to your message"]')!;
    expect(Array.from(added.querySelectorAll('li')).map((l) => squash(l.textContent))).toEqual([
      'error.log',
      '~/code/shared · read only',
    ]);
    const waiting = el.querySelector('#tk-waiting')!;
    expect(waiting.getAttribute('aria-current')).toBe('step');
    expect(squash(waiting.querySelector('.gw-timeline__title')!.textContent)).toBe(
      'Waiting for your approval',
    );
    expect(squash(waiting.querySelector('.gw-timeline__meta')!.textContent)).toBe(
      "Claude Code can't go on until you decide. A request you don't answer is denied when its timer runs out.",
    );
    expect(
      waiting
        .querySelector('[aria-label="Requests of this run in Approvals, 1"] a')!
        .getAttribute('href'),
    ).toBe('/approvals/ap_1');
    // The run is the agent's: its rows don't repeat who asked.
    expect(squash(waiting.querySelector('.gw-approval-request__title')!.textContent)).toBe(
      'sql_execute on orders-db environment dev',
    );
    expect(waiting.querySelector('time')!.textContent).toBe('12:28');
  });

  it('only says what waits when the page’s alert answers it, and leaves the rows of the calls to the stage’s card', async () => {
    const { el, settle, squash, titles, host } = await render((h) => {
      h.answeredAbove.set(true);
      h.entries.set(conversation(ITEMS, 'edit', null));
    });
    // The alert above has #tk-waiting and the answers.
    expect(el.querySelector('#tk-waiting')).toBeNull();
    expect(titles().at(-1)).toBe('Claude Code asks you');
    const asked = el.querySelector('[aria-current="step"]')!;
    expect(squash(asked.querySelector('gw-chat-markdown')!.textContent)).toBe('Retry 3 times or 5 times?');
    expect(asked.querySelector('.gw-alert, button')).toBeNull();

    host.entries.set(conversation([...ITEMS.slice(0, 6), PERMISSION], 'edit', null));
    await settle();
    const request = el.querySelector('[aria-current="step"]')!;
    expect(squash(request.querySelector('.gw-timeline__title')!.textContent)).toBe('Asks to run a command outside its worktree');
    expect(request.querySelector('code')!.textContent).toBe('curl https://billing.acme.example/health');
    expect(squash(request.textContent)).toContain("Claude Code can't go on until you decide.");
    expect(request.querySelector('[role="group"], button')).toBeNull();
    expect(request.hasAttribute('id')).toBe(false);

    host.entries.set(conversation(ITEMS.slice(0, 6), 'edit', null));
    host.calls.set([
      {
        id: 'ap_1', tool: 'sql_execute', connection: 'orders-db', env: 'dev', endpoint: 'default', client: 'claude-code',
        tokenLabel: null, requestedAt: '2026-10-22T12:28:00Z', expiresAt: '2026-10-22T12:33:00Z', status: 'pending',
        summary: 'UPDATE orders SET state = 1', decidedVia: null, decidedAt: null, commentPolicy: 'optional',
      },
    ]);
    await settle();
    const calls = el.querySelector('[aria-current="step"]')!;
    expect(squash(calls.querySelector('.gw-timeline__title')!.textContent)).toBe('Waiting for your approval');
    expect(squash(calls.querySelector('.gw-timeline__meta')!.textContent)).toBe(
      "1 request of this run is in Approvals. Claude Code can't go on until you decide.",
    );
    expect(calls.querySelector('time')!.textContent).toBe('12:28');
    expect(el.querySelector('[aria-label^="Requests of this run in Approvals"], #tk-waiting')).toBeNull();
  });

  it('shows the ticket and literal comment before the person decides', async () => {
    const requested = item(1, 'permission', {
      kind: 'mcp', state: 'waiting', title: 'Add a comment to PAY-42', command: 'A **draft**',
      options: [{ id: 'allow', kind: 'allow_once', label: 'Post comment' }],
    });
    const { el } = await render((h) => h.entries.set(conversation([requested], 'ask', null)));
    const waiting = el.querySelector('#tk-waiting')!;
    expect(waiting.querySelector('.gw-text-body')?.textContent).toBe('Add a comment to PAY-42');
    expect(waiting.querySelector('pre')?.textContent).toBe('A **draft**');
    expect(waiting.querySelector('button')?.textContent?.trim()).toBe('Post comment');
  });

  it('answers a question with one of its suggested answers', async () => {
    const { el, button, settle, squash, host } = await render();
    const asked = el.querySelector('#tk-waiting')!;
    expect(asked.getAttribute('aria-current')).toBe('step');
    // The question stands out: its text, the suggested answers and the hint in one callout.
    const callout = asked.querySelector('.gw-alert.gw-alert--warning')!;
    expect(squash(callout.textContent)).toBe('Retry 3 times or 5 times? 3 times 5 times Or write your own answer below.');
    // The answers stand in a column, a card each.
    const answers = () =>
      Array.from(el.querySelectorAll('.gw-alert ul[role="list"] > li.gw-card')).map((a) => squash(a.textContent));
    expect(answers()).toEqual(['3 times', '5 times']);
    expect(callout.querySelector('ul')!.getAttribute('aria-label')).toBe('Suggested answers from Claude Code');

    const question = {
      id: 'q', itemId: 'q', at: '2026-10-22T12:12:00Z', kind: 'question', text: 'Which one?', header: '', options: [],
      multiple: false, position: 0, count: 0,
    } as const;
    host.entries.set([{ ...question, state: 'waiting', answer: '' }]);
    await settle();
    expect(squash(el.querySelector('.gw-alert')!.textContent)).toBe('Which one? Write your answer below.');
    // The agent's own pick carries a badge, and the answer that goes back is the agent's text.
    host.entries.set([{
      ...question,
      options: [{ label: 'Now (Recommended)', description: 'Starts today' }, { label: 'Later', description: '' }],
      state: 'waiting',
      answer: '',
    }]);
    await settle();
    expect(answers()).toEqual(['Now Recommended Starts today', 'Later']);
    expect(el.querySelector('.gw-card .gw-badge')!.textContent).toBe('Recommended');
    // What an answer means stands under it and describes its button.
    const means = el.querySelectorAll('.gw-card__description');
    expect(Array.from(means).map((m) => [m.id, m.textContent])).toEqual([['tk-q-a0', 'Starts today']]);
    expect(button('Now Recommended').getAttribute('aria-describedby')).toBe('tk-q-a0');
    expect(button('Later').hasAttribute('aria-describedby')).toBe(false);
    button('Now Recommended').click();
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'q', 'Now (Recommended)');
    host.entries.set([{ ...question, state: 'answered', answer: 'The second' }]);
    await settle();
    expect(el.querySelector('.gw-alert')).toBeNull();
    expect(squash(el.querySelector('.gw-timeline__item')!.textContent)).toBe('Claude Code asked you Which one? Your answer The second 12:12');
    expect(el.querySelector('blockquote.gw-timeline__comment')!.textContent).toBe('The second');

    host.entries.set(conversation(ITEMS, 'edit', null));
    await settle();
    button('3 times').click();
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_7', '3 times');
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      title: 'Answer sent',
      body: 'Claude Code goes on with your answer.',
    });
  });

  it('shows a question’s header, its place and what each answer means', async () => {
    const asked = item(9, 'question', {
      text: 'Which database?',
      header: 'Database',
      choices: ['PostgreSQL', 'Redis'],
      descriptions: ['Relational, durable', ''],
      position: 1,
      count: 2,
      state: 'waiting',
    });
    const { el, button, settle, squash } = await render((h) =>
      h.entries.set(conversation([asked], 'edit', null)),
    );
    const waiting = el.querySelector('#tk-waiting')!;
    expect(squash(waiting.querySelector('.gw-timeline__meta')!.textContent)).toBe(
      'Database · Question 1 of 2',
    );
    const pg = button('PostgreSQL');
    expect(document.getElementById(pg.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Relational, durable',
    );
    expect(button('Redis').hasAttribute('aria-describedby')).toBe(false);
    pg.click();
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_9', 'PostgreSQL');
  });

  it('lets you pick several answers and sends them together, in the order offered', async () => {
    const asked = item(9, 'question', {
      text: 'Which checks?',
      choices: ['Lint', 'Tests', 'Docs'],
      descriptions: ['', 'Unit and integration', ''],
      multiple: true,
      state: 'waiting',
    });
    const { el, button, settle, host } = await render((h) =>
      h.entries.set(conversation([asked], 'edit', null)),
    );
    const boxes = Array.from(
      el.querySelectorAll<HTMLInputElement>('#tk-waiting input[type=checkbox]'),
    );
    expect(boxes.map((b) => el.querySelector(`label[for="${b.id}"]`)?.textContent)).toEqual([
      'Lint',
      'Tests',
      'Docs',
    ]);
    expect(document.getElementById(boxes[1].getAttribute('aria-describedby')!)?.textContent).toBe(
      'Unit and integration',
    );
    button('Send answers').click();
    await settle();
    expect(api['answer']).not.toHaveBeenCalled();

    boxes[2].click();
    boxes[1].click();
    await settle();
    button('Send answers').click();
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_9', 'Tests\nDocs');

    host.entries.set(
      conversation(
        [item(9, 'question', { ...asked.payload, state: 'answered', answer: 'Tests\nDocs' })],
        'edit',
        null,
      ),
    );
    await settle();
    expect(el.querySelector('.gw-timeline__comment')?.textContent).toBe('Tests, Docs');
  });

  it('keeps the picks of simultaneous questions separate when one is answered', async () => {
    const payload = { choices: ['Lint', 'Tests'], multiple: true, state: 'waiting' };
    const first = item(9, 'question', { ...payload, text: 'Which checks run locally?' });
    const second = item(10, 'question', { ...payload, text: 'Which checks run in CI?' });
    const { el, host, settle } = await render((h) =>
      h.entries.set(conversation([first, second], 'edit', null)),
    );
    const [local, ci] = el.querySelectorAll<HTMLElement>('.gw-alert');
    const localChecks = local.querySelectorAll<HTMLInputElement>('input');
    const ciChecks = ci.querySelectorAll<HTMLInputElement>('input');
    localChecks[0].click();
    await settle();
    expect(ciChecks[0].checked).toBe(false);
    expect(ci.querySelector('button')!.getAttribute('aria-disabled')).toBe('true');

    ciChecks[1].click();
    await settle();
    local.querySelector('button')!.click();
    await settle();
    expect(api['answer']).toHaveBeenCalledWith('run_1', 'it_9', 'Lint');
    const answered = item(9, 'question', { ...first.payload, state: 'answered', answer: 'Lint' });
    host.entries.set(conversation([answered, second], 'edit', null));
    await settle();
    expect(ciChecks[1].checked).toBe(true);
    ci.querySelector('button')!.click();
    await settle();
    expect(api['answer']).toHaveBeenLastCalledWith('run_1', 'it_10', 'Tests');
  });

  it('decides a request with the options the agent offered, and says a refusal as it comes', async () => {
    api['decide'].mockRejectedValueOnce(
      new ApiError('conflict', 409, { title: 'Already decided', detail: 'The request ended.' }),
    );
    const { el, button, settle } = await render((h) =>
      h.entries.set(conversation([...ITEMS.slice(0, 6), PERMISSION], 'edit', null)),
    );
    expect(el.querySelector('#tk-waiting')!.textContent).toContain(
      'Asks to run a command outside its worktree',
    );
    expect(el.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe(
      'Your decision on the request of Claude Code',
    );
    button('Allow once').click();
    await settle();
    expect(api['decide']).toHaveBeenCalledWith('run_1', 'it_8', 'allow_once');
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      tone: 'danger',
      title: 'Already decided',
    });
  });

  it('asks you to approve a plan with the modes to go on in, and says how you decided', async () => {
    const plan = (more: Record<string, unknown>) =>
      item(9, 'permission', {
        kind: 'switch_mode',
        options: [
          { id: 'approve-edit', label: 'Approve, edit in its worktree', kind: 'allow_once' },
          { id: 'approve-ask', label: 'Approve, ask me first', kind: 'allow_once' },
          { id: 'keep-planning', label: 'Keep planning', kind: 'reject_once' },
        ],
        ...more,
      });
    const { el, button, settle, squash, host } = await render((h) =>
      h.entries.set(conversation([plan({ state: 'waiting' })], 'plan', null)),
    );
    expect(squash(el.querySelector('#tk-waiting .gw-timeline__title')!.textContent)).toBe(
      'Asks you to approve its plan',
    );
    button('Approve, edit in its worktree').click();
    await settle();
    expect(api['decide']).toHaveBeenCalledWith('run_1', 'it_9', 'approve-edit');

    host.entries.set(
      conversation(
        [
          plan({
            state: 'denied',
            by: 'person',
            answer: 'Keep planning',
            message: 'Split the migration first',
          }),
        ],
        'plan',
        null,
      ),
    );
    await settle();
    expect(squash(el.querySelector('.gw-timeline__item')!.textContent)).toBe(
      'Asked you to approve its plan Sent back by you Your note: Split the migration first 12:14',
    );
  });

  it('shows the change a request would make, without line numbers of the file', async () => {
    const asked = item(9, 'permission', {
      kind: 'edit',
      state: 'waiting',
      paths: ['src/retry.ts'],
      detail: '@@ -1,2 +1,2 @@\n const tries = 3;\n-retry(tries);\n+retry(tries, backoff);',
      options: [
        { id: 'allow', label: 'Allow', kind: 'allow_once' },
        { id: 'deny', label: 'Deny', kind: 'reject_once' },
      ],
    });
    const { el, squash } = await render((h) => h.entries.set(conversation([asked], 'ask', null)));
    const diff = el.querySelector('#tk-waiting .gw-diff')!;
    expect(squash(diff.querySelector('.gw-diff__header')!.textContent)).toBe('src/retry.ts +1 −1');
    expect(
      Array.from(
        diff.querySelectorAll(
          '.gw-diff__line--del .gw-diff__text, .gw-diff__line--add .gw-diff__text',
        ),
      ).map((t) => t.textContent),
    ).toEqual(['retry(tries);', 'retry(tries, backoff);']);
    expect(
      Array.from(diff.querySelectorAll('.gw-diff__gutter')).every((g) => g.textContent === ''),
    ).toBe(true);
  });

  it('shows how a request ended: decided by you, denied by the mode, or not answered', async () => {
    const options = [
      { id: 'allow_always', label: 'Always allow', kind: 'allow_always' },
      { id: 'reject_once', label: 'Deny', kind: 'reject_once' },
    ];
    const decided = (seq: number, more: Record<string, unknown>) =>
      item(seq, 'permission', { kind: 'edit', options, ...more });
    const { el, squash } = await render((h) =>
      h.entries.set(
        conversation(
          [
            decided(1, { state: 'allowed', answer: 'Always allow' }),
            decided(2, { state: 'denied', by: 'mode' }),
            decided(3, { state: 'ended', reason: 'the run stopped' }),
          ],
          'ask',
          '2026-10-22T12:30:00Z',
        ),
      ),
    );
    const items = Array.from(el.querySelectorAll('.gw-timeline__item')).map((i) =>
      squash(i.textContent),
    );
    expect(items).toEqual([
      'Asked to change files Always allowed by you 12:06',
      'Asked to change files Denied by the mode 12:07',
      'Asked to change files Not answered: the run stopped 12:08',
      'Claude Code finished This turn ended without a final summary. 12:30',
    ]);
  });
});
