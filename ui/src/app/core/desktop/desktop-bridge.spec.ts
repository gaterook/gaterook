import { TestBed } from '@angular/core/testing';
import { DesktopBridge } from './desktop-bridge';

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
