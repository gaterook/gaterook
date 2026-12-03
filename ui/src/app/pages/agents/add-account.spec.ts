import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import {
  AgentAccount,
  DevelopmentAgent,
  DevelopmentApi,
  DevelopmentJob,
} from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwAddAccount } from './add-account';

const account = (id: string, name: string, more: Partial<AgentAccount> = {}): AgentAccount => ({
  id,
  name,
  folder: `/Users/alex/.gaterook/agents/codex/${name.toLowerCase()}`,
  usual: false,
  isDefault: false,
  signedInAs: null,
  signedInAsVerified: false,
  plan: null,
  limitedUntil: null,
  createdAt: '2026-10-22T12:00:00Z',
  version: 1,
  verified: true,
  ...more,
});
const WORK = account('ac_1', 'Work', {
  usual: true,
  isDefault: true,
  folder: '/Users/alex/.codex',
  signedInAs: 'alex@acme.example',
});

const agent = (id: string, name: string, more: Partial<DevelopmentAgent> = {}) =>
  ({
    id,
    name,
    programs: [id],
    program: `/opt/homebrew/bin/${id}`,
    protocol: 'acp',
    accountEnv: 'HOME',
    loginCommand: `${id} login`,
    interactiveLogin: false,
    maxAccounts: 0,
    state: 'ready',
    version: '1.0.0',
    minimum: null,
    methods: [],
    accounts: [account(`ac_${id}`, 'Usual', { usual: true, isDefault: true })],
    ...more,
  }) as DevelopmentAgent;

const AGENTS = [
  agent('claude-code', 'Claude Code', { loginCommand: 'claude auth login --claudeai' }),
  agent('codex', 'Codex', { accounts: [WORK] }),
  agent('copilot', 'GitHub Copilot', { state: 'tooOld', version: '1.0.71' }),
  agent('antigravity', 'Antigravity', { state: 'missing', interactiveLogin: true, maxAccounts: 1 }),
];

const job = (state: DevelopmentJob['state'], lines: string[]): DevelopmentJob => ({
  id: 'job_2',
  kind: 'sign-in',
  subject: 'codex/Personal',
  state,
  exitCode: state === 'running' ? null : state === 'succeeded' ? 0 : 1,
  lines: lines.map((text, i) => ({ seq: i + 1, text })),
  last: lines.length,
  startedAt: '2026-10-22T12:30:00Z',
  endedAt: state === 'running' ? null : '2026-10-22T12:31:05Z',
});

