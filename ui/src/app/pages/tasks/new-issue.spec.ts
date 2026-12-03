import { Component, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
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
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwNewIssue } from './new-issue';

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
  imports: [GwNewIssue],
  template: `<button id="opener" type="button">New issue</button
    ><gw-new-issue (created)="made.push($event)" />`,
})
class Host {
  readonly made: CreatedIssue[] = [];
  readonly dialog = viewChild.required(GwNewIssue);
}

let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  kinds = [
    { kind: 'jira', label: 'Jira', capabilities: CAPS(true) },
    { kind: 'github', label: 'GitHub', capabilities: CAPS(false) },
  ] as unknown as TrackerKind[];
  api = {
    trackers: vi.fn(() => Promise.resolve(kinds)),
    connections: vi.fn().mockResolvedValue([JIRA, GITHUB]),
    agents: vi.fn().mockResolvedValue([]),
    scopes: vi.fn((id: string) =>
      Promise.resolve(
        id === 'tc_1'
          ? [scope('PAY', 'Payments'), scope('ORD', 'Orders')]
          : [scope('acme/web', 'acme/web'), scope('acme/orders-service', 'acme/orders-service')],
      ),
    ),
    createMeta: vi.fn((id: string) => Promise.resolve(id === 'tc_1' ? JIRA_META : GITHUB_META)),
    createIssue: vi.fn().mockResolvedValue(created('PAY-319')),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: {} },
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

async function open(where: string | null = null) {
  await TestBed.inject(DevelopmentStore).refreshTrackers();
  const fixture = TestBed.createComponent(Host);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  fixture.componentInstance.dialog().open(document.getElementById('opener'), where);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const dialog = el.querySelector<HTMLDialogElement>('#tk-new')!;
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
  const create = () => dialog.querySelector<HTMLButtonElement>('#tk-new-create')!;
  const submit = async () => {
    create().click();
    await settle(fixture);
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { fixture, el, dialog, text, shows, pick, type, create, submit, lastToast };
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

describe('New issue: Jira', () => {
  it('starts on the first ticket system and project, with the Jira fields its capabilities allow', async () => {
    const { dialog, text, shows, create } = await open();
    expect(dialog.open).toBe(true);
    expect(text('#tk-new-t')).toBe('New issue');
    expect(shows('tk-new-conn')).toBe('Jira · acme.atlassian.net');
    expect(shows('tk-new-project')).toBe('PAY · Payments');
    expect(shows('tk-new-type')).toBe('Bug');
    expect(api['createMeta']).toHaveBeenCalledWith('tc_1', 'PAY');
    expect(text('label[for="tk-new-summary"]')).toBe('Summary');
    expect(text('#tk-new-summary-hint')).toBe("Required: the issue's title in Jira.");
    expect(document.activeElement?.id).toBe('tk-new-summary');
    const editor = dialog.querySelector('#tk-new-desc')!;
    expect(editor.getAttribute('role')).toBe('textbox');
    expect(editor.getAttribute('contenteditable')).toBe('true');
    expect(text('#tk-new-desc-hint')).toBe('Paste or drop screenshots into the text.');
    expect(
      Array.from(
        dialog.querySelectorAll('[aria-label="Fields of the Jira issue"] [data-gw-menu-value]'),
      ).map((v) => v.textContent!.trim()),
    ).toEqual(['Sprint', 'Automatic', 'Priority', 'Components', 'Fix versions']);
    expect(text('#tk-new-sprint .gw-menu__note')).toBe("PAY's sprints");
    expect(create().getAttribute('aria-disabled')).toBe('true');
    expect(create().getAttribute('aria-describedby')).toBe('tk-new-summary-hint');
  });

  it('shows only the pickers the ticket system can fill', async () => {
    kinds = [
      {
        kind: 'jira',
        label: 'Jira',
        capabilities: { ...CAPS(true), sprints: false, components: false },
      },
    ] as unknown as TrackerKind[];
    const { dialog } = await open();
    expect(dialog.querySelector('[aria-controls="tk-new-sprint"]')).toBeNull();
    expect(dialog.querySelector('[aria-controls="tk-new-components"]')).toBeNull();
    expect(dialog.querySelector('[aria-controls="tk-new-priority"]')).not.toBeNull();
  });

  it('creates the issue with its fields and the pasted screenshot, and Create another keeps the form', async () => {
    const { fixture, dialog, shows, pick, type, submit, lastToast } = await open();
    await pick('tk-new-project', 'ORD · Orders');
    expect(api['createMeta']).toHaveBeenLastCalledWith('tc_1', 'ORD');
    await pick('tk-new-type', 'Bug');
    await type('#tk-new-summary', '  Refund stays pending  ');
    const editor = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    const event = await paste(fixture, editor, { text: 'The money is back.\nStill pending.' });
    expect(event.defaultPrevented).toBe(true);
    await paste(fixture, editor, { files: [png()] });
    const img = editor.querySelector('img')!;
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(img.getAttribute('alt')).toBe('Screenshot 1');
    await pick('tk-new-sprint', 'PAY Sprint 15');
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
      images: [{ mimeType: 'image/png', data: btoa(String.fromCharCode(7, 7, 7, 7)) }],
      fields: { sprint: '15', assignee: 'acc-alex', priority: '2', components: ['c1', 'c2'] },
    });
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'ORD-490 created in Jira',
      body: 'The form is ready for the next one. GateRook masked 1 value that looked like a card number, password or key.',
    });
    expect(fixture.componentInstance.made.map((c) => c.ref.key)).toEqual(['ORD-490']);
    // The next one goes to the same place with the same fields.
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-summary')!.value).toBe('');
    expect(editor.textContent).toBe('');
    expect(editor.querySelector('img')).toBeNull();
    expect(shows('tk-new-project')).toBe('ORD · Orders');
    expect(shows('tk-new-priority')).toBe('High');
    expect(document.activeElement?.id).toBe('tk-new-summary');
  });

  it('takes no HTML from a paste, and refuses a screenshot over 5 MiB', async () => {
    const { fixture, dialog, text } = await open();
    const editor = dialog.querySelector<HTMLElement>('#tk-new-desc')!;
    await paste(fixture, editor, { text: '<img src=x onerror=alert(1)><b>bold</b>' });
    expect(editor.querySelector('img, b')).toBeNull();
    expect(editor.textContent).toBe('<img src=x onerror=alert(1)><b>bold</b>');
    await paste(fixture, editor, { files: [png(5 * 1024 * 1024 + 1)] });
    expect(editor.querySelector('img')).toBeNull();
    expect(text('#tk-new-images-note')).toBe('A screenshot can be at most 5 MiB.');
  });

  it('says what the ticket system answered when the issue wasn’t created, and keeps what was typed', async () => {
    api['createIssue'].mockRejectedValue(
      new ApiError('unprocessable', 422, {
        title: 'Jira refused the issue',
        detail: 'Priority is required.',
      }),
    );
    const { dialog, text, type, submit } = await open();
    await type('#tk-new-summary', 'Refund stays pending');
    await submit();
    expect(text('#tk-new-error .gw-alert__title')).toBe('Jira refused the issue');
    expect(text('#tk-new-error .gw-alert__body')).toBe('Priority is required.');
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#tk-new-summary')!.value).toBe(
      'Refund stays pending',
    );
  });
});

