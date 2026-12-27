import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { Account, Run, Share } from '../model';
import { TicketsStore } from '../tickets/tickets-store';
import { RunUsage } from './run-usage';
import { UsageDialog } from './usage-dialog';
import { UsagePage } from './usage-page';
import {
  UsageView,
  entriesOf,
  money,
  numbersOf,
  ownerLabel,
  ownersOf,
  priceOf,
  readingOf,
  resetOf,
  sharesOf,
  since,
  totalOf,
  usedSince,
  windowsOf,
} from './usage';

const NOW = new Date(2026, 11, 22, 10);
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const run = (id: string, over: Partial<Run> = {}): Run => ({
  id,
  title: 'Trace the sync',
  ticket: '',
  linked: '',
  project: '',
  agent: 'codex',
  account: 'codex-work',
  model: 'gpt',
  effort: '',
  mode: 'manual',
  status: 'In review',
  revision: 1,
  branch: '',
  base: '',
  repository: '',
  tokens: 0,
  updated: ago(5),
  ...over,
});
const work: Account = {
  id: 'codex-work',
  agent: 'codex',
  name: 'work@example.com',
  connected: true,
  limits: {
    fiveHour: { left: 81, reset: ago(-190), checked: ago(0) },
    weekly: { left: 9, checked: ago(0) },
  },
};
const claude: Account = { id: 'claude', agent: 'claude-desktop', name: 'Sam', limits: {} };

beforeEach(
  () => void vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] }),
);
afterEach(() => void vi.useRealTimers());

