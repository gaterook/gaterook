import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import {
  DevelopmentAgent,
  DevelopmentApi,
  DevelopmentJob,
  InstallPlan,
} from '../../core/api/development.api';
import { EventStream } from '../../core/events/event-stream';
import { TimeService } from '../../core/time/time.service';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwInstallAgent } from './install-agent';

const now = signal(Date.parse('2026-10-22T12:28:00Z'));
const fakeTime: Partial<TimeService> = { now, minute: now, clock: (t) => (t ? '14:28' : '') };

const COPILOT = {
  id: 'copilot',
  name: 'GitHub Copilot',
  programs: ['copilot'],
  program: '/Users/alex/.local/bin/copilot',
  programDisplay: '~/.local/bin/copilot',
  state: 'tooOld',
  version: '1.0.71',
  minimum: '1.0.88',
  methods: ['install', 'update'],
  interactiveLogin: false,
  maxAccounts: 0,
  accounts: [],
} as unknown as DevelopmentAgent;
const ANTIGRAVITY = {
  ...COPILOT,
  id: 'antigravity',
  name: 'Antigravity',
  programs: ['agy'],
  program: null,
  state: 'missing',
  version: null,
  minimum: '1.5.15',
  interactiveLogin: true,
  maxAccounts: 1,
} as unknown as DevelopmentAgent;

const SHA = '627517b1d4c72f374a389df0c4fa9f7a77fae3a258d7b79e884db7b395a4e599';
const PLAN: InstallPlan = {
  agent: 'copilot',
  methodId: 'update',
  command: 'bash install.sh',
  script: true,
  source: 'https://gh.io/copilot-install',
  redirects: [
    'https://gh.io/copilot-install',
    'https://github.com/github/copilot-cli/raw/main/install.sh',
  ],
  sha256: SHA,
  bytes: 3891,
  confirmDigest: SHA,
  explanation: 'The script downloads the program itself, from GitHub. GateRook checks its version when it’s done.',
  vendorCommand: 'curl -fsSL https://gh.io/copilot-install | bash',
  installsTo: '~/.local/bin',
  elevation: false,
  accepts: null,
  osUser: 'alex',
};
/** Windows: GitHub Copilot CLI through winget, a package manager's plan. */
const WINGET: InstallPlan = {
  agent: 'copilot',
  methodId: 'install',
  command: 'winget install --id GitHub.Copilot --exact --source winget --accept-package-agreements',
  script: false,
  source: null,
  redirects: [],
  sha256: null,
  bytes: null,
  confirmDigest: 'd41c8b0e2f7a9c3b5e6f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d',
  explanation:
    'winget installs the package from its source and checks the installer against the manifest’s SHA-256.',
  vendorCommand: 'winget install GitHub.Copilot',
  installsTo: '%USERPROFILE%\\AppData\\Local\\Microsoft\\WinGet\\Packages',
  elevation: false,
  accepts: 'GitHub Copilot CLI’s license terms and the winget source’s terms',
  osUser: 'alex',
};

const job = (
  state: DevelopmentJob['state'],
  lines: string[],
  more: Partial<DevelopmentJob> = {},
): DevelopmentJob => ({
  id: 'job_1',
  kind: 'update',
  subject: 'copilot',
  state,
  exitCode: state === 'running' ? null : state === 'succeeded' ? 0 : 1,
  lines: lines.map((text, i) => ({ seq: i + 1, text })),
  last: lines.length,
  startedAt: '2026-10-22T12:30:00Z',
  endedAt: state === 'running' ? null : '2026-10-22T12:30:14Z',
  ...more,
});

let api: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  api = {
    installPlan: vi.fn().mockResolvedValue(PLAN),
    install: vi.fn().mockResolvedValue({ jobId: 'job_1' }),
    job: vi
      .fn()
      .mockResolvedValue(
        job('running', [
          'Detecting platform: darwin-arm64',
          'Downloading GitHub Copilot CLI 1.0.92…',
        ]),
      ),
    cancelJob: vi.fn().mockResolvedValue(undefined),
    agents: vi.fn().mockResolvedValue([COPILOT]),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: TimeService, useValue: fakeTime },
      { provide: EventStream, useValue: { on: () => () => undefined } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function settle(fixture: ComponentFixture<GwInstallAgent>): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
  }
  await fixture.whenStable();
}

