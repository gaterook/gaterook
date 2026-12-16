import { Component, ViewContainerRef, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import {
  CreateMeta,
  CreatedIssue,
  DevelopmentApi,
  TrackerCapabilities,
  TrackerConnection,
  TrackerKind,
  TrackerScope,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TicketFieldCache } from '../../core/stores/ticket-field-cache';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { GwToastRegion } from '../../kit/toast-region';
import { ToastService } from '../../kit/toast.service';
import { TaskDraftStore } from '../task/task-draft.store';
import { AGENTS } from '../task/task.fixtures';
import { TaskStartAttachments } from '../task/task-start-attachments';
import { NewTicket } from './new-ticket';
import { AgentIssueDraft, GwNewIssue } from './new-issue';

const CAPS = (jira: boolean): TrackerCapabilities => ({
  sprints: jira,
  components: jira,
  fixVersions: jira,
  transitions: jira,
  attachments: jira,
  inlineImages: jira,
  priority: jira,
  assignee: true,
  labels: true,
  milestone: !jira,
  projectsAsScopes: jira,
  pullRequests: !jira,
  editing: jira,
});
let kinds: TrackerKind[];

const JIRA: TrackerConnection = {
  id: 'tc_1',
  kind: 'jira',
  label: 'Jira',
  name: 'acme-atlassian-net',
  baseUrl: 'https://acme.atlassian.net',
  deployment: 'cloud',
  login: 'alex@acme.example',
  accountName: 'Alex Morgan',
  allowPrivate: false,
  settings: {},
  connectedAt: '2026-10-14T08:20:00Z',
  version: 4,
  auth: 'token',
  state: 'connected',
};
const GITHUB: TrackerConnection = {
  ...JIRA,
  id: 'tc_2',
  kind: 'github',
  label: 'GitHub',
  name: 'github-com',
  baseUrl: 'https://api.github.com',
  deployment: null,
  login: 'alex-acme',
  accountName: 'alex-acme',
};
const scope = (key: string, name: string): TrackerScope =>
  ({
    key,
    name,
    folder: null,
    folders: [],
    baseBranch: null,
    defaultAgent: null,
    defaultAccountId: null,
    version: null,
  }) as TrackerScope;
const opt = (id: string, name = id) => ({ id, name });

const JIRA_META: CreateMeta = {
  scope: 'PAY',
  types: [
    {
      id: '10004',
      name: 'Bug',
      fields: [
        {
          id: 'priority',
          name: 'Priority',
          required: false,
          kind: 'select',
          options: [opt('2', 'High'), opt('3', 'Medium')],
        },
        {
          id: 'components',
          name: 'Components',
          required: false,
          kind: 'multi',
          options: [opt('c1', 'Refunds'), opt('c2', 'Webhooks')],
        },
        {
          id: 'fixVersions',
          name: 'Fix versions',
          required: false,
          kind: 'multi',
          options: [opt('v1', '2.5.0')],
        },
      ],
    },
    { id: '10002', name: 'Task', fields: [] },
  ],
  assignees: [opt('acc-alex', 'Alex Morgan'), opt('acc-priya', 'Priya Nair')],
  sprints: [opt('14', 'PAY Sprint 14'), opt('15', 'PAY Sprint 15')],
};
const GITHUB_META: CreateMeta = {
  scope: 'acme/web',
  types: [
    {
      id: 'issue',
      name: 'Issue',
      fields: [
        {
          id: 'labels',
          name: 'Labels',
          required: false,
          kind: 'multi',
          options: [opt('bug'), opt('mobile'), opt('documentation')],
        },
        {
          id: 'milestone',
          name: 'Milestone',
          required: false,
          kind: 'select',
          options: [opt('3', 'October release')],
        },
      ],
    },
  ],
  assignees: [opt('alex-acme'), opt('jonas-weber')],
  sprints: [],
};
const created = (key: string, more: Partial<CreatedIssue> = {}): CreatedIssue => ({
  ref: { connectionId: 'tc_1', key },
  url: `https://acme.atlassian.net/browse/${key}`,
  masked: 0,
  warnings: [],
  ...more,
});

@Component({
  imports: [GwNewIssue, GwToastRegion],
  template: `<button id="opener" type="button">New ticket</button
    ><gw-new-issue (created)="made.push($event)" /><gw-toast-region />`,
})
class Host {
  readonly made: CreatedIssue[] = [];
  readonly dialog = viewChild.required(GwNewIssue);
}

let api: Record<string, ReturnType<typeof vi.fn>>;

// Load the deferred editor bundle before timing the form interactions.
beforeAll(() => import('./issue-description'), 60_000);

beforeEach(() => {
  kinds = [
    { kind: 'jira', label: 'Jira', capabilities: CAPS(true) },
    { kind: 'github', label: 'GitHub', capabilities: CAPS(false) },
  ] as unknown as TrackerKind[];
  api = {
    trackers: vi.fn(() => Promise.resolve(kinds)),
    connections: vi.fn().mockResolvedValue([JIRA, GITHUB]),
    agents: vi.fn().mockResolvedValue(AGENTS),
    scopes: vi.fn((id: string) =>
      Promise.resolve(
        id === 'tc_1'
          ? [scope('PAY', 'Payments'), scope('ORD', 'Orders')]
          : [scope('acme/web', 'acme/web'), scope('acme/orders-service', 'acme/orders-service')],
      ),
    ),
    createMeta: vi.fn((id: string) => Promise.resolve(id === 'tc_1' ? JIRA_META : GITHUB_META)),
    createSprints: vi.fn((_id: string, project: string) =>
      Promise.resolve([opt('14', project + ' Sprint 14'), opt('15', project + ' Sprint 15')])),
    draftIssue: vi.fn().mockResolvedValue({ summary: 'AI title', description: 'AI description' }),
    createIssue: vi.fn().mockResolvedValue(created('PAY-319')),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      provideRouter([{ path: 'tasks/task', children: [] }]),
      { provide: TimeService, useValue: { minute: () => Date.now() } },
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: { agentFilesPickerAvailable: true, agentFilePasteAvailable: true,
        pasteAgentFiles: vi.fn(), chooseAgentFiles: vi.fn() } },
      { provide: EventStream, useValue: { on: () => () => undefined } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<Host>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function open(where: string | null = null, draft: AgentIssueDraft | null = null, manual = true) {
  await TestBed.inject(DevelopmentStore).load();
  const fixture = TestBed.createComponent(Host);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  fixture.componentInstance.dialog().open(document.getElementById('opener'), where, draft);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const dialog = el.querySelector<HTMLDialogElement>('#tk-new')!;
  if (manual && !draft) {
    dialog.querySelector<HTMLButtonElement>('#tk-new-manual-tab')!.click();
    await settle(fixture);
  }
  const text = (sel: string) =>
    dialog.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  /** A picker's trigger: what it shows. */
  const shows = (menu: string) => text(`[aria-controls="${menu}"] [data-gw-menu-value]`);
  const pick = async (menu: string, label: string) => {
    // A menu of checkboxes stays open between picks.
    if (dialog.querySelector<HTMLElement>(`#${menu}`)!.hidden) {
      dialog.querySelector<HTMLButtonElement>(`[aria-controls="${menu}"]`)!.click();
      await settle(fixture);
    }
    const item = Array.from(dialog.querySelectorAll<HTMLElement>(`#${menu} .gw-menu__item`)).find(
      (i) => i.querySelector('.gw-menu__label')!.textContent!.trim() === label,
    )!;
    item.click();
    await settle(fixture);
  };
  const type = async (sel: string, value: string) => {
    const input = dialog.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
  };
  const destination = dialog.querySelector<HTMLSelectElement>('#tk-new-destination')!;
  const selectedDestination = () => destination.selectedOptions[0]?.textContent?.trim();
  const selectDestination = (label: RegExp) => {
    const option = Array.from(destination.options).find((o) => label.test(o.textContent ?? ''));
    expect(option, `A destination matching ${label}`).toBeDefined();
    destination.value = option!.value;
    destination.dispatchEvent(new Event('change'));
  };
  const chooseDestination = async (label: RegExp) => {
    selectDestination(label);
    await settle(fixture);
  };
  const create = () => dialog.querySelector<HTMLButtonElement>('#tk-new-create')!;
  const submit = async () => {
    create().click();
    await settle(fixture);
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return {
    fixture,
    dialog,
    text,
    shows,
    pick,
    type,
    destination,
    selectedDestination,
    selectDestination,
    chooseDestination,
    create,
    submit,
    lastToast,
  };
}

/** A paste into the description: text, or files as a screenshot is. */
async function paste(
  fixture: ComponentFixture<Host>,
  target: HTMLElement,
  data: { text?: string; files?: File[] },
) {
  target.focus();
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files: data.files ?? [],
      getData: (t: string) => (t === 'text/plain' ? (data.text ?? '') : ''),
    },
  });
  target.dispatchEvent(event);
  // FileReader reads the picture.
  await new Promise((r) => setTimeout(r, 20));
  await settle(fixture);
  return event;
}
const png = (bytes = 4) =>
  new File([new Uint8Array(bytes).fill(7)], 'shot.png', { type: 'image/png' });

describe('New ticket from the command palette', () => {
  @Component({ template: '<ng-container #host />' })
  class Shell {
    readonly host = viewChild.required('host', { read: ViewContainerRef });
  }

  it('offers setup without leaving the page when no ticket system is connected', async () => {
    api['connections'].mockResolvedValue([]);
    const shell = TestBed.createComponent(Shell);
    shell.detectChanges();
    await TestBed.inject(NewTicket).open(shell.componentInstance.host());
    const toast = TestBed.inject(ToastService).toasts().at(-1)!;
    expect(toast.title).toBe('Connect a ticket system first');
    expect(toast.actions[0]?.label).toBe('Ticket systems');
    expect(toast.actions[0].route?.toString()).toBe('/tasks/trackers');
    expect(TestBed.inject(Router).url).toBe('/');
    expect(shell.nativeElement.querySelector('gw-new-issue')).toBeNull();
  });

  it('loads the editor on another page and removes it on close', async () => {
    api['runs'] = vi.fn().mockResolvedValue([]);
    api['summary'] = vi.fn().mockResolvedValue({ attention: 0 });
    const fixture = TestBed.createComponent(Shell);
    document.body.append(fixture.nativeElement);
    fixture.detectChanges();
    await TestBed.inject(NewTicket).open(fixture.componentInstance.host());
    await fixture.whenStable();
    expect(document.querySelector('#tk-new[open] #tk-new-text')).not.toBeNull();
    expect(TestBed.inject(Router).url).toBe('/');
    document.querySelector<HTMLButtonElement>('#tk-new [aria-label=Close]')!.click();
    await vi.waitFor(() => expect(document.querySelector('gw-new-issue')).toBeNull());
  });

  it('reuses the page editor for subsequent openings', async () => {
    const { dialog, fixture } = await open('jira', null, false);
    dialog.close();
    await settle(fixture);
    TestBed.inject(DevelopmentStore).runs.set([]);
    const shell = TestBed.createComponent(Shell);
    shell.detectChanges();
    await TestBed.inject(NewTicket).open(shell.componentInstance.host());
    await settle(fixture);
    expect(dialog.open).toBe(true);
    expect(shell.nativeElement.querySelector('gw-new-issue')).toBeNull();
  });
});

describe('New ticket: Create with AI', () => {
  it('keeps the request, selected account, screenshot and review in the same dialog until Create', async () => {
    api['scopes'].mockResolvedValueOnce([{ ...scope('PAY', 'Payments'), defaultAgent: 'claude-code', defaultAccountId: 'ac_cc_2' }]);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    let finishDraft!: (value: { summary: string; description: string }) => void;
    api['draftIssue'].mockReturnValueOnce(new Promise(resolve => finishDraft = resolve));
    const { fixture, dialog, type, text, submit } = await open('jira', null, false);
    expect(text('[role=tab][aria-selected=true]')).toBe('Create with AI');
    expect(text('[aria-controls="tk-new-agent"]')).toContain('Claude Code · Personal');
    expect(dialog.querySelector('[data-value="codex:ac_cx_1"]')?.getAttribute('aria-disabled')).toBe('true');
    const box = dialog.querySelector<HTMLTextAreaElement>('#tk-new-text')!;
    expect(document.activeElement).toBe(box);
    expect(dialog.querySelector('#tk-new-create')).toBeNull();
    expect(api['createMeta']).not.toHaveBeenCalled();
    const send = dialog.querySelector<HTMLButtonElement>('#tk-new-prepare')!;
    expect(send.getAttribute('aria-disabled')).toBe('true');
    await type('#tk-new-text', '  Trace refunds\nUse the screenshot.  ');
    const enter = (options: KeyboardEventInit = {}) => box.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true, ...options }));
    expect(enter({ shiftKey: true })).toBe(true);
    expect(enter({ isComposing: true })).toBe(true);
    const pngFile = { clipboardPng: 'iVBORw0KGgo=' };
    let finishPaste!: (files: (typeof pngFile)[]) => void;
    vi.mocked(TestBed.inject(DesktopBridge).pasteAgentFiles).mockReturnValueOnce(new Promise(resolve => finishPaste = resolve));
    expect((await paste(fixture, box, { files: [png()] })).defaultPrevented).toBe(true);
    enter();
    expect(navigate).not.toHaveBeenCalled();
    finishPaste([pngFile]);
    await settle(fixture);
    expect(dialog.querySelector('[aria-label="Preview Screenshot.png"]')).not.toBeNull();
    expect(enter()).toBe(false);
    await settle(fixture);
    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Trace refunds');
    expect(dialog.textContent).toContain('The agent is drafting');
    expect(dialog.querySelector('[aria-label="Preview Screenshot.png"]')).not.toBeNull();
    expect(api['draftIssue']).toHaveBeenCalledExactlyOnceWith({
      prompt: 'Trace refunds\nUse the screenshot.', agent: 'claude-code', accountId: 'ac_cc_2',
      clarifications: [], images: [{ mimeType: 'image/png', data: pngFile.clipboardPng }],
    });
    finishDraft({ summary: 'Fix refund', description: 'Investigate the trace.' });
    await vi.waitFor(() => expect(text('#tk-new-desc')).toBe('Investigate the trace.'));
    expect(document.activeElement?.id).toBe('tk-new-title');
    expect(api['createIssue']).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
    await submit();
    expect(dialog.open).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    const router = TestBed.inject(Router);
    expect(router.url).toBe('/');
    expect(document.activeElement?.id).toBe('opener');
    const link = document.querySelector<HTMLAnchorElement>('.gw-toast--success a')!;
    expect(link.textContent?.trim()).toBe('Open task');
    expect(link.closest('.gw-toast')?.textContent).not.toContain('Opening');
    expect(TestBed.inject(TaskDraftStore).current()).toBeNull();
    link.click();
    await settle(fixture);
    expect(router.url.split('?')[0]).toBe('/tasks/task');
    expect(router.parseUrl(router.url).queryParams).toEqual({
      connection: JIRA.id, key: 'PAY-319', agent: 'claude-code', account: 'ac_cc_2',
    });
    expect(document.querySelector('.gw-toast--success')).toBeNull();
  }, 20000);

  it('keeps each tab’s edits and replaces the manual editor with the generated review for the chosen destination', async () => {
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate');
    const { dialog, type, fixture, chooseDestination, text } = await open(null, null, false);
    await type('#tk-new-text', 'Prepare a refund report');
    const prepare = () => dialog.querySelector<HTMLButtonElement>('#tk-new-prepare')!.click();
    prepare();
    expect(navigate).not.toHaveBeenCalled();
    await chooseDestination(/Jira.*ORD/);
    vi.mocked(TestBed.inject(DesktopBridge).chooseAgentFiles).mockResolvedValueOnce([{ token: 'gr_log', display: 'log.txt' }]);
    dialog.querySelector<HTMLButtonElement>('[aria-label="Attach files for the agent"]')!.click();
    await settle(fixture);
    const switchTab = async (key: string) => {
      dialog.querySelector('[role=tab][aria-selected=true]')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await settle(fixture);
    };
    await switchTab('ArrowRight');
    expect(text('[role=tab][aria-selected=true]')).toBe('Manual');
    await type('#tk-new-title', 'Manual title');
    await paste(fixture, dialog.querySelector<HTMLElement>('#tk-new-desc')!, { text: 'Manual description' });
    await chooseDestination(/GitHub.*acme\/web/);
    await switchTab('Home');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tk-new-text')!.value).toBe('Prepare a refund report');
    dialog.querySelector<HTMLButtonElement>('[aria-label="Remove log.txt"]')!.click();
    await switchTab('End');
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe('Manual title');
    expect(text('#tk-new-desc')).toBe('Manual description');
    await switchTab('ArrowLeft');
    prepare();
    await settle(fixture);
    expect(navigate).not.toHaveBeenCalled();
    expect(api['draftIssue']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      images: [], prompt: 'Prepare a refund report',
    }));
    expect(dialog.querySelector<HTMLSelectElement>('#tk-new-destination')!.selectedOptions[0].textContent).toMatch(/GitHub.*acme\/web/);
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe('AI title');
    expect(text('#tk-new-desc')).toBe('AI description');
    expect(api['createIssue']).not.toHaveBeenCalled();
  });

  it('explains missing accounts, allows manual creation and resets the prompt on reopen', async () => {
    api['agents'].mockResolvedValue([]);
    const { dialog, type, fixture, text, submit } = await open('jira', null, false);
    expect(dialog.textContent).toContain('Connect a Codex or Claude Code account');
    await type('#tk-new-text', 'Private prompt');
    expect(dialog.querySelector('#tk-new-prepare')?.getAttribute('aria-disabled')).toBe('true');
    dialog.querySelector<HTMLButtonElement>('#tk-new-manual-tab')!.click();
    await settle(fixture);
    await type('#tk-new-title', 'Manual ticket');
    await submit();
    expect(api['createIssue']).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: 'Manual ticket', images: [] }));
    expect(TestBed.inject(TaskDraftStore).current()).toBeNull();
    fixture.componentInstance.dialog().open(null, 'jira');
    await settle(fixture);
    expect(text('[role=tab][aria-selected=true]')).toBe('Create with AI');
    expect(dialog.querySelector<HTMLTextAreaElement>('#tk-new-text')!.value).toBe('');
  });
});

