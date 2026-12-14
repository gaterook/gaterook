import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import {
  DevelopmentAgent,
  DevelopmentApi,
  TrackerConnection,
  TrackerKind,
  TrackerScope,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GITHUB_SETTINGS, JIRA_SETTINGS } from './run-settings.fixtures';
import { TrackersPage } from './trackers.page';

const NOW = Date.parse('2026-10-22T12:30:00Z');
const now = signal(NOW);
const fakeTime: Partial<TimeService> = {
  now,
  minute: now,
  relative: () => '2 min ago',
  absolute: (t) => (t ? `abs ${t}` : ''),
  iso: (t) => t ?? '',
  date: (t) => (t ? 'Oct 14, 2026' : ''),
};

const KINDS = [
  { kind: 'jira', label: 'Jira', connectForm: { fields: [] } },
  { kind: 'github', label: 'GitHub', connectForm: { fields: [] } },
] as unknown as TrackerKind[];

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
  login: null,
  accountName: 'alex-acme',
};
const PROJECTS: TrackerScope[] = [
  {
    key: 'ORD',
    name: 'Orders',
    folder: '/Users/alex/code/orders-service',
    folderDisplay: '~/code/orders-service',
    folders: [
      {
        id: 'pf_orders',
        folder: '/Users/alex/code/orders-service',
        folderDisplay: '~/code/orders-service',
        baseBranch: 'main',
      },
    ],
    baseBranch: 'main',
    defaultAgent: 'codex',
    defaultAccountId: 'ac_w',
    version: 3,
  },
  {
    key: 'DATA',
    name: 'Data platform',
    folder: null,
    folders: [],
    baseBranch: null,
    defaultAgent: null,
    defaultAccountId: null,
    version: null,
  },
];
const REPOS: TrackerScope[] = [
  {
    key: 'acme/web',
    name: 'web',
    folder: '/Users/alex/code/web',
    folderDisplay: '~/code/web',
    folders: [
      {
        id: 'pf_web',
        folder: '/Users/alex/code/web',
        folderDisplay: '~/code/web',
        baseBranch: 'main',
      },
    ],
    baseBranch: 'main',
    defaultAgent: 'claude-code',
    defaultAccountId: 'ac_c',
    version: 1,
  },
];
const account = (id: string, name: string) => ({ id, name, isDefault: false, version: 1 });
const AGENTS = [
  {
    id: 'codex',
    name: 'Codex',
    state: 'ready',
    accounts: [account('ac_w', 'Work'), account('ac_p', 'Personal')],
  },
  { id: 'claude-code', name: 'Claude Code', state: 'ready', accounts: [account('ac_c', 'Work')] },
  { id: 'cursor', name: 'Cursor', state: 'missing', accounts: [] },
] as unknown as DevelopmentAgent[];

let api: Record<string, ReturnType<typeof vi.fn>>;
let navigate: ReturnType<typeof vi.fn>;
let signInEvents: ((data: unknown) => void)[];
let openSignIn: ReturnType<typeof vi.fn>;
let chooseProjectFolder: ReturnType<typeof vi.fn>;

beforeEach(() => {
  api = {
    trackers: vi.fn().mockResolvedValue(KINDS),
    connections: vi.fn().mockResolvedValue([JIRA, GITHUB]),
    agents: vi.fn().mockResolvedValue(AGENTS),
    scopes: vi.fn((id: string) => Promise.resolve(id === 'tc_1' ? PROJECTS : REPOS)),
    replaceToken: vi.fn().mockResolvedValue({ ...GITHUB, version: 5 }),
    disconnect: vi.fn().mockResolvedValue(undefined),
    saveIssueFilter: vi.fn((_id: string, jql: string | null, version: number) =>
      Promise.resolve({ ...JIRA, settings: jql ? { issueJql: jql } : {}, version: version + 1 }),
    ),
    scopeBranches: vi.fn((_id: string, _scope: string, ref: { id?: string }) =>
      Promise.resolve(
        ref.id
          ? { branches: ['main', 'release/2.4'], defaultBranch: 'main' }
          : { branches: ['develop', 'master'], defaultBranch: 'master' },
      ),
    ),
    saveScope: vi
      .fn()
      .mockResolvedValue({
        ...PROJECTS[0],
        version: 4,
        folders: [{ ...PROJECTS[0].folders[0], baseBranch: 'release/2.4' }],
      }),
    connect: vi.fn(),
    signInAgain: vi.fn().mockResolvedValue({
      flowId: 'f9',
      kind: 'jira',
      state: 'waiting',
      sites: [],
      connection: null,
      error: null,
    }),
    signInFlow: vi.fn(),
    cancelSignIn: vi.fn().mockResolvedValue(undefined),
    runSettings: vi.fn((id: string) =>
      Promise.resolve(id === 'tc_1' ? JIRA_SETTINGS : GITHUB_SETTINGS),
    ),
    saveRunSettings: vi.fn(),
  };
  signInEvents = [];
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: TimeService, useValue: fakeTime },
      {
        provide: DesktopBridge,
        useValue: {
          openExternal: vi.fn().mockResolvedValue(undefined),
          openDevelopmentSignIn: (openSignIn = vi.fn().mockResolvedValue(undefined)),
          projectFolderPickerAvailable: true,
          platform: 'darwin',
          chooseProjectFolder: (chooseProjectFolder = vi
            .fn()
            .mockResolvedValue({ token: 'grant-1', display: '~/code/payments' })),
        },
      },
      {
        provide: EventStream,
        useValue: {
          on: (type: string, h: (data: unknown) => void) => {
            if (type === 'development.sign-in') signInEvents.push(h);
            return () => (signInEvents = signInEvents.filter((x) => x !== h));
          },
        },
      },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
  navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true) as never;
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<TrackersPage>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function render(inputs: Record<string, string> = {}) {
  const fixture = TestBed.createComponent(TrackersPage);
  for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const text = (sel: string) =>
    el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const click = async (sel: string | HTMLElement) => {
    (typeof sel === 'string' ? el.querySelector<HTMLElement>(sel)! : sel).click();
    await settle(fixture);
  };
  const type = async (sel: string, value: string) => {
    const input = el.querySelector<HTMLInputElement>(sel)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
  };
  const button = (label: string, within: ParentNode = el) =>
    Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent!.replace(/\s+/g, ' ').trim() === label,
    )!;
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { fixture, el, text, click, type, button, lastToast };
}

