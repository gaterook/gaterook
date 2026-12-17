import { TestBed } from '@angular/core/testing';
import { BrowserAccessRefused, DesktopBridge } from './desktop-bridge';

/** What the desktop tells the page about incoming connections: taken as data from another process, shape by shape. */
describe('DesktopBridge: incoming connections', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (desktop: Record<string, unknown> | undefined): DesktopBridge => {
    host.gwDesktop = desktop;
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('in a browser tab knows nothing and can ask nothing', async () => {
    const b = bridge(undefined);
    expect(await b.incomingConnections()).toBeNull();
    await expect(b.allowIncomingConnections()).rejects.toThrow('in the GateRook desktop app');
  });

  it('reads what main says, and nothing it didn\'t say', async () => {
    let answer: unknown = { state: 'not-asked', system: 'macos', more: 'ignored' };
    const b = bridge({ platform: 'darwin', incomingConnections: () => Promise.resolve(answer) });
    expect(await b.incomingConnections()).toEqual({ state: 'not-asked', system: 'macos' });
    answer = { state: 'blocked', system: 'macos', program: 'GateRook Helper' };
    expect(await b.incomingConnections()).toEqual({ state: 'blocked', system: 'macos', program: 'GateRook Helper' });
    answer = { state: 'blocked', system: 'macos', program: '/Applications/<b>x</b>' };
    expect(await b.incomingConnections()).toEqual({ state: 'blocked', system: 'macos' });
    answer = { state: 'unknown', system: 'windows' };
    expect(await b.incomingConnections()).toEqual({ state: 'unknown', system: 'windows' });
    answer = { state: 'allowed', system: 'linux' };
    expect(await b.incomingConnections()).toEqual({ state: 'allowed', system: 'other' });
    for (const junk of [null, 'allowed', {}, { state: 'open', system: 'macos' }, { system: 'macos' }]) {
      answer = junk;
      expect(await b.incomingConnections()).toBeNull();
    }
  });

  it('a desktop that fails to say counts as one that doesn\'t say', async () => {
    const b = bridge({ platform: 'darwin', incomingConnections: () => Promise.reject(new Error('no')) });
    expect(await b.incomingConnections()).toBeNull();
  });

  it('asks, and tells whether the system was asked or its settings opened', async () => {
    let answer: unknown = { state: 'not-asked', system: 'macos', asked: true, settings: false };
    const b = bridge({ platform: 'darwin', allowIncomingConnections: () => Promise.resolve(answer) });
    expect(await b.allowIncomingConnections()).toEqual({ state: 'not-asked', system: 'macos', asked: true, settings: false });
    answer = { state: 'blocked', system: 'macos', asked: 'yes', settings: true };
    expect(await b.allowIncomingConnections()).toEqual({ state: 'blocked', system: 'macos', asked: false, settings: true });
    answer = { asked: true };
    await expect(b.allowIncomingConnections()).rejects.toThrow('could not ask your system');
  });

  it('says in plain words when main refuses', async () => {
    const b = bridge({ platform: 'darwin', allowIncomingConnections: () => Promise.reject(new Error("Error invoking remote method 'gw:allow-incoming-connections': Error: Choose this from the GateRook window.")) });
    await expect(b.allowIncomingConnections()).rejects.toThrow('Choose this from the GateRook window.');
  });
});

