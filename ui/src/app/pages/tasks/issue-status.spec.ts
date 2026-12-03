import { TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, Issue, IssueTransition } from '../../core/api/development.api';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { GwIssueStatus } from './issue-status';

const issue: Issue = {
  connectionId: 'tc_1', key: 'PAY-13', title: 'Update receipt', status: 'In Progress',
  priority: null, assignee: null, url: 'https://example.atlassian.net/browse/PAY-13', updatedAt: null,
};
const release: IssueTransition = { id: '21', status: 'Released', label: 'Publish', statusCategory: 'done' };
const review: IssueTransition = { id: '55', status: 'In review', label: 'Request review', statusCategory: 'indeterminate' };

function key(element: Element, key: string): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

async function render() {
  const api = {
    issueTransitions: vi.fn<DevelopmentApi['issueTransitions']>().mockResolvedValue([release, review]),
    transitionIssue: vi.fn<DevelopmentApi['transitionIssue']>().mockResolvedValue(release),
  };
  TestBed.configureTestingModule({
    imports: [GwIssueStatus],
    providers: [provideKitIcons(), { provide: DevelopmentApi, useValue: api }],
  });
  TestBed.inject(AriaDisabledGuard).install();
  const fixture = TestBed.createComponent(GwIssueStatus);
  fixture.componentRef.setInput('issue', issue);
  fixture.componentRef.setInput('menuId', 'status-menu');
  const changed = vi.fn<(result: Promise<Issue | null>) => void>();
  fixture.componentInstance.changed.subscribe(changed);
  const root = fixture.nativeElement as HTMLElement;
  document.body.appendChild(root);
  await fixture.whenStable();
  const trigger = root.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
  const menu = root.querySelector<HTMLElement>('[role="menu"]')!;
  const items = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
  return { api, changed, fixture, trigger, menu, items, root };
}

describe('inline issue status', () => {
  it('gets fresh choices on open, supports keyboard selection and sends the chosen workflow ID once', async () => {
    const { api, changed, fixture, trigger, menu, items } = await render();
    expect(api.issueTransitions).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-label')).toContain('PAY-13, In Progress');
    key(trigger, 'ArrowUp');
    await fixture.whenStable();
    expect(api.issueTransitions).toHaveBeenCalledWith('tc_1', 'PAY-13');
    expect(document.activeElement).toBe(items()[1]);
    key(items()[1], 'Escape');
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    await fixture.whenStable();

    api.issueTransitions.mockResolvedValueOnce([release]);
    trigger.click();
    await fixture.whenStable();
    expect(items()).toHaveLength(1);
    expect(items()[0].textContent).toContain('Publish');
    expect(document.activeElement).toBe(items()[0]);
    let accept!: (result: IssueTransition) => void;
    api.transitionIssue.mockImplementation(() => new Promise(resolve => { accept = resolve; }));
    items()[0].click();
    await fixture.whenStable();
    trigger.click();
    expect(menu.hidden).toBe(true);
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-13', '21', 'In Progress', 'Released');
    expect(changed).toHaveBeenCalledOnce();
    expect(trigger.textContent).toContain('In Progress');
    // The list may switch tabs before the tracker accepts the move.
    fixture.destroy();
    accept(release);
    await expect(changed.mock.calls[0][0]).resolves.toEqual({ ...issue, status: 'Released', statusCategory: 'done' });
  });

  it('keeps the old status when the provider rejects the move and reports the reason', async () => {
    const { api, changed, fixture, trigger, items, root } = await render();
    api.transitionIssue.mockRejectedValue(new ApiError('conflict', 409, { detail: 'Sync tickets and try again.' }));
    trigger.click();
    await fixture.whenStable();
    items()[0].click();
    await fixture.whenStable();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Sync tickets and try again.');
    expect(changed).toHaveBeenCalledOnce();
    await expect(changed.mock.calls[0][0]).resolves.toBeNull();
    expect(trigger.textContent).toContain(issue.status);
    expect(trigger.getAttribute('aria-disabled')).toBeNull();
  });

  it('shows rejected reads and empty workflows without offering a write', async () => {
    const { api, fixture, trigger, menu, items } = await render();
    api.issueTransitions.mockRejectedValueOnce(new ApiError('unprocessable', 422, { detail: 'Reconnect this tracker.' }));
    trigger.click();
    await fixture.whenStable();
    expect(menu.textContent).toContain('Reconnect this tracker.');
    expect(items()).toHaveLength(0);
    key(document.activeElement!, 'Escape');
    await fixture.whenStable();
    api.issueTransitions.mockResolvedValueOnce([]);
    trigger.click();
    await fixture.whenStable();
    expect(menu.textContent).toContain('No status changes available');
    expect(items()).toHaveLength(0);
    expect(api.transitionIssue).not.toHaveBeenCalled();
  });
});
