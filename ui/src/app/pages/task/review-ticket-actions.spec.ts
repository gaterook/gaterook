import { TestBed } from '@angular/core/testing';
import { DevelopmentApi, Issue } from '../../core/api/development.api';
import { ClipboardWriter } from '../../kit/clipboard';
import { provideKitIcons } from '../../kit/icons';
import { GwReviewTicketActions } from './review-ticket-actions';

const issue: Issue = {
  connectionId: 'tracker', key: 'example/site#12', title: 'Fix task navigation', status: 'Open',
  priority: null, assignee: null, url: 'https://github.com/example/site/issues/12', updatedAt: null,
};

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
    expect(api.transitionIssue).toHaveBeenCalledExactlyOnceWith(issue.connectionId, issue.key, 'close', 'Open');
    expect(changed).toHaveBeenCalledOnce();
    await expect(changed.mock.calls[0][0]).resolves.toMatchObject({ key: issue.key, status: 'Closed' });
  });
});