/** What main resolves a confirmed team action with: an outcome, and where it is for the person, the core's answer. */
describe('DesktopBridge: team actions', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const action = { kind: 'accept-host', org: 'ogaaaaaaaaaaaaaaaaaaaaaaa' } as const;
  const bridge = (answer: () => Promise<unknown>): DesktopBridge => {
    host.gwDesktop = { platform: 'darwin', teamAction: answer };
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('in a browser tab confirms nothing, and says where to', async () => {
    delete host.gwDesktop;
    TestBed.resetTestingModule();
    const b = TestBed.inject(DesktopBridge);
    expect(b.confirmsTeamActions).toBe(false);
    await expect(b.teamActionResult(action)).rejects.toThrow('Confirm this in the GateRook desktop app.');
  });

  it('tells an action that ran from one the person said no to', async () => {
    expect(await bridge(() => Promise.resolve('done')).teamActionResult(action)).toEqual({ done: true, answer: null });
    expect(await bridge(() => Promise.resolve('cancelled')).teamActionResult(action)).toEqual({ done: false, answer: null });
    expect(await bridge(() => Promise.resolve({ outcome: 'cancelled' })).teamActionResult(action)).toEqual({ done: false, answer: null });
    expect(await bridge(() => Promise.resolve('done')).teamAction(action)).toBe(true);
    expect(await bridge(() => Promise.resolve('cancelled')).teamAction(action)).toBe(false);
  });

  it('passes the core’s answer on, with its outcome or as it is, and drops nothing unread', async () => {
    const created = { org: { id: 'ogaaaaaaaaaaaaaaaaaaaaaaa' }, recoveryCode: 'AAAQE AYEAU DAOCA JBIFQ YDIOB 4' };
    expect(await bridge(() => Promise.resolve({ outcome: 'done', answer: created })).teamActionResult(action)).toEqual({ done: true, answer: created });
    expect(await bridge(() => Promise.resolve({ outcome: 'done' })).teamActionResult(action)).toEqual({ done: true, answer: null });
    expect(await bridge(() => Promise.resolve(created)).teamActionResult(action)).toEqual({ done: true, answer: created });
    expect(await bridge(() => Promise.resolve(undefined)).teamActionResult(action)).toEqual({ done: true, answer: null });
  });

  it('says in plain words when main refuses, or can’t tell what became of it', async () => {
    const refused = bridge(() => Promise.reject(new Error("Error invoking remote method 'gw:team-action': Error: Wait a few seconds, then try again.")));
    await expect(refused.teamActionResult(action)).rejects.toThrow(/^Wait a few seconds, then try again\.$/);
    await expect(bridge(() => Promise.reject('?')).teamActionResult(action)).rejects.toThrow('GateRook could not do this. Try again.');
  });
});

/** Folders and files for Development: main shows the dialog and grants the paths; the page gets tokens and paths to show. */
describe('DesktopBridge: Development pickers', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (desktop: Record<string, unknown> | undefined): DesktopBridge => {
    host.gwDesktop = desktop;
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('in a browser tab or an older desktop app offers no picker, and says where to choose', async () => {
    for (const b of [bridge(undefined), bridge({ platform: 'darwin' })]) {
      expect([b.projectFolderPickerAvailable, b.agentFilesPickerAvailable, b.agentFolderPickerAvailable]).toEqual([false, false, false]);
      expect(b.agentFilePasteAvailable).toBe(false);
      await expect(b.chooseProjectFolder()).rejects.toThrow('needs the GateRook desktop app');
      await expect(b.chooseAgentFiles()).rejects.toThrow('needs the GateRook desktop app');
      await expect(b.pasteAgentFiles()).rejects.toThrow('needs the GateRook desktop app');
      await expect(b.chooseAgentFolder()).rejects.toThrow('needs the GateRook desktop app');
    }
  });

  it('passes on what main granted, null when the person cancelled, and main’s refusal', async () => {
    const folder = { token: 'ft_project', display: '/workspace/example' };
    const files = [{ token: 'ft_notes', display: '/workspace/example/notes.md' }, { token: 'ft_plan', display: '/workspace/example/plan.md' }];
    const b = bridge({ platform: 'darwin', chooseProjectFolder: () => Promise.resolve(folder), chooseAgentFiles: () => Promise.resolve(files),
      chooseAgentFolder: () => Promise.resolve(null) });
    expect([b.projectFolderPickerAvailable, b.agentFilesPickerAvailable, b.agentFolderPickerAvailable]).toEqual([true, true, true]);
    expect(await b.chooseProjectFolder()).toEqual(folder);
    expect(await b.chooseAgentFiles()).toEqual(files);
    expect(await b.chooseAgentFolder()).toBeNull();
    const refused = bridge({ platform: 'darwin', chooseAgentFiles: () => Promise.reject(new Error('Choose at most 20 files at a time.')) });
    await expect(refused.chooseAgentFiles()).rejects.toThrow('Choose at most 20 files at a time.');
  });

  it('requests the current paste without supplying any file names or paths', async () => {
    const files = [{ token: 'ft_notes', display: 'notes.md' }, { clipboardPng: 'iVBORw0KGgo=' }];
    const pasteAgentFiles = vi.fn().mockResolvedValue(files);
    const b = bridge({ platform: 'darwin', pasteAgentFiles });
    expect(b.agentFilePasteAvailable).toBe(true);
    expect(await b.pasteAgentFiles()).toEqual(files);
    expect(pasteAgentFiles).toHaveBeenCalledExactlyOnceWith();
  });
});