describe('Usage numbers', () => {
  it('keep a measured zero, a part of a cent and an estimate apart', () => {
    expect([0, 380_000, 1_104_500_000, 3_400].map(money)).toEqual([
      '$0.00',
      '$0.38',
      '$1,104.50',
      '$0.003',
    ]);
    expect(priceOf({ micros: 120_000, estimated: true })).toBe('≈$0.12');
    expect(priceOf(undefined)).toBe('');
  });
  it('add up only what was reported', () => {
    const counts = { input: 90, output: 10, cacheReads: 40 };
    const sum = (...runs: Run[]) => totalOf(entriesOf(runs));
    const total = sum(
      run('a', { tokens: 100, counts, cost: { micros: 4_000 } }),
      run('b', { tokens: 50, cost: { micros: 3_000, estimated: true } }),
      run('c', { tokens: 7 }),
      run('d'),
    );
    expect(total).toEqual({
      runs: 4,
      priced: 2,
      tokens: 157,
      input: 90,
      output: 10,
      estimated: 3_000,
      cost: { micros: 7_000, estimated: true, partial: true },
    });
    expect(sum(run('d'))).toMatchObject({ priced: 0, tokens: undefined, cost: undefined });
    // The price of one run can leave out some of its tokens.
    const part = run('a', { tokens: 9, cost: { micros: 0, partial: true } });
    expect(sum(part)).toMatchObject({
      priced: 0,
      cost: { micros: 0, estimated: false, partial: true },
    });
    // A run is priced once every account in it has a full price.
    const share = { agent: 'codex', model: 'gpt', tokens: 9, updated: ago(1) };
    const shares = [share, { ...share, account: 'second', cost: { micros: 5 } }];
    expect(sum(run('a', { shares }), run('b', { tokens: 1, cost: { micros: 2 } }))).toMatchObject({
      ...{ runs: 2, priced: 1, tokens: 19 },
      cost: { micros: 7, partial: true },
    });
  });
  it('belong to the days on which the tokens were used', () => {
    const updated = ago(2 * 1440);
    const counts = { input: 90, output: 10, cacheReads: 0 };
    const today = { tokens: 7, updated: ago(3) };
    const long: Share = {
      ...{ agent: 'codex', model: 'gpt', tokens: 100, counts, cost: { micros: 900 } },
      updated: today.updated,
      since: [{ tokens: 40, counts, cost: { micros: 300 }, updated }, today],
    };
    const from = (days: number, share = long) => usedSince(share, since(days, NOW));
    // Nobody knows yet what today cost, so the price of all days must not stand in for it.
    expect(from(1)).toMatchObject({ ...today, counts: undefined, cost: undefined });
    expect(from(3)).toMatchObject({ tokens: 40, cost: { micros: 300 }, updated: today.updated });
    // The days before the last week are no part of it either.
    expect(from(7)).toMatchObject({ tokens: 40, cost: { micros: 300 } });
    const short = { ...long, since: undefined, updated };
    expect([1, 3].map((days) => from(days, short))).toEqual([undefined, short]);
    // A run that was only edited or merged since has used nothing since.
    const [edited] = sharesOf(run('a', { tokens: 5, used: updated, updated: ago(1) }));
    expect(edited.updated).toBe(updated);
  });
  it('tell two accounts with one name apart', () => {
    const twin = { ...work, id: 'codex-second', limits: {} };
    const owners = ownersOf([work, twin, claude], [run('a', { account: 'lost' }), run('b')]);
    expect([...owners].map(([id, owner]) => [id, ownerLabel(owner)])).toEqual([
      ['codex-work', 'Codex · work@example.com'],
      ['codex-second', 'Codex · work@example.com (2)'],
      ['claude', 'Claude Desktop · Sam'],
      ['lost', 'Codex · Unnamed account'],
    ]);
  });
  it('say when a plan starts again, and nothing about a window that has ended', () => {
    const at = (minutes: number) => resetOf({ left: 1, checked: '', reset: ago(-minutes) }, +NOW);
    expect([132, 38, 0.2, 60].map(at)).toEqual(['in 2h 12m', 'in 38m', 'in 1m', 'in 1h 0m']);
    expect([3 * 1440 - 60, 9 * 1440].map(at)).toEqual(['Fri, 09:00', 'Dec 31, 10:00']);
    expect(resetOf({ left: 1, checked: '' }, +NOW)).toBe('');
    const past = { fiveHour: { left: 3, checked: ago(400), reset: ago(1) } };
    expect(windowsOf(past, +NOW).map((w) => w.left)).toEqual([undefined, undefined]);
    expect(windowsOf(work.limits, +NOW).map((w) => [w.short, w.left, w.reset])).toEqual([
      ['5h', 81, 'in 3h 10m'],
      ['7d', 9, ''],
    ]);
    const read = (minutes: number) =>
      readingOf({ weekly: { left: 1, checked: ago(minutes) } }, +NOW);
    expect([0, 14, 20].map(read)).toEqual(['', '', '20m ago']);
    expect(readingOf({}, +NOW)).toBe('');
  });
  it('count days from midnight and runs within their ticket', () => {
    expect(since(1, NOW)).toBe(+new Date(2026, 11, 22));
    expect(since(7, NOW)).toBe(+new Date(2026, 11, 16));
    const runs = [run('a', { ticket: 't' }), run('b'), run('c', { ticket: 't' }), run('d')];
    expect([...numbersOf(runs).values()]).toEqual([1, 1, 2, 1]);
  });
});