describe('New ticket: Jira', () => {
  it('keeps Sprint available with only Backlog when Jira returns no sprints', async () => {
    api['createSprints'].mockResolvedValue([]);
    const { text, shows, pick, type, submit } = await open('jira');
    expect(shows('tk-new-sprint')).toBe('Sprint');
    expect(text('#tk-new-sprint .gw-menu__note')).toBe('No active or future sprints available');
    await pick('tk-new-sprint', 'Backlog');
    await type('#tk-new-title', 'Backlog task');
    await submit();
    expect(api['createIssue']).toHaveBeenCalledWith(expect.objectContaining({ fields: {} }));
  });

  it('retries a failed sprint read for the current project without losing edits or reloading other fields', async () => {
    const ui = await open('jira');
    await ui.pick('tk-new-sprint', 'PAY Sprint 14');
    await ui.type('#tk-new-title', 'Trace refund');
    api['createSprints'].mockRejectedValueOnce(new ApiError('server', 503, { detail: 'Jira is offline.' }));
    await ui.chooseDestination(/Jira.*ORD/);
    expect(ui.text('#tk-new-sprint .gw-menu__note')).toBe('Couldn’t load sprints');
    expect(ui.dialog.textContent).toContain('Jira is offline.');
    expect(ui.text('#tk-new-sprint')).not.toContain('PAY Sprint');
    expect(ui.text('#tk-new-sprint')).toContain('Backlog');
    expect(ui.create().getAttribute('aria-disabled')).toBeNull();
    api['createMeta'].mockClear();
    const retry = Array.from(ui.dialog.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Try again');
    retry!.click();
    await settle(ui.fixture);
    expect(api['createSprints']).toHaveBeenLastCalledWith(JIRA.id, 'ORD');
    expect(api['createMeta']).not.toHaveBeenCalled();
    await ui.pick('tk-new-sprint', 'ORD Sprint 15');
    await ui.submit();
    expect(api['createIssue']).toHaveBeenCalledWith(expect.objectContaining({
      connection: JIRA.id, scope: 'ORD', summary: 'Trace refund', fields: { sprint: '15' },
    }));
  });

  it.each([
    { unconfirmedImageIndexes: [0], keepOverviewPicture: false },
    { unconfirmedImageIndexes: [1], keepOverviewPicture: true },
  ])('publishes editor and Overview pictures and retains the unconfirmed Overview upload ($unconfirmedImageIndexes)',
    async ({ unconfirmedImageIndexes, keepOverviewPicture }) => {
    const image = { mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const screenshot = { attachment: { clipboardPng: image.data }, display: 'Screenshot.png', folder: false,
      preview: { image, src: 'data:image/png;base64,' + image.data } };
    const draft = { scope: 'ORD', summary: 'Review an order', description: 'First line\n\n<example> second line',
      files: [screenshot, { attachment: 'gr_log', display: 'order.log', folder: false, preview: null }] };
    api['createIssue'].mockResolvedValue(created('ORD-18', { unconfirmedImageIndexes, warnings: ['One upload was unconfirmed.'] }));
    const { dialog, destination, selectedDestination, fixture, submit, lastToast } = await open('tc_1', draft);
    expect(selectedDestination()).toMatch(/ORD.*Orders/);
    expect(destination.disabled).toBe(false);
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe(draft.summary);
    expect(dialog.querySelector('[role=tablist]')).toBeNull();
    expect(dialog.querySelector('#tk-new-another')).toBeNull();
    expect(dialog.querySelector('button[aria-label="Preview Screenshot.png"]')).toBeTruthy();
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Remove order.log"]')!.click();
    await settle(fixture);
    await paste(fixture, dialog.querySelector<HTMLElement>('#tk-new-desc')!, { files: [png()] });
    await submit();
    expect(api['createIssue'].mock.lastCall?.[0]).toMatchObject({
      connection: 'tc_1', scope: 'ORD', type: '10002', summary: draft.summary, description: draft.description,
      images: [{ mimeType: 'image/png', data: 'BwcHBw==' }, image],
    });
    expect(api['createIssue'].mock.lastCall?.[0].descriptionDoc.content.at(-1)).toEqual({
      type: 'paragraph', content: [{ type: 'screenshot', attrs: { index: 1 } }],
    });
    expect(JSON.stringify(api['createIssue'].mock.lastCall)).not.toMatch(/clipboardPng|gr_log|Screenshot\.png/);
    expect(TestBed.inject(TaskStartAttachments).take('tc_1', 'ORD-18')).toEqual(keepOverviewPicture ? [screenshot] : []);
    expect(lastToast()).toMatchObject({ tone: 'warning', body: 'One upload was unconfirmed.' });
  });

  it('waits for an explicit destination when the Overview project went away', async () => {
    const file = { attachment: 'gr_log', display: 'order.log', folder: false, preview: null };
    const { create, dialog, text, submit, chooseDestination } = await open('tc_1', {
      scope: 'GONE', summary: 'Review an order', description: '', files: [file],
    });
    expect(api['createMeta']).not.toHaveBeenCalled();
    expect(text('.gw-field__hint')).toContain('selected project is unavailable');
    expect(dialog.querySelector('#tk-new-desc')).toBeNull();
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await submit();
    expect(api['createIssue']).not.toHaveBeenCalled();
    await chooseDestination(/acme\/web$/);
    expect(dialog.querySelector('ul[aria-labelledby="tk-new-agent-files"]')?.textContent).toContain('order.log');
    api['createIssue'].mockResolvedValue(created('acme/web#4', { ref: { key: 'acme/web#4', connectionId: 'tc_2' } }));
    await submit();
    expect(api['createIssue'].mock.lastCall?.[0]).toMatchObject({ connection: 'tc_2', scope: 'acme/web', images: [] });
    expect(TestBed.inject(TaskStartAttachments).take('tc_2', 'acme/web#4')).toEqual([file]);
  });

  it('requires an explicit type choice for an Overview draft when the project only offers epics', async () => {
    api['createMeta'].mockResolvedValue({ ...JIRA_META, types: [{ id: 'ep', name: 'Epic', hierarchyLevel: 1, fields: [] }] });
    const { shows, create, pick, submit } = await open('tc_1', {
      scope: 'PAY', summary: 'Plan a project', description: '', files: [],
    });
    expect(shows('tk-new-type')).toBe('Choose type');
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await pick('tk-new-type', 'Epic');
    await submit();
    expect(api['createIssue'].mock.lastCall?.[0]).toMatchObject({ type: 'ep' });
  });

  it('opens on the requested tracker, with the ticket type next to the title and the available Jira fields', async () => {
    const { dialog, text, shows, selectedDestination, create } = await open('jira');
    expect(dialog.open).toBe(true);
    expect(text('#tk-new-t')).toBe('New ticket');
    expect(selectedDestination()).toMatch(/Jira.*acme\.atlassian\.net.*PAY.*Payments/);
    expect(shows('tk-new-type')).toBe('Bug');
    expect(dialog.querySelector('#tk-new-type')!.getAttribute('aria-label')).toBe('Ticket type');
    expect(api['createMeta']).toHaveBeenCalledWith('tc_1', 'PAY');
    expect(text('label[for="tk-new-title"]')).toBe('Title');
    const titleGroup = dialog.querySelector('#tk-new-title')!.closest('.gw-input-group');
    expect(titleGroup?.querySelector('[aria-controls="tk-new-type"]')).toBeTruthy();
    expect(dialog.querySelector('#tk-new-title')!.closest('[role=tabpanel]')?.hasAttribute('hidden')).toBe(false);
    const editor = dialog.querySelector('#tk-new-desc')!;
    expect(editor.getAttribute('role')).toBe('textbox');
    expect(editor.getAttribute('contenteditable')).toBe('true');
    expect(text('#tk-new-desc-hint')).toContain('Paste or drop screenshots into the text.');
    expect(
      Array.from(
        dialog.querySelectorAll('[aria-label="Fields of the Jira ticket"] [data-gw-menu-value]'),
      ).map((v) => v.textContent!.trim()),
    ).toEqual(['Sprint', 'Automatic', 'Priority', 'Components', 'Fix versions']);
    expect(text('#tk-new-sprint .gw-menu__note')).toBe("PAY's sprints");
    expect(create().getAttribute('aria-disabled')).toBe('true');
  });

  it('shows only the pickers the ticket system can fill', async () => {
    kinds = [
      {
        kind: 'jira',
        label: 'Jira',
        capabilities: { ...CAPS(true), sprints: false, components: false },
      },
    ] as unknown as TrackerKind[];
    const { dialog } = await open('jira');
    expect(dialog.querySelector('[aria-controls="tk-new-sprint"]')).toBeNull();
    expect(dialog.querySelector('[aria-controls="tk-new-components"]')).toBeNull();
    expect(dialog.querySelector('[aria-controls="tk-new-priority"]')).not.toBeNull();
  });

  it('creates the ticket with its fields and the pasted screenshot, and Create another keeps the form', async () => {
    const {
      fixture,
      dialog,
      shows,
      pick,
      type,
      selectedDestination,
      chooseDestination,
      submit,
      lastToast,
    } = await open();
    await chooseDestination(/Jira.*ORD.*Orders/);
    expect(api['createMeta']).toHaveBeenLastCalledWith('tc_1', 'ORD');
    await pick('tk-new-type', 'Bug');
    await type('#tk-new-title', '  Refund stays pending  ');
    const editor = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    const event = await paste(fixture, editor, { text: 'The money is back.\nStill pending.' });
    expect(event.defaultPrevented).toBe(true);
    await paste(fixture, editor, { files: [png()] });
    const img = editor.querySelector('img[alt^="Screenshot"]')!;
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(img.getAttribute('alt')).toBe('Screenshot 1');
    await pick('tk-new-sprint', 'ORD Sprint 15');
    await pick('tk-new-assignee', 'Assign to me');
    await pick('tk-new-priority', 'High');
    await pick('tk-new-components', 'Refunds');
    await pick('tk-new-components', 'Webhooks');
    expect(shows('tk-new-components')).toBe('Refunds, Webhooks');
    api['createIssue'].mockResolvedValue(created('ORD-490', { masked: 1 }));
    dialog.querySelector<HTMLInputElement>('#tk-new-another')!.click();
    await submit();

    expect(api['createIssue']).toHaveBeenCalledWith({
      connection: 'tc_1',
      scope: 'ORD',
      type: '10004',
      summary: 'Refund stays pending',
      description: 'The money is back.\nStill pending.',
      descriptionDoc: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'The money is back.' }] },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Still pending.' },
              { type: 'screenshot', attrs: { index: 0 } },
            ],
          },
        ],
      },
      images: [{ mimeType: 'image/png', data: btoa(String.fromCharCode(7, 7, 7, 7)) }],
      fields: { sprint: '15', assignee: 'acc-alex', priority: '2', components: ['c1', 'c2'] },
    });
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'ORD-490 created in Jira',
      body: 'The form is ready for the next one. GateRook masked 1 value that looked like a card number, password or key.',
    });
    expect(lastToast()?.actions.map(a => a.label)).toEqual(['Open task']);
    expect(fixture.componentInstance.made.map((c) => c.ref.key)).toEqual(['ORD-490']);
    // The next one goes to the same place with the same fields.
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe('');
    const nextDescription = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    expect(nextDescription.textContent).toBe('');
    expect(nextDescription.querySelector('img')).toBeNull();
    expect(selectedDestination()).toMatch(/Jira.*ORD.*Orders/);
    expect(shows('tk-new-priority')).toBe('High');
    expect(document.activeElement?.id).toBe('tk-new-title');
    dialog.querySelector<HTMLAnchorElement>('.gw-toast--success a')!.click();
    await settle(fixture);
    expect(dialog.open).toBe(false);
    const router = TestBed.inject(Router);
    expect(router.parseUrl(router.url).queryParams).toEqual({ connection: JIRA.id, key: 'ORD-490' });
  });

  it('takes no HTML from a paste, and refuses a screenshot over 5 MiB', async () => {
    const { fixture, dialog, text } = await open('jira');
    const editor = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    await paste(fixture, editor, { text: '<img src=x onerror=alert(1)><b>bold</b>' });
    expect(editor.querySelector('img, b')).toBeNull();
    expect(editor.textContent).toBe('<img src=x onerror=alert(1)><b>bold</b>');
    await paste(fixture, editor, { files: [png(5 * 1024 * 1024 + 1)] });
    expect(editor.querySelector('img')).toBeNull();
    expect(text('#tk-new-images-note')).toBe('A screenshot can be at most 5 MiB.');
  });

  it('says what the ticket system answered when the ticket wasn’t created, and keeps what was typed', async () => {
    api['createIssue'].mockRejectedValue(
      new ApiError('unprocessable', 422, {
        title: 'Jira refused the issue',
        detail: 'Priority is required.',
      }),
    );
    const { dialog, text, type, submit } = await open('jira');
    await type('#tk-new-title', 'Refund stays pending');
    await submit();
    expect(text('#tk-new-error .gw-alert__title')).toBe('Jira refused the issue');
    expect(text('#tk-new-error .gw-alert__body')).toBe('Priority is required.');
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-title')!.value).toBe(
      'Refund stays pending',
    );
  });
});