/** A tracker sign-in: the page names it by id; main opens the provider's page, which the page never sees. */
describe('DesktopBridge: ticket system sign-ins', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (desktop: Record<string, unknown> | undefined): DesktopBridge => {
    host.gwDesktop = desktop;
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('in a browser tab or an older desktop app opens nothing, and says where to sign in', async () => {
    for (const b of [bridge(undefined), bridge({ platform: 'darwin' })]) {
      await expect(b.openDevelopmentSignIn('dsi_abc123def456')).rejects.toThrow('in the GateRook desktop app');
    }
  });

  it('hands main the sign-in’s id only', async () => {
    const asked: unknown[][] = [];
    const b = bridge({ platform: 'darwin', openDevelopmentSignIn: (...args: unknown[]) => { asked.push(args); return Promise.resolve(); } });
    await b.openDevelopmentSignIn('dsi_abc123def456');
    expect(asked).toEqual([['dsi_abc123def456']]);
  });

  it('says in plain words when main refuses', async () => {
    const refused = bridge({ platform: 'darwin', openDevelopmentSignIn: () => Promise.reject(new Error("Error invoking remote method 'gw:open-development-sign-in': Error: GateRook opens only Atlassian’s or GitHub’s sign-in page.")) });
    await expect(refused.openDevelopmentSignIn('dsi_abc123def456')).rejects.toThrow(/^GateRook opens only Atlassian’s or GitHub’s sign-in page\.$/);
    await expect(bridge({ platform: 'darwin', openDevelopmentSignIn: () => Promise.reject('?') }).openDevelopmentSignIn('dsi_abc123def456'))
      .rejects.toThrow('GateRook could not open the sign-in page. Try again.');
  });
});

/** A run's worktree and its comparison: the page names the run and the app by id; main finds the folder and the page. */
describe('DesktopBridge: runs in other apps', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (desktop: Record<string, unknown> | undefined): DesktopBridge => {
    host.gwDesktop = desktop;
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('in a browser tab or an older desktop app lists no app, and says where to open a run', async () => {
    for (const b of [bridge(undefined), bridge({ platform: 'darwin' })]) {
      expect(await b.listOpenInApps()).toEqual([]);
      await expect(b.openWorktree('dr_abc123def456', 'cursor')).rejects.toThrow(
        'from the GateRook desktop app',
      );
    }
  });

  it('lists the apps main found, and hands main ids only', async () => {
    const apps = [
      { id: 'cursor', name: 'Cursor' },
      { id: 'terminal', name: 'Terminal' },
      { id: 'files', name: 'Finder' },
    ];
    const asked: unknown[][] = [];
    const b = bridge({
      platform: 'darwin',
      listOpenInApps: () => Promise.resolve(apps),
      openWorktree: (...args: unknown[]) => {
        asked.push(['openWorktree', ...args]);
        return Promise.resolve();
      },
    });
    expect(await b.listOpenInApps()).toEqual(apps);
    await b.openWorktree('dr_abc123def456', 'terminal');
    expect(asked).toEqual([
      ['openWorktree', 'dr_abc123def456', 'terminal'],
    ]);
  });

  it('says in plain words when main refuses', async () => {
    const refused = bridge({
      platform: 'darwin',
      openWorktree: () =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'gw:open-worktree': Error: Windsurf isn’t installed on this computer.",
          ),
        ),
    });
    await expect(refused.openWorktree('dr_abc123def456', 'windsurf')).rejects.toThrow(
      /^Windsurf isn’t installed on this computer\.$/,
    );
    const silent = bridge({
      platform: 'darwin',
      openWorktree: () => Promise.reject('?'),
    });
    await expect(silent.openWorktree('dr_abc123def456', 'cursor')).rejects.toThrow(
      'GateRook could not open the worktree. Try again.',
    );
  });
});

describe('DesktopBridge: ticket system links', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (desktop: Record<string, unknown> | undefined): DesktopBridge => {
    host.gwDesktop = desktop;
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };
  const link = 'https://acme.atlassian.net/browse/PAY-311';

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('in a browser tab or an older desktop app opens nothing, and says where to open the link', async () => {
    for (const b of [bridge(undefined), bridge({ platform: 'darwin' })]) {
      await expect(b.openTrackerLink('tk_abc123def456', link)).rejects.toThrow(
        'from the GateRook desktop app',
      );
    }
  });

  it('hands main the connection and the link, and says in plain words when main refuses', async () => {
    const asked: unknown[][] = [];
    const b = bridge({
      platform: 'darwin',
      openTrackerLink: (...args: unknown[]) => {
        asked.push(args);
        return Promise.resolve();
      },
    });
    await b.openTrackerLink('tk_abc123def456', link);
    expect(asked).toEqual([['tk_abc123def456', link]]);
    const refused = bridge({
      platform: 'darwin',
      openTrackerLink: () =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'gw:open-tracker-link': Error: GateRook opens only links of this connection’s site.",
          ),
        ),
    });
    await expect(
      refused.openTrackerLink('tk_abc123def456', 'https://evil.example/'),
    ).rejects.toThrow(/^GateRook opens only links of this connection’s site\.$/);
    const silent = bridge({ platform: 'darwin', openTrackerLink: () => Promise.reject('?') });
    await expect(silent.openTrackerLink('tk_abc123def456', link)).rejects.toThrow(
      'GateRook could not open the link. Try again.',
    );
  });
});

