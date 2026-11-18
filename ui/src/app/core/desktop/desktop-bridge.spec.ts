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