describe('New ticket: GitHub', () => {
  it('creates a GitHub ticket with a formatted description, labels, assignees and a milestone', async () => {
    api['createIssue'].mockResolvedValue({
      ...created('acme/web#419', { ref: { connectionId: GITHUB.id, key: 'acme/web#419' } }),
      warnings: ['GitHub left out the labels: you can’t triage acme/web.'],
    });
    const { fixture, dialog, text, shows, pick, type, selectedDestination, submit, lastToast } =
      await open('github');
    expect(selectedDestination()).toMatch(/GitHub.*github\.com.*acme\/web/);
    expect(dialog.querySelector('[aria-controls="tk-new-type"]')).toBeNull();
    expect(text('label[for="tk-new-title"]')).toBe('Title');
    const editor = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    expect(editor.getAttribute('contenteditable')).toBe('true');
    expect(dialog.querySelector('#tk-new-file')).toBeNull();
    expect(text('#tk-new-md-images')).toBe(
      "You can add screenshots on GitHub after creating the ticket.",
    );
    expect(text('#tk-new-labels .gw-menu__note')).toBe('Labels of acme/web');
    expect(text('#tk-new-assignees .gw-menu__item .gw-menu__hint')).toBe('You');

    await type('#tk-new-title', 'Refund badge is missing on phones');
    editor.focus();
    const bold = await vi.waitFor(() => {
      const button = dialog.querySelector<HTMLButtonElement>('button[aria-label^="Bold"]');
      expect(button).toBeTruthy();
      return button!;
    });
    bold.click();
    await paste(fixture, editor, { text: 'Open the account page' });
    expect(editor.querySelector('strong')?.textContent).toBe('Open the account page');
    await pick('tk-new-labels', 'bug');
    await pick('tk-new-labels', 'mobile');
    expect(shows('tk-new-labels')).toBe('bug, mobile');
    await pick('tk-new-assignees', 'alex-acme');
    await pick('tk-new-milestone', 'October release');
    await submit();

    expect(api['createIssue']).toHaveBeenCalledWith({
      connection: 'tc_2',
      scope: 'acme/web',
      type: 'issue',
      summary: 'Refund badge is missing on phones',
      description: 'Open the account page',
      descriptionDoc: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Open the account page', marks: [{ type: 'strong' }] }],
          },
        ],
      },
      images: [],
      fields: { labels: ['bug', 'mobile'], assignees: ['alex-acme'], milestone: '3' },
    });
    const toasts = TestBed.inject(ToastService).toasts();
    expect(toasts.at(-2)).toMatchObject({
      tone: 'success',
      title: 'acme/web#419 created on GitHub',
      body: 'Your ticket list will refresh.',
    });
    expect(lastToast()).toMatchObject({
      tone: 'warning',
      title: 'acme/web#419: not everything was set',
      body: 'GitHub left out the labels: you can’t triage acme/web.',
    });
    expect(dialog.open).toBe(false);
    expect(fixture.componentInstance.made).toHaveLength(1);
    const action = document.querySelector<HTMLAnchorElement>('.gw-toast--success a')!;
    expect(action.textContent).toBe('Open task');
    const target = TestBed.inject(Router).parseUrl(action.getAttribute('href')!);
    expect(target.queryParams).toEqual({ connection: GITHUB.id, key: 'acme/web#419' });
    expect(target.fragment).toBeNull();
  });
});