describe('New issue: GitHub', () => {
  it('has a Markdown description without screenshots, labels, assignees and a milestone', async () => {
    api['createIssue'].mockResolvedValue({
      ...created('acme/web#419'),
      warnings: ['GitHub left out the labels: you can’t triage acme/web.'],
    });
    const { fixture, dialog, text, shows, pick, type, submit, lastToast } = await open('github');
    expect(shows('tk-new-conn')).toBe('GitHub · github.com');
    expect(shows('tk-new-repo')).toBe('acme/web');
    expect(dialog.querySelector('[aria-controls="tk-new-project"]')).toBeNull();
    expect(text('label[for="tk-new-summary"]')).toBe('Title');
    expect(text('#tk-new-summary-hint')).toBe("Required: the issue's title on GitHub.");
    expect(dialog.querySelector('#tk-new-desc')).toBeNull();
    expect(text('#tk-new-md-hint')).toBe('Markdown, as GitHub shows it.');
    expect(text('#tk-new-md-images')).toBe(
      "GitHub doesn't accept image uploads from apps: add screenshots on GitHub once the issue exists.",
    );
    expect(text('#tk-new-labels .gw-menu__note')).toBe('Labels of acme/web');
    expect(text('#tk-new-assignees .gw-menu__item .gw-menu__hint')).toBe('You');

    await type('#tk-new-summary', 'Refund badge is missing on phones');
    await type('#tk-new-md', '**Steps**\n1. Open the account page');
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
      description: '**Steps**\n1. Open the account page',
      images: [],
      fields: { labels: ['bug', 'mobile'], assignees: ['alex-acme'], milestone: '3' },
    });
    const toasts = TestBed.inject(ToastService).toasts();
    expect(toasts.at(-2)).toMatchObject({
      tone: 'success',
      title: 'acme/web#419 created on GitHub',
      body: 'Your issue list will refresh.',
    });
    expect(lastToast()).toMatchObject({
      tone: 'warning',
      title: 'acme/web#419: not everything was set',
      body: 'GitHub left out the labels: you can’t triage acme/web.',
    });
    expect(dialog.open).toBe(false);
    expect(fixture.componentInstance.made).toHaveLength(1);
  });

  it('switches ticket systems from the Ticket system picker', async () => {
    const { shows, pick } = await open();
    await pick('tk-new-conn', 'GitHub · github.com');
    expect(api['scopes']).toHaveBeenLastCalledWith('tc_2');
    expect(shows('tk-new-repo')).toBe('acme/web');
    expect(api['createMeta']).toHaveBeenLastCalledWith('tc_2', 'acme/web');
  });
});
