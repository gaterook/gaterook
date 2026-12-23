import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalRequestCard } from './approval-request';
import { workspaceIcons } from './icons';
import type { ApprovalRequest } from './model';
import { minutesLeft } from './time-left';

const now = Date.parse('2026-01-01T00:00:00Z');
const after = (seconds: number) => new Date(now + seconds * 1000).toISOString();
const change: ApprovalRequest = {
  id: 'Q1',
  connection: 'orders-dev',
  tool: 'sql_execute',
  change: true,
  deadline: after(285),
  environment: 'dev',
  endpoint: 'default',
  policy: 'Writes on orders-dev require approval.',
  language: 'sql',
  text: "UPDATE orders SET status = 'cancelled'\nWHERE id = 48213;",
};

describe('Approval request', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now });
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  function show(over: Partial<ApprovalRequest> = {}) {
    const fixture = TestBed.createComponent(ApprovalRequestCard);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    fixture.componentRef.setInput('agent', 'Codex');
    fixture.componentRef.setInput('request', { ...change, ...over });
    fixture.detectChanges();
    const text = (selector: string) =>
      host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    const notes = () =>
      Array.from(host.querySelectorAll('.gw-card__body > p'), (p) => p.textContent!.trim());
    return { fixture, host, text, notes };
  }

  it('shows the exact action and leaves the decision to GRAI', () => {
    const { fixture, host, text, notes } = show();
    expect(host.getAttribute('aria-labelledby')).toBe(host.querySelector('h2')!.id);
    expect(text('h2')).toBe('Codex wants to change orders-dev environment dev');
    expect(host.querySelector('.gw-env')!.className).toBe('gw-env gw-env--dev');
    expect(text('.gw-card__description')).toBe('Writes on orders-dev require approval.');
    expect(host.querySelector('pre')!.textContent).toBe(change.text);
    expect(text('gw-code-block')).toContain('sql_execute · endpoint default');
    expect(notes()).toEqual([]);
    expect(text('footer')).toContain(
      'You decide in GRAI. A reply here doesn’t approve the change.',
    );
    // Nothing here approves or declines it.
    expect(host.querySelector('button')).toBeNull();
    const links = Array.from(host.querySelectorAll('a'), (a) => [
      a.textContent!.trim(),
      a.getAttribute('href'),
    ]);
    expect(links).toEqual([['Review in GRAI', '#grai/request/Q1']]);
    // The time runs down while the card is on screen.
    const left = () => text('.gw-approval-request__countdown-text');
    expect(left()).toBe('Auto-deny in 4 min');
    expect(host.querySelector('time')!.getAttribute('datetime')).toBe(change.deadline);
    vi.advanceTimersByTime(50_000);
    fixture.detectChanges();
    expect(left()).toBe('Auto-deny in 3 min');
  });

  it('names the tool of any other action', () => {
    const { text, host } = show({
      change: undefined,
      tool: 'ssh_exec',
      connection: 'prod-vm',
      environment: 'prod',
      language: 'shell',
      text: 'systemctl restart orders',
      deadline: undefined,
      policy: undefined,
    });
    expect(text('h2')).toBe('Codex wants to run ssh_exec on prod-vm environment prod');
    expect(text('footer')).toContain('A reply here doesn’t approve the action.');
    expect(host.querySelector('time, .gw-card__description')).toBeNull();
  });

  it('says what only GRAI can show', () => {
    expect(show({ partial: true, unusual: true, more: 2 }).notes()).toEqual([
      'GRAI shows more of this action.',
      'The text has hidden or misleading characters. GRAI marks them.',
      '2 more requests wait for you.',
    ]);
    const { host, notes } = show({ text: undefined, more: 1 });
    expect(host.querySelector('gw-code-block')).toBeNull();
    expect(notes()).toEqual(['GRAI shows the exact action.', '1 more request waits for you.']);
    expect(show({ altered: true, partial: true }).notes()).toEqual([
      'This request changed after the agent made it. You can only decline it.',
    ]);
  });
});

it('never promises more time than there is', () => {
  const left = (seconds: number) => minutesLeft(after(seconds), now);
  expect([600, 599, 61, 60].map(left)).toEqual(['10 min', '9 min', '1 min', '1 min']);
  expect([59, 0, -30].map(left)).toEqual(Array(3).fill('less than a minute'));
});