describe('DesktopBridge: links in a conversation', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (desktop: Record<string, unknown> | undefined): DesktopBridge => {
    host.gwDesktop = desktop;
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };
  const link = 'http://localhost:4200/orders';

  afterEach(() => {
    delete host.gwDesktop;
    vi.restoreAllMocks();
  });

  it('hands main the link, which asks the person, and tells whether they opened it', async () => {
    const asked: unknown[][] = [];
    const answer = (opened: boolean) => (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve(opened);
    };
    expect(await bridge({ platform: 'darwin', openChatLink: answer(true) }).openChatLink(link)).toBe(true);
    expect(await bridge({ platform: 'darwin', openChatLink: answer(false) }).openChatLink(link)).toBe(false);
    expect(asked).toEqual([[link], [link]]);
    const refused = bridge({
      platform: 'darwin',
      openChatLink: () =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'gw:open-chat-link': Error: GateRook opens only http and https links from a conversation.",
          ),
        ),
    });
    await expect(refused.openChatLink('file:///etc/hosts')).rejects.toThrow(
      /^GateRook opens only http and https links from a conversation\.$/,
    );
  });

  it('opens the page in a browser tab, and asks an older desktop app for nothing', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(await bridge(undefined).openChatLink(link)).toBe(true);
    expect(open).toHaveBeenCalledWith(link, '_blank', 'noopener,noreferrer');
    await expect(bridge({ platform: 'darwin' }).openChatLink(link)).rejects.toThrow(
      'Open the link from the current GateRook desktop app.',
    );
  });
});

describe('DesktopBridge: Computer Use', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (platform: string, computerUse?: (action: string) => Promise<unknown>) => {
    host.gwDesktop = { platform, computerUse };
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => { delete host.gwDesktop; });

  const token = '10853cab-a14f-4503-942f-1f20a3b7e608';
  const id = '32327cd5-5819-4d5a-bee3-0893ead4eb2f';
  const app = { name: 'TextEdit', bundleId: 'com.apple.TextEdit' };
  const choice = { id, ...app, canRemember: true };
  const pending = { token, action: 'Press “Save”', choices: [choice] };

  it('sends only opaque app and request IDs back to the Mac for grants and revocations', async () => {
    const state = { pending, active: [] };
    const saved = [{ token, ...app }];
    const computerApps = vi.fn().mockResolvedValueOnce(state).mockResolvedValueOnce(saved);
    host.gwDesktop = { platform: 'darwin', computerApps };
    const mac = TestBed.inject(DesktopBridge);
    expect(mac.computerAppsAvailable).toBe(true);
    expect(await mac.computerAppState('run_1')).toEqual(state);
    expect(await mac.savedComputerApps()).toEqual(saved);
    await mac.computerAppDecision('allow', 'run_1', token, id);
    await mac.computerAppDecision('always', 'run_1', token, id);
    await mac.computerAppDecision('deny', 'run_1', token);
    await mac.computerAppDecision('stop', 'run_1', token);
    await mac.computerAppDecision('remove', undefined, token);
    await expect(mac.computerAppDecision('allow', 'run_1', token, app.bundleId)).rejects.toThrow();
    await expect(mac.computerAppDecision('remove', undefined, app.name)).rejects.toThrow();
    expect(computerApps.mock.calls).toEqual([
      ['state', 'run_1'], ['saved'], ['allow', 'run_1', token, id], ['always', 'run_1', token, id],
      ['deny', 'run_1', token], ['stop', 'run_1', token], ['remove', undefined, token],
    ]);
  });

  it('rejects ambiguous, unverified or malformed app details before displaying a decision', async () => {
    const computerApps = vi.fn();
    host.gwDesktop = { platform: 'darwin', computerApps };
    const mac = TestBed.inject(DesktopBridge);
    for (const choices of [[], [choice, choice], [{ ...choice, canRemember: 'false' }],
      [{ ...choice, id: app.name }], [{ ...choice, name: 'Edit\u202EtxeT' }]]) {
      computerApps.mockResolvedValueOnce({ pending: { ...pending, choices }, active: [] });
      await expect(mac.computerAppState('run_1')).rejects.toThrow();
    }
    computerApps.mockResolvedValueOnce([{ ...app, token: app.bundleId }]);
    await expect(mac.savedComputerApps()).rejects.toThrow();
    expect(bridge('linux').computerAppsAvailable).toBe(false);
    expect(bridge('darwin').computerAppsAvailable).toBe(false);
  });

  it('requires a macOS shell with Computer Use support and accepts only known permission states', async () => {
    const request = vi.fn().mockResolvedValueOnce('needs-access').mockResolvedValueOnce('on').mockResolvedValueOnce(true);
    expect(bridge('darwin').computerUseAvailable).toBe(false);
    const other = bridge('win32', request);
    expect(other.computerUseAvailable).toBe(false);
    await expect(other.computerUse('enable')).rejects.toThrow('macOS');
    const mac = bridge('darwin', request);
    expect(mac.computerUseAvailable).toBe(true);
    expect(await mac.computerUse('status')).toBe('needs-access');
    expect(await mac.computerUse('review')).toBe('on');
    await expect(mac.computerUse('status')).rejects.toThrow('Computer Use');
    expect(request.mock.calls).toEqual([['status'], ['review'], ['status']]);
  });

  it('only accepts a known task permission from the Mac and passes the run ID on retry', async () => {
    const request = vi.fn().mockResolvedValueOnce('control').mockResolvedValueOnce(null).mockResolvedValueOnce('other');
    const mac = bridge('darwin', request);
    expect(await mac.computerUseAccess('run_1', 'pending')).toBe('control');
    expect(await mac.computerUseAccess('run_1', 'grant')).toBeNull();
    await expect(mac.computerUseAccess('run_1', 'pending')).rejects.toThrow('access');
    expect(request.mock.calls).toEqual([['pending', 'run_1'], ['grant', 'run_1'], ['pending', 'run_1']]);
  });
});

