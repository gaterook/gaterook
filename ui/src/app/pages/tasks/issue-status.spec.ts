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

async function render(quickMoves?: IssueTransition[], current = issue) {
  const api = {
    issueTransitions: vi.fn<DevelopmentApi['issueTransitions']>().mockResolvedValue(quickMoves ?? [release, review]),
    transitionIssue: vi.fn<DevelopmentApi['transitionIssue']>().mockResolvedValue(release),
  };
  TestBed.configureTestingModule({
    imports: [GwIssueStatus],
    providers: [provideKitIcons(), { provide: DevelopmentApi, useValue: api }],
  });
  TestBed.inject(AriaDisabledGuard).install();
  const fixture = TestBed.createComponent(GwIssueStatus);
  fixture.componentRef.setInput('issue', current);
  fixture.componentRef.setInput('quickAction', !!quickMoves);
  fixture.componentRef.setInput('menuId', 'status-menu');
  const changed = vi.fn<(result: Promise<Issue | null>) => void>();
  fixture.componentInstance.changed.subscribe(changed);
  const root = fixture.nativeElement as HTMLElement;
  document.body.appendChild(root);
  await fixture.whenStable();
  const trigger = root.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
  const menu = root.querySelector<HTMLElement>('[role="menu"]')!;
  const items = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
  const next = () => root.querySelector<HTMLButtonElement>('.gw-btn-group button:not([aria-haspopup])');
  return { api, changed, fixture, trigger, menu, items, root, next };
}

describe('task status quick action', () => {
  const open: IssueTransition = { id: '1', status: 'Open', label: 'Reopen', statusCategory: 'new' };
  const progress: IssueTransition = { id: '2', status: 'Working', label: 'Start', statusCategory: 'indeterminate' };
  const qa: IssueTransition = { ...review, id: '3', status: 'Ready for QA' };

  it('skips missing stages, ignoring earlier and same-stage choices', async () => {
    const { api, next, changed } = await render([open, progress, release]);
    expect(next()?.textContent?.trim()).toBe('Move to Released');
    next()!.click();
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-13', '21', 'In Progress', 'Released');
    await expect(changed.mock.calls[0][0]).resolves.toMatchObject({ status: 'Released' });
  });

  it('refreshes the arrow menu and accepts a custom transition by ID with the keyboard', async () => {
    const { api, trigger: arrow, fixture, next, items, menu } = await render([release, review, progress], { ...issue, status: 'Open' });
    expect(next()?.textContent?.trim()).toBe('Move to Working');
    expect(arrow.getAttribute('aria-label')).toContain(issue.key);
    api.issueTransitions.mockResolvedValue([progress, qa]);
    key(arrow, 'ArrowUp');
    await fixture.whenStable();
    expect(items().map(item => item.dataset['value'])).toEqual(['2', '3']);
    expect(document.activeElement).toBe(items()[1]);
    items()[1].click();
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(arrow);
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY-13', '3', 'Open', 'Ready for QA');
  });

  it.each([
    { reason: 'two review statuses', moves: [review, qa, release] },
    { reason: 'two routes to one status', moves: [review, { ...review, id: '4', label: 'Other route' }] },
    { reason: 'no forward move', moves: [open, progress] },
    { reason: 'no moves', moves: [] },
    { reason: 'a completed issue', moves: [open], status: 'Done' },
  ])('keeps only the menu for $reason', async ({ status = issue.status, moves }) => {
    const { api, trigger: arrow, fixture, items, next } = await render(moves, { ...issue, status });
    expect(next()).toBeNull();
    expect(arrow.textContent).toContain('Change task status');
    arrow.click();
    await fixture.whenStable();
    expect(items().map(item => item.dataset['value'])).toEqual(moves.map(move => move.id));
    expect(api.transitionIssue).not.toHaveBeenCalled();
  });

  it('drops the previous suggestion on a failed read and retries on open', async () => {
    const { api, fixture, next, trigger, items } = await render([review]);
    expect(next()?.textContent).toContain('In review');
    api.issueTransitions.mockRejectedValueOnce(new Error('Offline'));
    fixture.componentRef.setInput('issue', { ...issue, key: 'PAY-14' });
    await fixture.whenStable();
    expect(next()).toBeNull();
    api.issueTransitions.mockResolvedValue([qa]);
    trigger.click();
    await fixture.whenStable();
    expect(api.issueTransitions).toHaveBeenLastCalledWith('tc_1', 'PAY-14');
    expect(items()[0].textContent).toContain('Ready for QA');
    expect(api.transitionIssue).not.toHaveBeenCalled();
  });

  it('reports a refused shortcut and lets the person retry through the menu', async () => {
    const { api, next, root, fixture, changed, trigger: arrow, items } = await render([review]);
    api.transitionIssue.mockRejectedValue(new ApiError('conflict', 409, { detail: 'Refresh the task.' }));
    next()!.click();
    await fixture.whenStable();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Refresh the task.');
    await expect(changed.mock.calls[0][0]).resolves.toBeNull();
    api.issueTransitions.mockResolvedValue([open]);
    arrow.click();
    await fixture.whenStable();
    expect(next()).toBeNull();
    expect(items()[0].textContent).toContain('Reopen');
  });
});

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
