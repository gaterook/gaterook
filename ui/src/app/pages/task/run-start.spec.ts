import { NgTemplateOutlet } from '@angular/common';
import { Component, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { AgentModelList, DevelopmentApi, Run, RunPreview } from '../../core/api/development.api';
import { AgentModelsStore } from '../../core/stores/agent-models.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunStart, placeholderPreview } from './run-start';
import { TaskStartAttachments } from './task-start-attachments';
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

// The page shows the start box's Run card and options beside it, as here.
@Component({
  imports: [GwRunStart, NgTemplateOutlet],
  template: `<form
    gwRunStart
    [preview]="preview()"
    [placeholder]="placeholder()"
    [reading]="reading()"
    [previewFailed]="failed()"
    [choices]="choices"
    host="github.com"
    [confirmBypass]="confirm"
    (choose)="chosen = $event"
    (started)="started = $event"
    (expired)="expired = true"
  ></form>
  @if (start(); as s) {<aside><ng-container [ngTemplateOutlet]="s.aside()" /></aside>}`,
})
class Host {
  readonly start = viewChild(GwRunStart);
  readonly preview = signal<RunPreview>(preview());
  readonly placeholder = signal(false);
  readonly reading = signal(false);
  readonly failed = signal(false);
  readonly choices = CHOICES;
  readonly confirm = vi.fn().mockResolvedValue(false);
  chosen: StartChoice | null = null;
  started: Run | null = null;
  expired = false;
}

let api: {
  scopeBranches: ReturnType<typeof vi.fn>;
  startRun: ReturnType<typeof vi.fn>;
  rememberRunMode: ReturnType<typeof vi.fn>;
  accountModels: ReturnType<typeof vi.fn>;
  recommendSkills: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  api = {
    scopeBranches: vi.fn().mockResolvedValue({ branches: ['main'], defaultBranch: 'main' }),
    accountModels: vi.fn().mockResolvedValue({ models: [{ id: 'sonnet', label: 'Account Sonnet' }], message: null }),
    startRun: vi.fn().mockResolvedValue({ run: run(), masked: 0, warnings: [] }),
    rememberRunMode: vi.fn().mockResolvedValue({ mode: 'edit' }),
    recommendSkills: vi.fn().mockResolvedValue({ recommended: [] }),
  };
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
afterEach(() => {
  document.body.innerHTML = '';
  localStorage.removeItem('gw-model-efforts');
});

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

/** Opens one of the start box's menus (`tk-agent`, `tk-mode`) and picks the option with this value. */
async function pick(el: HTMLElement, menu: string, value: string) {
  const trigger = el.querySelector('#' + menu)!.closest('.gw-menu-host')!.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
  el.querySelector<HTMLElement>(`#${menu} [data-value="${value}"]`)!.click();
  await new Promise((r) => setTimeout(r));
}

const selected = (el: HTMLElement, menu: string) =>
  el.querySelector(`#${menu} [aria-selected="true"]`)?.getAttribute('data-value') ?? null;

/** Chooses a model and one of its levels, the way the picker commits them. */
async function pickModel(el: HTMLElement, model: string, effort = '') {
  const trigger = el.querySelector<HTMLButtonElement>('#tk-model')!;
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
  TestBed.tick();
  el.querySelector<HTMLElement>(`#tk-model-options [data-value="${model}"]`)!.click();
  TestBed.tick();
  el.querySelector<HTMLElement>(`#tk-model-effort [data-value="${effort}"]`)!.click();
  await new Promise((r) => setTimeout(r));
}

const modelRows = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('#tk-model-options [role="option"]'));
const modelNames = (el: HTMLElement) => modelRows(el).map(row => row.querySelector('.gw-menu__label')?.textContent);
const modelSummary = (el: HTMLElement) => el.querySelector('#tk-model')!.textContent!.replace(/\s+/g, ' ').trim();

/** A line of the Run card beside the box. */
const runLine = (el: HTMLElement, key: string) =>
  Array.from(el.querySelectorAll('.gw-kv__row')).find((r) => r.querySelector('dt')?.textContent === key)
    ?.querySelector('dd')?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

describe('Start review', () => {
  const bug = '/ecc:orch-fix-defect';
  const feature = '/ecc:orch-add-feature';
  const skillBox = (el: HTMLElement, id: string) =>
    el.querySelector<HTMLInputElement>(`input[name="tk-skills"][value="${id}"]`);
  const browse = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button[aria-controls="tk-skill-list"]')!.click();
  function pendingRecommendations() {
    let resolve!: (result: { recommended: string[] }) => void;
    const promise = new Promise<{ recommended: string[] }>(r => { resolve = r; });
    return { promise, resolve };
  }

  it('opens the model and effort block from the button directly below the message input', async () => {
    const { el } = await render();
    const toolbar = el.querySelector('#tk-start-text')!.closest('.gw-composer__box')!.nextElementSibling!;
    expect(toolbar.classList).toContain('gw-composer__options');
    const button = toolbar.querySelector<HTMLButtonElement>('#tk-model')!;
    expect(button.classList).toContain('gw-btn--ghost');
    expect(button.textContent).toContain('Default effort');
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('#tk-model-menu')!.hasAttribute('hidden')).toBe(false);
  });

  it('does not offer TurboCode when starting a run', async () => {
    const { el, fixture, submit } = await render();
    const offersTurbo = () => el.querySelector('#tk-turbo-code') !== null || el.querySelector('#tk-turbo-limit') !== null
      || (el.textContent ?? '').includes('TurboCode');
    expect(offersTurbo()).toBe(false);
    await submit();
    const submitted = api.startRun.mock.lastCall?.[0];
    expect(submitted?.previewId).toBe('pv_1');
    expect(submitted?.turboCode).toBeUndefined();
    expect(submitted?.turboConcurrency).toBeUndefined();

    for (const agent of ['codex', 'cursor'] as const) {
      api.startRun.mockClear();
      fixture.componentInstance.preview.set(preview({ agent, previewId: `${agent}-preview` }));
      await fixture.whenStable();
      expect(offersTurbo()).toBe(false);
      await submit();
      const submitted = api.startRun.mock.lastCall?.[0];
      expect(submitted?.previewId).toBe(`${agent}-preview`);
      expect(submitted?.turboCode).toBeUndefined();
      expect(submitted?.turboConcurrency).toBeUndefined();
    }
  });

  it('carries local files to the matching issue once and keeps them through a failed start', async () => {
    const png = { clipboardPng: 'iVBORw0KGgo=' };
    TestBed.inject(TaskStartAttachments).set('tc_1', 'PAY-311', [
      { attachment: png, display: 'Screenshot.png', folder: false,
        preview: { image: { mimeType: 'image/png', data: png.clipboardPng }, src: 'data:image/png;base64,' + png.clipboardPng } },
      { attachment: 'gr_file', display: 'notes.txt', preview: null, folder: false },
      { attachment: 'gr_remove', display: 'other.txt', preview: null, folder: false },
    ]);
    const { fixture, el, host, submit } = await render(preview({ connectionId: 'another' }));
    expect(el.querySelector('[aria-label="Files for the agent"]')).toBeNull();
    host.preview.set(preview());
    await fixture.whenStable();
    const files = () => el.querySelector('[aria-label="Files for the agent"]');
    expect(files()?.querySelector('button[aria-label="Preview Screenshot.png"]')).toBeTruthy();
    (files()!.querySelector('button[aria-label="Remove other.txt"]') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(document.activeElement?.id).toBe('tk-start-text');
    host.preview.set(preview({ previewId: 'pv_2', accountId: 'ac_cc_2' }));
    await fixture.whenStable();
    api.startRun.mockRejectedValueOnce(new Error('Try again'));
    await submit();
    expect(api.startRun.mock.lastCall?.[0].attachments).toEqual([png, 'gr_file']);
    expect(files()?.textContent).toContain('notes.txt');
    await submit();
    expect(api.startRun.mock.lastCall?.[0].attachments).toEqual([png, 'gr_file']);
    expect(files()).toBeNull();
    host.preview.set(preview({ key: 'PAY-312' }));
    await fixture.whenStable();
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).not.toHaveProperty('attachments');
    expect(TestBed.inject(TaskStartAttachments).take('tc_1', 'PAY-311')).toEqual([]);
  });

  it('keeps setup instructions with their connection and issue through remounts and late or failed starts', async () => {
    const first = await render();
    const field = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
    const type = (el: HTMLElement, text: string) => {
      field(el).value = text;
      field(el).dispatchEvent(new Event('input'));
    };
    let accept!: () => void;
    api.startRun.mockImplementationOnce(() => new Promise(resolve => {
      accept = () => resolve({ run: run(), warnings: [] });
    }));
    type(first.el, 'Review the webhook');
    first.el.querySelector<HTMLButtonElement>('[type="submit"]')!.click();
    first.fixture.destroy();

    const next = await render(preview({ connectionId: 'tc_2' }));
    expect(field(next.el).value).toBe('');
    type(next.el, 'Use the second tracker');
    next.host.preview.set(preview({ key: 'PAY-312' }));
    await next.fixture.whenStable();
    expect(field(next.el).value).toBe('');
    next.host.preview.set(preview());
    await next.fixture.whenStable();
    expect(field(next.el).value).toBe('Review the webhook');
    type(next.el, 'Add the retry test');
    accept();
    await next.fixture.whenStable();
    expect(field(next.el).value).toBe('Add the retry test');
    expect(next.host.started).toBeNull();
    api.startRun.mockRejectedValueOnce(new Error('Try again'));
    await next.submit();
    expect(field(next.el).value).toBe('Add the retry test');
    await next.submit();
    expect(field(next.el).value).toBe('');
    next.host.preview.set(preview({ connectionId: 'tc_2' }));
    await next.fixture.whenStable();
    expect(field(next.el).value).toBe('Use the second tracker');
  });

  it('keeps an unsent attachment when the user leaves the start review to fix the project settings', async () => {
    const file = { attachment: 'gr_log', display: 'order.log', folder: false, preview: null };
    TestBed.inject(TaskStartAttachments).set('tc_1', 'PAY-311', [file]);
    const review = await render(preview({ problems: ['Choose a folder in Ticket systems.'] }));
    expect(review.text('[aria-label="Files for the agent"]')).toContain('order.log');
    review.fixture.destroy();
    const other = { attachment: 'gr_other', display: 'web.log', folder: false, preview: null };
    TestBed.inject(TaskStartAttachments).set('tc_2', 'PAY-311', [other]);
    const another = await render(preview({ connectionId: 'tc_2' }));
    expect(another.text('[aria-label="Files for the agent"]')).toContain('web.log');
    another.fixture.destroy();
    const reopened = await render();
    expect(reopened.text('[aria-label="Files for the agent"]')).toContain('order.log');
    await reopened.submit();
    expect(api.startRun.mock.lastCall?.[0].attachments).toEqual(['gr_log']);
    expect(TestBed.inject(TaskStartAttachments).take('tc_2', 'PAY-311')).toEqual([other]);
  });

  it('caps retained issue drafts and names the issue whose attachments need to be reselected', () => {
    const drafts = TestBed.inject(TaskStartAttachments);
    const files = [{ attachment: 'gr_log', display: 'order.log', folder: false, preview: null }];
    for (const key of ['PAY-311', 'PAY-312', 'PAY-313', 'PAY-314']) drafts.set('tc_1', key, files);
    expect(drafts.take('tc_1', 'PAY-311')).toEqual([]);
    expect(drafts.take('tc_1', 'PAY-312')).toEqual(files);
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({ tone: 'warning', title: expect.stringContaining('PAY-311') });
  });

  it('counts selected ticket images and local files together before starting', async () => {
    const files = Array.from({ length: 10 }, (_, i) =>
      ({ attachment: 'gr_' + i, display: `file-${i}.txt`, folder: false, preview: null }));
    TestBed.inject(TaskStartAttachments).set('tc_1', 'PAY-311', files);
    const image = { id: 'im1', name: 'issue.png', mimeType: 'image/png', size: 68, data: 'iVBORw0KGgo=' };
    const { el, text, fixture, submit } = await render(preview({ images: [image] }));
    expect(runLine(el, 'Gets')).toContain('1 screenshot, 10 local files');
    expect(text('#tk-start-files-limit')).toContain('deselect a ticket image');
    await submit();
    expect(api.startRun).not.toHaveBeenCalled();
    const checkbox = el.querySelector<HTMLInputElement>('#tk-get-image-0')!;
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(text('#tk-start-files-limit')).toBeNull();
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ images: [], attachments: files.map(f => f.attachment) });
  });

  it('selects skills beyond the first page and keeps them when a new search hides them', async () => {
    const skills = Array.from({ length: 330 }, (_, i) => ({ id: '/ecc:test-' + i, name: 'Test ' + i, description: 'Run checks.', provider: 'ECC' }));
    const { el, fixture, submit } = await render(preview({ skills }));
    browse(el);
    await fixture.whenStable();
    expect(el.querySelectorAll('input[name=tk-skills]')).toHaveLength(12);
    const query = el.querySelector<HTMLInputElement>('#tk-skill-search')!;
    query.value = 'ecc 329';
    query.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    skillBox(el, '/ecc:test-329')!.click();
    query.value = '';
    query.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(skillBox(el, '/ecc:test-329')).toBeNull();
    await submit();
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual(['/ecc:test-329']);
  });

  it('selects the recommended skill, searches the catalog and remembers a manual choice for this issue', async () => {
    api.recommendSkills.mockResolvedValue({ recommended: [bug] });
    const { el, fixture, host, submit } = await render();
    expect(api.recommendSkills).toHaveBeenCalledWith('pv_1');
    expect(skillBox(el, bug)?.checked).toBe(true);
    expect(skillBox(el, feature)).toBeNull();
    expect(el.querySelector('#tk-skill-list label')?.textContent).toContain('Recommended');
    await submit();
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual([bug]);
    skillBox(el, bug)!.click();
    browse(el);
    await fixture.whenStable();
    const search = el.querySelector<HTMLInputElement>('#tk-skill-search')!;
    search.value = 'capability';
    search.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(skillBox(el, bug)).toBeNull();
    skillBox(el, feature)!.click();
    host.preview.set(preview({ previewId: 'pv_2', accountId: 'ac_cc_2' }));
    await fixture.whenStable();
    await submit();
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual([feature]);
    skillBox(el, feature)!.click();
    await submit();
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual([]);
    host.preview.set(preview({ previewId: 'pv_3', key: 'PAY-312' }));
    await fixture.whenStable();
    await submit();
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual([bug]);
  });

  it('lets the core finish a fast start and keeps a manual choice when suggestions arrive late', async () => {
    const pending = pendingRecommendations();
    api.recommendSkills.mockReturnValueOnce(pending.promise);
    const fixture = TestBed.createComponent(Host);
    const el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await Promise.resolve();
    const form = el.querySelector('form')!;
    form.dispatchEvent(new Event('submit'));
    expect(api.startRun.mock.lastCall?.[0]).not.toHaveProperty('skills');
    await Promise.resolve();
    browse(el);
    fixture.detectChanges();
    skillBox(el, feature)!.click();
    pending.resolve({ recommended: [bug] });
    await fixture.whenStable();
    expect(skillBox(el, bug)?.checked).toBe(false);
    expect(skillBox(el, feature)?.checked).toBe(true);
    form.dispatchEvent(new Event('submit'));
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual([feature]);
  });

  it('discards recommendations from a previous task, and keeps manual choices available on errors', async () => {
    const pending = pendingRecommendations();
    api.recommendSkills.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error());
    const fixture = TestBed.createComponent(Host);
    const el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await Promise.resolve();
    fixture.componentInstance.preview.set(preview({ previewId: 'pv_2', key: 'OTHER-2' }));
    fixture.detectChanges();
    pending.resolve({ recommended: [bug] });
    await fixture.whenStable();
    expect(el.textContent).toContain('Skill recommendations are unavailable');
    browse(el);
    await fixture.whenStable();
    expect(skillBox(el, bug)?.checked).toBe(false);
    skillBox(el, feature)!.click();
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(api.startRun.mock.lastCall?.[0].skills).toEqual([feature]);
  });

  it('shows what the selected mode lets the agent do with project tickets', async () => {
    const { el, text, fixture } = await render();
    expect(text('#tk-ticket-access')).toContain('search and read tickets in PAY without asking');
    expect(text('#tk-ticket-access')).toContain('post comments on those tickets without asking');
    expect(el.querySelector('#tk-mode [data-value="plan"]')).toBeNull();
    await pick(el, 'tk-mode', 'ask');
    await fixture.whenStable();
    expect(text('#tk-ticket-access')).toContain('You review each comment before it is posted.');
  });

  it('counts the project’s rules for agents with what the agent gets, until you edit the first message', async () => {
    const { el, fixture, host } = await render(preview({ rules: 2, masked: 1 }));
    expect(runLine(el, 'Gets')).toBe('The first message from the template · 2 rules for agents · 1 value masked');
    // Your own words are what the agent gets then, with the rules or without them.
    const prompt = el.querySelector<HTMLTextAreaElement>('#tk-prompt')!;
    prompt.value = 'Fix the rounding.';
    prompt.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(runLine(el, 'Gets')).toBe('Your edited first message · 1 value masked');
    host.preview.set(preview({ previewId: 'pv_2', key: 'PAY-312', rules: 1 }));
    await fixture.whenStable();
    expect(runLine(el, 'Gets')).toBe('The first message from the template · 1 rule for agents');
  });

  it('shows the run exactly as the core previewed it', async () => {
    const { el, text } = await render(preview({ masked: 2 }));
    expect(text('#tk-start-t')).toBe('Start an agent on PAY-311');
    const options = Array.from(el.querySelectorAll<HTMLElement>('#tk-agent [role="option"]'));
    expect(options.map((o) => [o.dataset['value'], o.getAttribute('aria-selected'), o.getAttribute('aria-disabled')])).toEqual([
      ['claude-code:ac_cc_1', 'true', null],
      ['claude-code:ac_cc_2', 'false', null],
      ['codex:ac_cx_1', 'false', 'true'],
    ]);
    expect(options[2].querySelector('.gw-menu__hint')?.textContent).toBe('Sign-in needed');
    expect(options.map(option => option.querySelector('img[alt=""]')?.getAttribute('src'))).toEqual([
      'agent-logos/claude-code.svg', 'agent-logos/claude-code.svg', 'agent-logos/codex.svg',
    ]);
    expect(runLine(el, 'Works in')).toBe('A new worktree of ~/code/payments-api on gaterook/pay-311, from main');
    expect(runLine(el, 'Can use')).toBe('All 2 endpoints');
    expect(runLine(el, 'Gets')).toBe('The first message from the template · 2 values masked');
    expect(runLine(el, 'On start')).toBe('Starting leaves PAY-311 as it is in Jira.');
    expect(text('#tk-folder-hint')).toBe('The folder of project PAY in Ticket systems.');
    expect(el.querySelector<HTMLInputElement>('#tk-branch')!.value).toBe('gaterook/pay-311');
    expect(selected(el, 'tk-mode')).toBe('edit');
    expect(text('#tk-prompt-masked')).toBe(
      '2 values that look like passwords were replaced with ‹masked› before the agent sees them.',
    );
    expect(el.querySelector<HTMLTextAreaElement>('#tk-prompt')!.value).toBe(
      'Work on PAY-311: Retry failed refund webhooks.',
    );
  });

  it('keeps a large repository selection behind one closed button', async () => {
    const folders = Array.from({ length: 24 }, (_, index) => ({
      id: 'repo-' + index, folder: '/code/project-' + index, folderDisplay: '/code/project-' + index, baseBranch: 'main',
    }));
    const { el, fixture } = await render(preview({ folders, folderIds: folders.map(f => f.id), folderId: null }));
    const form = el.querySelector('form')!;
    const trigger = form.querySelector<HTMLButtonElement>('#tk-repositories-button')!;
    expect(trigger.textContent).toContain('project-0');
    expect(trigger.textContent).toContain('+23');
    expect(trigger.textContent).not.toContain('project-1');
    expect(form.querySelectorAll('[aria-controls="tk-repositories-panel"]')).toHaveLength(1);
    expect(form.querySelector('gw-run-base-branch')).toBeNull();
    trigger.click();
    await fixture.whenStable();
    expect(form.querySelectorAll('#tk-repositories-panel input[name="tk-run-repos"]:checked')).toHaveLength(folders.length);
    trigger.click();
    await fixture.whenStable();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(form.querySelector('gw-run-base-branch')).toBeNull();
  });

  it('previews a custom branch in the suggested first message and validates the name before starting', async () => {
    const p = preview({ message: 'Use gaterook/pay-311. Keep gaterook/pay-311-backup.' });
    const { el, submit, fixture, host } = await render(p);
    const field = el.querySelector<HTMLInputElement>('#tk-branch')!;
    const change = async (name: string) => {
      field.value = name;
      field.dispatchEvent(new Event('input'));
      await fixture.whenStable();
    };
    for (const name of ['', 'feature/../checkout', 'feature.lock/test', 'feature checkout', 'HEAD', 'refs/heads/new', 'main']) {
      await change(name);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      el.querySelector('form')!.dispatchEvent(new Event('submit'));
    }
    expect(api.startRun).not.toHaveBeenCalled();
    await change('feature/pay-311');
    expect(el.querySelector<HTMLTextAreaElement>('#tk-prompt')!.value).toBe('Use feature/pay-311. Keep gaterook/pay-311-backup.');
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ branch: 'feature/pay-311' });
    expect(api.startRun.mock.lastCall?.[0]).not.toHaveProperty('message');
    host.preview.set(preview({ key: 'PAY-312', branch: 'gaterook/pay-312' }));
    await fixture.whenStable();
    expect(field.value).toBe('gaterook/pay-312');
  });

  it('asks the selected account for its models and clears the last account’s choices on failure', async () => {
    const { el, fixture, host } = await render();
    const openPicker = async () => {
      const trigger = el.querySelector<HTMLButtonElement>('#tk-model')!;
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
      await fixture.whenStable();
    };
    expect(api.accountModels).toHaveBeenCalledWith('ac_cc_1', false);
    await openPicker();
    expect(modelNames(el)).toEqual(['Default', 'Account Sonnet']);
    api.accountModels.mockResolvedValueOnce({ models: [], message: 'The CLI did not offer any models.' });
    host.preview.set(preview({ accountId: 'ac_cc_2' }));
    await fixture.whenStable();
    expect(api.accountModels).toHaveBeenCalledWith('ac_cc_2', false);
    await openPicker();
    expect(modelNames(el)).toEqual(['Default']);
    expect(el.querySelector('#tk-model-hint')?.textContent).toContain('did not offer any models');
  });

  it('reuses cached models without showing a spinner or requesting again when switching IDEs back and forth', async () => {
    api.accountModels.mockImplementation((id: string) =>
      Promise.resolve({
        models: [{ id: `model-${id}`, label: `Model ${id}` }],
        message: null,
      }),
    );
    const { el, fixture, host } = await render();
    expect(api.accountModels).toHaveBeenCalledTimes(1);
    expect(el.querySelector('#tk-model .gw-spinner')).toBeNull();

    host.preview.set(preview({ agent: 'cursor', accountId: 'ac_cursor' }));
    await fixture.whenStable();
    expect(api.accountModels).toHaveBeenCalledTimes(2);

    // Switching back to Claude Code uses cache immediately with no spinner and no extra request.
    host.preview.set(preview({ agent: 'claude-code', accountId: 'ac_cc_1' }));
    TestBed.tick();
    expect(el.querySelector('#tk-model .gw-spinner')).toBeNull();
    await fixture.whenStable();
    expect(api.accountModels).toHaveBeenCalledTimes(2);
  });

  it('refreshes an older Codex catalog on opening and keeps the current pick while the new models arrive', async () => {
    const previous = { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' };
    const latest = { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' };
    let finish!: (list: AgentModelList) => void;
    const response = new Promise<AgentModelList>(resolve => { finish = resolve; });
    api.accountModels
      .mockResolvedValueOnce({ models: [previous], loadedAt: new Date(Date.now() - 120_000).toISOString(), message: null })
      .mockReturnValueOnce(response);
    const { el, fixture, submit } = await render(preview({ agent: 'codex', accountId: 'ac_cx_1', model: previous.id }));
    const trigger = el.querySelector<HTMLButtonElement>('#tk-model')!;
    const rows = () => modelRows(el).map(row => row.dataset['value']);
    expect(api.accountModels.mock.calls).toEqual([['ac_cx_1', false]]);

    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await fixture.whenStable();
    expect(api.accountModels).toHaveBeenLastCalledWith('ac_cx_1', true);
    expect(rows()).toEqual(['', previous.id]);
    expect(trigger.textContent).toContain(previous.label);
    expect(trigger.getAttribute('aria-busy')).toBeNull();
    trigger.click();
    await fixture.whenStable();
    trigger.click();
    await fixture.whenStable();
    expect(api.accountModels).toHaveBeenCalledTimes(2);

    finish({ models: [previous, latest], message: null });
    await response;
    await fixture.whenStable();
    expect(rows()).toEqual(['', latest.id, previous.id]);
    expect(selected(el, 'tk-model-options')).toBe(previous.id);
    await pickModel(el, latest.id);
    await submit();
    expect(api.startRun.mock.lastCall?.[0].model).toBe(latest.id);
  });

  it('submits the saved model and effort and keeps explicit defaults through a preview refresh', async () => {
    const { el, fixture, host, submit } = await render(preview({ model: 'sonnet', effort: 'xhigh' }));
    expect(modelSummary(el)).toBe('Model and effort: Account Sonnet · Extra high');
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ model: 'sonnet', effort: 'xhigh' });

    await pickModel(el, '');
    host.preview.set(preview({ previewId: 'pv_next', model: 'sonnet', effort: 'max' }));
    await fixture.whenStable();
    expect(modelSummary(el)).toBe('Model and effort: Default model · Default effort');
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ previewId: 'pv_next', model: '', effort: '' });
  });

  it('starts at the effort last chosen for the model on this account unless the task names one', async () => {
    const { el, fixture, host, submit } = await render(preview({ model: 'sonnet', effort: null }));
    await pickModel(el, 'sonnet', 'high');
    // Another task of the same account.
    TestBed.inject(AgentModelsStore).saveEffort('ac_cc_1', 'sonnet', 'max');
    host.preview.set(preview({ key: 'PAY-313', previewId: 'pv_other', model: 'sonnet', effort: null }));
    await fixture.whenStable();
    expect(modelSummary(el)).toBe('Model and effort: Account Sonnet · Max');
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ previewId: 'pv_other', effort: 'max' });
    host.preview.set(preview({ key: 'PAY-313', previewId: 'pv_named', model: 'sonnet', effort: 'low' }));
    await fixture.whenStable();
    expect(modelSummary(el)).toBe('Model and effort: Account Sonnet · Low');
  });

  it('starts with the last used model and keeps a newer family shortcut after the preview refreshes', async () => {
    api.accountModels.mockResolvedValue({
      models: [
        { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', favorite: true },
        { id: 'claude-sonnet-4-10', label: 'Sonnet 4.10' },
      ],
      recentModelIds: ['retired', 'claude-sonnet-4-6'], message: null,
    });
    const { el, text, fixture, submit, host } = await render(preview({ model: 'retired' }));
    const account = el.querySelector('#tk-agent')!.closest('.gw-menu-host')!;
    expect(account.nextElementSibling?.querySelector('#tk-model')).toBeTruthy();
    expect(text('#tk-model')).toContain('Sonnet 4.6');
    await submit();
    expect(api.startRun.mock.lastCall?.[0].model).toBe('claude-sonnet-4-6');

    // The picker lists the latest models first in its menu.
    const options = async () => {
      el.querySelector<HTMLButtonElement>('#tk-model')!.click();
      await fixture.whenStable();
      return modelNames(el);
    };
    expect(await options()).toEqual(['Default', 'Sonnet 4.10', 'Sonnet 4.6']);
    await pickModel(el, 'claude-sonnet-4-10');
    host.preview.set(preview({ previewId: 'pv_updated' }));
    await fixture.whenStable();
    await submit();
    expect(api.startRun.mock.lastCall?.[0].model).toBe('claude-sonnet-4-10');

    api.accountModels.mockResolvedValue({
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }], recentModelIds: ['', 'gpt-6.2-sol'],
    });
    host.preview.set(preview({ agent: 'codex', accountId: 'ac_cx_1' }));
    await fixture.whenStable();
    expect(text('#tk-model')).toContain('Default effort');
    expect(await options()).toEqual(['Default', 'GPT-6.2 Sol']);
  });

  it('shows loading in the picker and ignores a late catalog from the previous account', async () => {
    const { el, fixture, host } = await render();
    let finishPrevious!: (models: AgentModelList) => void;
    const previous = new Promise<AgentModelList>(resolve => { finishPrevious = resolve; });
    api.accountModels.mockReturnValueOnce(previous).mockResolvedValueOnce({
      models: [{ id: 'opus', label: 'Third account Opus' }], recentModelIds: ['opus'], message: null,
    });
    host.preview.set(preview({ accountId: 'ac_cc_2', model: 'remembered' }));
    TestBed.tick();
    const trigger = el.querySelector<HTMLButtonElement>('#tk-model')!;
    expect(trigger.textContent).toContain('remembered');
    expect(el.querySelector('[type="submit"]')?.getAttribute('aria-describedby')).toBe('tk-model-hint tk-start-keys');
    expect(trigger.getAttribute('aria-busy')).toBeNull();
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    trigger.click();
    TestBed.tick();
    expect(el.querySelector('#tk-model-menu [role="status"]')?.textContent).toContain('Loading models');
    expect(el.querySelector('#tk-model-menu [data-value="sonnet"]')).toBeNull();
    host.preview.set(preview({ accountId: 'ac_cc_3' }));
    TestBed.tick();
    finishPrevious({ models: [{ id: 'haiku', label: 'Late account Haiku' }], recentModelIds: ['haiku'], message: null });
    await fixture.whenStable();
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    expect(trigger.textContent).toContain('Third account Opus');
    expect(el.querySelector('#tk-model-menu [data-value="opus"]')).not.toBeNull();
    expect(el.querySelector('#tk-model-menu [data-value="haiku"]')).toBeNull();
  });

  it('can start with an explicit Default before a remembered model finishes loading', async () => {
    const { el, fixture, host } = await render();
    let finish!: (list: AgentModelList) => void;
    api.accountModels.mockReturnValueOnce(new Promise<AgentModelList>(resolve => { finish = resolve; }));
    host.preview.set(preview({ accountId: 'ac_cc_2', model: 'saved' }));
    TestBed.tick();
    await pickModel(el, '');
    TestBed.tick();
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(api.startRun.mock.lastCall?.[0].model).toBe('');
    finish({ models: [{ id: 'saved', label: 'Saved model' }], recentModelIds: ['saved'], message: null });
    await fixture.whenStable();
    expect(el.querySelector('#tk-model')!.textContent).toContain('Default');
  });

  it('checks a saved Cursor variant missing from the brief catalog before starting with it', async () => {
    const saved = 'sol[reasoning=high,fast=false]';
    const current = 'sol[reasoning=low,fast=false]';
    const base = { models: [{ id: current, label: 'Sol' }], defaultModel: current, message: null };
    api.accountModels.mockImplementation((_account: string, requested?: string) => Promise.resolve(
      requested === saved ? { ...base, models: [...base.models, { id: saved, label: 'Sol' }] } : base));
    const { text, submit } = await render(preview({ agent: 'cursor', model: saved }));
    expect(api.accountModels).toHaveBeenCalledWith('ac_cc_1', saved);
    expect(text('#tk-model')).toContain('High');
    await submit();
    expect(api.startRun.mock.lastCall?.[0].model).toBe(saved);
  });

  it('starts with an explicit native Ultra override and resets it for another account', async () => {
    api.accountModels.mockResolvedValue({ models: [{ id: 'native', label: 'Native', supportsUltra: true, supportsFast: true }],
      defaultModel: 'native', ultraMode: true, fastMode: false, message: null });
    const { el, fixture, submit, host } = await render(preview({ agent: 'codex', effort: null }));
    const open = async () => {
      el.querySelector<HTMLButtonElement>('#tk-model')!.click();
      await fixture.whenStable();
      el.querySelector<HTMLButtonElement>('#tk-model-options [data-value=""]')!.click();
      await fixture.whenStable();
      return el.querySelector<HTMLInputElement>('#tk-model-effort [role="switch"]')!;
    };
    const toggle = await open();
    expect(toggle.checked).toBe(true);
    toggle.click();
    await fixture.whenStable();
    expect(toggle.checked).toBe(false);
    el.querySelector<HTMLInputElement>('#tk-model-menu .picker-main [role="switch"]')!.click();
    await fixture.whenStable();
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ ultraMode: false, fastMode: true });
    api.accountModels.mockResolvedValue({ models: [{ id: 'composer-4', label: 'Composer 4' }], message: null });
    host.preview.set(preview({ agent: 'cursor', accountId: 'other' }));
    await fixture.whenStable();
    expect(await open()).toBeNull();
    await submit();
    expect(api.startRun.mock.lastCall?.[0].ultraMode).toBeUndefined();
  });

  it('reads Ultracode for a selected Claude model and ignores a late reply after another pick', async () => {
    const models = [{ id: 'opus', label: 'Opus', supportsUltra: true }, { id: 'sonnet', label: 'Sonnet' }];
    const base = { models, defaultModel: 'opus', ultraMode: true, message: null };
    let done!: (value: AgentModelList) => void;
    api.accountModels.mockImplementation((_id: string, model?: string) => model === 'sonnet'
      ? new Promise<AgentModelList>(resolve => { done = resolve; }) : Promise.resolve(base));
    const { el, fixture } = await render();
    const click = async (selector: string) => {
      el.querySelector<HTMLElement>(selector)!.click();
      TestBed.tick();
    };
    await click('#tk-model');
    await click('#tk-model-options [data-value="sonnet"]');
    expect(api.accountModels).not.toHaveBeenCalledWith('ac_cc_1', 'sonnet');
    await click('#tk-model-effort [data-value=""]');
    expect(api.accountModels).toHaveBeenCalledWith('ac_cc_1', 'sonnet');
    await click('#tk-model');
    await click('#tk-model-options [data-value="sonnet"]');
    const ultracode = () => el.querySelector<HTMLInputElement>('#tk-model-effort [role="switch"]')!;
    expect([ultracode().disabled, ultracode().title]).toEqual([true, 'Checking Sonnet for Ultracode…']);
    await click('#tk-model-options [data-value="opus"]');
    await click('#tk-model-effort [data-value=""]');
    done({ ...base, defaultModel: 'sonnet', ultraMode: false });
    await fixture.whenStable();
    await click('#tk-model');
    await click('#tk-model-options [data-value="opus"]');
    expect([ultracode().checked, ultracode().disabled]).toEqual([true, false]);
  });

  it('starts with the chosen mode, model, effort and endpoints, and the message only when edited', async () => {
    const { el, submit, host, fixture } = await render();
    await pickModel(el, 'sonnet', 'high');
    await pick(el, 'tk-mode', 'ask');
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
      skills: [],
    });
    expect(host.started?.id).toBe('run_1');
    expect(TestBed.inject(ToastService).toasts()).toHaveLength(0);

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
    await pick(el, 'tk-mode', 'ask');
    el.querySelector<HTMLInputElement>('input[name="tk-endpoints"][value="billing"]')!.click();
    const refreshed = preview({ previewId: 'pv_web', folderId: 'web', folderIds: ['web'],
      folders: [{ id: 'web', folder: '/code/web', folderDisplay: '/code/web', baseBranch: 'main' }] });
    host.preview.set({ ...refreshed, endpoints: [...refreshed.endpoints, { slug: 'new', env: 'dev', description: null }] });
    await fixture.whenStable();
    await submit();
    expect(api.startRun).toHaveBeenCalledWith({ previewId: 'pv_web', mode: 'ask', endpoints: ['default'], skills: [] });
  });

  it('takes Bypass permissions only once the person confirms it, and puts the mode back if not', async () => {
    const { el, submit, host, fixture } = await render();
    await pick(el, 'tk-mode', 'bypass');
    await fixture.whenStable();
    expect(host.confirm).toHaveBeenCalledTimes(1);
    expect(selected(el, 'tk-mode')).toBe('edit');
    expect(api.rememberRunMode).not.toHaveBeenCalled();

    host.confirm.mockResolvedValue(true);
    await pick(el, 'tk-mode', 'bypass');
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('bypass');
    expect(api.rememberRunMode).toHaveBeenCalledWith('bypass');
    await submit();
    expect(api.startRun.mock.calls[0][0].mode).toBe('bypass');
  });

  it('starts in the mode the last task left selected, and keeps a new choice for the next one', async () => {
    const remembered = preview({
      previewId: 'pv_other', connectionId: 'tc_2', key: 'ORD-9', agent: 'codex', accountId: 'ac_other', mode: 'bypass',
    });
    const { el, submit } = await render(remembered);
    expect(selected(el, 'tk-mode')).toBe('bypass');
    await submit();
    expect(api.startRun.mock.calls[0][0].mode).toBe('bypass');

    const { el: next, fixture } = await render();
    await pick(next, 'tk-mode', 'ask');
    await fixture.whenStable();
    expect(api.rememberRunMode).toHaveBeenCalledWith('ask');
    expect(selected(next, 'tk-mode')).toBe('ask');
  });

  it('keeps the mode you pick when you then choose another agent or account, and starts in it', async () => {
    const { el, submit, host, fixture } = await render(preview({ mode: 'bypass' }));
    await pick(el, 'tk-mode', 'ask');
    await fixture.whenStable();
    expect(api.rememberRunMode).toHaveBeenCalledWith('ask');
    // The page shows the pick at once on the preview on screen, which still says the mode it was read with.
    const codex = { agent: 'codex', agentName: 'Codex', accountId: 'ac_cx_1', accountName: 'Work' };
    host.preview.set({ ...host.preview(), ...codex });
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('ask');
    host.preview.set(preview({ previewId: 'pv_codex', ...codex, mode: 'ask' }));
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('ask');
    host.preview.set(preview({ previewId: 'pv_personal', accountId: 'ac_cc_2', accountName: 'Personal', mode: 'ask' }));
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('ask');
    await submit();
    expect(api.startRun).toHaveBeenCalledTimes(1);
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ previewId: 'pv_personal', mode: 'ask' });
  });

  it('widens the mode it opened with only on your pick, not on a later preview of the issue', async () => {
    const { el, submit, host, fixture } = await render(preview({ mode: 'ask' }));
    // Another task was given Bypass permissions meanwhile, so later previews of this one name it.
    host.preview.set(preview({ previewId: 'pv_2', baseBranch: 'develop', mode: 'bypass' }));
    await fixture.whenStable();
    host.preview.set(preview({ previewId: 'pv_3', accountId: 'ac_cc_2', accountName: 'Personal', mode: 'bypass' }));
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('ask');
    await submit();
    expect(api.startRun.mock.lastCall?.[0]).toMatchObject({ previewId: 'pv_3', mode: 'ask' });
  });

  it('takes the preview’s mode again for another issue, and keeps your pick through a stand-in of the same one', async () => {
    const { el, host, fixture } = await render();
    await pick(el, 'tk-mode', 'ask');
    await fixture.whenStable();
    host.preview.set(preview({ previewId: 'pv_other', connectionId: 'tc_2', key: 'ORD-9', mode: 'bypass' }));
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('bypass');

    await pick(el, 'tk-mode', 'ask');
    await fixture.whenStable();
    // The page drops the preview and shows the stand-in until a preview of its own is in, whether or not anything
    // reads the mode meanwhile.
    for (const read of [false, true]) {
      host.placeholder.set(true);
      host.preview.set(placeholderPreview('tc_2', 'ORD-9', 'jira'));
      await fixture.whenStable();
      if (read) expect(host.start()!['mode']()).toBe('ask');
      expect(selected(el, 'tk-mode')).toBeNull();
      host.preview.set(preview({ previewId: `pv_new_${read}`, connectionId: 'tc_2', key: 'ORD-9', mode: 'edit' }));
      host.placeholder.set(false);
      await fixture.whenStable();
      expect(selected(el, 'tk-mode')).toBe('ask');
    }
  });

  it('puts the mode back when GateRook does not keep it', async () => {
    api.rememberRunMode.mockRejectedValueOnce(new Error('offline'));
    const { el, fixture } = await render();
    await pick(el, 'tk-mode', 'ask');
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('edit');
    expect(TestBed.inject(ToastService).toasts().at(-1)?.title).toBe('The mode wasn’t kept');
  });

  it('puts back only its own pick when Bypass permissions is cancelled after the issue changed', async () => {
    let answer!: (confirmed: boolean) => void;
    const { el, host, fixture } = await render();
    host.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { answer = resolve; }));
    await pick(el, 'tk-mode', 'bypass');
    host.preview.set(preview({ previewId: 'pv_other', connectionId: 'tc_2', key: 'ORD-9', mode: 'bypass' }));
    await fixture.whenStable();
    answer(false);
    await new Promise((r) => setTimeout(r));
    await fixture.whenStable();
    expect(selected(el, 'tk-mode')).toBe('bypass');
    expect(api.rememberRunMode).not.toHaveBeenCalled();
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
    expect(el.querySelector<HTMLInputElement>('input[name="tk-folders"]')!.labels?.[0].textContent?.trim()).toBe('~/code/payments-api');
    const boxes = Array.from(el.querySelectorAll<HTMLInputElement>('input[id^="tk-get-image-"]'));
    expect(boxes.map((b) => b.checked)).toEqual([true, true]);
    expect(text('#tk-get-images-hint')).toBe(
      "GateRook can't mask a secret inside an image. Look at it in From Jira before the agent does.",
    );
    expect(runLine(el, 'On start')).toBe('Starting moves PAY-311 to In Progress in Jira.');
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

  it('updates the account button to show the previewed agent’s logo', async () => {
    const { el, host, fixture } = await render();
    const trigger = el.querySelector('[aria-controls="tk-agent"]')!;
    for (const agent of ['claude-code', 'codex', 'cursor', 'copilot', 'antigravity']) {
      host.preview.set(preview({ agent }));
      await fixture.whenStable();
      expect(trigger.querySelector('img[alt=""]')?.getAttribute('src')).toBe(`agent-logos/${agent}.svg`);
    }
    host.preview.set(preview({ agent: 'other-agent', agentName: 'Other agent' }));
    await fixture.whenStable();
    expect(trigger.querySelector('img')).toBeNull();
    expect(trigger.querySelector('svg[lucideIcon="bot"]')).not.toBeNull();
    expect(trigger.textContent).toContain('Other agent · Work');
  });

  it('asks the page for another account’s preview, and never for the one shown', async () => {
    const { el, host, fixture } = await render();
    await pick(el, 'tk-agent', 'claude-code:ac_cc_1');
    await pick(el, 'tk-agent', 'codex:ac_cx_1');
    expect(host.chosen).toBeNull();
    await pick(el, 'tk-agent', 'claude-code:ac_cc_2');
    await fixture.whenStable();
    expect(host.chosen?.accountId).toBe('ac_cc_2');
  });

  it('can’t start while the core names problems, and says them', async () => {
    const { el, text, submit } = await render(
      preview({ problems: ['Choose a folder for PAY in Ticket systems.'] }),
    );
    const start = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.getAttribute('aria-describedby')).toBe('tk-start-problems tk-start-keys');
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

  describe('before the core’s first preview (GR-62)', () => {
    /** The box as the page shows it while the first preview of PAY-311 is read. */
    async function renderWaiting() {
      const view = await render(placeholderPreview('tc_1', 'PAY-311', 'jira'));
      view.host.placeholder.set(true);
      view.host.reading.set(true);
      await view.fixture.whenStable();
      return view;
    }
    /** The first preview comes in, as the page passes it. */
    async function arrive(view: Awaited<ReturnType<typeof render>>, p: RunPreview) {
      view.host.preview.set(p);
      view.host.placeholder.set(false);
      view.host.reading.set(false);
      await view.fixture.whenStable();
      await new Promise((r) => setTimeout(r));
      await view.fixture.whenStable();
    }

    it('takes instructions and a Start agent at once, and shows nothing of the run it doesn’t know', async () => {
      const { el, submit } = await renderWaiting();
      const start = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(el.querySelector<HTMLTextAreaElement>('#tk-start-text')!.placeholder).toBe('Add instructions for the agent (optional)');
      expect(start.getAttribute('aria-disabled')).toBeNull();
      expect(start.getAttribute('aria-describedby')).toBe('tk-start-keys');
      // The choices' row keeps its place, empty; the Run card and its options wait too.
      expect(el.querySelector('[aria-label="Who works on it and how"]')).toBeNull();
      expect(el.querySelector('.start-pending')?.getAttribute('aria-hidden')).toBe('true');
      expect(el.querySelector('aside')?.children.length).toBe(0);
      expect(el.querySelector('.gw-field__error, #tk-branch-hint, #tk-start-problems')).toBeNull();
      expect(api.accountModels).not.toHaveBeenCalled();
      expect(api.recommendSkills).not.toHaveBeenCalled();
      await submit();
      expect(api.startRun).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBe('true');
    });

    it('starts once the first preview is in, with its choices and the instructions written meanwhile', async () => {
      const view = await renderWaiting();
      const field = view.el.querySelector<HTMLTextAreaElement>('#tk-start-text')!;
      field.value = 'Keep the original event ID.';
      field.dispatchEvent(new Event('input'));
      await view.submit();
      await arrive(view, preview());
      expect(api.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        previewId: 'pv_1',
        mode: 'edit',
        endpoints: ['default', 'billing'],
        message: 'Work on PAY-311: Retry failed refund webhooks.\n\nKeep the original event ID.',
      }));
      expect(view.host.started).not.toBeNull();
    });

    it('starts a held start in the mode the first preview names, the one chosen last', async () => {
      const view = await renderWaiting();
      // The stand-in's own mode, read meanwhile, gives way to the preview's.
      expect(view.host.start()!['mode']()).toBe('ask');
      await view.submit();
      await arrive(view, preview({ mode: 'bypass' }));
      expect(selected(view.el, 'tk-mode')).toBe('bypass');
      expect(api.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previewId: 'pv_1', mode: 'bypass' }));
    });

    it('drops a start held for a first preview that failed', async () => {
      const view = await renderWaiting();
      const start = view.el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      await view.submit();
      // The page keeps the stand-in and says the preview failed.
      view.host.failed.set(true);
      view.host.reading.set(false);
      await view.fixture.whenStable();
      await new Promise((r) => setTimeout(r));
      await view.fixture.whenStable();
      expect(api.startRun).not.toHaveBeenCalled();
      expect(start.getAttribute('aria-busy')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBe('true');
    });

    it('starts nothing when the first preview can’t start, and says why', async () => {
      const view = await renderWaiting();
      await view.submit();
      await arrive(view, preview({ problems: ['Choose a folder for PAY in Ticket systems.'] }));
      expect(api.startRun).not.toHaveBeenCalled();
      expect(view.text('#tk-start-problems')).toContain('Choose a folder for PAY in Ticket systems.');
      const start = view.el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(start.getAttribute('aria-busy')).toBeNull();
      expect(start.getAttribute('aria-disabled')).toBe('true');
    });

    it('takes the first preview’s mode, endpoints and pictures as they are, not the stand-in’s', async () => {
      const view = await renderWaiting();
      await arrive(view, preview({
        mode: 'bypass',
        images: [{ id: 'att_1', name: 'shot.png', mimeType: 'image/png', size: 4, data: 'iVBORw==' }],
      }));
      await view.submit();
      expect(api.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        mode: 'bypass', endpoints: ['default', 'billing'], images: ['att_1'],
      }));
    });
  });
});