/** What main answers a sign-ins action with when macOS refused a read: data from another process, checked before it is shown. */
describe('DesktopBridge: browser sign-ins', () => {
  const host = window as unknown as { gwDesktop?: unknown };
  const bridge = (browserSignIns: (...args: unknown[]) => Promise<unknown>): DesktopBridge => {
    host.gwDesktop = { platform: 'darwin', browserSignIns };
    TestBed.resetTestingModule();
    return TestBed.inject(DesktopBridge);
  };

  afterEach(() => {
    delete host.gwDesktop;
  });

  it('turns a refusal into the error the dialog shows, and takes nothing else for one', async () => {
    const message = 'macOS doesn’t let GateRook read the data of Google Chrome.';
    let answer: unknown = { refused: { message, browser: 'Google Chrome', app: 'GateRook' } };
    const b = bridge(() => Promise.resolve(answer));
    const refused = await b.profileSites('chrome:Default').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(BrowserAccessRefused);
    expect(refused).toMatchObject({ message, browser: 'Google Chrome', app: 'GateRook' });
    answer = { refused: { message, browser: 'Brave Browser', app: null } };
    await expect(b.importCookies('chrome:Default', ['github.com'])).rejects.toMatchObject({ browser: 'Brave Browser', app: null });
    for (const junk of [{ refused: null }, { refused: { message, browser: '<b>x</b>', app: 'GateRook' } },
      { refused: { message, browser: 'Google Chrome', app: '/Applications/GateRook.app' } }, { refused: { message: ' ', browser: 'Google Chrome', app: null } },
      { refused: { message, browser: 'Google Chrome' } }]) {
      answer = junk;
      const e = await b.profileSites('chrome:Default').catch((x: unknown) => x);
      expect(e).not.toBeInstanceOf(BrowserAccessRefused);
      expect((e as Error).message).toBe('GateRook could not do that with your browser’s sign-ins. Try again.');
    }
    answer = [{ site: 'github.com', cookies: 1, storage: 0, imported: false, excluded: false }];
    expect(await b.profileSites('chrome:Default')).toEqual(answer);
  });

  it('asks main to open Files & Folders, naming no address', async () => {
    const calls: unknown[][] = [];
    const b = bridge((...args) => {
      calls.push(args);
      return Promise.resolve(null);
    });
    await b.openBrowserAccessSettings();
    expect(calls).toEqual([['settings']]);
  });
});