let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(async () => {
  api = {
    agents: vi.fn().mockResolvedValue(AGENTS),
    addAccount: vi.fn().mockResolvedValue(account('ac_new', 'Personal')),
    signIn: vi.fn().mockResolvedValue({ jobId: 'job_2' }),
    job: vi
      .fn()
      .mockResolvedValue(
        job('running', [
          'Starting local login server on http://localhost:1455.',
          'If your browser did not open, navigate to this URL to authenticate:',
        ]),
      ),
    cancelJob: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: EventStream, useValue: { on: () => () => undefined } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
  await TestBed.inject(DevelopmentStore).refreshAgents();
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<GwAddAccount>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function render() {
  const fixture = TestBed.createComponent(GwAddAccount);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  const dialog = document.querySelector<HTMLDialogElement>('#ag-add')!;
  const text = (sel: string) =>
    dialog.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const button = (label: string) =>
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent!.replace(/\s+/g, ' ').trim() === label,
    ) ?? null;
  const click = async (label: string) => {
    button(label)!.click();
    await settle(fixture);
  };
  const type = async (value: string) => {
    const input = dialog.querySelector<HTMLInputElement>('#ag-add-name')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
  };
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return { fixture, dialog, text, button, click, type, lastToast };
}

describe('Add an account', () => {
  it('offers the agents that can sign in here, then signs the new account in and shows what the agent prints', async () => {
    const { fixture, dialog, text, button, click, type } = await render();
    fixture.componentInstance.open('codex');
    await settle(fixture);
    expect(dialog.open).toBe(true);
    expect(text('#ag-add-t')).toBe('Add an account');
    expect(text('#ag-add-d')).toBe(
      'Sign in to another account of an agent. Its sign-in stays in a folder of its own, apart from your other accounts.',
    );
    expect(document.activeElement?.id).toBe('ag-add-name');
    const choices = Array.from(
      dialog.querySelectorAll<HTMLInputElement>('input[name="ag-add-agent"]'),
    ).map((r) => [r.value, r.checked, r.disabled, text(`#${r.getAttribute('aria-describedby')}`)]);
    expect(choices).toEqual([
      ['claude-code', false, false, 'Signs in with claude.ai'],
      ['codex', true, false, 'Signs in with ChatGPT'],
      ['copilot', false, true, 'Update it first: 1.0.71 is too old'],
      ['antigravity', false, true, 'Not installed on this computer'],
    ]);
    expect(text('.gw-alert--info')).toBe(
      "Next, the agent's own sign-in opens in your browser. Sign in with the account you want here; GateRook never sees your password or token.",
    );

    await click('Continue to sign-in');
    expect(api['addAccount']).not.toHaveBeenCalled();
    expect(text('#ag-add-name-error')).toBe('Give the account a name.');

    await type('Personal');
    await click('Continue to sign-in');
    expect(api['addAccount']).toHaveBeenCalledWith('codex', 'Personal');
    expect(api['signIn']).toHaveBeenCalledWith('ac_new');
    expect(text('#ag-add-t')).toBe('Signing in to Codex');
    expect(text('#ag-add-d')).toBe(
      "Finish signing in in your browser. The account appears here when it's done.",
    );
    expect(text('#ag-signin-now')).toBe("Codex's sign-in is running…");
    expect(dialog.querySelector('[role="log"]')!.getAttribute('aria-label')).toBe(
      'Output of the sign-in',
    );
    expect(text('#ag-signin-log')).toBe(
      'Starting local login server on http://localhost:1455. If your browser did not open, navigate to this URL to authenticate:',
    );
    expect(text('.gw-code-block__filename')).toBe('codex login');
    expect(dialog.querySelector('.gw-dialog__close')).toBeNull();
    expect(document.activeElement).toBe(button('Stop the sign-in'));
    const escape = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
  });

  it('closes with who the agent signed in as', async () => {
    api['job'].mockResolvedValue(
      job('succeeded', ['Successfully logged in as alex.morgan@mail.example']),
    );
    const { fixture, dialog, click, type, lastToast } = await render();
    fixture.componentInstance.open(null);
    await settle(fixture);
    expect(dialog.querySelector<HTMLInputElement>('input[value="claude-code"]')!.checked).toBe(
      true,
    );
    api['agents'].mockResolvedValue([
      AGENTS[0],
      {
        ...AGENTS[1],
        accounts: [WORK, account('ac_new', 'Personal', { signedInAs: 'alex.morgan@mail.example' })],
      },
    ]);
    dialog.querySelector<HTMLInputElement>('input[value="codex"]')!.click();
    await type('Personal');
    await click('Continue to sign-in');
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'Account Personal signed in',
      body: 'Signed in as alex.morgan@mail.example.',
    });
  });

  it('keeps the output of a failed sign-in and tries again', async () => {
    api['job'].mockResolvedValue(job('failed', ['Error: login cancelled']));
    const { fixture, dialog, text, button, click, type } = await render();
    fixture.componentInstance.open('codex');
    await settle(fixture);
    await type('Personal');
    await click('Continue to sign-in');
    expect(dialog.querySelector('.gw-icon-tile--danger')).not.toBeNull();
    expect(text('#ag-add-t')).toBe("Personal isn't signed in");
    expect(text('#ag-add-d')).toBe('The output says what happened.');
    expect(text('.gw-alert--danger .gw-alert__title')).toBe("The sign-in didn't finish");
    expect(text('.gw-alert--danger .gw-alert__body')).toBe(
      'It ended with exit code 1 after 1 min 5 s.',
    );
    expect(text('#ag-signin-log')).toBe('Error: login cancelled');
    expect(document.activeElement).toBe(button('Close'));

    api['job'].mockResolvedValue(job('running', []));
    await click('Try again');
    expect(api['signIn']).toHaveBeenCalledTimes(2);
    expect(api['addAccount']).toHaveBeenCalledTimes(1);
    expect(text('#ag-add-t')).toBe('Signing in to Codex');
  });

  it('keeps the form when the core refuses the account', async () => {
    api['addAccount'].mockRejectedValue(
      new ApiError('unprocessable', 422, {
        title: 'Name taken',
        detail: 'There is an account named Work already.',
        field: '/name',
      }),
    );
    const { fixture, text, click, type } = await render();
    fixture.componentInstance.open('codex');
    await settle(fixture);
    await type('Work');
    await click('Continue to sign-in');
    expect(text('#ag-add-error .gw-alert__title')).toBe('Name taken');
    expect(text('#ag-add-error .gw-alert__body')).toBe('There is an account named Work already.');
    expect(text('#ag-add-t')).toBe('Add an account');
    expect(api['signIn']).not.toHaveBeenCalled();
  });
});

describe('Sign in again', () => {
  it('starts the agent’s sign-in for the account, and stops it on request', async () => {
    const { fixture, dialog, text, click, lastToast } = await render();
    fixture.componentInstance.signInAgain(WORK, AGENTS[1]);
    await settle(fixture);
    expect(dialog.open).toBe(true);
    expect(api['signIn']).toHaveBeenCalledWith('ac_1');
    expect(text('#ag-add-t')).toBe('Signing in to Codex');
    await click('Stop the sign-in');
    expect(api['cancelJob']).toHaveBeenCalledWith('job_2');
    expect(dialog.open).toBe(false);
    expect(lastToast()).toMatchObject({
      tone: 'warning',
      title: 'Sign-in stopped',
      body: "Sign in again from the menu of Work when you're ready.",
    });
  });

  it('says why the sign-in didn’t start', async () => {
    api['signIn'].mockRejectedValue(
      new ApiError('conflict', 409, {
        title: 'Already signing in',
        detail: 'A sign-in of this account is running. Finish or cancel it first.',
      }),
    );
    const { fixture, text } = await render();
    fixture.componentInstance.signInAgain(WORK, AGENTS[1]);
    await settle(fixture);
    expect(text('#ag-add-t')).toBe("Work isn't signed in");
    expect(text('.gw-alert--danger .gw-alert__title')).toBe('Already signing in');
    expect(text('.gw-alert--danger .gw-alert__body')).toBe(
      'A sign-in of this account is running. Finish or cancel it first.',
    );
  });
});
