import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, Run, RunPreview } from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunStart } from './run-start';
import { StartChoice } from './task.data';
import { preview, run } from './task.fixtures';

const CHOICES: StartChoice[] = [
  {
    agent: 'claude-code',
    agentName: 'Claude Code',
    accountId: 'ac_cc_1',
    accountName: 'Work',
    note: 'Free now',
    unavailable: false,
    back: null,
  },
  {
    agent: 'claude-code',
    agentName: 'Claude Code',
    accountId: 'ac_cc_2',
    accountName: 'Personal',
    note: '1 run now, on ORD-482',
    unavailable: false,
    back: null,
  },
  {
    agent: 'codex',
    agentName: 'Codex',
    accountId: 'ac_cx_1',
    accountName: 'Work',
    note: 'Sign-in needed',
    unavailable: true,
    back: null,
  },
];

@Component({
  imports: [GwRunStart],
  template: `<form
    gwRunStart
    [preview]="preview()"
    [choices]="choices"
    host="github.com"
    [confirmBypass]="confirm"
    (choose)="chosen = $event"
    (started)="started = $event"
    (expired)="expired = true"
  ></form>`,
})
class Host {
  readonly preview = signal<RunPreview>(preview());
  readonly choices = CHOICES;
  readonly confirm = vi.fn().mockResolvedValue(false);
  chosen: StartChoice | null = null;
  started: Run | null = null;
  expired = false;
}

let api: { startRun: ReturnType<typeof vi.fn>; accountModels: ReturnType<typeof vi.fn> };