describe('Usage page', () => {
  const issue = { ticket: 'j.1', title: 'PAY-1 · Costs · again' };
  const runs = [
    run('first', {
      ...issue,
      tokens: 1200,
      counts: { input: 1000, output: 200, cacheReads: 0 },
      cost: { micros: 270_000, estimated: true },
      usage: { contextLeft: 16_000, contextSize: 200_000 },
    }),
    run('chat', { agent: 'claude-desktop', account: 'claude', updated: ago(2 * 1440) }),
    run('second', { ...issue, tokens: 300, updated: ago(1) }),
    run('old', { tokens: 999, updated: ago(8 * 1440) }),
  ];
  const allows = vi.fn((_ticket: string) => true);

  function show(over: { runs?: Run[]; byRun?: boolean; accounts?: Account[] } = {}) {
    TestBed.configureTestingModule({
      providers: [
        workspaceIcons(),
        { provide: TicketsStore, useValue: { allows, known: () => undefined } },
      ],
    });
    const fixture = TestBed.createComponent(UsagePage);
    const opened: string[] = [];
    fixture.componentInstance.open.subscribe((r) => opened.push(r.id));
    fixture.componentRef.setInput('runs', over.runs ?? runs);
    fixture.componentRef.setInput('accounts', over.accounts ?? [work, claude]);
    fixture.componentRef.setInput('byRun', over.byRun ?? false);
    document.body.append(fixture.nativeElement);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const texts = (selector: string) =>
      [...host.querySelectorAll(selector)].map((el) => el.textContent!.replace(/\s+/g, ' ').trim());
    return { fixture, host, texts, opened };
  }
  const pick = (host: HTMLElement, id: string, value: string) => {
    const select = host.querySelector<HTMLSelectElement>('#' + id)!;
    select.value = value;
    select.dispatchEvent(new Event('change'));
  };
  afterEach(() => {
    document.body.replaceChildren();
    allows.mockImplementation(() => true);
    history.replaceState(null, '', location.pathname);
  });

  it('sums a week for each account, and leads from an account to its runs', () => {
    const { host, texts } = show();
    expect(texts('.gw-stat')).toEqual([
      'Cost · USD ≈$0.27 $0.27 estimated',
      'Total tokens 1,500 1K in · 200 out',
      'Runs 3 1 of 3 priced',
    ]);
    expect(texts('#usage-account option')).toEqual([
      'All accounts',
      'Claude Desktop · Sam',
      'Codex · work@example.com',
    ]);
    expect(texts('.studio-usage-row')).toEqual([
      'Codexwork@example.com · 2 runs 5-hour81%in 3h 10m Weekly9%Reset not reported 1,500 tokens ≈$0.27 Partial',
      'Claude DesktopSam · 1 run — — — tokens —',
    ]);
    const levels = [...host.querySelectorAll('[role=meter]')].map((el) => [
      el.getAttribute('aria-label'),
      el.getAttribute('aria-valuenow'),
      el.getAttribute('data-level'),
    ]);
    expect(levels).toEqual([
      ['5-hour remaining', '81', ''],
      ['Weekly remaining', '9', 'critical'],
    ]);
    host.querySelector<HTMLElement>('.studio-usage-row')!.click();
    expect(location.hash).toBe('#usage/runs');
    expect(TestBed.inject(UsageView).account()).toBe('codex-work');
  });
  it('shows the same Astra estimate for the account and all runs with prices', () => {
    const astra = Array.from({ length: 15 }, (_, i) =>
      run('astra-' + i, {
        model: i % 2 ? '' : 'gpt-6.3-astra',
        tokens: 4_700_000,
        counts: { input: 4_600_000, cacheReads: 4_500_000, output: 100_000 },
        cost: { micros: 6_600_000, estimated: true },
      }),
    );
    astra.push(run('total-only', { model: 'gpt-6.3-astra', tokens: 100_000 }));
    const missing = ['a', 'b', 'b'].map((account, i) =>
      run('silent-' + i, { agent: 'antigravity', account }),
    );
    const { texts, fixture, host } = show({ runs: [...astra, ...missing] });
    expect(texts('.gw-stat')[0]).toBe('Cost · USD ≈$99.00 $99.00 estimated');
    expect(texts('.gw-stat')[2]).toBe('Runs 19 15 of 19 priced');
    expect(texts('.studio-usage-row')[0]).toContain('70,600,000 tokens ≈$99.00 Partial');
    pick(host, 'usage-account', 'codex-work');
    fixture.detectChanges();
    expect(texts('.gw-stat')[2]).toBe('Runs 16 15 of 16 priced');
    fixture.componentRef.setInput('byRun', true);
    fixture.detectChanges();
    expect(texts('.studio-usage-row')).toHaveLength(16);
    expect(texts('.studio-usage-row').filter((row) => row.includes('≈$6.60'))).toHaveLength(15);
  });
  it('combines Codex estimates with reported prices and keeps unpriced runs separate', () => {
    const { texts, host, fixture } = show({
      runs: [
        run('estimated', { tokens: 1_010_000, cost: { micros: 1_010_000, estimated: true } }),
        run('reported', { tokens: 200, cost: { micros: 90_000 } }),
        run('unknown', { agent: 'antigravity', account: 'other' }),
      ],
    });
    expect(texts('.gw-stat')[0]).toBe('Cost · USD ≈$1.10 $1.01 estimated');
    expect(texts('.gw-stat')[2]).toBe('Runs 3 2 of 3 priced');
    const rows = texts('.studio-usage-row');
    expect(rows[0]).toContain('1,010,200 tokens ≈$1.10');
    expect(rows[1]).toContain('— tokens —');
    pick(host, 'usage-account', 'codex-work');
    fixture.detectChanges();
    expect(texts('.gw-stat')[2]).toBe('Runs 2 2 of 2 priced');
    expect(texts('.studio-usage-row')).toEqual([rows[0]]);
  });
  it('lists the runs of a selection, the latest first', () => {
    const { fixture, host, texts, opened } = show({ byRun: true });
    expect(texts('.studio-usage-row').map((text) => text.replace(/ tokens.*/, ''))).toEqual([
      'Costs · againPAY-1 · Run 2 · 1m Codexwork@example.com — 300',
      'Costs · againPAY-1 · Run 1 · 5m Codexwork@example.com Context8%16K left 1,200',
      'Trace the syncQuick chat · Run 1 · 2d Claude DesktopSam — —',
    ]);
    host.querySelectorAll<HTMLElement>('.studio-usage-row')[1].click();
    expect(opened).toEqual(['first']);
    pick(host, 'usage-days', '1');
    fixture.detectChanges();
    expect(texts('.studio-usage-row')).toHaveLength(2);
    pick(host, 'usage-account', 'claude');
    fixture.detectChanges();
    expect(texts('.gw-empty')).toEqual([
      'No usage yet Try another account or a longer period. Clear filters',
    ]);
    host.querySelector<HTMLElement>('#usage-reset')!.click();
    fixture.detectChanges();
    expect(document.activeElement?.id).toBe('usage-account');
    expect(host.querySelector<HTMLSelectElement>('#usage-days')!.value).toBe('7');
    expect(host.querySelector<HTMLSelectElement>('#usage-account')!.value).toBe('');
    expect(texts('.studio-usage-row')).toHaveLength(3);
  });
  it('counts a long run with the chosen days alone, and an edit is no usage', () => {
    const since = [
      { tokens: 700, cost: { micros: 700_000 }, updated: ago(4 * 1440) },
      { tokens: 200, cost: { micros: 150_000, partial: true }, updated: ago(3) },
    ];
    const { fixture, host, texts } = show({
      runs: [
        run('long', { tokens: 5000, cost: { micros: 9_000_000 }, used: ago(3), since }),
        run('edited', { tokens: 40, used: ago(2 * 1440) }),
      ],
      byRun: true,
    });
    const rows = () => texts('.studio-usage-row').map((text) => text.replace(/.*—/, ''));
    expect(texts('.gw-stat')).toEqual([
      'Cost · USD $0.70 Reported by agent',
      'Total tokens 740 Split not reported',
      'Runs 2 1 of 2 priced',
    ]);
    expect(rows()).toEqual([' 700 tokens $0.70', '']);
    pick(host, 'usage-days', '1');
    fixture.detectChanges();
    expect(texts('.gw-stat')).toEqual([
      'Cost · USD $0.15 Reported by agent',
      'Total tokens 200 Split not reported',
      'Runs 1 0 of 1 priced',
    ]);
    expect(rows()).toEqual([' 200 tokens $0.15 Partial']);
  });
  it('hides the name of a ticket that the person may no longer see', () => {
    allows.mockImplementation((ticket) => !ticket);
    const { host, texts } = show({ byRun: true });
    expect(texts('.studio-usage-row')[0]).toMatch(/^Unavailable task1m Codex/);
    expect(host.innerHTML).not.toMatch(/PAY-1|Costs · again/);
  });
  it('drops the limits of an account that is not connected, and says when they are old', () => {
    const { fixture, texts } = show();
    fixture.componentRef.setInput('accounts', [{ ...work, connected: false, limits: {} }]);
    fixture.detectChanges();
    expect(texts('[role=meter]')).toEqual([]);
    const weekly = { left: 40, checked: ago(30) };
    fixture.componentRef.setInput('accounts', [{ ...work, limits: { weekly } }]);
    fixture.detectChanges();
    expect(texts('.studio-usage-tabs .gw-toolbar__end')).toEqual([
      'Quotas read 30m ago · Reset times below',
    ]);
  });
  it('counts a run for every account that worked in it, and only once in the totals', () => {
    const shared = run('shared', {
      agent: 'claude-desktop',
      account: 'claude',
      tokens: 160,
      shares: [
        { ...work, account: 'codex-work', model: 'gpt', tokens: 100, updated: ago(2 * 1440) },
        {
          ...{ agent: 'claude-desktop', account: 'claude', model: 'opus', tokens: 60 },
          ...{ updated: ago(3), cost: { micros: 500_000, estimated: true } },
        },
      ],
      usage: { contextLeft: 50, contextSize: 100 },
    });
    const { fixture, host, texts } = show({ runs: [shared, run('own', { tokens: 5 })] });
    expect(texts('.gw-stat').slice(1)).toEqual([
      'Total tokens 165 Split not reported',
      'Runs 2 0 of 2 priced',
    ]);
    expect(texts('.studio-usage-row')).toEqual([
      expect.stringMatching(/^Claude DesktopSam · 1 run .* 60 tokens ≈\$0\.50$/),
      expect.stringMatching(/^Codexwork@example\.com · 2 runs .* 105 tokens —$/),
    ]);
    fixture.componentRef.setInput('byRun', true);
    fixture.detectChanges();
    const rows = () => texts('.studio-usage-row').map((text) => text.replace(/ tokens.*/, ''));
    // The context belongs to the account that works on the run now.
    expect(rows()).toEqual([
      'Trace the syncQuick chat · Run 1 · 3m Claude DesktopSam Context50%50 left 60',
      'Trace the syncQuick chat · Run 1 · 5m Codexwork@example.com — 5',
      'Trace the syncQuick chat · Run 1 · 2d Codexwork@example.com — 100',
    ]);
    pick(host, 'usage-days', '1');
    fixture.detectChanges();
    expect(rows()).toHaveLength(2);
  });
  it('has nothing to filter before the first run', () => {
    const { host, texts } = show({ runs: [] });
    expect(host.querySelector('select, [role=tablist], dl')).toBeNull();
    expect(texts('.gw-toolbar__end a, .gw-empty a')).toEqual(['AI apps', 'New chat']);
    expect(host.querySelector('#usage-results')!.hasAttribute('role')).toBe(false);
  });
});