describe('New ticket destination', () => {
  it('requires a choice when more than one project or repository is available', async () => {
    const { destination, chooseDestination, type, submit, create } = await open();
    expect(destination.labels?.[0]?.textContent?.trim()).toBe('Ticket system');
    expect(destination.value).toBe('');
    expect(api['createMeta']).not.toHaveBeenCalled();
    await type('#tk-new-title', 'Check refund');
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await submit();
    expect(api['createIssue']).not.toHaveBeenCalled();

    await chooseDestination(/GitHub.*acme\/orders-service/);
    expect(api['createMeta']).toHaveBeenLastCalledWith('tc_2', 'acme/orders-service');
    await submit();
    expect(api['createIssue']).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: 'tc_2',
        scope: 'acme/orders-service',
        type: 'issue',
        summary: 'Check refund',
      }),
    );
  });

  it('keeps the user’s choice when another system finishes listing its projects', async () => {
    let finishGitHub!: (scopes: TrackerScope[]) => void;
    api['scopes'].mockImplementation((id: string) =>
      id === JIRA.id
        ? Promise.resolve([scope('PAY', 'Payments')])
        : new Promise<TrackerScope[]>((resolve) => {
            finishGitHub = resolve;
          }),
    );
    const { fixture, destination, selectedDestination, chooseDestination } = await open();
    expect(destination.value).toBe('');
    expect(api['createMeta']).not.toHaveBeenCalled();
    await chooseDestination(/Jira.*PAY/);
    finishGitHub([scope('acme/web', 'acme/web')]);
    await settle(fixture);
    expect(Array.from(destination.options).some((o) => o.textContent?.includes('acme/web'))).toBe(
      true,
    );
    expect(selectedDestination()).toMatch(/Jira.*PAY/);
    expect(api['createMeta']).toHaveBeenCalledExactlyOnceWith('tc_1', 'PAY');
  });

  it('distinguishes the same project on two connections to one Jira site', async () => {
    const partner = { ...JIRA, id: 'tc_partner', name: 'Partner Jira' };
    api['connections'].mockResolvedValue([JIRA, partner]);
    api['scopes'].mockResolvedValue([scope('PAY', 'Payments')]);
    api['createMeta'].mockResolvedValue(JIRA_META);
    const { chooseDestination, selectedDestination, pick, type, submit } = await open();
    await chooseDestination(/Partner Jira/);
    expect(selectedDestination()).toMatch(/PAY.*Payments/);
    expect(api['createMeta']).toHaveBeenLastCalledWith('tc_partner', 'PAY');
    await pick('tk-new-type', 'Task');
    await type('#tk-new-title', 'Trace refund');
    await submit();
    expect(api['createIssue']).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: 'tc_partner',
        scope: 'PAY',
        type: '10002',
        summary: 'Trace refund',
      }),
    );
  });

  it('refreshes sprints when switching Jira connections even with matching project keys and sprint ids', async () => {
    const partner = { ...JIRA, id: 'tc_partner', baseUrl: 'https://partner.atlassian.net' };
    api['connections'].mockResolvedValue([JIRA, partner]);
    api['scopes'].mockResolvedValue([scope('PAY', 'Payments')]);
    api['createMeta'].mockResolvedValue({ ...JIRA_META, sprints: [] });
    const cache = TestBed.inject(TicketFieldCache);
    await Promise.all([cache.meta(JIRA.id, 'PAY'), cache.meta(partner.id, 'PAY')]);
    api['createMeta'].mockClear();
    api['createSprints'].mockResolvedValueOnce([opt('14', 'Acme sprint')])
      .mockResolvedValueOnce([opt('14', 'Partner sprint')]);

    const ui = await open(JIRA.id);
    await ui.pick('tk-new-sprint', 'Acme sprint');
    await ui.type('#tk-new-title', 'Trace refund');
    await ui.chooseDestination(/partner\.atlassian/);
    expect(ui.shows('tk-new-sprint')).toBe('Sprint');
    expect(ui.text('#tk-new-sprint')).toContain('Partner sprint');
    expect(ui.text('#tk-new-sprint')).not.toContain('Acme sprint');
    expect(api['createSprints'].mock.calls).toEqual([[JIRA.id, 'PAY'], [partner.id, 'PAY']]);
    expect(api['createMeta']).not.toHaveBeenCalled();
    await ui.submit();
    expect(api['createIssue']).toHaveBeenCalledWith(expect.objectContaining({
      connection: partner.id, scope: 'PAY', fields: {},
    }));
  });

  it('clears stale sprints while loading and ignores a late list after switching back', async () => {
    await TestBed.inject(TicketFieldCache).meta(JIRA.id, 'ORD');
    let finish!: (sprints: CreateMeta['sprints']) => void;
    const late = new Promise<CreateMeta['sprints']>((resolve) => (finish = resolve));
    api['createSprints'].mockResolvedValueOnce([opt('14', 'Old sprint')])
      .mockReturnValueOnce(late).mockResolvedValueOnce([opt('16', 'New sprint')]);
    const ui = await open('jira');
    await ui.pick('tk-new-sprint', 'Old sprint');
    ui.selectDestination(/Jira.*ORD/);
    ui.fixture.detectChanges();
    expect(ui.text('#tk-new-sprint')).not.toContain('Old sprint');
    expect(ui.text('#tk-new-sprint .gw-menu__note')).toBe('Loading sprints…');
    await ui.chooseDestination(/Jira.*PAY/);
    finish([opt('15', 'Orders sprint')]);
    await settle(ui.fixture);
    expect(ui.text('#tk-new-sprint')).toContain('New sprint');
    expect(ui.text('#tk-new-sprint')).not.toContain('Orders sprint');
    expect(api['createSprints'].mock.calls).toEqual([[JIRA.id, 'PAY'], [JIRA.id, 'ORD'], [JIRA.id, 'PAY']]);
    await ui.chooseDestination(/GitHub.*acme\/web/);
    expect(ui.shows('tk-new-sprint')).toBeNull();
    expect(api['createSprints']).toHaveBeenCalledTimes(3);
  });

  it('keeps the draft and asks to remove Jira screenshots before submitting to GitHub', async () => {
    const { fixture, dialog, type, chooseDestination, create, submit } = await open('jira');
    await type('#tk-new-title', 'Trace refund');
    const editor = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    await paste(fixture, editor, { text: 'Refund pending' });
    await paste(fixture, editor, { files: [png()] });
    await chooseDestination(/GitHub.*acme\/web/);
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await submit();
    expect(api['createIssue']).not.toHaveBeenCalled();
    const remove = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Remove screenshots',
    );
    expect(remove).toBeDefined();
    remove!.click();
    await settle(fixture);
    await submit();
    expect(api['createIssue']).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: 'tc_2',
        scope: 'acme/web',
        description: 'Refund pending',
        images: [],
      }),
    );
  });

  it('uses only the current destination’s metadata after a late response', async () => {
    let finishJira!: (meta: CreateMeta) => void;
    api['createMeta'].mockImplementationOnce(
      () =>
        new Promise<CreateMeta>((resolve) => {
          finishJira = resolve;
        }),
    );
    const { fixture, chooseDestination, type, create, submit } = await open();
    await type('#tk-new-title', 'Trace refund');
    await chooseDestination(/Jira.*ORD.*Orders/);
    expect(create().getAttribute('aria-disabled')).toBe('true');
    await chooseDestination(/GitHub.*acme\/web/);
    finishJira(JIRA_META);
    await settle(fixture);
    await submit();
    expect(api['createIssue']).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: 'tc_2',
        scope: 'acme/web',
        type: 'issue',
      }),
    );
  });

  it('shows each project’s cached issue types and users, and does not load them again', async () => {
    api['createMeta'].mockImplementation((id: string, scope: string) => Promise.resolve(
      id === 'tc_1'
        ? { ...JIRA_META, scope, assignees: [opt(scope, `${scope} user`)] }
        : { ...GITHUB_META, scope, assignees: [opt(scope, `${scope} user`)] },
    ));
    TestBed.inject(TicketFieldCache).start();
    await vi.waitFor(() => expect(api['createMeta']).toHaveBeenCalledTimes(4));
    api['createMeta'].mockClear();

    const ui = await open('jira');
    expect(api['createMeta']).not.toHaveBeenCalled();
    expect(ui.dialog.textContent).not.toContain('Loading ticket fields');
    expect(ui.shows('tk-new-type')).toBe('Bug');
    expect(ui.dialog.textContent).toContain('PAY user');

    await ui.chooseDestination(/Jira.*ORD/);
    expect(api['createMeta']).not.toHaveBeenCalled();
    expect(ui.dialog.textContent).toContain('ORD user');
    expect(ui.dialog.textContent).not.toContain('PAY user');
    expect(ui.dialog.textContent).not.toContain('Loading ticket fields');

    ui.dialog.close();
    await settle(ui.fixture);
    ui.fixture.componentInstance.dialog().open(document.getElementById('opener'), 'jira');
    await settle(ui.fixture);
    ui.dialog.querySelector<HTMLButtonElement>('#tk-new-manual-tab')!.click();
    await settle(ui.fixture);
    expect(api['createMeta']).not.toHaveBeenCalled();
    expect(ui.dialog.textContent).not.toContain('Loading ticket fields');
    expect(ui.dialog.textContent).toContain('PAY user');
    expect(ui.shows('tk-new-type')).toBe('Bug');
  });

  it('does not ask again after a project’s lists failed, until Try again', async () => {
    const down = new ApiError('server', 503, { title: 'Jira is down', detail: 'Try later.' });
    api['createMeta'].mockRejectedValueOnce(down);
    const ui = await open('jira');
    expect(ui.text('.gw-alert--danger .gw-alert__title')).toBe('Jira is down');
    expect(ui.text('.gw-alert--danger .gw-alert__body')).toBe('Try later.');
    expect(ui.dialog.textContent).not.toContain('Loading ticket fields');
    expect(api['createMeta']).toHaveBeenCalledTimes(1);

    ui.dialog.close();
    await settle(ui.fixture);
    ui.fixture.componentInstance.dialog().open(document.getElementById('opener'), 'jira');
    await settle(ui.fixture);
    ui.dialog.querySelector<HTMLButtonElement>('#tk-new-manual-tab')!.click();
    await settle(ui.fixture);
    expect(api['createMeta']).toHaveBeenCalledTimes(1);
    expect(ui.text('.gw-alert--danger .gw-alert__title')).toBe('Jira is down');
    expect(ui.dialog.textContent).not.toContain('Loading ticket fields');

    api['createMeta'].mockResolvedValue(JIRA_META);
    const retry = Array.from(ui.dialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Try again');
    expect(retry).toBeDefined();
    retry!.click();
    await settle(ui.fixture);
    expect(api['createMeta']).toHaveBeenCalledTimes(2);
    expect(ui.shows('tk-new-type')).toBe('Bug');
    expect(ui.dialog.textContent).not.toContain('Jira is down');
  });

  it('keeps the cached project when an earlier list arrives late', async () => {
    const cache = TestBed.inject(TicketFieldCache);
    await cache.meta('tc_2', 'acme/web');
    let finishJira!: (meta: CreateMeta) => void;
    api['createMeta'].mockImplementation((id: string) => id === 'tc_1'
      ? new Promise<CreateMeta>((resolve) => (finishJira = resolve))
      : Promise.resolve(GITHUB_META));
    const ui = await open();
    await ui.type('#tk-new-title', 'Check refund');
    await ui.chooseDestination(/Jira.*ORD/);
    await ui.chooseDestination(/GitHub.*acme\/web/);
    expect(ui.dialog.textContent).not.toContain('Loading ticket fields');
    expect(ui.dialog.textContent).toContain('alex-acme');
    finishJira(JIRA_META);
    await settle(ui.fixture);
    await ui.submit();
    expect(api['createIssue']).toHaveBeenCalledWith(expect.objectContaining({
      connection: 'tc_2', scope: 'acme/web', type: 'issue', summary: 'Check refund',
    }));
  });
});
