import { ComponentFixture, TestBed } from '@angular/core/testing';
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
  id: 'ap_one',
  env: 'prod',
  endpoint: 'releases',
  tool: 'start_release',
  status: 'pending',
  summary: 'Start release',
  outcome: null,
} as const;
const note = (text: string): RunItem => ({
  itemId: 'item1',
  kind: 'text',
  payload: { text },
  done: true,
  at: '',
  seq: 1,
  position: 1,
});

describe('Task delivery', () => {
  const load = vi.fn<(id: string) => Promise<RunDelivery>>();
  const send = vi.fn<DevelopmentApi['sendMessage']>();
  const saveWorkflow = vi.fn<DevelopmentApi['saveDeliveryWorkflow']>();
  beforeEach(() => {
    load.mockReset().mockResolvedValue(empty);
    send.mockReset();
    saveWorkflow.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideKitIcons(),
        provideRouter([]),
        {
          provide: DevelopmentApi,
          useValue: { runDelivery: load, sendMessage: send, saveDeliveryWorkflow: saveWorkflow },
        },
      ],
    });
  });
  afterEach(() => (document.body.innerHTML = ''));
  function render(items: RunItem[] = [], selected: Run = run({ endpoints: ['releases'] })) {
    const fixture = TestBed.createComponent(GwTaskDelivery);
    fixture.componentRef.setInput('run', selected);
    fixture.componentRef.setInput('items', items);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }
  function button(el: HTMLElement, label: string) {
    return Array.from(el.querySelectorAll('button')).find(
      (node) => node.textContent.trim() === label,
    );
  }

  it('attributes handoff links and references from chat and keeps a deployment unverified when only the plan is done', async () => {
    load.mockResolvedValue({ ...empty, pullRequests: ['https://github.com/acme/pay/pull/42'] });
    const { fixture, el } = render([
      note(
        'All deployed! See https://github.com/acme/pay/pull/42 and https://gitlab.com/team/web/-/merge_requests/3. ' +
          'Ignore https://person:token@gitlab.com/no/secret/pull/10',
      ),
    ]);
    await fixture.whenStable();
    const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links.map((a) => a.href)).toEqual([
      'https://github.com/acme/pay/pull/42',
      'https://gitlab.com/team/web/-/merge_requests/3',
    ]);
    expect(links.map((a) => a.parentElement?.textContent)).toEqual([
      expect.stringContaining('Recorded handoff'),
      expect.stringContaining('Mentioned in chat'),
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
    load.mockResolvedValue({
      ...empty,
      requests: [
        { ...request, status: 'completed', outcome: 'Job 411 accepted. Build is queued.' },
      ],
    });
    TestBed.inject(EventStream).emit('approval.resolved', {
      id: request.id,
      status: 'approved',
      via: 'app',
    });
    await fixture.whenStable();
    expect(el.textContent).toContain('Service call completed');
    expect(el.textContent).toContain('Job 411 accepted. Build is queued.');
    expect(el.textContent).not.toContain('Deployed');
  });

  it('ignores a previous run response and distinguishes failed reads from an empty service history', async () => {
    let finish!: (data: RunDelivery) => void;
    load
      .mockReturnValueOnce(new Promise((done) => (finish = done)))
      .mockRejectedValueOnce(new Error('Unavailable'));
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
  ] as const)(
    'sends %s to the selected agent on the first click and keeps its unsent draft',
    async (label, instruction) => {
      const selected = run({ id: 'run_pay', agentGeneration: 4, state: 'idle' });
      const owner = TestBed.inject(RunMessageDrafts).for(selected);
      owner.write(null, 'Keep these acceptance criteria.');
      send.mockResolvedValue({ run: { ...selected, state: 'working' }, masked: 0, warnings: [] });
      const { fixture, el } = render([], selected);
      await fixture.whenStable();
      button(el, label)!.click();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        selected.id,
        expect.stringMatching(instruction),
        [],
        4,
        expect.objectContaining({ resumeIfNeeded: false }),
      );
      await fixture.whenStable();
      expect(owner.texts().get(null)?.text).toBe('Keep these acceptance criteria.');
      expect(el.textContent).toContain('Sent to the agent');
    },
  );

  it('keeps rapid clicks and a remounted inspector from sending a second request to a busy recipient', async () => {
    const selected = run({ id: 'run_build', agentGeneration: 2 });
    let accept!: (result: RunSent) => void;
    send.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));
    const first = render([], selected);
    await first.fixture.whenStable();
    const staging = button(first.el, 'Request staging')!;
    staging.click();
    staging.click();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      selected.id,
      expect.stringMatching(/staging workflow/i),
      [],
      2,
      expect.objectContaining({ later: true }),
    );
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
      queued = {
        ...selected,
        queue: [{ id: 'msg_1', text, attachments: [], at: selected.updatedAt }],
      };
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
    send.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
    const { fixture, el } = render([], first);
    await fixture.whenStable();
    button(el, 'Request production')!.click();
    fixture.componentRef.setInput('run', second);
    await fixture.whenStable();
    send.mockResolvedValueOnce({ run: second, queued: true, masked: 0, warnings: [] });
    button(el, 'Request staging')!.click();
    expect(send).toHaveBeenLastCalledWith(
      second.id,
      expect.stringMatching(/staging workflow/i),
      [],
      3,
      expect.objectContaining({ resumeIfNeeded: true }),
    );
    fail(
      new ApiError('conflict', 409, {
        title: 'First request failed',
        detail: 'Refresh the original task.',
      }),
    );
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
    send
      .mockRejectedValueOnce(
        new ApiError('unprocessable', 422, {
          title: 'Unavailable account',
          detail: 'Sign in before retrying.',
        }),
      )
      .mockResolvedValueOnce({ run: selected, masked: 0, warnings: [] });
    const { fixture, el } = render([], selected);
    await fixture.whenStable();
    const review = button(el, 'Start code review')!;
    review.click();
    await fixture.whenStable();
    expect(review.closest('li')?.querySelector('[role="alert"]')?.textContent).toContain(
      'Sign in before retrying.',
    );
    expect(el.textContent).not.toContain('Sent to the agent');
    review.click();
    await fixture.whenStable();
    expect(send).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(review.closest('li')?.textContent).toContain('Sent to the agent');
  });

  describe('workflows of the project', () => {
    const none = { stage: null, prod: null };
    const dialog = (el: HTMLElement) => el.querySelector<HTMLDialogElement>('#tk-workflow')!;
    const field = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>('#tk-workflow-text')!;
    function attached(selected: Run) {
      const rendered = render([], selected);
      document.body.appendChild(rendered.el);
      return rendered;
    }
    async function write(
      fixture: ComponentFixture<GwTaskDelivery>,
      el: HTMLElement,
      value: string,
    ) {
      field(el).value = value;
      field(el).dispatchEvent(new Event('input'));
      await fixture.whenStable();
    }

    it.each([
      [
        'Request staging',
        'stage',
        'Staging workflow for PAY',
        'Save and request staging',
        /^Run the staging workflow of PAY/,
      ],
      [
        'Request production',
        'prod',
        'Production workflow for PAY',
        'Save and request production',
        /^Submit a production deployment request[\s\S]*release owner approves/,
      ],
    ] as const)(
      '%s asks for the project’s workflow once, saves it for the project and sends it after GateRook’s instruction',
      async (label, env, title, save, instruction) => {
        const selected = run({ id: 'run_pay', agentGeneration: 2, state: 'idle' });
        const written =
          'Push the branch, then run make deploy.\n  Check https://deploy.example.com/health.';
        load.mockResolvedValue({ ...empty, workflows: none });
        saveWorkflow.mockImplementation(async (_id, body) => ({ ...none, [body.env]: body.text }));
        send.mockResolvedValue({ run: { ...selected, state: 'working' }, masked: 0, warnings: [] });
        const { fixture, el } = attached(selected);
        await fixture.whenStable();

        expect(el.querySelector(`#tk-workflow-tip-${env}`)!.textContent).toBe(
          `${title.split(' for ')[0]}: not described yet`,
        );
        const request = button(el, label)!;
        expect(request.getAttribute('aria-haspopup')).toBe('dialog');
        request.click();
        await fixture.whenStable();
        expect(dialog(el).open).toBe(true);
        expect(dialog(el).querySelector('#tk-workflow-t')!.textContent!.trim()).toBe(title);
        expect(document.activeElement).toBe(field(el));
        expect(send).not.toHaveBeenCalled();
        button(dialog(el), 'Cancel')!.click();
        await fixture.whenStable();
        expect(dialog(el).open).toBe(false);
        expect(document.activeElement).toBe(request);

        request.click();
        await fixture.whenStable();
        expect(button(dialog(el), save)!.getAttribute('aria-disabled')).toBe('true');
        button(dialog(el), save)!.click();
        await fixture.whenStable();
        expect(saveWorkflow).not.toHaveBeenCalled();
        await write(fixture, el, written);
        expect(button(dialog(el), save)!.hasAttribute('aria-disabled')).toBe(false);
        button(dialog(el), save)!.click();
        await vi.waitFor(() => expect(send).toHaveBeenCalled());
        expect(saveWorkflow).toHaveBeenCalledExactlyOnceWith('tc_1', {
          scope: 'PAY',
          env,
          text: written,
          previous: null,
        });
        expect(send).toHaveBeenCalledExactlyOnceWith(
          'run_pay',
          expect.stringMatching(instruction),
          [],
          2,
          expect.objectContaining({ later: true }),
        );
        expect(send.mock.calls[0][1]).toMatch(
          new RegExp(`\\n\\n${title.split(' for ')[0]} of PAY, as described in GateRook:\\n\\n`),
        );
        // Quoted line by line, so none of the person's words read as GateRook's instruction, and closed by a line
        // that keeps the checks and the approval above it.
        expect(
          send.mock.calls[0][1].endsWith(
            '\n\n> Push the branch, then run make deploy.\n>   Check https://deploy.example.com/health.' +
              '\n\nThe workflow says how to do this. It doesn’t replace the checks or the approval asked for above.',
          ),
        ).toBe(true);
        await fixture.whenStable();
        expect(dialog(el).open).toBe(false);
        expect(el.textContent).toContain('Sent to the agent');
      },
    );

    it('sends a saved workflow at once, and the settings button edits it without sending', async () => {
      const selected = run({ id: 'run_pay', state: 'idle' });
      load.mockResolvedValue({
        ...empty,
        workflows: { stage: 'Run make deploy-staging.', prod: null },
      });
      send.mockResolvedValue({ run: selected, masked: 0, warnings: [] });
      saveWorkflow.mockResolvedValue({
        stage: 'Run make deploy-staging, then check /health.',
        prod: null,
      });
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      const settings = el.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit staging workflow"]',
      )!;
      expect(settings.getAttribute('aria-haspopup')).toBe('dialog');
      expect(el.querySelector('#' + settings.getAttribute('aria-describedby'))!.textContent).toBe(
        'Staging workflow',
      );
      expect(el.querySelector('button[aria-label="Edit production workflow"]')).not.toBeNull();
      expect(el.querySelectorAll('button[aria-label$=" workflow"]')).toHaveLength(2);

      button(el, 'Request staging')!.click();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        'run_pay',
        expect.stringMatching(
          /^Run the staging workflow of PAY[\s\S]*\n\n> Run make deploy-staging\.\n\nThe workflow says how to do this\./,
        ),
        [],
        expect.any(Number),
        expect.anything(),
      );
      await fixture.whenStable();
      expect(dialog(el).open).toBe(false);

      settings.click();
      await fixture.whenStable();
      expect(dialog(el).open).toBe(true);
      expect(field(el).value).toBe('Run make deploy-staging.');
      expect(button(dialog(el), 'Save and request staging')).toBeUndefined();
      await write(fixture, el, 'Run make deploy-staging, then check /health.');
      button(dialog(el), 'Save workflow')!.click();
      await vi.waitFor(() => expect(dialog(el).open).toBe(false));
      expect(saveWorkflow).toHaveBeenCalledExactlyOnceWith('tc_1', {
        scope: 'PAY',
        env: 'stage',
        text: 'Run make deploy-staging, then check /health.',
        previous: 'Run make deploy-staging.',
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(settings);
      expect(load).toHaveBeenCalledTimes(1);
      settings.click();
      await fixture.whenStable();
      expect(field(el).value).toBe('Run make deploy-staging, then check /health.');
    });

    it('asks again on the next request once the workflow is cleared in its settings', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({
        ...empty,
        workflows: { stage: null, prod: 'Ask the release owner in #releases.' },
      });
      saveWorkflow.mockResolvedValue(none);
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      el.querySelector<HTMLButtonElement>('button[aria-label="Edit production workflow"]')!.click();
      await fixture.whenStable();
      expect(field(el).value).toBe('Ask the release owner in #releases.');
      await write(fixture, el, '  ');
      expect(dialog(el).querySelector('#tk-workflow-hint')!.textContent).toContain(
        'asks for it again',
      );
      button(dialog(el), 'Save workflow')!.click();
      await vi.waitFor(() => expect(dialog(el).open).toBe(false));
      expect(saveWorkflow).toHaveBeenCalledExactlyOnceWith('tc_1', {
        scope: 'PAY',
        env: 'prod',
        text: '  ',
        previous: 'Ask the release owner in #releases.',
      });

      button(el, 'Request production')!.click();
      await fixture.whenStable();
      expect(dialog(el).open).toBe(true);
      expect(button(dialog(el), 'Save and request production')).toBeDefined();
      expect(send).not.toHaveBeenCalled();
    });

    it('keeps the dialog and the text when the core refuses the workflow, and sends nothing until a save succeeds', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({ ...empty, workflows: none });
      saveWorkflow
        .mockRejectedValueOnce(
          new ApiError('unprocessable', 422, {
            title: 'Remove the secret',
            detail: 'The workflow holds a value that looks like a password, token or key.',
          }),
        )
        .mockResolvedValueOnce({ stage: 'Run make deploy-staging.', prod: null });
      send.mockResolvedValue({ run: selected, masked: 0, warnings: [] });
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      button(el, 'Request staging')!.click();
      await fixture.whenStable();
      await write(fixture, el, 'Deploy with the token in this text.');
      button(dialog(el), 'Save and request staging')!.click();
      await vi.waitFor(() => expect(dialog(el).querySelector('[role="alert"]')).not.toBeNull());
      expect(dialog(el).querySelector('[role="alert"]')!.textContent).toContain(
        'Remove the secret',
      );
      expect(field(el).getAttribute('aria-describedby')).toContain('tk-workflow-error');
      expect(dialog(el).open).toBe(true);
      expect(field(el).value).toBe('Deploy with the token in this text.');
      expect(send).not.toHaveBeenCalled();

      await write(fixture, el, 'Run make deploy-staging.');
      button(dialog(el), 'Save and request staging')!.click();
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(dialog(el).open).toBe(false);
    });

    it('after a conflict reads the newer workflow, keeps the draft and replaces the newer one only on the next save', async () => {
      const selected = run({ state: 'idle' });
      load
        .mockResolvedValueOnce({
          ...empty,
          workflows: { stage: 'Run make deploy-staging.', prod: null },
        })
        .mockResolvedValue({
          ...empty,
          workflows: { stage: 'Run make deploy-staging on the new cluster.', prod: null },
        });
      saveWorkflow
        .mockRejectedValueOnce(
          new ApiError('conflict', 409, {
            title: 'Changed meanwhile',
            detail: 'This workflow was changed in the meantime. Reload it and try again.',
          }),
        )
        .mockResolvedValueOnce({ stage: 'Deploy with make deploy-staging.', prod: null });
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      el.querySelector<HTMLButtonElement>('button[aria-label="Edit staging workflow"]')!.click();
      await fixture.whenStable();
      await write(fixture, el, 'Deploy with make deploy-staging.');
      button(dialog(el), 'Save workflow')!.click();
      await vi.waitFor(() =>
        expect(dialog(el).querySelector('[role="alert"]')?.textContent).toContain(
          'Save again to replace it',
        ),
      );
      expect(dialog(el).open).toBe(true);
      expect(field(el).value).toBe('Deploy with make deploy-staging.');
      button(dialog(el), 'Save workflow')!.click();
      await vi.waitFor(() => expect(dialog(el).open).toBe(false));
      expect(saveWorkflow.mock.calls.map((call) => call[1].previous)).toEqual([
        'Run make deploy-staging.',
        'Run make deploy-staging on the new cluster.',
      ]);
      expect(send).not.toHaveBeenCalled();
    });

    it('keeps a workflow saved while its dialog was closed, but sends no request the person backed out of', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({ ...empty, workflows: none });
      let finish!: (saved: { stage: string | null; prod: string | null }) => void;
      saveWorkflow.mockImplementationOnce(() => new Promise((done) => (finish = done)));
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      button(el, 'Request production')!.click();
      await fixture.whenStable();
      await write(fixture, el, 'Open a release request.');
      button(dialog(el), 'Save and request production')!.click();
      await fixture.whenStable();
      button(dialog(el), 'Cancel')!.click();
      await fixture.whenStable();
      finish({ stage: null, prod: 'Open a release request.' });
      await vi.waitFor(() =>
        expect(el.querySelector('#tk-workflow-tip-prod')!.textContent).toBe('Production workflow'),
      );
      expect(send).not.toHaveBeenCalled();
      expect(dialog(el).open).toBe(false);
    });

    it('knows a long workflow request waiting in the queue from the run list’s cut preview of it', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({
        ...empty,
        workflows: {
          stage: 'Run make deploy-staging, then check the job. '.repeat(70).trim(),
          prod: null,
        },
      });
      let queued!: Run;
      send.mockImplementationOnce(async (_id, text) => {
        expect(text.length).toBeGreaterThan(2000);
        queued = {
          ...selected,
          queue: [
            {
              id: 'msg_1',
              text: text.slice(0, 1999) + '…',
              truncated: true,
              attachments: [],
              at: selected.updatedAt,
            },
          ],
        };
        return { run: queued, queued: true, masked: 0, warnings: [] };
      });
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      button(el, 'Request staging')!.click();
      await fixture.whenStable();
      fixture.componentRef.setInput('run', { ...queued });
      await fixture.whenStable();
      expect(button(el, 'Request staging')?.getAttribute('aria-disabled')).toBe('true');
      expect(el.textContent).toContain('Queued for the agent');
      fixture.componentRef.setInput('run', {
        ...queued,
        queue: [{ ...queued.queue![0], text: 'Another message…' }],
      });
      await fixture.whenStable();
      expect(button(el, 'Request staging')?.hasAttribute('aria-disabled')).toBe(false);
    });

    /** Edits the staging workflow from its settings button and saves it. */
    async function editStaging(
      fixture: ComponentFixture<GwTaskDelivery>,
      el: HTMLElement,
      text: string,
    ) {
      el.querySelector<HTMLButtonElement>('button[aria-label="Edit staging workflow"]')!.click();
      await fixture.whenStable();
      await write(fixture, el, text);
      button(dialog(el), 'Save workflow')!.click();
      await vi.waitFor(() => expect(dialog(el).open).toBe(false));
    }

    it('still counts a waiting request sent before its workflow changed, so it is not sent twice', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({
        ...empty,
        workflows: { stage: 'Run make deploy-staging.', prod: null },
      });
      saveWorkflow.mockResolvedValue({
        stage: 'Run make deploy-staging, then check /health.',
        prod: null,
      });
      let queued!: Run;
      send.mockImplementationOnce(async (_id, text) => {
        queued = {
          ...selected,
          queue: [{ id: 'msg_1', text, attachments: [], at: selected.updatedAt }],
        };
        return { run: queued, queued: true, masked: 0, warnings: [] };
      });
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      button(el, 'Request staging')!.click();
      await fixture.whenStable();
      fixture.componentRef.setInput('run', { ...queued });
      await fixture.whenStable();
      await editStaging(fixture, el, 'Run make deploy-staging, then check /health.');
      expect(button(el, 'Request staging')?.getAttribute('aria-disabled')).toBe('true');
      expect(el.textContent).toContain('Queued for the agent');
    });

    it('still counts the request the agent works on after its workflow changed', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({
        ...empty,
        workflows: { stage: 'Run make deploy-staging.', prod: null },
      });
      saveWorkflow.mockResolvedValue({ stage: 'Deploy with make deploy-staging.', prod: null });
      send.mockResolvedValueOnce({
        run: { ...selected, state: 'working' },
        masked: 0,
        warnings: [],
      });
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      button(el, 'Request staging')!.click();
      await fixture.whenStable();
      const sent: RunItem = {
        itemId: 'u1',
        kind: 'user',
        payload: { text: send.mock.calls[0][1] },
        done: true,
        at: '',
        seq: 2,
        position: 2,
      };
      fixture.componentRef.setInput('items', [sent]);
      fixture.componentRef.setInput('run', { ...selected, state: 'working' });
      await fixture.whenStable();
      expect(el.textContent).toContain('Sent to the agent');
      await editStaging(fixture, el, 'Deploy with make deploy-staging.');
      expect(button(el, 'Request staging')?.getAttribute('aria-disabled')).toBe('true');
      expect(el.textContent).toContain('Sent to the agent');
    });

    it('counts a request waiting with GateRook’s own instruction from before the project had a workflow', async () => {
      const generic = run({ state: 'idle' });
      const { fixture, el } = attached(generic);
      await fixture.whenStable();
      send.mockImplementationOnce(async (_id, text) => ({
        run: { ...generic, queue: [{ id: 'msg_1', text, attachments: [], at: generic.updatedAt }] },
        queued: true,
        masked: 0,
        warnings: [],
      }));
      button(el, 'Request staging')!.click();
      await fixture.whenStable();
      const waiting = {
        ...generic,
        queue: [
          { id: 'msg_1', text: send.mock.calls[0][1], attachments: [], at: generic.updatedAt },
        ],
      };
      load.mockResolvedValue({
        ...empty,
        workflows: { stage: 'Run make deploy-staging.', prod: null },
      });
      fixture.componentRef.setInput('run', waiting);
      el.querySelector<HTMLButtonElement>('[aria-label="Refresh delivery records"]')!.click();
      await vi.waitFor(() =>
        expect(el.querySelector('button[aria-label="Edit staging workflow"]')).not.toBeNull(),
      );
      expect(button(el, 'Request staging')?.getAttribute('aria-disabled')).toBe('true');
      expect(el.textContent).toContain('Queued for the agent');
    });

    it('keeps asking when nothing is left of a first workflow once the core removes invisible characters', async () => {
      const selected = run({ state: 'idle' });
      load.mockResolvedValue({ ...empty, workflows: none });
      saveWorkflow.mockResolvedValue(none);
      const { fixture, el } = attached(selected);
      await fixture.whenStable();
      button(el, 'Request staging')!.click();
      await fixture.whenStable();
      await write(fixture, el, '​⁠');
      button(dialog(el), 'Save and request staging')!.click();
      await vi.waitFor(() =>
        expect(dialog(el).querySelector('[role="alert"]')?.textContent).toContain(
          'Describe the workflow',
        ),
      );
      expect(dialog(el).open).toBe(true);
      expect(field(el).getAttribute('aria-invalid')).toBe('true');
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a run without a project',
        run({ scope: null, state: 'idle' }),
        { ...empty, workflows: null },
      ],
      ['an older core', run({ state: 'idle' }), empty],
    ] as const)(
      '%s sends GateRook’s own instruction and offers no workflow settings',
      async (_name, selected, delivery) => {
        load.mockResolvedValue(delivery);
        send.mockResolvedValue({ run: selected, masked: 0, warnings: [] });
        const { fixture, el } = attached(selected);
        await fixture.whenStable();
        expect(el.querySelector('button[aria-label$=" workflow"]')).toBeNull();
        button(el, 'Request staging')!.click();
        expect(send).toHaveBeenCalledExactlyOnceWith(
          selected.id,
          expect.stringMatching(/^Run the configured staging workflow/),
          [],
          expect.any(Number),
          expect.anything(),
        );
        await fixture.whenStable();
        expect(dialog(el).open).toBe(false);
        expect(saveWorkflow).not.toHaveBeenCalled();
      },
    );
  });
});