describe('Run usage', () => {
  const measured = run('r', {
    ticket: 'j.1',
    title: 'PAY-1 · Costs',
    tokens: 52_840,
    counts: { input: 48_720, output: 4_120, cacheReads: 34_120 },
    cost: { micros: 380_000 },
    usage: { contextLeft: 152_000, contextSize: 200_000 },
  });
  const allows = vi.fn((_ticket: string) => true);
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        workspaceIcons(),
        { provide: TicketsStore, useValue: { allows, known: () => undefined } },
      ],
    });
  });
  afterEach(() => {
    document.body.replaceChildren();
    allows.mockImplementation(() => true);
  });
  const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();

  it('sums up the context, the plan, the tokens and the price under the message field', () => {
    const fixture = TestBed.createComponent(RunUsage);
    fixture.componentRef.setInput('run', measured);
    fixture.componentRef.setInput('limits', work.limits);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('button') as HTMLElement;
    expect(text(button)).toBe('152K left 5h 81% 7d 9% 52.8K tokens $0.38');
    expect(button.getAttribute('aria-label')).toBe(
      'Run usage · 76% context left (152,000 of 200,000 tokens) · 81% of 5-hour quota left · ' +
        '9% of weekly quota left · 52,840 tokens · $0.38',
    );
    const [five, weekly] = button.querySelectorAll('.studio-short-quota');
    expect(five.classList.contains('gw-fg-brand')).toBe(false);
    expect(weekly.classList.contains('gw-fg-danger')).toBe(true);
    expect(weekly.querySelectorAll('circle')[1].getAttribute('stroke-dasharray')).toBe('9 100');
    const early = { ...measured, cost: { micros: 380_000, estimated: true, partial: true } };
    fixture.componentRef.setInput('run', early);
    fixture.detectChanges();
    expect(text(button)).toMatch(/ ≈\$0\.38$/);
    expect(button.title).toMatch(/ tokens · ≈\$0\.38 \(partial\)$/);
    fixture.componentRef.setInput('run', run('r'));
    fixture.componentRef.setInput('limits', {});
    fixture.detectChanges();
    expect(text(button)).toBe('Context —');
    expect(button.title).toBe('Run usage · Context not reported');
  });
  it('counts under the message field only what the account that goes on has used', () => {
    const { usage: _usage, ...left } = measured;
    const next = { agent: 'claude-desktop', model: '', effort: '' };
    const codex = { agent: 'codex', account: 'codex-work', model: 'gpt', updated: ago(9) };
    const cursor = { ...codex, agent: 'cursor', account: 'cursor-work', model: 'grok', tokens: 70 };
    const shares = [{ ...codex, tokens: 52_840, cost: { micros: 380_000 } }];
    const line = (over: Partial<Run>) => {
      const fixture = TestBed.createComponent(RunUsage);
      fixture.componentRef.setInput('run', { ...left, unmeasured: true, ...over });
      fixture.detectChanges();
      const button = fixture.nativeElement.querySelector('button') as HTMLElement;
      return [text(button), button.title];
    };
    const none = ['Context —', 'Run usage · Context not reported'];
    // Another app is picked while Codex still works, and then takes over without a report.
    expect(line({ next, nextAccount: 'claude' })).toEqual(none);
    expect(line({ agent: 'cursor', account: 'cursor-work', shares })).toEqual(none);
    expect(line({ agent: 'cursor', account: 'cursor-work', shares: [...shares, cursor] })[0]).toBe(
      'Context — 70 tokens',
    );
    // Codex is back, and what it used before counts again.
    expect(line({ shares: [...shares, cursor] })[0]).toBe('Context — 52.8K tokens $0.38');
  });
  function window(over: Partial<Run> = {}, inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(UsageDialog);
    const r = { ...measured, ...over };
    const modelLabel = (_agent: string, model: string) => model.toUpperCase();
    const all = { run: r, runs: [run('x', { ticket: 'j.1' }), r], accounts: [work], modelLabel };
    for (const [name, value] of Object.entries({ ...all, ...inputs }))
      fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    const dialog = fixture.nativeElement.querySelector('dialog') as HTMLElement;
    return { dialog, body: text(dialog.querySelector('.gw-dialog__body'))! };
  }
  it('shows every reported number and what is missing', () => {
    const { dialog, body } = window();
    expect(text(dialog.querySelector('.gw-dialog__description'))).toBe('PAY-1 · Run 2 · Costs');
    expect(body).toContain('Codex · work@example.comGPT 52,840 tokens Reported · USD$0.38');
    expect(body).toContain('Input 48,720 Output 4,120 Cache reads 34,120 Cache writes —');
    expect(body).toContain('Context window76% left152,000 of 200,000 tokens available');
    expect(body).toContain('5-hour81% leftResets in 3h 10m Weekly9% leftReset time not reported');
    expect(dialog.querySelector('footer a')?.getAttribute('href')).toBe('#usage');
    const partial = window({ cost: { micros: 1_000, estimated: true, partial: true } }).body;
    expect(partial).toContain('Estimated · USD · Partial$0.001');
  });
  it('waits for the first report of another model', () => {
    const { body } = window(
      { usage: undefined, unmeasured: true, previous: { model: 'old' } },
      { accounts: [] },
    );
    expect(body).toContain('Codex · Unnamed accountOLD 52,840 tokens');
    expect(body).toContain('The totals above are from before the switch.');
    expect(body).not.toContain('Context window');
    expect(body).toContain('No current quota reported by this account.');
    const none = window({ usage: undefined, counts: undefined, cost: undefined, tokens: 0 }).body;
    expect(none).toContain('Tokens not reported No price reported');
    expect(none).toContain('Context window · Not reported');
  });
  it('keeps the accounts of a run apart, with the limits of the one that goes on', () => {
    const share = { agent: 'claude-desktop', account: 'claude', model: 'opus', updated: ago(9) };
    const first = { ...share, tokens: 100, cost: { micros: 500_000, estimated: true } };
    const second = { ...first, agent: 'codex', account: 'codex-work', model: 'gpt', tokens: 7 };
    const accounts = [work, claude];
    const { dialog, body } = window(
      { shares: [first, { ...second, cost: undefined }] },
      { accounts },
    );
    const cards = [...dialog.querySelectorAll('.gw-card')].map(text);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain('Codex · work@example.comGPT 7 tokens No price reported');
    expect(cards[1]).toContain('Claude Desktop · SamOPUS 100 tokens Estimated · USD$0.50');
    expect(body.match(/Cache reads and writes are included/g)).toHaveLength(1);
    expect(body).toMatch(
      /Context window76% left.*Plan limits Codex · work@example\.com 5-hour81% left.*Also used in this run Claude Desktop/,
    );
    expect(window().body).not.toContain('Also used in this run');
    // The next app has said nothing yet, and its plan is the one that counts now.
    const next = { agent: 'claude-desktop', model: '', effort: '' };
    const picked = window(
      { next, nextAccount: 'claude', usage: undefined, unmeasured: true },
      { accounts },
    ).body;
    expect(picked).toMatch(/^Claude Desktop · Sam Tokens not reported No price reported/);
    expect(picked).toContain('Context window · Not reported');
    expect(picked).not.toContain('from before the switch');
    expect(picked).toContain('Plan limits Claude Desktop · Sam No current quota reported');
    expect(picked).toContain(
      'Also used in this run Codex · work@example.comGPT 52,840 tokens Reported · USD$0.38',
    );
    // It has worked in the run before.
    const back = window(
      { next, nextAccount: 'claude', usage: undefined, unmeasured: true, shares: [first] },
      { accounts },
    ).body;
    expect(back).toMatch(/^Claude Desktop · SamOPUS 100 tokens/);
    expect(back).toContain('Waiting for context data from the selected model.');
  });
  it('leads from the usage page to the run, unless its ticket is closed to the person', () => {
    const link = (dialog: HTMLElement) => dialog.querySelector('footer a')?.getAttribute('href');
    expect(link(window({}, { away: true }).dialog)).toBe('#task/j.1/r');
    allows.mockImplementation(() => false);
    const { dialog } = window({}, { away: true });
    expect(link(dialog)).toBeUndefined();
    expect(dialog.textContent).toContain('Unavailable task');
    expect(dialog.textContent).not.toMatch(/PAY-1|Costs/);
  });
});
