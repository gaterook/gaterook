import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { AgentAccount, DevelopmentAgent, DevelopmentApi, Run } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { AgentsPage } from './agents.page';

const now = signal(Date.parse('2026-10-22T12:30:00Z'));
const fakeTime: Partial<TimeService> = { now, minute: now, clock: (t) => (t ? '14:30' : '') };

const account = (id: string, name: string, more: Partial<AgentAccount> = {}): AgentAccount => ({
  id,
  name,
  folder: null,
  usual: false,
  isDefault: false,
  signedInAs: null,
  signedInAsVerified: false,
  plan: null,
  limitedUntil: null,
  createdAt: '2026-10-22T12:00:00Z',
  version: 3,
  verified: true,
  ...more,
});
const agent = (id: string, name: string, more: Partial<DevelopmentAgent> = {}) =>
  ({
    id,
    name,
    programs: [id],
    program: null,
    protocol: 'acp',
    accountEnv: null,
    loginCommand: `${id} login`,
    interactiveLogin: false,
    maxAccounts: 0,
    state: 'ready',
    version: null,
    minimum: null,
    methods: ['install', 'update'],
    accounts: [],
    ...more,
  }) as DevelopmentAgent;

const WORK = account('ac_cc_1', 'Work', {
  usual: true,
  isDefault: true,
  folder: '/Users/alex/.claude',
  folderDisplay: '~/.claude',
  signIn: 'signedIn',
  signedInAs: 'alex@acme.example',
  signedInAsVerified: true,
  plan: 'Team plan',
});
const PERSONAL = account('ac_cc_2', 'Personal', {
  folder: '/Users/alex/.gaterook/agents/claude-code/personal',
  folderDisplay: '~/.gaterook/agents/claude-code/personal',
  signIn: 'signedIn',
  signedInAs: 'alex.morgan@mail.example',
  signedInAsVerified: true,
  plan: 'Max plan',
});
const CLAUDE = agent('claude-code', 'Claude Code', {
  programs: ['claude'],
  program: '/Users/alex/.local/bin/claude',
  programDisplay: '~/.local/bin/claude',
  version: '2.0.14',
  accounts: [WORK, PERSONAL],
});
const CODEX = agent('codex', 'Codex', {
  program: '/opt/homebrew/bin/codex',
  version: '0.48.0',
  accounts: [
    account('ac_cx_1', 'Usual', {
      usual: true,
      isDefault: true,
      folder: '/Users/alex/.codex',
      folderDisplay: '~/.codex',
      signIn: 'notSignedIn',
    }),
  ],
});
const OLD = account('ac_cu_2', 'Old', {
  folder: '/Users/alex/.gaterook/agents/cursor/old',
  verified: false,
});
const CURSOR = agent('cursor', 'Cursor', {
  programs: ['cursor-agent', 'agent'],
  program: '/Users/alex/.local/bin/cursor-agent',
  version: '2026.05.20',
  accounts: [
    account('ac_cu_1', 'Work', {
      usual: true,
      isDefault: true,
      folder: '/Users/alex/.cursor',
      folderDisplay: '~/.cursor',
      signIn: 'signedIn',
      signedInAs: 'alex@acme.example',
      plan: 'Pro',
    }),
    OLD,
  ],
});
const COPILOT = agent('copilot', 'GitHub Copilot', {
  program: '/Users/alex/.local/bin/copilot',
  state: 'tooOld',
  version: '1.0.71',
  minimum: '1.0.88',
});
const ANTIGRAVITY = agent('antigravity', 'Antigravity', {
  programs: ['agy'],
  state: 'missing',
  interactiveLogin: true,
  maxAccounts: 1,
  accounts: [account('ac_ag_1', 'Usual', { usual: true, isDefault: true })],
});
const AGENTS = [CLAUDE, CODEX, CURSOR, COPILOT, ANTIGRAVITY];