async function open(agent: DevelopmentAgent, method: 'install' | 'update') {
  const fixture = TestBed.createComponent(GwInstallAgent);
  document.body.appendChild(fixture.nativeElement);
  await settle(fixture);
  fixture.componentInstance.open(agent, method);
  await settle(fixture);
  const dialog = document.querySelector<HTMLDialogElement>('#ag-install')!;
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
  const kv = () =>
    Array.from(dialog.querySelectorAll('.gw-kv__row')).map((r) => [
      r.querySelector('dt')!.textContent!.trim(),
      r.querySelector('dd')!.textContent!.replace(/\s+/g, ' ').trim(),
    ]);
  return { fixture, dialog, text, button, click, kv };
}

describe('Install or update an agent', () => {
  it('shows the plan GateRook downloaded, then runs that copy and streams its output', async () => {
    const { dialog, text, button, click, kv } = await open(COPILOT, 'update');
    expect(api['installPlan']).toHaveBeenCalledWith('copilot', 'update');
    expect(dialog.open).toBe(true);
    expect(dialog.classList).toContain('gw-dialog--warning');
    expect(text('#ag-install-t')).toBe('Update GitHub Copilot CLI?');
    expect(text('#ag-install-d')).toBe(
      "GateRook runs GitHub's own installer, as you. Check where it comes from before it runs.",
    );
    // The maker's command as published; GateRook runs its own copy of the script, so no second command.
    expect(dialog.querySelectorAll('gw-code-block')).toHaveLength(1);
    expect(text('.gw-code-block__filename')).toBe('GitHub\'s install command');
    expect(text('.gw-code-block__pre')).toBe('curl -fsSL https://gh.io/copilot-install | bash');
    expect(kv()).toEqual([
      ['Script from', 'gh.io, which redirects to github.com · 3.8 KB, downloaded at 14:28'],
      [
        'SHA-256',
        `${SHA}Of the copy GateRook downloaded. It runs that copy, never the address again.`,
      ],
      ['Program goes to', '~/.local/bin'],
      ['Runs as', 'You, alex, without administrator rights'],
      [
        'Then',
        'The script downloads the program itself, from GitHub. GateRook checks its version when it’s done.',
      ],
    ]);
    expect(text('#ag-install-trust')).toBe(
      'An installer can change anything your account can. Update only if you trust GitHub and this address.',
    );
    expect(dialog.querySelector('#ag-install-accepts')).toBeNull();
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');

    await click('Update GitHub Copilot CLI');
    expect(api['install']).toHaveBeenCalledWith('copilot', 'update', PLAN.confirmDigest);
    expect(api['job']).toHaveBeenCalledWith('job_1', 0);
    expect(text('#ag-install-t')).toBe('Updating GitHub Copilot CLI');
    expect(text('#ag-install-d')).toBe(
      'Its output appears below as it runs. Stop the installer ends it.',
    );
    expect(text('#ag-install-now')).toBe("GitHub's installer is running…");
    expect(dialog.querySelector('[role="log"]')!.getAttribute('aria-label')).toBe(
      'Output of the installer',
    );
    expect(text('#ag-install-log')).toBe(
      'Detecting platform: darwin-arm64 Downloading GitHub Copilot CLI 1.0.92…',
    );
    expect(dialog.querySelector('.gw-dialog__close')).toBeNull();
    expect(document.activeElement).toBe(button('Stop the installer'));
    const escape = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
  });

  it('says what GateRook found once the update ran, and offers the next step', async () => {
    api['job'].mockResolvedValue(job('succeeded', ['GitHub Copilot CLI 1.0.92 installed.']));
    api['agents'].mockResolvedValue([{ ...COPILOT, state: 'ready', version: '1.0.92' }]);
    const { fixture, dialog, text, button, click, kv } = await open(COPILOT, 'update');
    let added: string | null = null;
    fixture.componentInstance.addAccount.subscribe((id) => (added = id));
    await click('Update GitHub Copilot CLI');

    expect(dialog.classList).not.toContain('gw-dialog--warning');
    expect(dialog.querySelector('.gw-icon-tile--success')).not.toBeNull();
    expect(text('#ag-install-t')).toBe('GitHub Copilot CLI updated');
    expect(text('#ag-install-d')).toBe('GateRook found copilot 1.0.92 and checked that it runs.');
    expect(kv()).toEqual([
      ['Version', '1.0.92, checked by GateRook (was 1.0.71)'],
      ['Program', '~/.local/bin/copilot'],
      ['Took', '14 s'],
    ]);
    expect(dialog.querySelector<HTMLElement>('#ag-install-output')!.hidden).toBe(true);
    await click('Show the output');
    expect(dialog.querySelector<HTMLElement>('#ag-install-output')!.hidden).toBe(false);
    expect(text('#ag-install-log')).toBe('GitHub Copilot CLI 1.0.92 installed.');
    expect(text('#ag-install-next')).toBe(
      'Next, add an account: GitHub Copilot CLI signs in with GitHub, in your browser.',
    );
    expect(document.activeElement).toBe(button('Close'));

    await click('Add an account');
    expect(added).toBe('copilot');
    expect(dialog.open).toBe(false);
  });

  it('keeps a failed installer’s output and offers to review it again', async () => {
    api['installPlan'].mockResolvedValue({
      ...PLAN,
      agent: 'antigravity',
      methodId: 'install',
      source: 'https://antigravity.google/cli/install.sh',
      redirects: ['https://antigravity.google/cli/install.sh'],
    });
    api['job'].mockResolvedValue(
      job('failed', ['curl: (28) Failed to connect after 10002 ms', 'Download failed.'], {
        endedAt: '2026-10-22T12:30:12Z',
      }),
    );
    api['agents'].mockResolvedValue([ANTIGRAVITY]);
    const { dialog, text, button, click, kv } = await open(ANTIGRAVITY, 'install');
    expect(kv()[0]).toEqual(['Script from', 'antigravity.google · 3.8 KB, downloaded at 14:28']);
    await click('Install Antigravity');

    expect(dialog.querySelector('.gw-icon-tile--danger')).not.toBeNull();
    expect(text('#ag-install-t')).toBe("Antigravity wasn't installed");
    expect(text('#ag-install-d')).toBe('The output says what happened.');
    expect(text('.gw-alert--danger .gw-alert__title')).toBe('The installer failed');
    expect(text('.gw-alert--danger .gw-alert__body')).toBe(
      "It ended with exit code 1 after 12 s, and GateRook doesn't find agy on this computer.",
    );
    expect(dialog.querySelector<HTMLElement>('#ag-install-output')!.hidden).toBe(false);
    expect(text('.gw-code-block--scroll .gw-code-block__filename')).toBe('install.sh');
    expect(document.activeElement).toBe(button('Close'));

    await click('Try again');
    expect(api['installPlan']).toHaveBeenCalledTimes(2);
    expect(text('#ag-install-t')).toBe('Install Antigravity?');
  });

  it('shows a package manager’s plan without a script: both commands, where it goes and the terms it accepts', async () => {
    api['installPlan'].mockResolvedValue(WINGET);
    api['agents'].mockResolvedValue([ANTIGRAVITY]);
    const { dialog, text, click, kv } = await open({ ...COPILOT, state: 'missing', version: null }, 'install');
    const blocks = Array.from(dialog.querySelectorAll('gw-code-block')).map((b) => [
      b.querySelector('.gw-code-block__filename')!.textContent!.trim(),
      b.querySelector('.gw-code-block__pre')!.textContent!.trim(),
    ]);
    expect(blocks).toEqual([
      ['GitHub\'s install command', 'winget install GitHub.Copilot'],
      ['The command GateRook runs', WINGET.command],
    ]);
    // No source, size or SHA-256: winget checks its installer against the manifest, as the explanation says.
    expect(kv()).toEqual([
      ['Program goes to', '%USERPROFILE%\\AppData\\Local\\Microsoft\\WinGet\\Packages'],
      ['Runs as', 'You, alex, without administrator rights'],
      ['Then', WINGET.explanation],
    ]);
    expect(text('#ag-install-trust')).toBe(
      'An installer can change anything your account can. Install only if you trust GitHub.',
    );
    expect(text('#ag-install-accepts')).toBe(
      'Installing accepts GitHub Copilot CLI’s license terms and the winget source’s terms for you.',
    );

    await click('Install GitHub Copilot CLI');
    // The plan's confirmation, never its SHA-256 (null here).
    expect(api['install']).toHaveBeenCalledWith('copilot', 'install', WINGET.confirmDigest);
    expect(text('#ag-install-t')).toBe('Installing GitHub Copilot CLI');
    expect(dialog.querySelector('.gw-code-block--scroll .gw-code-block__filename')).toBeNull();
  });

  it('says an installer may ask for administrator rights when its plan says so', async () => {
    api['installPlan'].mockResolvedValue({ ...PLAN, elevation: true });
    const { kv } = await open(COPILOT, 'update');
    expect(kv().find(([k]) => k === 'Runs as')).toEqual([
      'Runs as',
      'You, alex. It may ask for administrator rights',
    ]);
  });

  it('stops the installer on request and says what is left', async () => {
    api['installPlan'].mockResolvedValue({ ...PLAN, agent: 'antigravity', methodId: 'install' });
    const { dialog, click } = await open(ANTIGRAVITY, 'install');
    await click('Install Antigravity');
    await click('Stop the installer');
    expect(api['cancelJob']).toHaveBeenCalledWith('job_1');
    expect(dialog.open).toBe(false);
    expect(TestBed.inject(ToastService).toasts().at(-1)).toMatchObject({
      tone: 'warning',
      title: 'Installer stopped',
      body: "Antigravity isn't installed. Check again shows what the installer left.",
    });
  });

  it('stops an installer that started after its dialog was closed', async () => {
    api['installPlan'].mockResolvedValue({ ...PLAN, agent: 'antigravity', methodId: 'install' });
    let started!: (v: { jobId: string }) => void;
    api['install'].mockReturnValueOnce(new Promise((r) => (started = r)));
    const { dialog, fixture, click } = await open(ANTIGRAVITY, 'install');
    await click('Install Antigravity');
    dialog.close();
    await settle(fixture);
    started({ jobId: 'job_1' });
    await settle(fixture);
    expect(api['cancelJob']).toHaveBeenCalledWith('job_1');
  });

  it('shows why the plan or the run was refused, and reviews the installer again', async () => {
    api['installPlan'].mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        title: 'Installer not available',
        detail: 'The installer can’t be downloaded from gh.io: timeout',
      }),
    );
    const { text, button, click } = await open(COPILOT, 'update');
    expect(text('.gw-alert--danger .gw-alert__title')).toBe('Installer not available');
    expect(button('Update GitHub Copilot CLI')!.getAttribute('aria-disabled')).toBe('true');
    await click('Try again');
    expect(text('.gw-code-block__pre')).toBe('curl -fsSL https://gh.io/copilot-install | bash');

    api['install'].mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        title: 'Review the installer again',
        detail:
          'This isn’t the installer you were shown, or it was shown too long ago. Nothing was run. Open the plan again.',
      }),
    );
    await click('Update GitHub Copilot CLI');
    expect(text('.gw-alert--danger .gw-alert__title')).toBe('Review the installer again');
    await click('Try again');
    expect(api['installPlan']).toHaveBeenCalledTimes(3);
  });
});
