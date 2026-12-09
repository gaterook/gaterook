import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DevelopmentApi, RunDelivery, RunItem } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { provideKitIcons } from '../../kit/icons';
import { GwTaskDelivery } from './task-delivery';
import { run } from './task.fixtures';

const empty: RunDelivery = { pullRequests: [], requests: [] };
const request = {
  id: 'ap_one', env: 'prod', endpoint: 'releases', tool: 'start_release', status: 'pending', summary: 'Start release',
  outcome: null,
} as const;
const note = (text: string): RunItem => ({ itemId: 'item1', kind: 'text', payload: { text }, done: true, at: '', seq: 1, position: 1 });

describe('Task delivery', () => {
  const load = vi.fn<(id: string) => Promise<RunDelivery>>();
  beforeEach(() => {
    load.mockReset().mockResolvedValue(empty);
    TestBed.configureTestingModule({ providers: [provideKitIcons(), provideRouter([]), { provide: DevelopmentApi, useValue: { runDelivery: load } }] });
  });
  function render(items: RunItem[] = []) {
    const fixture = TestBed.createComponent(GwTaskDelivery);
    fixture.componentRef.setInput('run', run({ endpoints: ['releases'] }));
    fixture.componentRef.setInput('items', items);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('attributes handoff links and references from chat and keeps a deployment unverified when only the plan is done', async () => {
    load.mockResolvedValue({ ...empty, pullRequests: ['https://github.com/acme/pay/pull/42'] });
    const { fixture, el } = render([note('All deployed! See https://github.com/acme/pay/pull/42 and https://gitlab.com/team/web/-/merge_requests/3. ' +
      'Ignore https://person:token@gitlab.com/no/secret/pull/10')]);
    await fixture.whenStable();
    const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links.map(a => a.href)).toEqual(['https://github.com/acme/pay/pull/42', 'https://gitlab.com/team/web/-/merge_requests/3']);
    expect(links.map(a => a.parentElement?.textContent)).toEqual([
      expect.stringContaining('Recorded handoff'), expect.stringContaining('Mentioned in chat'),
    ]);
    expect(el.querySelector('.work-milestone:last-child')?.textContent).toContain('No request recorded this session.');
    let asks = 0;
    fixture.componentInstance.askInChat.subscribe(() => asks++);
    el.querySelector<HTMLButtonElement>('.work-details-stack button')!.click();
    expect(asks).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('links to the specific production request and shows the actual service outcome following execution', async () => {
    load.mockResolvedValue({ ...empty, requests: [request] });
    const { fixture, el } = render();
    await fixture.whenStable();
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/approvals/ap_one');
    expect(el.querySelector('a.gw-btn--primary')?.textContent).toContain('Review request');
    expect(el.textContent).toContain('Awaiting approval');
    load.mockResolvedValue({ ...empty, requests: [{ ...request, status: 'completed', outcome: 'Job 411 accepted. Build is queued.' }] });
    TestBed.inject(EventStream).emit('approval.resolved', { id: request.id, status: 'approved', via: 'app' });
    await fixture.whenStable();
    expect(el.textContent).toContain('Service call completed');
    expect(el.textContent).toContain('Job 411 accepted. Build is queued.');
    expect(el.textContent).not.toContain('Deployed');
  });

  it('ignores a previous run response and distinguishes failed reads from an empty service history', async () => {
    let finish!: (data: RunDelivery) => void;
    load.mockReturnValueOnce(new Promise(done => finish = done)).mockRejectedValueOnce(new Error('Unavailable'));
    const { fixture, el } = render();
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith('run_1'));
    fixture.componentRef.setInput('run', run({ id: 'run_2' }));
    fixture.detectChanges();
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith('run_2'));
    finish({ ...empty, requests: [request] });
    await fixture.whenStable();
    expect(el.querySelector('a[href="/approvals/ap_one"]')).toBeNull();
    expect(el.textContent).toContain('Service records unavailable');
    el.querySelector<HTMLButtonElement>('[aria-label="Refresh delivery records"]')!.click();
    await fixture.whenStable();
    expect(el.querySelector('.work-milestone:last-child')?.textContent).toContain('No request recorded this session.');
  });
});