let api: Record<string, ReturnType<typeof vi.fn>>;
let navigate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  api = {
    trackers: vi.fn().mockResolvedValue([]),
    connections: vi.fn().mockResolvedValue([]),
    agents: vi.fn().mockResolvedValue(AGENTS),
    runs: vi.fn().mockResolvedValue([]),
    summary: vi.fn().mockResolvedValue({ attention: 0 }),
    scan: vi.fn().mockResolvedValue(AGENTS),
    makeDefault: vi.fn().mockResolvedValue({ ...PERSONAL, isDefault: true }),
    renameAccount: vi.fn().mockResolvedValue({ ...PERSONAL, name: 'Home' }),
    removeAccount: vi.fn().mockResolvedValue(undefined),
    signIn: vi.fn().mockResolvedValue({ jobId: 'job_1' }),
    job: vi
      .fn()
      .mockResolvedValue({
        id: 'job_1',
        kind: 'sign-in',
        subject: '',
        state: 'running',
        exitCode: null,
        lines: [],
        last: 0,
        startedAt: '',
        endedAt: null,
      }),
    installPlan: vi
      .fn()
      .mockResolvedValue({
        agent: 'copilot',
        methodId: 'update',
        command: 'bash install.sh',
        source: null,
        redirects: [],
        sha256: 'a'.repeat(64),
        bytes: 10,
        explanation: 'winget',
      }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: TimeService, useValue: fakeTime },
      { provide: EventStream, useValue: { on: () => () => undefined } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
  navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true) as never;
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<AgentsPage>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function render(inputs: Record<string, string> = {}) {
  const fixture = TestBed.createComponent(AgentsPage);
  for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? null;
  const text = (sel: string, within: ParentNode = el) =>
    squash(within.querySelector(sel)?.textContent);
  const page = () => el.querySelector('.gw-page-header')!.parentElement!;
  const button = (label: string, within: ParentNode = el) =>
    Array.from(within.querySelectorAll<HTMLElement>('button, a')).find(
      (b) => squash(b.textContent) === label,
    ) ?? null;
  const click = async (target: HTMLElement | null) => {
    target!.click();
    await settle(fixture);
  };
  const card = (id: string) => el.querySelector<HTMLElement>(`#ag-${id}-t`)!.closest('article')!;
  const menu = async (accountId: string) => {
    await click(el.querySelector<HTMLElement>(`[aria-controls="ag-${accountId}-menu"]`));
    return el.querySelector<HTMLElement>(`#ag-${accountId}-menu`)!;
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { fixture, el, text, squash, page, button, click, card, menu, lastToast };
}

describe('Agents', () => {
  it('lists the agents on this computer with their accounts, as the kit does', async () => {
    const { el, text, squash, button, click, card } = await render();
    expect(text('.gw-page-header__title')).toBe('AI agents');
    expect(text('.gw-page-header__description')).toBe(
      'The AI coding agents GateRook can start on your tasks, and the accounts they sign in with. Add a second account of the same agent to split work or limits: each keeps its own sign-in.',
    );
    expect(
      Array.from(el.querySelectorAll('.gw-page-header__meta > span')).map((s) =>
        squash(s.textContent),
      ),
    ).toEqual([
      '2 agents ready',
      '1 needs a sign-in',
      '1 needs an update',
      '1 not installed',
      '5 accounts',
    ]);
    expect(text('.gw-how-it-works .gw-card__title')).toBe('How it works');
    expect(el.querySelector<HTMLElement>('.gw-how-it-works__panel')!.hidden).toBe(true);
    expect(text('#ag-local-t + .gw-section__description')).toBe(
      "Open an agent to see its accounts. A run picks one of them; two runs on one account share its subscription's limits.",
    );

    const claude = card('claude-code');
    const toggle = claude.querySelector<HTMLButtonElement>('.gw-client-card__row')!;
    expect(squash(toggle.textContent)).toBe('CC Claude Code2 accounts Ready');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector<HTMLElement>('#ag-claude-code-details')!.hidden).toBe(true);
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(text('.gw-client-card__via', claude)).toBe('claude 2.0.14 · ~/.local/bin/claude');
    expect(text('caption', claude)).toBe('Accounts of Claude Code');
    const rows = Array.from(claude.querySelectorAll('tbody tr')).map((r) =>
      Array.from(r.children)
        .slice(0, 3)
        .map((c) => squash(c.textContent)),
    );
    expect(rows).toEqual([
      ['Work Default', 'Signed in as alex@acme.example Team plan', '~/.claude'],
      [
        'Personal',
        'Signed in as alex.morgan@mail.example Max plan',
        '~/.gaterook/agents/claude-code/personal',
      ],
    ]);
    expect(text('.gw-alert--info', claude)).toBe(
      'Each sign-in stays in its own folder, readable by your OS account only: it is protected from other users and copied files, not from programs you run, including agents with a terminal.',
    );
    expect(button('View activity of Claude Code', claude)!.getAttribute('href')).toBe(
      '/activity?q=client:claude-code',
    );
    expect(button('Add account of Claude Code', claude)).not.toBeNull();

    expect(squash(card('codex').querySelector('.gw-client-card__row')!.textContent)).toBe(
      'Cx Codex1 account Sign-in needed',
    );

    const copilot = card('copilot');
    expect(text('h3', copilot)).toBe('GitHub Copilot CLI');
    expect(text('.gw-text-caption', copilot)).toBe(
      'copilot 1.0.71 · GateRook needs 1.0.88 or later',
    );
    expect(text('.gw-status__label', copilot)).toBe('Update needed');
    expect(button('Update GitHub Copilot CLI', copilot)).not.toBeNull();
    expect(button('Check again for GitHub Copilot CLI', copilot)).not.toBeNull();
    const antigravity = card('antigravity');
    expect(text('.gw-text-caption', antigravity)).toBe('Not found on this computer · agy');
    expect(text('.gw-status__label', antigravity)).toBe('Not installed');
    expect(button('Install Antigravity', antigravity)).not.toBeNull();
  });

  it('keeps an unknown sign-in distinct from a signed-out account', async () => {
    const unknown = { signIn: 'unknown', signedInAsVerified: false } as const;
    api['agents'].mockResolvedValue([
      {
        ...CLAUDE,
        accounts: [
          { ...WORK, ...unknown },
          { ...PERSONAL, ...unknown, signedInAs: null },
        ],
      },
      CODEX,
    ]);
    const { el, squash, button, click, card } = await render();
    const meta = () =>
      Array.from(el.querySelectorAll('.gw-page-header__meta > span')).map((s) => squash(s.textContent));
    expect(meta()).toEqual(['1 agent ready', '1 needs a sign-in', '3 accounts']);

    const claude = card('claude-code');
    expect(squash(claude.querySelector('.gw-client-card__row')!.textContent)).toBe('CC Claude Code2 accounts Ready');
    await click(claude.querySelector<HTMLElement>('.gw-client-card__row'));
    const [work, personal] = claude.querySelectorAll('tbody tr td:first-of-type');
    expect(squash(work.textContent)).toBe('alex@acme.example (not checked) Team plan');
    expect(work.querySelector('button')).toBeNull();
    expect(personal.textContent).toContain('Not known yet');
    expect(button('Sign in to Claude Code account Personal', personal)).not.toBeNull();
    expect(claude.querySelector('tbody')!.textContent).not.toContain('Sign-in needed');
  });

  it.each([null, 'last-login@example.test'])(
    'refreshes the account row after sign-in when Codex reports no identity (stored name %s)',
    async (storedName) => {
      api['agents'].mockResolvedValue([CODEX]);
      const { text, button, click, card } = await render();
      const codex = card('codex');
      await click(codex.querySelector<HTMLElement>('.gw-client-card__row'));
      const cell = codex.querySelector('tbody td')!;
      expect(text('.gw-status__label', cell)).toBe('Sign-in needed');

      api['agents'].mockResolvedValue([
        { ...CODEX, accounts: [{ ...CODEX.accounts[0], signIn: 'signedIn', signedInAs: storedName }] },
      ]);
      api['job'].mockResolvedValue({ state: 'succeeded', lines: [], last: 0 });
      await click(button('Sign in to Codex account Usual', cell));
      expect(api['signIn']).toHaveBeenCalledWith('ac_cx_1');
      expect(text('tbody td', codex)).toBe('Signed in');
      expect(document.querySelector<HTMLDialogElement>('#ag-add')!.open).toBe(false);
      expect(document.activeElement).toBe(cell);
      expect(cell.querySelector('button')).toBeNull();
      expect(text('.gw-client-card__row .gw-status__label', codex)).toBe('Ready');
    },
  );

  it('says what runs on each account now, and when a usage limit ends', async () => {
    const run = (key: string, accountId: string, more: Partial<Run> = {}) =>
      ({
        id: `run_${key}`,
        connectionId: 'tc_1',
        key,
        agent: 'claude-code',
        accountId,
        state: 'working',
        waiting: null,
        createdAt: '2026-10-22T12:00:00Z',
        ...more,
      }) as Run;
    api['runs'].mockResolvedValue([
      run('PAY-311', 'ac_cc_2', { waiting: 'question' }),
      run('ORD-482', 'ac_cc_2', { state: 'idle' }),
      run('WEB-90', 'ac_cc_1', { state: 'stopped' }),
    ]);
    api['agents'].mockResolvedValue([
      CLAUDE,
      { ...CODEX, accounts: [{ ...CODEX.accounts[0], limitedUntil: '2026-10-22T14:00:00Z' }] },
    ]);
    const { el, squash, click, card } = await render();
    expect(squash(el.querySelector('.gw-page-header__meta > span:last-child')!.textContent)).toBe(
      '3 accounts, 2 runs now',
    );
    const claude = card('claude-code');
    expect(squash(claude.querySelector('.gw-client-card__row')!.textContent)).toBe(
      'CC Claude Code2 accounts · 2 runs now Ready',
    );
    await click(claude.querySelector<HTMLElement>('.gw-client-card__row'));
    expect(
      Array.from(claude.querySelectorAll('thead th')).map((t) => squash(t.textContent)),
    ).toEqual(['Account', 'Sign-in status', 'Sign-in kept in', 'Runs now', 'Actions']);
    const now = Array.from(claude.querySelectorAll('tbody tr td:nth-of-type(3)'));
    expect(now.map((c) => squash(c.textContent))).toEqual(['0', '2 · PAY-311, ORD-482']);
    expect(
      Array.from(now[1].querySelectorAll('a')).map((a) => a.getAttribute('href')),
    ).toEqual([
      '/tasks/task?connection=tc_1&key=PAY-311',
      '/tasks/task?connection=tc_1&key=ORD-482',
    ]);

    const codex = card('codex');
    await click(codex.querySelector<HTMLElement>('.gw-client-card__row'));
    expect(squash(codex.querySelector('tbody tr td:nth-of-type(3)')!.textContent)).toBe(
      'Usage limit, back at 14:30',
    );
  });

  it('offers what each account allows in its menu', async () => {
    const { el, squash, click, card, menu } = await render();
    await click(card('claude-code').querySelector<HTMLElement>('.gw-client-card__row'));
    const items = (m: HTMLElement) =>
      Array.from(m.querySelectorAll('[role="menuitem"]')).map((i) => [
        squash(i.textContent),
        i.getAttribute('aria-disabled'),
      ]);
    expect(items(await menu('ac_cc_1'))).toEqual([
      ['Make defaultAlready the default', 'true'],
      ['Sign in again', null],
      ['Rename', null],
    ]);
    expect(items(await menu('ac_cc_2'))).toEqual([
      ['Make default', null],
      ['Sign in again', null],
      ['Rename', null],
      ['Remove account', null],
    ]);

    await click(card('codex').querySelector<HTMLElement>('.gw-client-card__row'));
    expect(items(await menu('ac_cx_1'))).toContainEqual(['Sign in', null]);

    await click(card('cursor').querySelector<HTMLElement>('.gw-client-card__row'));
    const old = el.querySelector('#ag-ac_cu_2-menu')!.closest('tr')!;
    expect(squash(old.querySelector('th')!.textContent)).toBe('Old Changed outside GateRook');
    expect(old.querySelector('td:first-of-type button')).toBeNull();
    expect(items(await menu('ac_cu_2'))).toEqual([['Remove account', null]]);
  });

  it('scans this computer again, and checks one agent again', async () => {
    const { button, click, card, lastToast } = await render();
    await click(button('Scan again'));
    expect(api['scan']).toHaveBeenCalled();
    expect(lastToast()).toMatchObject({
      tone: 'neutral',
      title: 'This computer scanned',
      body: 'Claude Code, Codex and Cursor found. GitHub Copilot CLI is still 1.0.71, older than GateRook needs, and Antigravity is still not installed.',
    });

    api['scan'].mockResolvedValue([
      CLAUDE,
      CODEX,
      CURSOR,
      COPILOT,
      { ...ANTIGRAVITY, state: 'ready', program: '/Users/alex/.local/bin/agy', version: '1.5.15' },
    ]);
    await click(button('Check again for GitHub Copilot CLI', card('copilot')));
    expect(lastToast()).toMatchObject({
      title: 'Checked again',
      body: 'GitHub Copilot CLI is still 1.0.71.',
    });
    expect(card('antigravity').querySelector('.gw-client-card__row')!.tagName).toBe('BUTTON');

    api['scan'].mockRejectedValue(new Error('offline'));
    await click(button('Scan again'));
    expect(lastToast()).toMatchObject({ tone: 'danger', title: "The scan didn't finish" });
  });

  it('makes an account the default and renames it', async () => {
    const { text, button, click, card, menu, lastToast } = await render();
    await click(card('claude-code').querySelector<HTMLElement>('.gw-client-card__row'));
    await click(button('Make default', await menu('ac_cc_2')));
    expect(api['makeDefault']).toHaveBeenCalledWith('ac_cc_2');
    expect(lastToast()).toMatchObject({
      tone: 'neutral',
      title: 'Personal is the default',
      body: 'New runs of Claude Code start with Personal unless a project chooses another account.',
    });

    await click(button('Rename', await menu('ac_cc_2')));
    const dialog = document.querySelector<HTMLDialogElement>('#ag-rename')!;
    expect(dialog.open).toBe(true);
    expect(text('#ag-rename-t', dialog)).toBe('Rename account');
    const input = dialog.querySelector<HTMLInputElement>('#ag-rename-name')!;
    expect(input.value).toBe('Personal');
    expect(document.activeElement).toBe(input);

    api['renameAccount'].mockRejectedValueOnce(
      new ApiError('unprocessable', 422, {
        title: 'Name taken',
        detail: 'There is an account named Work already.',
        field: '/name',
      }),
    );
    input.value = 'Work';
    input.dispatchEvent(new Event('input'));
    await click(button('Save name', dialog));
    expect(text('#ag-rename-error', dialog)).toBe('There is an account named Work already.');
    expect(dialog.open).toBe(true);

    input.value = '  Home ';
    input.dispatchEvent(new Event('input'));
    await click(button('Save name', dialog));
    expect(api['renameAccount']).toHaveBeenLastCalledWith('ac_cc_2', 'Home', 3);
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({
      title: 'Account renamed',
      body: 'Tasks shows the new name on its runs.',
    });
  });

  it('removes an account after a danger confirmation', async () => {
    const { text, button, click, card, menu, lastToast } = await render();
    await click(card('claude-code').querySelector<HTMLElement>('.gw-client-card__row'));
    await click(button('Remove account', await menu('ac_cc_2')));
    const dialog = document.querySelector<HTMLDialogElement>('#ag-remove')!;
    expect(dialog.open).toBe(true);
    expect(dialog.classList).toContain('gw-dialog--danger');
    expect(text('#ag-remove-t', dialog)).toBe('Remove account Personal of Claude Code?');
    expect(text('#ag-remove-d', dialog)).toBe(
      "Signs out and deletes ~/.gaterook/agents/claude-code/personal, with the conversations Claude Code kept there. This can't be undone.",
    );
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
    await click(button('Remove account Personal', dialog));
    expect(api['removeAccount']).toHaveBeenCalledWith('ac_cc_2', 3);
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({
      tone: 'neutral',
      title: 'Account Personal removed',
      body: 'Signed out and its folder deleted.',
    });

    await click(card('cursor').querySelector<HTMLElement>('.gw-client-card__row'));
    await click(button('Remove account', await menu('ac_cu_2')));
    expect(text('#ag-remove-d', dialog)).toBe(
      "GateRook forgets this account. It was changed outside GateRook, so its folder isn't trusted and stays where it is.",
    );
  });

  it('opens Add account, Sign in again and the installer from the page', async () => {
    const { button, click, card, menu } = await render();
    await click(button('Add account'));
    const add = document.querySelector<HTMLDialogElement>('#ag-add')!;
    expect(add.open).toBe(true);
    expect(add.querySelector<HTMLInputElement>('input[value="claude-code"]')!.checked).toBe(true);
    add.close();
    await click(card('codex').querySelector<HTMLElement>('.gw-client-card__row'));
    await click(button('Add account of Codex', card('codex')));
    expect(add.querySelector<HTMLInputElement>('input[value="codex"]')!.checked).toBe(true);
    add.close();

    await click(card('claude-code').querySelector<HTMLElement>('.gw-client-card__row'));
    await click(button('Sign in again', await menu('ac_cc_2')));
    expect(api['signIn']).toHaveBeenCalledWith('ac_cc_2');
    expect(add.open).toBe(true);
    add.close();

    await click(button('Update GitHub Copilot CLI', card('copilot')));
    expect(api['installPlan']).toHaveBeenCalledWith('copilot', 'update');
    expect(document.querySelector<HTMLDialogElement>('#ag-install')!.open).toBe(true);
  });

  it('opens the installer an address asks for, and clears the address', async () => {
    await render({ dialog: 'install', agent: 'antigravity' });
    expect(api['installPlan']).toHaveBeenCalledWith('antigravity', 'install');
    expect(document.querySelector<HTMLDialogElement>('#ag-install')!.open).toBe(true);
    expect(navigate).toHaveBeenCalledWith([], {
      queryParams: { dialog: null, agent: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('says when the agents didn’t load and tries again', async () => {
    api['agents'].mockRejectedValueOnce(new Error('offline'));
    const { text, button, click } = await render();
    expect(text('.gw-alert--danger .gw-alert__title')).toBe("The agents didn't load");
    await click(button('Try again'));
    expect(text('#ag-claude-code-t')).toBe('CC Claude Code2 accounts Ready');
  });
});