describe('Ticket systems', () => {
  it('has the breadcrumb back to Tasks and the kit’s heading', async () => {
    const { el, text } = await render();
    const crumb = el.querySelector<HTMLAnchorElement>('.gw-breadcrumb a')!;
    expect(crumb.textContent!.trim()).toBe('Tasks');
    expect(crumb.getAttribute('href')).toBe('/tasks');
    expect(text('.gw-breadcrumb [aria-current="page"]')).toBe('Ticket systems');
    expect(text('h1')).toBe('Ticket systems');
  });

  it('lists each connection with its kind, whose token it is and its state', async () => {
    api['connections'].mockResolvedValue([JIRA, { ...GITHUB, state: 'changed' }]);
    const { el, text } = await render();
    expect(text('#tr-conns-t')).toBe('Connections , 2');
    const rows = Array.from(el.querySelectorAll('#tr-conns tbody tr'));
    expect(rows.map((r) => r.querySelector('th .gw-mono')!.textContent)).toEqual([
      'acme.atlassian.net',
      'github.com',
    ]);
    expect(rows[0].querySelector('th .gw-text-caption')!.textContent!.trim()).toBe('Jira Cloud');
    const access = rows[0].querySelectorAll('td')[0].textContent!.replace(/\s+/g, ' ').trim();
    expect(access).toBe(
      'API token of Alex Morgan alex@acme.example · encrypted · since Oct 14, 2026',
    );
    expect(rows[0].querySelector('.gw-status')!.textContent!.trim()).toBe('Connected');
    expect(rows[1].querySelectorAll('td')[0].textContent).toContain(
      'Fine-grained token of alex-acme',
    );
    expect(rows[1].querySelectorAll('td')[0].textContent).toContain(
      'Encrypted · since Oct 14, 2026',
    );
    expect(rows[1].querySelector('.gw-status--warning')!.textContent!.trim()).toBe(
      'Changed outside GateRook',
    );
    expect(rows[1].textContent).toContain('Replace token of github.com');
    expect(rows[1].textContent).toContain('Disconnect github.com');
    expect(el.querySelector('#tr-first-t')).toBeNull();
  });

  it('before any ticket system, offers the four kinds, each opening Connect a ticket system on it', async () => {
    api['connections'].mockResolvedValue([]);
    const { el, text, click } = await render();
    expect(text('#tr-first-t')).toBe('Connect a ticket system');
    expect(el.querySelector('#tr-conns')).toBeNull();
    expect(el.querySelector('#tr-settings')).toBeNull();
    const kinds = Array.from(
      el.querySelectorAll('[aria-label="Ticket systems you can connect"] .gw-card__link'),
    );
    expect(kinds.map((k) => k.textContent!.trim())).toEqual([
      'Jira Cloud',
      'Jira Data Center or Server',
      'GitHub',
      'GitHub Enterprise Server',
    ]);
    await click(kinds[3] as HTMLElement);
    expect(el.querySelector<HTMLDialogElement>('#tr-connect')!.open).toBe(true);
    expect(el.querySelector<HTMLInputElement>('input[name="tr-kind"]:checked')!.value).toBe('ghes');
    expect(document.activeElement?.id).toBe('tr-f-baseUrl');
  });

  it('says why the list didn’t load and reads it again on Try again', async () => {
    api['connections'].mockRejectedValue(
      new ApiError('not-available', 503, {
        title: 'Core starting',
        detail: 'Try again in a moment.',
      }),
    );
    const { el, text, click, button } = await render();
    expect(text('[role="alert"] .gw-alert__title')).toBe('The ticket systems didn’t load');
    expect(text('[role="alert"] .gw-alert__body')).toBe('Try again in a moment.');
    api['connections'].mockResolvedValue([JIRA]);
    await click(button('Try again'));
    expect(el.querySelectorAll('#tr-conns tbody tr').length).toBe(1);
  });

  it('?connect= opens Connect a ticket system on that kind and the token form with method=token, and closing forgets it', async () => {
    const { el, click } = await render({ connect: 'github', method: 'token' });
    expect(el.querySelector<HTMLDialogElement>('#tr-connect')!.open).toBe(true);
    expect(document.activeElement?.id).toBe('tr-f-token');
    await click('#tr-connect .gw-dialog__close');
    expect(navigate).toHaveBeenCalledWith([], {
      queryParams: { connect: null, method: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('a new connection says so, reads the list again and shows its settings', async () => {
    api['connect'].mockResolvedValue({ ...GITHUB, id: 'tc_3', name: 'github-com-2' });
    const { el, type, click, lastToast } = await render({ connect: 'github', method: 'token' });
    await type('#tr-f-token', 'github_pat_1');
    api['connections'].mockResolvedValue([
      JIRA,
      GITHUB,
      { ...GITHUB, id: 'tc_3', name: 'github-com-2' },
    ]);
    await click('#tr-connect-check');
    expect(api['connect'].mock.calls[0][0].name).toBe('github-com-2');
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'GitHub connected',
      body: 'Tasks lists its tickets in a minute.',
    });
    expect(el.querySelectorAll('#tr-conns tbody tr').length).toBe(3);
    expect(el.querySelector('#tr-tab-github-com-2')!.getAttribute('aria-selected')).toBe('true');
  });

  describe('A Jira Cloud token Jira no longer takes', () => {
    it('says the token was refused and offers Sign in with Atlassian in its place, beside Replace token', async () => {
      api['trackers'].mockResolvedValue([
        {
          kind: 'jira',
          label: 'Jira',
          connectForm: {
            fields: [],
            signIn: {
              available: true,
              label: 'Sign in with Atlassian',
              deployment: 'cloud',
              hint: '',
            },
          },
        },
        { kind: 'github', label: 'GitHub', connectForm: { fields: [] } },
      ]);
      api['connections'].mockResolvedValue([
        { ...JIRA, state: 'token-refused' },
        {
          ...JIRA,
          id: 'tc_3',
          name: 'data-center',
          baseUrl: 'https://jira.acme.example',
          deployment: 'datacenter',
          login: null,
        },
      ]);
      const { el, click, button, lastToast } = await render();
      const rows = Array.from(el.querySelectorAll('#tr-conns tbody tr'));
      expect(rows[0].querySelector('.gw-status--warning')!.textContent!.trim()).toBe(
        'Token refused',
      );
      expect(rows[0].textContent).toContain(
        'Jira no longer takes it: it may have expired or been revoked.',
      );
      expect(button('Replace token of acme.atlassian.net')).toBeDefined();
      expect(rows[1].textContent).toContain('Replace token');
      expect(rows[1].textContent).not.toContain('Sign in with');

      await click(button('Sign in with Atlassian to acme.atlassian.net'));

      expect(api['signInAgain']).toHaveBeenCalledWith('tc_1');
      expect(openSignIn).toHaveBeenCalledWith('f9');
      expect(lastToast()).toMatchObject({
        title: 'Sign in with Atlassian',
        body:
          "Atlassian's sign-in opens in your browser. Sign in as alex@acme.example, switching accounts if it " +
          'shows another. Once you allow GateRook on acme.atlassian.net, the connection signs in instead of using its ' +
          'token and renews itself; its tasks stay.',
      });
    });
  });

  describe('A connection made by signing in', () => {
    const SIGNED_IN: TrackerConnection = { ...JIRA, auth: 'oauth' };

    it('says who signed in and offers Sign in again instead of Replace token', async () => {
      api['connections'].mockResolvedValue([
        SIGNED_IN,
        { ...GITHUB, auth: 'oauth', accountName: 'Alex Morgan', state: 'needs-sign-in' },
      ]);
      const { el, button } = await render();
      const rows = Array.from(el.querySelectorAll('#tr-conns tbody tr'));
      expect(rows[0].querySelectorAll('td')[0].textContent!.replace(/\s+/g, ' ').trim()).toBe(
        'Signed in with Atlassian as Alex Morgan alex@acme.example · encrypted · since Oct 14, 2026',
      );
      expect(rows[0].querySelector('.gw-status')!.textContent!.trim()).toBe('Connected');
      expect(rows[1].querySelectorAll('td')[0].textContent).toContain(
        'Signed in with GitHub as Alex Morgan',
      );
      expect(rows[1].querySelector('.gw-status--warning')!.textContent!.trim()).toBe(
        'Sign-in needed',
      );
      expect(el.textContent).not.toContain('Replace token');
      expect(
        button('Sign in again to acme.atlassian.net').getAttribute('aria-disabled'),
      ).toBeNull();
      expect(button('Sign in again to github.com')).toBeDefined();
    });

    it('Disconnect speaks of the sign-in and where the ticket system still lists GateRook', async () => {
      api['connections'].mockResolvedValue([SIGNED_IN, { ...GITHUB, auth: 'oauth' }]);
      const { el, click, button, lastToast } = await render();
      await click(button('Disconnect acme.atlassian.net'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-disconnect')!;
      expect(dialog.querySelector('#tr-disconnect-d')!.textContent).toBe(
        'GateRook deletes its sign-in from this computer and stops reading and writing these tickets. To connect again, you sign in again.',
      );
      expect(dialog.querySelector('.gw-dialog__body')!.textContent!.trim()).toBe(
        "Atlassian keeps listing GateRook among your account's connected apps until you remove it there.",
      );
      await click(button('Disconnect acme.atlassian.net', dialog));
      expect(lastToast()).toMatchObject({
        title: 'acme.atlassian.net disconnected',
        body: 'Its sign-in is deleted. Tasks no longer lists its tickets.',
      });
      await click(button('Disconnect github.com'));
      expect(dialog.querySelector('.gw-dialog__body')!.textContent!.trim()).toBe(
        'GitHub keeps listing GateRook among your authorized OAuth apps until you revoke it there.',
      );
    });

    it('a connection made by signing in says as whom', async () => {
      const { fixture, lastToast } = await render();
      const page = fixture.componentInstance as unknown as {
        onConnected(made: {
          connection: TrackerConnection;
          kind: string;
          accountName?: string | null;
        }): void;
      };
      page.onConnected({
        connection: { ...GITHUB, auth: 'oauth', accountName: 'Alex Morgan' },
        kind: 'github',
      });
      expect(lastToast()).toMatchObject({
        tone: 'success',
        title: 'github.com connected',
        body: 'Signed in with GitHub as Alex Morgan. Tasks lists its tickets in a minute.',
      });
      // The sign-in's own name of who signed in comes first.
      page.onConnected({
        connection: { ...GITHUB, auth: 'oauth', accountName: 'alex-acme' },
        kind: 'github',
        accountName: 'Alex Morgan (GitHub)',
      });
      expect(lastToast()!.body).toBe(
        'Signed in with GitHub as Alex Morgan (GitHub). Tasks lists its tickets in a minute.',
      );
    });

    it('Sign in again opens the ticket system’s sign-in, and a failure says what the core says', async () => {
      api['connections'].mockResolvedValue([SIGNED_IN]);
      const { fixture, click, button, lastToast } = await render();
      await click(button('Sign in again to acme.atlassian.net'));
      expect(api['signInAgain']).toHaveBeenCalledWith('tc_1');
      expect(openSignIn).toHaveBeenCalledWith('f9');
      expect(lastToast()).toMatchObject({
        title: 'Sign in again',
        body:
          "Atlassian's sign-in opens in your browser. Sign in as alex@acme.example, switching accounts if it " +
          'shows another. Until you finish, the connection keeps working.',
      });
      api['signInFlow'].mockResolvedValue({
        flowId: 'f9',
        kind: 'jira',
        state: 'failed',
        sites: [],
        connection: null,
        error: 'Atlassian refused the sign-in: access_denied.',
      });
      signInEvents.forEach((h) => h({ flowId: 'f9', state: 'failed' }));
      await settle(fixture);
      expect(lastToast()).toMatchObject({
        tone: 'danger',
        title: 'acme.atlassian.net wasn’t signed in again',
        body: 'Atlassian refused the sign-in: access_denied.',
      });
      expect(signInEvents).toEqual([]);
    });

    it('a second click opens the same sign-in again, and a page that doesn’t open ends it', async () => {
      api['connections'].mockResolvedValue([SIGNED_IN]);
      const { fixture, click, button, lastToast } = await render();
      await click(button('Sign in again to acme.atlassian.net'));
      await click(button('Sign in again to acme.atlassian.net'));
      expect(api['signInAgain']).toHaveBeenCalledTimes(1);
      expect(openSignIn.mock.calls).toEqual([['f9'], ['f9']]);

      // That sign-in ends; the next click starts another, whose page doesn't open.
      const flow = { kind: 'jira', sites: [], connection: null, error: null };
      api['signInFlow'].mockResolvedValue({ ...flow, flowId: 'f9', state: 'cancelled' });
      signInEvents.forEach((h) => h({ flowId: 'f9', state: 'cancelled' }));
      await settle(fixture);
      api['signInAgain'].mockResolvedValue({ ...flow, flowId: 'f10', state: 'waiting' });
      openSignIn.mockRejectedValue(
        new Error('GateRook opens only Atlassian’s or GitHub’s sign-in page.'),
      );
      await click(button('Sign in again to acme.atlassian.net'));
      expect(api['signInAgain']).toHaveBeenCalledTimes(2);
      expect(lastToast()).toMatchObject({
        tone: 'danger',
        title: 'acme.atlassian.net wasn’t signed in again',
        body: 'GateRook opens only Atlassian’s or GitHub’s sign-in page.',
      });
      expect(api['cancelSignIn']).toHaveBeenCalledWith('f10');
      expect(signInEvents).toEqual([]);
    });
  });

  describe('Replace token', () => {
    it('asks for the new token, sends it once, then forgets it', async () => {
      const { el, click, type, button, lastToast } = await render();
      await click(button('Replace token of github.com'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-replace')!;
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('#tr-replace-t')!.textContent).toBe(
        'Replace the token of github.com',
      );
      expect(dialog.querySelector('label[for="tr-rp-token"]')!.textContent).toBe(
        'New fine-grained personal access token',
      );
      const field = dialog.querySelector<HTMLInputElement>('#tr-rp-token')!;
      expect(field.type).toBe('password');
      expect(document.activeElement).toBe(field);
      expect(dialog.textContent).toContain('Read, which GitHub adds by itself');
      expect(dialog.querySelector('#tr-rp-token-hint')!.textContent).toContain(
        'for acme/web, then delete the old one there.',
      );
      const submit = button('Check and replace', dialog);
      expect(submit.getAttribute('aria-disabled')).toBe('true');
      await type('#tr-rp-token', 'github_pat_new');
      await click(submit);
      expect(api['replaceToken']).toHaveBeenCalledWith('tc_2', 'github_pat_new');
      expect(dialog.open).toBe(false);
      expect(lastToast()).toMatchObject({
        tone: 'success',
        title: 'Token of github.com replaced',
        body: 'The old one is deleted from this computer.',
      });
      await click(button('Replace token of github.com'));
      expect(el.querySelector<HTMLInputElement>('#tr-rp-token')!.value).toBe('');
    });

    it('shows the ticket system’s refusal, keeps the old token and clears the field', async () => {
      api['replaceToken'].mockRejectedValue(
        new ApiError('unprocessable', 422, {
          title: 'Token refused',
          detail: 'GitHub answered 401: the token is wrong or expired.',
          field: '/token',
        }),
      );
      const { el, click, type, button } = await render();
      await click(button('Replace token of acme.atlassian.net'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-replace')!;
      expect(dialog.querySelector('label[for="tr-rp-token"]')!.textContent).toBe('New API token');
      await type('#tr-rp-token', 'atl-new');
      await click(button('Check and replace', dialog));
      const alert = dialog.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain('Token refused');
      expect(alert.textContent).toContain('GitHub answered 401: the token is wrong or expired.');
      expect(alert.textContent).not.toContain('atl-new');
      const field = dialog.querySelector<HTMLInputElement>('#tr-rp-token')!;
      expect(field.value).toBe('');
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(dialog.open).toBe(true);
    });
  });

  describe('Disconnect', () => {
    it('confirms in a danger dialog with Cancel in focus, then deletes the token', async () => {
      const { el, click, button, lastToast } = await render();
      await click(button('Disconnect github.com'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-disconnect')!;
      expect(dialog.open).toBe(true);
      expect(dialog.classList).toContain('gw-dialog--danger');
      expect(dialog.querySelector('#tr-disconnect-t')!.textContent).toBe('Disconnect github.com?');
      expect(dialog.querySelector('#tr-disconnect-d')!.textContent).toBe(
        'GateRook deletes its token from this computer and stops reading and writing these tickets. To connect again, you give it a token again.',
      );
      expect(dialog.textContent).toContain(
        'The token itself stays valid until you delete it on GitHub.',
      );
      expect(document.activeElement).toBe(button('Cancel', dialog));
      await click(button('Cancel', dialog));
      expect(api['disconnect']).not.toHaveBeenCalled();

      await click(button('Disconnect github.com'));
      await click(button('Disconnect github.com', dialog));
      expect(api['disconnect']).toHaveBeenCalledWith('tc_2');
      expect(dialog.open).toBe(false);
      expect(lastToast()).toMatchObject({
        tone: 'success',
        title: 'github.com disconnected',
        body: 'Its token is deleted. Tasks no longer lists its tickets.',
      });
      expect(api['connections']).toHaveBeenCalledTimes(2);
    });

    it('says why when the core refuses', async () => {
      api['disconnect'].mockRejectedValue(
        new ApiError('not-found', 404, {
          title: 'No such connection',
          detail: 'It was disconnected already.',
        }),
      );
      const { el, click, button, lastToast } = await render();
      await click(button('Disconnect acme.atlassian.net'));
      await click(button('Disconnect acme.atlassian.net', el.querySelector('#tr-disconnect')!));
      expect(lastToast()).toMatchObject({
        tone: 'danger',
        title: 'No such connection',
        body: 'It was disconnected already.',
      });
    });
  });

  describe('Settings', () => {
    it('has a tab per connection; the first shows its filter and its projects', async () => {
      const { el, text } = await render();
      const tabs = Array.from(el.querySelectorAll('#tr-settings [role="tab"]'));
      expect(tabs.map((t) => t.textContent!.trim())).toEqual(['acme.atlassian.net', 'github.com']);
      expect(tabs[0].getAttribute('aria-selected')).toBe('true');
      expect(api['scopes']).toHaveBeenCalledWith('tc_1');
      expect(api['scopes']).not.toHaveBeenCalledWith('tc_2');
      const panel = el.querySelector<HTMLElement>('#tr-acme-atlassian-net')!;
      expect(panel.hidden).toBe(false);
      const filter = panel.querySelector<HTMLTextAreaElement>('textarea')!;
      expect(filter.readOnly).toBe(true);
      expect(filter.value).toBe(
        'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC',
      );
      expect(
        panel
          .querySelector<HTMLInputElement>('input[type="radio"]:checked')!
          .closest('label')!
          .textContent!.trim(),
      ).toBe('Assigned to me and not done');
      const rows = Array.from(panel.querySelectorAll('tbody tr'));
      expect(
        rows.map((r) => r.querySelector('th')!.textContent!.replace(/\s+/g, ' ').trim()),
      ).toEqual(['ORD Orders', 'DATA Data platform']);
      expect(rows[0].querySelector('td .gw-mono')!.textContent).toBe('~/code/orders-service');
      expect(rows[0].textContent).toContain('Base branch main');
      expect(rows[1].textContent).toContain('Choose folder for project DATA');
      expect(rows[1].textContent).toContain('No folder yet');
      expect(rows[0].querySelectorAll('td')[1].textContent!.replace(/\s+/g, ' ').trim()).toBe(
        'Cx Codex · Work',
      );
      expect(rows[1].querySelectorAll('td')[1].textContent!.trim()).toBe('None');
      expect(text('#tr-acme-atlassian-net .gw-form__legend')).toBe('Tickets in Tasks');
      expect(panel.textContent).toContain(
        'Add at least one folder to start a run on a project’s tickets.',
      );
      // What agents get and the updates to Jira: read for the tab that shows, in the same form as the rest.
      expect(api['runSettings']).toHaveBeenCalledWith('tc_1');
      expect(api['runSettings']).not.toHaveBeenCalledWith('tc_2');
      const form = panel.querySelector('form[aria-label="Settings of acme.atlassian.net"]')!;
      expect(
        Array.from(form.querySelectorAll('.gw-form__legend')).map((l) => l.textContent!.trim()),
      ).toEqual(['Projects', 'What agents get', 'Updates to Jira']);
    });

    it('checks, saves and restores the Jira filter without hiding a failed draft', async () => {
      const { el, click, type, button } = await render();
      const filter = el.querySelector<HTMLElement>('form[gwIssueFilter]')!;
      const textarea = filter.querySelector<HTMLTextAreaElement>('textarea')!;
      await click(filter.querySelector<HTMLElement>('input[value="custom"]')!);
      expect(textarea.readOnly).toBe(false);
      await type('#' + textarea.id, 'project = ORD AND sprint in openSprints()');
      api['saveIssueFilter'].mockRejectedValueOnce(
        new ApiError('unprocessable', 422, {
          title: 'Invalid JQL',
          detail: 'Jira could not run this query.',
        }),
      );
      await click(button('Save filter', filter));
      expect(filter.querySelector('[role="alert"]')?.textContent).toContain('Invalid JQL');
      expect(textarea.value).toBe('project = ORD AND sprint in openSprints()');
      await click(button('Save filter', filter));
      expect(api['saveIssueFilter']).toHaveBeenLastCalledWith('tc_1', textarea.value, JIRA.version);
      expect(filter.querySelector('[role="alert"]')).toBeNull();
      await click(filter.querySelector<HTMLElement>('input[value="mine"]')!);
      await click(button('Save filter', filter));
      expect(api['saveIssueFilter']).toHaveBeenLastCalledWith('tc_1', null, JIRA.version + 1);
      expect(textarea.readOnly).toBe(true);
    });

    it('reads a connection’s repositories when its tab is chosen', async () => {
      const { el, click } = await render();
      await click('#tr-tab-github-com');
      expect(api['scopes']).toHaveBeenCalledWith('tc_2');
      expect(api['runSettings']).toHaveBeenCalledWith('tc_2');
      const panel = el.querySelector<HTMLElement>('#tr-github-com')!;
      expect(panel.hidden).toBe(false);
      expect(panel.querySelector<HTMLInputElement>('input.gw-input--mono')!.value).toBe(
        'is:open assignee:@me',
      );
      expect(panel.querySelector('tbody th')!.textContent!.trim()).toBe('acme/web');
      expect(panel.textContent).toContain(
        'To list another repository, give the token access to it on GitHub.',
      );
    });

    it('says when the projects didn’t load', async () => {
      api['scopes'].mockRejectedValue(
        new ApiError('server', 502, {
          title: 'Jira didn’t answer',
          detail: 'GateRook couldn’t reach acme.atlassian.net.',
        }),
      );
      const { el, click, button } = await render();
      const panel = el.querySelector<HTMLElement>('#tr-acme-atlassian-net')!;
      expect(panel.querySelector('[role="alert"]')!.textContent).toContain(
        'The projects didn’t load',
      );
      expect(panel.querySelector('[role="alert"]')!.textContent).toContain(
        'GateRook couldn’t reach acme.atlassian.net.',
      );
      api['scopes'].mockResolvedValue(PROJECTS);
      await click(button('Try again', panel));
      expect(panel.querySelectorAll('tbody tr').length).toBe(2);
    });

    it('edits a project’s base branch and default agent', async () => {
      const { el, click, type, button, lastToast } = await render();
      await click(button('Edit project ORD'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('#tr-edit-t')!.textContent).toBe('Project ORD · Orders');
      const folder = dialog.querySelector<HTMLInputElement>('input[id^="tr-ed-folder-"]')!;
      expect(document.activeElement).toBe(folder);
      expect(folder.readOnly).toBe(true);
      expect(folder.value).toBe('~/code/orders-service');
      const branch = dialog.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      expect(branch.value).toBe('main');
      const agent = dialog.querySelector<HTMLSelectElement>('#tr-ed-agent')!;
      expect(Array.from(agent.options).map((o) => o.textContent!.trim())).toEqual([
        'None',
        'Codex · Work',
        'Codex · Personal',
        'Claude Code · Work',
      ]);
      expect(agent.selectedOptions[0].textContent!.trim()).toBe('Codex · Work');
      expect(branch.labels?.[0].textContent).toBe('Base branch for ~/code/orders-service');
      await type('input[role="combobox"]', 'release');
      expect(
        Array.from(dialog.querySelectorAll('[role="option"]')).map((o) => o.textContent!.trim()),
      ).toEqual(['release/2.4']);
      await click(dialog.querySelector<HTMLElement>('[role="option"]')!);
      agent.value = agent.options[3].value;
      agent.dispatchEvent(new Event('change'));
      await click(button('Save project', dialog));
      expect(api['saveScope']).toHaveBeenCalledWith('tc_1', {
        scope: 'ORD',
        folders: [{ id: 'pf_orders', baseBranch: 'release/2.4' }],
        baseBranch: null,
        defaultAgent: 'claude-code',
        defaultAccountId: 'ac_c',
        version: 3,
      });
      expect(dialog.open).toBe(false);
      expect(lastToast()).toMatchObject({ tone: 'success', title: 'Project ORD saved' });
      expect(el.querySelector('#tr-acme-atlassian-net tbody tr')!.textContent).toContain(
        'Base branch release/2.4',
      );
    });

    describe('Rules for agents', () => {
      const RULES = [
        {
          id: 'r1',
          text: 'Run make db-check before you hand off a change to the database schema.',
          from: 'ORD-452',
          at: '2026-11-22T15:40:00Z',
        },
        {
          id: 'r2',
          text: 'A list endpoint takes a limit and a cursor, and never returns more than 100 rows.',
          from: 'ORD-470',
          at: '2026-12-06T11:10:00Z',
        },
      ];
      const withRules = (rules: typeof RULES) =>
        api['scopes'].mockImplementation((id: string) =>
          Promise.resolve(
            id === 'tc_1'
              ? [
                  { ...PROJECTS[0], rules },
                  { ...PROJECTS[1], rules: [] },
                ]
              : REPOS,
          ),
        );
      const rows = (dialog: HTMLElement) =>
        Array.from(dialog.querySelectorAll('tbody tr')).map((r) =>
          r.querySelector('td')!.textContent!.trim(),
        );

      it('counts a project’s rules, lists them in its dialog and saves only the ones not removed', async () => {
        withRules(RULES);
        const { el, click, button } = await render();
        expect(el.querySelector('#tr-acme-atlassian-net tbody tr')!.textContent).toContain(
          '2 rules for agents',
        );
        expect(el.querySelectorAll('#tr-acme-atlassian-net tbody tr')[1].textContent).not.toContain(
          'rules for agents',
        );
        await click(button('Edit project ORD'));
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        expect(dialog.querySelector('#tr-ed-rules-cap')!.textContent).toBe(
          'Rules for agents on ORD',
        );
        expect(rows(dialog)).toEqual([RULES[0].text, RULES[1].text]);
        expect(dialog.querySelector('#tr-ed-rules-hint')!.textContent).toContain(
          'Every new run on ORD gets them in its first message.',
        );
        expect(dialog.querySelector('tbody tr time')!.getAttribute('datetime')).toBe(
          '2026-11-22T15:40:00Z',
        );
        await click(button('Remove the rule from ORD-452', dialog));
        expect(rows(dialog)).toEqual([RULES[1].text]);
        expect(document.activeElement).toBe(button('Remove the rule from ORD-470', dialog));
        await click(button('Save project', dialog));
        expect(api['saveScope'].mock.calls[0][1].rules).toEqual(['r2']);
      });

      it('Cancel leaves them as they were, and removing the last one says what Save does', async () => {
        withRules([RULES[1]]);
        const { el, click, button } = await render();
        expect(el.querySelector('#tr-acme-atlassian-net tbody tr')!.textContent).toContain(
          '1 rule for agents',
        );
        await click(button('Edit project ORD'));
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        await click(button('Remove the rule from ORD-470', dialog));
        expect(rows(dialog)).toEqual([]);
        expect(dialog.querySelector('#tr-ed-rules-hint')!.textContent).toBe(
          'No rules. Save project to remove them from new runs.',
        );
        expect(document.activeElement).toBe(button('Save project', dialog));
        await click(button('Cancel', dialog));
        expect(api['saveScope']).not.toHaveBeenCalled();
        await click(button('Edit project ORD'));
        expect(rows(dialog)).toEqual([RULES[1].text]);
        await click(button('Remove the rule from ORD-470', dialog));
        await click(button('Save project', dialog));
        expect(api['saveScope'].mock.calls[0][1].rules).toEqual([]);
      });

      it('a project without rules says where they come from', async () => {
        withRules(RULES);
        const { el, click, button } = await render();
        await click(button('Edit project DATA'));
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        expect(dialog.querySelector('#tr-ed-rules-hint')!.textContent).toBe(
          'None yet. When a task on DATA closes, its retrospective can suggest one; every new run gets the rules you add in its first message.',
        );
      });

      it('a task’s link opens the project’s settings on its connection once, and closing it forgets the link', async () => {
        withRules(RULES);
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
        const { el, click, button } = await render({ connection: 'tc_2', edit: 'acme/web' });
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        expect(dialog.open).toBe(true);
        expect(dialog.querySelector('#tr-edit-t')!.textContent).toContain('acme/web');
        expect(el.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toContain(
          'github.com',
        );
        await click(button('Cancel', dialog));
        expect(document.activeElement).toBe(button('Edit repository acme/web'));
        expect(navigate).toHaveBeenCalledExactlyOnceWith([], {
          queryParams: { connection: null, edit: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
      });

      it('a link to a project its connection doesn’t list opens nothing', async () => {
        const { el } = await render({ connection: 'tc_1', edit: 'GONE' });
        expect(el.querySelector<HTMLDialogElement>('#tr-edit')!.open).toBe(false);
      });

      it('a save from a core that lists no rules leaves them alone', async () => {
        const { el, click, button } = await render();
        await click(button('Edit project ORD'));
        await click(button('Save project', el.querySelector<HTMLDialogElement>('#tr-edit')!));
        expect(api['saveScope'].mock.calls[0][1]).not.toHaveProperty('rules');
      });
    });

    describe('Delivery workflows', () => {
      const withWorkflows = (workflows: { stage: string | null; prod: string | null }) =>
        api['scopes'].mockImplementation((id: string) =>
          Promise.resolve(id === 'tc_1' ? [{ ...PROJECTS[0], workflows }, PROJECTS[1]] : REPOS),
        );
      const field = (dialog: HTMLElement, env: 'stage' | 'prod') =>
        dialog.querySelector<HTMLTextAreaElement>(`#tr-ed-workflow-${env}`);

      it('shows both workflows of a project and saves them when one changed', async () => {
        withWorkflows({ stage: 'Run make deploy-staging.\nCheck /health.', prod: null });
        const { el, click, type, button } = await render();
        await click(button('Edit project ORD'));
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        expect(field(dialog, 'stage')!.value).toBe('Run make deploy-staging.\nCheck /health.');
        expect(field(dialog, 'prod')!.value).toBe('');
        expect(field(dialog, 'stage')!.labels![0].textContent!.trim()).toBe('Staging workflow');
        expect(field(dialog, 'prod')!.labels![0].textContent!.trim()).toBe('Production workflow');
        expect(field(dialog, 'prod')!.maxLength).toBe(4000);
        expect(dialog.querySelector('#tr-ed-workflows-hint')!.textContent).toContain(
          'Request staging and Request production send them to the agent after GateRook’s own instruction, on every task of ORD.',
        );
        await type(
          '#tr-ed-workflow-prod',
          'Open a release request and wait for the release owner.',
        );
        await click(button('Save project', dialog));
        expect(api['saveScope'].mock.calls[0][1].workflows).toEqual({
          stage: 'Run make deploy-staging.\nCheck /health.',
          prod: 'Open a release request and wait for the release owner.',
        });
      });

      it('an unchanged pair isn’t sent, Cancel forgets an edit, and a core that lists none shows no fields', async () => {
        withWorkflows({ stage: 'Run make deploy-staging.', prod: null });
        const { el, click, type, button } = await render();
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        await click(button('Edit project ORD'));
        await type('#tr-ed-workflow-stage', '');
        await click(button('Cancel', dialog));
        await click(button('Edit project ORD'));
        expect(field(dialog, 'stage')!.value).toBe('Run make deploy-staging.');
        await click(button('Save project', dialog));
        expect(api['saveScope'].mock.calls[0][1]).not.toHaveProperty('workflows');
        await click(button('Edit project DATA'));
        expect(field(dialog, 'stage')).toBeNull();
      });

      it('clearing a workflow sends it empty, so a task asks for it again', async () => {
        withWorkflows({ stage: 'Run make deploy-staging.', prod: 'Ask the release owner.' });
        const { el, click, type, button } = await render();
        await click(button('Edit project ORD'));
        const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
        await type('#tr-ed-workflow-stage', '');
        await click(button('Save project', dialog));
        expect(api['saveScope'].mock.calls[0][1].workflows).toEqual({
          stage: '',
          prod: 'Ask the release owner.',
        });
      });
    });

    it('takes a project’s folder from the desktop’s dialog and sends only its grant', async () => {
      api['saveScope'].mockResolvedValue({
        ...PROJECTS[1],
        folder: '/Users/alex/code/payments',
        folderDisplay: '~/code/payments',
        folders: [
          {
            id: 'pf_pay',
            folder: '/Users/alex/code/payments',
            folderDisplay: '~/code/payments',
            baseBranch: 'master',
          },
        ],
        version: 1,
      });
      const { el, click, button, lastToast } = await render();
      await click(button('Choose folder for project DATA'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      expect(dialog.open).toBe(true);
      const choose = button('Add folder', dialog);
      expect(choose.getAttribute('aria-label')).toBe('Add folder in Finder');
      await click(choose);
      expect(chooseProjectFolder).toHaveBeenCalled();
      expect(dialog.querySelector<HTMLInputElement>('input[id^="tr-ed-folder-"]')!.value).toBe(
        '~/code/payments',
      );
      await click(button('Save project', dialog));
      expect(api['saveScope']).toHaveBeenCalledWith('tc_1', {
        scope: 'DATA',
        folders: [{ folderToken: 'grant-1', baseBranch: 'master' }],
        baseBranch: null,
        defaultAgent: null,
        defaultAccountId: null,
        version: null,
      });
      expect(lastToast()).toMatchObject({
        title: 'Project DATA saved',
      });
      expect(
        el.querySelectorAll('#tr-acme-atlassian-net tbody tr')[1].querySelector('td .gw-mono')!
          .textContent,
      ).toBe('~/code/payments');
    });

    it('adds a second repository with its detected branch and keeps the first one', async () => {
      const { el, click, button } = await render();
      await click(button('Edit project ORD'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      await click(button('Add folder', dialog));
      expect(api['scopeBranches'].mock.calls).toEqual([
        ['tc_1', 'ORD', { id: 'pf_orders' }],
        ['tc_1', 'ORD', { folderToken: 'grant-1' }],
      ]);
      expect(
        Array.from(dialog.querySelectorAll<HTMLInputElement>('[role="combobox"]')).map(
          (b) => b.value,
        ),
      ).toEqual(['main', 'master']);
      await click(button('Save project', dialog));
      expect(api['saveScope'].mock.calls[0][1].folders).toEqual([
        { id: 'pf_orders', baseBranch: 'main' },
        { folderToken: 'grant-1', baseBranch: 'master' },
      ]);
    });

    it('keeps a failed branch lookup visible and lets the person remove the folder', async () => {
      api['scopeBranches'].mockRejectedValueOnce(
        new ApiError('unprocessable', 422, {
          title: 'Invalid repository',
          detail: 'Choose a Git repository.',
        }),
      );
      const { el, click, button } = await render();
      await click(button('Edit project DATA'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      await click(button('Add folder', dialog));
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
        'Choose a Git repository.',
      );
      await click(button('Save project', dialog));
      expect(api['saveScope']).not.toHaveBeenCalled();
      await click(dialog.querySelector<HTMLElement>('button[aria-label^="Remove "]')!);
      await click(button('Save project', dialog));
      expect(api['saveScope'].mock.calls[0][1].folders).toEqual([]);
    });

    it('retains the saved branch when its repository is temporarily unavailable', async () => {
      api['scopeBranches'].mockRejectedValueOnce(
        new ApiError('unprocessable', 422, {
          title: 'Project branches',
          detail: 'This folder is unavailable.',
        }),
      );
      const { el, click, button } = await render();
      await click(button('Edit project ORD'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      expect(dialog.textContent).toContain('Saved base branch main');
      await click(button('Save project', dialog));
      expect(api['saveScope'].mock.calls[0][1].folders).toEqual([
        { id: 'pf_orders', baseBranch: 'main' },
      ]);
    });

    it('replaces an expired grant in place without losing the chosen branch or the other folders', async () => {
      const { el, click, button } = await render();
      await click(button('Edit project ORD'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      await click(button('Add folder', dialog));
      const expired = new ApiError('unprocessable', 422, {
        title: 'Choose the folder again',
        detail: 'That folder choice is no longer valid.',
        field: '/folderToken',
      });
      api['saveScope'].mockRejectedValueOnce(expired);
      api['scopeBranches'].mockRejectedValueOnce(expired);
      await click(button('Save project', dialog));
      expect(dialog.open).toBe(true);
      chooseProjectFolder.mockResolvedValueOnce({ token: 'renewed', display: '~/code/payments' });
      await click(button('Choose folder again', dialog));
      await click(button('Save project', dialog));
      expect(api['saveScope'].mock.lastCall?.[1].folders).toEqual([
        { id: 'pf_orders', baseBranch: 'main' },
        { folderToken: 'renewed', baseBranch: 'master' },
      ]);
    });

    it('a cancelled folder dialog changes nothing', async () => {
      chooseProjectFolder.mockResolvedValue(null);
      const { el, click, button } = await render();
      await click(button('Edit project ORD'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      await click(button('Add folder', dialog));
      await click(button('Save project', dialog));
      expect(api['saveScope'].mock.calls[0][1].folders).toEqual([
        { id: 'pf_orders', baseBranch: 'main' },
      ]);
    });

    it('shows the core’s refusal of a save in the dialog', async () => {
      api['saveScope'].mockRejectedValue(
        new ApiError('conflict', 409, {
          title: 'Changed since you read it',
          detail: 'Open it again to see the current settings.',
        }),
      );
      const { el, click, button } = await render();
      await click(button('Edit project DATA'));
      const dialog = el.querySelector<HTMLDialogElement>('#tr-edit')!;
      await click(button('Save project', dialog));
      expect(api['saveScope'].mock.calls[0][1]).toEqual({
        scope: 'DATA',
        folders: [],
        baseBranch: null,
        defaultAgent: null,
        defaultAccountId: null,
        version: null,
      });
      expect(dialog.querySelector('[role="alert"]')!.textContent).toContain(
        'Changed since you read it',
      );
      expect(dialog.open).toBe(true);
    });
  });
});
