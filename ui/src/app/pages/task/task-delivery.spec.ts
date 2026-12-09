import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, Run, RunDelivery, RunItem, RunSent } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { provideKitIcons } from '../../kit/icons';
import { RunMessageDrafts } from './run-message-drafts';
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
  const send = vi.fn<DevelopmentApi['sendMessage']>();
  beforeEach(() => {
    load.mockReset().mockResolvedValue(empty);
    send.mockReset();
    TestBed.configureTestingModule({ providers: [provideKitIcons(), provideRouter([]), {
      provide: DevelopmentApi, useValue: { runDelivery: load, sendMessage: send },
    }] });
  });
  function render(items: RunItem[] = [], selected: Run = run({ endpoints: ['releases'] })) {
    const fixture = TestBed.createComponent(GwTaskDelivery);
    fixture.componentRef.setInput('run', selected);
    fixture.componentRef.setInput('items', items);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }
  function button(el: HTMLElement, label: string) {
    return Array.from(el.querySelectorAll('button')).find(node => node.textContent.trim() === label);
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
    expect(button(el, 'Request production')).toBeDefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('links to the specific production request and shows the actual service outcome following execution', async () => {
    load.mockResolvedValue({ ...empty, requests: [request] });
    const { fixture, el } = render();
    await fixture.whenStable();
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/approvals/ap_one');
    expect(el.querySelector('a.gw-btn--primary')?.textContent).toContain('Review request');
    expect(el.textContent).toContain('Awaiting approval');
    expect(button(el, 'Request production')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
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
    expect(button(el, 'Request production')).toBeUndefined();
    el.querySelector<HTMLButtonElement>('[aria-label="Refresh delivery records"]')!.click();
    await fixture.whenStable();
    expect(button(el, 'Request production')).toBeDefined();
  });

  it.each([
    ['Start code review', /review the changes/i],
    ['Request staging', /staging workflow/i],
    ['Request production', /approval.*production|production.*approval/is],
  ] as const)('sends %s to the selected agent on the first click and keeps its unsent draft', async (label, instruction) => {
    const selected = run({ id: 'run_pay', agentGeneration: 4, state: 'idle' });
    const owner = TestBed.inject(RunMessageDrafts).for(selected);
    owner.write(null, 'Keep these acceptance criteria.');
    send.mockResolvedValue({ run: { ...selected, state: 'working' }, masked: 0, warnings: [] });
    const { fixture, el } = render([], selected);
    await fixture.whenStable();
    button(el, label)!.click();
    expect(send).toHaveBeenCalledExactlyOnceWith(selected.id, expect.stringMatching(instruction), [], 4,
      expect.objectContaining({ resumeIfNeeded: false }));
    await fixture.whenStable();
    expect(owner.texts().get(null)?.text).toBe('Keep these acceptance criteria.');
    expect(el.textContent).toContain('Sent to the agent');
  });

  it('keeps rapid clicks and a remounted inspector from sending a second request to a busy recipient', async () => {
    const selected = run({ id: 'run_build', agentGeneration: 2 });
    let accept!: (result: RunSent) => void;
    send.mockImplementationOnce(() => new Promise(resolve => accept = resolve));
    const first = render([], selected);
    await first.fixture.whenStable();
    const staging = button(first.el, 'Request staging')!;
    staging.click();
    staging.click();
    expect(send).toHaveBeenCalledExactlyOnceWith(selected.id, expect.stringMatching(/staging workflow/i), [], 2,
      expect.objectContaining({ later: true }));
    first.fixture.destroy();
    const second = render([], selected);
    await second.fixture.whenStable();
    button(second.el, 'Request staging')!.click();
    expect(send).toHaveBeenCalledTimes(1);
    accept({ run: selected, queued: true, masked: 0, warnings: [] });
    await second.fixture.whenStable();
    expect(TestBed.inject(RunMessageDrafts).for(selected).sending()).toBe(false);
  });

  it('allows another staging request when the queued instruction is removed at the same run version and sequence', async () => {
    const selected = run();
    const { fixture, el } = render([], selected);
    await fixture.whenStable();
    let queued!: Run;
    send.mockImplementationOnce(async (_id, text) => {
      queued = { ...selected, queue: [{ id: 'msg_1', text, attachments: [], at: selected.updatedAt }] };
      return { run: queued, queued: true, masked: 0, warnings: [] };
    });
    button(el, 'Request staging')!.click();
    await fixture.whenStable();
    fixture.componentRef.setInput('run', queued);
    await fixture.whenStable();
    expect(button(el, 'Request staging')?.getAttribute('aria-disabled')).toBe('true');
    fixture.componentRef.setInput('run', { ...queued, queue: [] });
    await fixture.whenStable();
    expect(button(el, 'Request staging')?.hasAttribute('aria-disabled')).toBe(false);
    expect(el.textContent).not.toContain('Queued for the agent');
    fixture.componentRef.setInput('run', { ...selected, seq: selected.seq + 1 });
    await fixture.whenStable();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps a late error attached to its own issue and lets the new task send immediately', async () => {
    const first = run({ id: 'run_first' });
    const second = run({ id: 'run_next', key: 'ORD-1', agentGeneration: 3, state: 'stopped' });
    let fail!: (e: Error) => void;
    send.mockImplementationOnce(() => new Promise((_resolve, reject) => fail = reject));
    const { fixture, el } = render([], first);
    await fixture.whenStable();
    button(el, 'Request production')!.click();
    fixture.componentRef.setInput('run', second);
    await fixture.whenStable();
    send.mockResolvedValueOnce({ run: second, queued: true, masked: 0, warnings: [] });
    button(el, 'Request staging')!.click();
    expect(send).toHaveBeenLastCalledWith(second.id, expect.stringMatching(/staging workflow/i), [], 3,
      expect.objectContaining({ resumeIfNeeded: true }));
    fail(new ApiError('conflict', 409, { title: 'First request failed', detail: 'Refresh the original task.' }));
    await fixture.whenStable();
    expect(el.textContent).not.toContain('First request failed');
    expect(el.textContent).toContain('Queued for the agent');
  });

  it('offers the waiting conversation and never sends actions to an externally managed run', async () => {
    const { fixture, el } = render([], run({ waiting: 'question' }));
    let opens = 0;
    fixture.componentInstance.askInChat.subscribe(() => opens++);
    await fixture.whenStable();
    button(el, 'Open conversation')!.click();
    expect(opens).toBe(1);
    expect(button(el, 'Request production')).toBeUndefined();
    fixture.componentRef.setInput('run', run({ id: 'elsewhere', state: 'changed' }));
    await fixture.whenStable();
    expect(button(el, 'Start code review')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('shows the failure on the requested stage and allows an explicit retry', async () => {
    const selected = run({ state: 'idle' });
    send.mockRejectedValueOnce(new ApiError('unprocessable', 422, {
      title: 'Unavailable account', detail: 'Sign in before retrying.',
    })).mockResolvedValueOnce({ run: selected, masked: 0, warnings: [] });
    const { fixture, el } = render([], selected);
    await fixture.whenStable();
    const review = button(el, 'Start code review')!;
    review.click();
    await fixture.whenStable();
    expect(review.closest('li')?.querySelector('[role="alert"]')?.textContent).toContain('Sign in before retrying.');
    expect(el.textContent).not.toContain('Sent to the agent');
    review.click();
    await fixture.whenStable();
    expect(send).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(review.closest('li')?.textContent).toContain('Sent to the agent');
  });
});
