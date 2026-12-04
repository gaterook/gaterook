import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { AgentAccount, DevelopmentAgent, DevelopmentApi, Run } from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwAgentAccounts } from './agent-accounts';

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

let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  api = {
    trackers: vi.fn().mockResolvedValue([]),
    connections: vi.fn().mockResolvedValue([]),
    agents: vi.fn().mockResolvedValue([CLAUDE, CODEX, CURSOR, COPILOT, ANTIGRAVITY]),
    runs: vi.fn().mockResolvedValue([]),
    summary: vi.fn().mockResolvedValue({ attention: 0 }),
    makeDefault: vi.fn().mockResolvedValue({ ...PERSONAL, isDefault: true }),
    renameAccount: vi.fn().mockResolvedValue({ ...PERSONAL, name: 'Home' }),
    removeAccount: vi.fn().mockResolvedValue(undefined),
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
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<GwAgentAccounts>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function render(of: DevelopmentAgent) {
  const fixture = TestBed.createComponent(GwAgentAccounts);
  fixture.componentRef.setInput('agent', of);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? null;
  const text = (sel: string, within: ParentNode = el) =>
    squash(within.querySelector(sel)?.textContent);
  const button = (label: string, within: ParentNode = el) =>
    Array.from(within.querySelectorAll<HTMLElement>('button, a')).find(
      (b) => squash(b.textContent) === label,
    ) ?? null;
  const click = async (target: HTMLElement | null) => {
    target!.click();
    await settle(fixture);
  };
  const menu = async (accountId: string) => {
    await click(el.querySelector<HTMLElement>(`[aria-controls="ag-${accountId}-menu"]`));
    return el.querySelector<HTMLElement>(`#ag-${accountId}-menu`)!;
  };
  const dialog = (suffix: string) =>
    el.querySelector<HTMLDialogElement>(`dialog[aria-labelledby="ag-${of.id}-${suffix}-t"]`)!;
  const signIn = vi.fn();
  const install = vi.fn();
  fixture.componentInstance.signIn.subscribe(signIn);
  fixture.componentInstance.install.subscribe(install);
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { el, text, squash, button, click, menu, dialog, signIn, install, lastToast };
}

describe('Accounts of a coding agent', () => {
  it('shows the program and one calm row per account, as the kit does', async () => {
    const { el, text, squash } = await render(CLAUDE);
    expect(text('.gw-client-card__via')).toBe('claude 2.0.14 · ~/.local/bin/claude');
    expect(text('caption')).toBe('Accounts of Claude Code');
    expect(Array.from(el.querySelectorAll('thead th')).map((t) => squash(t.textContent))).toEqual([
      'Account',
      'Signed in as',
      'Runs now',
      'Actions',
    ]);
    const rows = Array.from(el.querySelectorAll('tbody tr')).map((r) =>
      Array.from(r.children)
        .slice(0, 2)
        .map((c) => squash(c.textContent)),
    );
    expect(rows).toEqual([
      ['Work Default', 'alex@acme.example · Team plan'],
      ['Personal', 'alex.morgan@mail.example · Max plan'],
    ]);
    // A signed-in account is the usual case: no status dot, no folder column, no notice.
    expect(el.querySelector('tbody .gw-status')).toBeNull();
    expect(el.querySelector('.gw-alert')).toBeNull();
  });

  it('keeps an unknown sign-in distinct from a signed-out account', async () => {
    const unknown = { signIn: 'unknown', signedInAsVerified: false } as const;
    const { el, squash, button } = await render({
      ...CLAUDE,
      accounts: [
        { ...WORK, ...unknown },
        { ...PERSONAL, ...unknown, signedInAs: null },
      ],
    });
    const [work, personal] = el.querySelectorAll('tbody tr td:first-of-type');
    expect(squash(work.textContent)).toBe('alex@acme.example (not checked) · Team plan');
    expect(work.querySelector('button')).toBeNull();
    expect(personal.textContent).toContain('Not known yet');
    expect(button('Sign in to Claude Code account Personal', personal)).not.toBeNull();
    expect(el.querySelector('tbody')!.textContent).not.toContain('Sign-in needed');
  });

  it('asks the page to sign an account in, from its row and from its menu', async () => {
    const { el, text, button, click, menu, signIn } = await render(CODEX);
    const cell = el.querySelector<HTMLElement>('tbody td')!;
    expect(text('.gw-status--warning .gw-status__label', cell)).toBe('Sign-in needed');
    await click(button('Sign in to Codex account Usual', cell));
    expect(signIn).toHaveBeenLastCalledWith({ account: CODEX.accounts[0], opener: cell });
    await click(button('Sign in', await menu('ac_cx_1')));
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(signIn.mock.lastCall![0].account).toBe(CODEX.accounts[0]);
  });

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
    await TestBed.inject(DevelopmentStore).loadRuns();
    const claude = await render(CLAUDE);
    const cells = Array.from(claude.el.querySelectorAll('tbody tr td:nth-of-type(2)'));
    expect(cells.map((c) => claude.squash(c.textContent))).toEqual(['0', '2 · PAY-311, ORD-482']);
    expect(Array.from(cells[1].querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/tasks/task?connection=tc_1&key=PAY-311',
      '/tasks/task?connection=tc_1&key=ORD-482',
    ]);

    const codex = await render({
      ...CODEX,
      accounts: [{ ...CODEX.accounts[0], limitedUntil: '2026-10-22T14:00:00Z' }],
    });
    expect(codex.text('tbody tr td:nth-of-type(2)')).toBe('Usage limit, back at 14:30');
  });

  it('offers what each account allows in its menu, with where its sign-in is kept', async () => {
    const items = (m: HTMLElement) =>
      Array.from(m.querySelectorAll('[role="menuitem"]')).map((i) => [
        i.textContent!.replace(/\s+/g, ' ').trim(),
        i.getAttribute('aria-disabled'),
      ]);
    const claude = await render(CLAUDE);
    const work = await claude.menu('ac_cc_1');
    expect(claude.text('.gw-menu__note', work)).toBe('Sign-in kept in ~/.claude');
    expect(items(work)).toEqual([
      ['Make defaultAlready the default', 'true'],
      ['Sign in again', null],
      ['Rename', null],
    ]);
    expect(items(await claude.menu('ac_cc_2'))).toEqual([
      ['Make default', null],
      ['Sign in again', null],
      ['Rename', null],
      ['Remove account', null],
    ]);

    // An account changed outside GateRook can only be removed.
    const cursor = await render(CURSOR);
    const old = cursor.el.querySelector('#ag-ac_cu_2-menu')!.closest('tr')!;
    expect(cursor.squash(old.querySelector('th')!.textContent)).toBe('Old Changed outside GateRook');
    expect(old.querySelector('td:first-of-type button')).toBeNull();
    expect(items(await cursor.menu('ac_cu_2'))).toEqual([['Remove account', null]]);

    // An agent that signs in in its own window has no Sign in again here.
    const antigravity = await render({ ...ANTIGRAVITY, state: 'ready' });
    const usual = await antigravity.menu('ac_ag_1');
    expect(antigravity.text('.gw-menu__note', usual)).toBe('Sign-in kept in the OS keyring');
    expect(items(usual)).toEqual([
      ['Make defaultAlready the default', 'true'],
      ['Rename', null],
    ]);
  });

  it('makes an account the default and renames it', async () => {
    const { text, button, click, menu, dialog, lastToast } = await render(CLAUDE);
    await click(button('Make default', await menu('ac_cc_2')));
    expect(api['makeDefault']).toHaveBeenCalledWith('ac_cc_2');
    expect(lastToast()).toMatchObject({
      tone: 'neutral',
      title: 'Personal is the default',
      body: 'New runs of Claude Code start with Personal unless a project chooses another account.',
    });

    await click(button('Rename', await menu('ac_cc_2')));
    const rename = dialog('rename');
    expect(rename.open).toBe(true);
    expect(text('#ag-claude-code-rename-t', rename)).toBe('Rename account');
    const input = rename.querySelector<HTMLInputElement>('#ag-claude-code-rename-name')!;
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
    await click(button('Save name', rename));
    expect(text('#ag-claude-code-rename-error', rename)).toBe(
      'There is an account named Work already.',
    );
    expect(rename.open).toBe(true);

    input.value = '  Home ';
    input.dispatchEvent(new Event('input'));
    await click(button('Save name', rename));
    expect(api['renameAccount']).toHaveBeenLastCalledWith('ac_cc_2', 'Home', 3);
    expect(rename.open).toBe(false);
    expect(lastToast()).toMatchObject({
      title: 'Account renamed',
      body: 'Tasks shows the new name on its runs.',
    });
    expect(api['agents']).toHaveBeenCalled();
  });

  it('removes an account after a danger confirmation', async () => {
    const claude = await render(CLAUDE);
    await claude.click(claude.button('Remove account', await claude.menu('ac_cc_2')));
    const remove = claude.dialog('remove');
    expect(remove.open).toBe(true);
    expect(remove.classList).toContain('gw-dialog--danger');
    expect(claude.text('#ag-claude-code-remove-t', remove)).toBe(
      'Remove account Personal of Claude Code?',
    );
    expect(claude.text('#ag-claude-code-remove-d', remove)).toBe(
      "Signs out and deletes ~/.gaterook/agents/claude-code/personal, with the conversations Claude Code kept there. This can't be undone.",
    );
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
    await claude.click(claude.button('Remove account Personal', remove));
    expect(api['removeAccount']).toHaveBeenCalledWith('ac_cc_2', 3);
    expect(remove.open).toBe(false);
    expect(claude.lastToast()).toMatchObject({
      tone: 'neutral',
      title: 'Account Personal removed',
      body: 'Signed out and its folder deleted.',
    });

    const cursor = await render(CURSOR);
    await cursor.click(cursor.button('Remove account', await cursor.menu('ac_cu_2')));
    expect(cursor.text('#ag-cursor-remove-d', cursor.dialog('remove'))).toBe(
      "GateRook forgets this account. It was changed outside GateRook, so its folder isn't trusted and stays where it is.",
    );
  });

  it('says what an old or missing program needs, and asks the page for its installer', async () => {
    const copilot = await render(COPILOT);
    expect(copilot.el.querySelector('table')).toBeNull();
    expect(copilot.text('p')).toBe(
      'To start GitHub Copilot CLI on your tasks, GateRook needs copilot 1.0.88 or later; this computer has 1.0.71.',
    );
    await copilot.click(copilot.button('Update GitHub Copilot CLI'));
    expect(copilot.install).toHaveBeenCalledWith(expect.objectContaining({ method: 'update' }));

    const antigravity = await render(ANTIGRAVITY);
    expect(antigravity.text('p')).toBe(
      "To start Antigravity on your tasks, GateRook needs agy, which isn't on this computer.",
    );
    await antigravity.click(antigravity.button('Install Antigravity'));
    expect(antigravity.install).toHaveBeenCalledWith(expect.objectContaining({ method: 'install' }));

    const unknown = await render({ ...CODEX, state: 'unknown' });
    expect(unknown.text('p')).toBe(
      "GateRook couldn't check codex, so it can't start Codex on your tasks yet.",
    );
  });
});
