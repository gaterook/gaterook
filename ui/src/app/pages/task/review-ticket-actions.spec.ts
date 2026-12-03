import { TestBed } from '@angular/core/testing';
import { DevelopmentApi, Issue, IssueTransition } from '../../core/api/development.api';
import { ClipboardWriter } from '../../kit/clipboard';
import { provideKitIcons } from '../../kit/icons';
import { GwReviewTicketActions } from './review-ticket-actions';

const issue: Issue = {
  connectionId: 'tracker', key: 'example/site#12', title: 'Fix task navigation', status: 'Open',
  priority: null, assignee: null, url: 'https://github.com/example/site/issues/12', updatedAt: null,
};
const jira: Issue = { ...issue, key: 'SITE-12', status: 'In Progress', statusCategory: 'indeterminate' };
const verification = { id: '32', label: 'Request verification', status: 'Peer verification', statusCategory: 'indeterminate' } as const;

function render(ticket: Issue | null) {
  const write = vi.fn<ClipboardWriter['write']>().mockResolvedValue(true);
  const closed = { id: 'close', label: 'Close issue', status: 'Closed', statusCategory: 'done' } as const;
  const api = {
    issueTransitions: vi.fn<DevelopmentApi['issueTransitions']>().mockResolvedValue([closed]),
    transitionIssue: vi.fn<DevelopmentApi['transitionIssue']>().mockResolvedValue(closed),
  };
  TestBed.configureTestingModule({
    imports: [GwReviewTicketActions],
    providers: [provideKitIcons(), { provide: ClipboardWriter, useValue: { write } },
      { provide: DevelopmentApi, useValue: api }],
  });
  const fixture = TestBed.createComponent(GwReviewTicketActions);
  fixture.componentRef.setInput('ticketKey', issue.key);
  fixture.componentRef.setInput('issue', ticket);
  fixture.componentRef.setInput('summary', '');
  fixture.detectChanges();
  const root: HTMLElement = fixture.nativeElement;
  const copy = (label: string) =>
    Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(button =>
      button.querySelector('.gw-btn__copy')?.textContent === label);
  return { fixture, api, root, copy, write };
}

describe('review ticket actions', () => {
  it('copies the key and the current final summary while tracker details are unavailable', async () => {
    const { fixture, root, copy, write } = render(null);
    expect(root.querySelector('[aria-haspopup="menu"]')).toBeNull();
    expect(copy('Copy review summary')).toBeUndefined();
    copy('Copy ticket key')!.click();
    expect(write).toHaveBeenCalledWith(issue.key);
    fixture.componentRef.setInput('summary', 'Fixed task navigation.\nThe keyboard checks passed.');
    await fixture.whenStable();
    copy('Copy review summary')!.click();
    expect(write).toHaveBeenLastCalledWith('Fixed task navigation.\nThe keyboard checks passed.');
    fixture.componentRef.setInput('summary', 'Added coverage for returning to the same ticket.');
    await fixture.whenStable();
    copy('Copy review summary')!.click();
    expect(write).toHaveBeenLastCalledWith('Added coverage for returning to the same ticket.');
  });

  it('changes a ticket only on selection and reports its confirmed status to the task page', async () => {
    const { fixture, root, api } = render(issue);
    const changed = vi.fn<(update: Promise<Issue | null>) => void>();
    fixture.componentInstance.statusChanged.subscribe(changed);
    expect(api.issueTransitions).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click();
    await fixture.whenStable();
    expect(api.issueTransitions).toHaveBeenCalledWith(issue.connectionId, issue.key);
    expect(api.transitionIssue).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('button[role="menuitem"]')!.click();
    await fixture.whenStable();
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith(issue.connectionId, issue.key, 'close', 'Open', 'Closed');
    expect(changed).toHaveBeenCalledOnce();
    await expect(changed.mock.calls[0][0]).resolves.toMatchObject({ key: issue.key, status: 'Closed' });
  });

  it('moves to the configured Jira destination once with its actual transition ID and displayed source status', async () => {
    const { fixture, api, root } = render(jira);
    const changed = vi.fn<(update: Promise<Issue | null>) => void>();
    fixture.componentInstance.statusChanged.subscribe(changed);
    fixture.componentRef.setInput('reviewStatus', 'Peer Verification');
    fixture.componentRef.setInput('moves', [
      { id: 'leave', label: 'Leave as is', preferred: false, status: null },
      { ...verification, preferred: true },
    ]);
    await fixture.whenStable();
    let accept!: (move: IssueTransition) => void;
    api.transitionIssue.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const button = Array.from(root.querySelectorAll('button')).find(el => el.textContent.trim() === 'Move to Peer verification')!;
    expect(api.transitionIssue).not.toHaveBeenCalled();
    button.click();
    button.click();
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith(jira.connectionId, jira.key, '32', 'In Progress', verification.status);
    accept(verification);
    const updated = await changed.mock.calls[0][0];
    expect(updated?.status).toBe(verification.status);
    fixture.componentRef.setInput('issue', updated);
    await fixture.whenStable();
    expect(root.textContent).not.toContain('Move to Peer verification');
    expect(root.textContent).not.toContain('Choose review status');
  });

  it.each(['missing', 'ambiguous'])('lets the user pick the workflow action when the review destination is %s', async reason => {
    const { fixture, api, root } = render(jira);
    api.issueTransitions.mockResolvedValue([verification]);
    fixture.componentRef.setInput('reviewStatus', verification.status);
    fixture.componentRef.setInput('moves', reason === 'missing' ? [] : [
      { ...verification, preferred: true }, { ...verification, id: '33', preferred: false },
    ]);
    await fixture.whenStable();
    root.querySelector<HTMLButtonElement>('[aria-label^="Choose review status"]')!.click();
    await fixture.whenStable();
    expect(api.transitionIssue).not.toHaveBeenCalled();
    expect(api.issueTransitions).toHaveBeenCalledExactlyOnceWith(jira.connectionId, jira.key);
    const actual = root.querySelector<HTMLButtonElement>('[role="menuitem"][data-value="32"]')!;
    expect(actual.textContent).toContain(verification.label);
    actual.click();
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith(jira.connectionId, jira.key, '32', 'In Progress', verification.status);
  });
});
