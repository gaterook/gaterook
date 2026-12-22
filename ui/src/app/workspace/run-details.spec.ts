import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import { RunDetails } from './run-details';
import { TicketsStore, type Issue } from './tickets/tickets-store';

const issue: Issue = {
  id: 'b.10001',
  source: 'jira',
  scope: 'PAY',
  key: 'PAY-318',
  title: 'Show the refund reason',
  description: 'Support cannot see why a refund was made.',
  status: 'To do',
  type: 'Story',
  phase: 'todo',
  revision: '1',
};

describe('Details of a chat with a linked task', () => {
  let limited: { limited?: string };
  const get = vi.fn();
  beforeEach(() => {
    limited = {};
    get.mockReset().mockResolvedValue({ value: issue });
    window.workspace = {
      'integration.status': async () => ({
        value: [
          {
            id: 'b',
            provider: 'jira',
            host: 'example.atlassian.net',
            account: 'demo',
            scopes: ['PAY'],
            checked: '',
            pending: false,
            ...limited,
          },
        ],
      }),
      'issue.list': async () => ({ value: { issues: [], partial: false } }),
      'issue.get': get,
    };
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    delete window.workspace;
  });

  it('loads the description by itself when a limit ends', async () => {
    const store = TestBed.inject(TicketsStore);
    limited = { limited: new Date(Date.now() + 60_000).toISOString() };
    await store.refresh();
    const fixture = TestBed.createComponent(RunDetails);
    fixture.componentRef.setInput('issueID', issue.id);
    const text = () => {
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    };
    expect(text()).toContain('The description then loads by itself.');
    expect(text()).toMatch(/Jira limits requests until \d+:\d\d\s[AP]M\./);
    expect(get).not.toHaveBeenCalled();
    limited = {};
    store.changed();
    await vi.waitFor(() => expect(text()).toContain('Support cannot see why'));
    expect(text()).not.toContain('limits requests');
    expect(get).toHaveBeenCalledOnce();
  });
});