beforeEach(() => {
  api = { accountModels: vi.fn().mockResolvedValue({ models: [{ id: 'sonnet', label: 'Account Sonnet' }], message: null }), startRun: vi.fn().mockResolvedValue({ run: run(), masked: 0, warnings: [] }) };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: TimeService, useValue: { clock: () => '14:28' } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(p: RunPreview = preview()) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  fixture.componentInstance.preview.set(p);
  document.body.appendChild(fixture.nativeElement);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const text = (sel: string) =>
    el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const submit = async () => {
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
    await fixture.whenStable();
  };
  return { fixture, el, text, submit, host: fixture.componentInstance };
}

describe('Start review', () => {
  it('shows what the selected mode lets the agent do with project tickets', async () => {
    const { el, text, fixture } = await render();
    expect(text('#tk-ticket-access')).toContain('search and read tickets in PAY without asking');
    expect(text('#tk-ticket-access')).toContain('post comments on those tickets without asking');
    el.querySelector<HTMLInputElement>('#tk-perm-plan')!.click();
    await fixture.whenStable();
    expect(text('#tk-ticket-access')).toContain('Ticket access is read-only');
    el.querySelector<HTMLInputElement>('#tk-perm-ask')!.click();
    await fixture.whenStable();
    expect(text('#tk-ticket-access')).toContain('You review each comment before it is posted.');
  });

  it('shows the run exactly as the core previewed it', async () => {
    const { el, text } = await render(preview({ masked: 2 }));
    expect(text('#tk-start-t')).toBe('Start an agent on PAY-311');
    const radios = Array.from(el.querySelectorAll<HTMLInputElement>('input[name="tk-agent"]'));
    expect(radios.map((r) => [r.value, r.checked, r.disabled])).toEqual([
      ['claude-code:ac_cc_1', true, false],
      ['claude-code:ac_cc_2', false, false],
      ['codex:ac_cx_1', false, true],
    ]);
    expect(text('#tk-a-2-d')).toBe('Sign-in needed');
    expect(text('#tk-folder-hint')).toBe('The folder of project PAY in Ticket systems.');
    expect(el.querySelector<HTMLInputElement>('#tk-branch')!.value).toBe('gaterook/pay-311');
    expect(el.querySelector<HTMLInputElement>('#tk-perm-edit')!.checked).toBe(true);
    expect(text('#tk-prompt-masked')).toBe(
      '2 values that look like passwords were replaced with ‹masked› before the agent sees them.',
    );
    expect(el.querySelector<HTMLTextAreaElement>('#tk-prompt')!.value).toBe(
      'Work on PAY-311: Retry failed refund webhooks.',
    );
  });

  it('asks the selected account for its models and clears the last account’s choices on failure', async () => {
    const { el, fixture, host } = await render();
    const options = () => Array.from(el.querySelectorAll<HTMLOptionElement>('#tk-model option')).map(o => o.textContent?.trim());
    expect(api.accountModels).toHaveBeenCalledWith('ac_cc_1');
    expect(options()).toEqual(['Default', 'Account Sonnet']);
    api.accountModels.mockResolvedValueOnce({ models: [], message: 'The CLI did not offer any models.' });
    host.preview.set(preview({ accountId: 'ac_cc_2' }));
    await fixture.whenStable();
    expect(api.accountModels).toHaveBeenCalledWith('ac_cc_2');
    expect(options()).toEqual(['Default']);
    expect(el.querySelector('#tk-model-hint')?.textContent).toContain('did not offer any models');
  });

  it('starts with the chosen mode, model, effort and endpoints, and the message only when edited', async () => {
    const { el, submit, host, fixture } = await render();
    const set = (sel: string, value: string) => {
      const s = el.querySelector<HTMLSelectElement>(sel)!;
      s.value = value;
      s.dispatchEvent(new Event('change'));
    };
    set('#tk-model', 'sonnet');
    set('#tk-effort', 'high');
    el.querySelector<HTMLInputElement>('#tk-perm-ask')!.dispatchEvent(new Event('change'));
    const billing = el.querySelector<HTMLInputElement>(
      'input[name="tk-endpoints"][value="billing"]',
    )!;
    billing.checked = false;
    billing.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    await submit();
    expect(api.startRun).toHaveBeenCalledWith({
      previewId: 'pv_1',
      mode: 'ask',
      model: 'sonnet',
      effort: 'high',
      endpoints: ['default'],
    });
    expect(host.started?.id).toBe('run_1');
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      title: 'Starting the agent',
    });

    const prompt = el.querySelector<HTMLTextAreaElement>('#tk-prompt')!;
    prompt.value = 'Only the webhook, please.';
    prompt.dispatchEvent(new Event('input'));
    await submit();
    expect(api.startRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'Only the webhook, please.' }),
    );
  });

  it('keeps restricted permissions and excluded endpoints when reviewing a different folder', async () => {
    const { el, submit, host, fixture } = await render();
    el.querySelector<HTMLInputElement>('#tk-perm-ask')!.click();
    el.querySelector<HTMLInputElement>('input[name="tk-endpoints"][value="billing"]')!.click();
    const refreshed = preview({ previewId: 'pv_web', folderId: 'web' });
    host.preview.set({ ...refreshed, endpoints: [...refreshed.endpoints, { slug: 'new', env: 'dev', description: null }] });
    await fixture.whenStable();
    await submit();
    expect(api.startRun).toHaveBeenCalledWith({ previewId: 'pv_web', mode: 'ask', endpoints: ['default'] });
  });

  it('takes Bypass permissions only once the person confirms it, and puts the mode back if not', async () => {
    const { el, submit, host, fixture } = await render();
    const bypass = el.querySelector<HTMLInputElement>('#tk-perm-bypass')!;
    bypass.checked = true;
    bypass.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(host.confirm).toHaveBeenCalledTimes(1);
    expect(el.querySelector<HTMLInputElement>('#tk-perm-edit')!.checked).toBe(true);
    expect(bypass.checked).toBe(false);

    host.confirm.mockResolvedValue(true);
    bypass.checked = true;
    bypass.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(bypass.checked).toBe(true);
    await submit();
    expect(api.startRun.mock.calls[0][0].mode).toBe('bypass');
  });

  it('sends the pictures you leave in, says the start status, and what wasn’t done', async () => {
    api.startRun.mockResolvedValue({
      run: run(),
      masked: 0,
      warnings: ['GateRook could not move PAY-311 to In Progress: no move leads there.'],
    });
    const image = (id: string, name: string) =>
      ({ id, name, mimeType: 'image/png', size: 68, data: 'iVBORw0KGgo=' }) as const;
    const { el, text, submit, fixture } = await render(
      preview({
        startStatus: 'In Progress',
        images: [image('im_1', 'checkout.png'), image('im_2', 'error.png')],
      }),
    );
    expect(el.querySelector<HTMLInputElement>('#tk-folder')!.value).toBe('~/code/payments-api');
    const boxes = Array.from(el.querySelectorAll<HTMLInputElement>('input[id^="tk-get-image-"]'));
    expect(boxes.map((b) => b.checked)).toEqual([true, true]);
    expect(text('#tk-get-images-hint')).toBe(
      "GateRook can't mask a secret inside an image. Look at it in From Jira before the agent does.",
    );
    expect(Array.from(el.querySelectorAll('.gw-text-caption')).map((c) => c.textContent)).toContain(
      'Starting moves PAY-311 to In Progress in Jira.',
    );
    boxes[1].checked = false;
    boxes[1].dispatchEvent(new Event('change'));
    await fixture.whenStable();
    await submit();
    expect(api.startRun.mock.calls[0][0].images).toEqual(['im_1']);
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      tone: 'warning',
      title: 'PAY-311: not everything was done',
      body: 'GateRook could not move PAY-311 to In Progress: no move leads there.',
    });
  });

  it('asks the page for another account’s preview, and never for the one shown', async () => {
    const { el, host, fixture } = await render();
    el.querySelector<HTMLInputElement>('input[value="claude-code:ac_cc_1"]')!.dispatchEvent(
      new Event('change'),
    );
    expect(host.chosen).toBeNull();
    el.querySelector<HTMLInputElement>('input[value="claude-code:ac_cc_2"]')!.dispatchEvent(
      new Event('change'),
    );
    await fixture.whenStable();
    expect(host.chosen?.accountId).toBe('ac_cc_2');
  });

  it('can’t start while the core names problems, and says them', async () => {
    const { el, text, submit } = await render(
      preview({ problems: ['Choose a folder for PAY in Ticket systems.'] }),
    );
    const start = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.getAttribute('aria-describedby')).toBe('tk-start-problems');
    expect(text('#tk-start-problems')).toBe(
      "Claude Code can't start yet Choose a folder for PAY in Ticket systems.",
    );
    await submit();
    expect(api.startRun).not.toHaveBeenCalled();
  });

  it('asks for a new preview when this one expired, and says other failures as they come', async () => {
    api.startRun.mockRejectedValueOnce(
      new ApiError('conflict', 409, { title: 'Preview expired', detail: 'Review the run again.' }),
    );
    const { submit, host } = await render();
    await submit();
    expect(host.expired).toBe(true);
    api.startRun.mockRejectedValueOnce(
      new ApiError('unprocessable', 422, {
        title: 'Worktree not made',
        detail: 'main is checked out elsewhere.',
      }),
    );
    host.expired = false;
    await submit();
    expect(host.expired).toBe(false);
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      tone: 'danger',
      title: 'Worktree not made',
      body: 'main is checked out elsewhere.',
    });
  });
});
