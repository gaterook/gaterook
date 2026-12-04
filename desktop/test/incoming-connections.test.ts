import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IncomingConnections, MAC_FIREWALL_SETTINGS, SOCKETFILTERFW, macGlobalState, macHelperApp, macIncoming, macListed,
  type Run } from '../src/main/incoming-connections.ts';
import type { TransportPage, TransportPageEvents } from '../src/main/peer-transport.ts';
import type { TransportCommand } from '../src/transport/protocol.ts';
import { sleep } from './helpers.ts';

const HELPER = '/Applications/GateRook.app/Contents/Frameworks/GateRook Helper.app';
const EXEC = '/Applications/GateRook.app/Contents/MacOS/GateRook';

/** `socketfilterfw --listapps` as macOS prints it. */
const listed = (verdict: string | null): string => [
  'Total number of apps = 3 ',
  '1 : /Applications/Other.app/Contents/Frameworks/Other Helper.app ',
  '             (Block incoming connections)',
  ...(verdict ? [`2 : ${HELPER} `, `             (${verdict} incoming connections)`] : []),
  '3 : /usr/libexec/AirPlayXPCHelper ',
  '             (Allow incoming connections)',
].join('\n');

/** A Mac whose firewall is in `state`, lists GateRook's helper with `verdict`, and lets signed software through or not. */
function mac(state: number, verdict: string | null, allowSigned = true): { run: Run; calls: string[] } {
  const calls: string[] = [];
  const run: Run = (file, args) => {
    if (file === '/usr/bin/codesign') return Promise.reject(new Error('unsigned helper'));
    assert.equal(file, SOCKETFILTERFW);
    calls.push(args.join(' '));
    switch (args[0]) {
      case '--getglobalstate':
        return Promise.resolve(state === 0 ? 'Firewall is disabled. (State = 0)\n' : `Firewall is enabled. (State = ${state})\n`);
      case '--listapps':
        return Promise.resolve(listed(verdict));
      case '--getallowsigned':
        return Promise.resolve(`Automatically allow built-in signed software ENABLED.\nAutomatically allow downloaded signed software ${allowSigned ? 'ENABLED' : 'DISABLED'}.\n`);
      default:
        return Promise.reject(new Error(`unexpected ${args.join(' ')}`));
    }
  };
  return { run, calls };
}

/** Transport pages as main makes them; `behave` says what a page does once it exists. */
function pages(behave: (events: TransportPageEvents, sent: TransportCommand[]) => void): {
  open: (events: TransportPageEvents) => TransportPage; made: { sent: TransportCommand[]; destroyed: boolean }[] } {
  const made: { sent: TransportCommand[]; destroyed: boolean }[] = [];
  return {
    made,
    open: (events) => {
      const page = { sent: [] as TransportCommand[], destroyed: false };
      made.push(page);
      setImmediate(() => behave(events, page.sent));
      return {
        send: (command) => {
          page.sent.push(command);
          if (command.t === 'probe') setImmediate(() => events.report({ t: 'probed', candidates: 2 }));
        },
        destroy: () => {
          page.destroyed = true;
        },
      };
    },
  };
}

describe('what the system says about incoming connections', () => {
  it('finds the helper app that does the networking', () => {
    assert.equal(macHelperApp(EXEC), HELPER);
    assert.equal(macHelperApp('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
      '/repo/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app');
    assert.equal(macHelperApp('/usr/bin/gaterook'), null);
  });

  it('reads the firewall\'s state and its list', () => {
    assert.equal(macGlobalState('Firewall is enabled. (State = 1)'), 1);
    assert.equal(macGlobalState('Firewall is disabled. (State = 0)'), 0);
    assert.equal(macGlobalState('something else'), null);
    assert.equal(macListed(listed('Allow'), HELPER), 'allow');
    assert.equal(macListed(listed('Block'), HELPER), 'block');
    assert.equal(macListed(`1 : ${HELPER} \n  ( Block incoming connections )`, HELPER), 'block');
    assert.equal(macListed(listed(null), HELPER), null);
    assert.equal(macListed(listed('Allow'), '/Applications/GateRook.app'), null, 'another path is another program');
    assert.equal(macListed(`1 : ${HELPER} \n2 : /x \n`, HELPER), null, 'a listing without a verdict says nothing');
  });

  it('tells allowed, not asked yet and blocked apart on macOS', async () => {
    assert.equal(await macIncoming(mac(0, 'Block').run, HELPER, false), 'allowed', 'a firewall that is off blocks nothing');
    assert.equal(await macIncoming(mac(2, 'Allow').run, HELPER, true), 'blocked', 'it blocks everything');
    assert.equal(await macIncoming(mac(1, 'Allow').run, HELPER, false), 'allowed');
    assert.equal(await macIncoming(mac(1, 'Block').run, HELPER, true), 'blocked');
    assert.equal(await macIncoming(mac(1, null).run, HELPER, false), 'not-asked');
    assert.equal(await macIncoming(mac(1, null).run, HELPER, true), 'allowed', 'signed software is let through by itself');
    assert.equal(await macIncoming(mac(1, null, false).run, HELPER, true), 'not-asked');
    assert.equal(await macIncoming(mac(1, 'Allow').run, null, true), 'unknown');
    assert.equal(await macIncoming(() => Promise.reject(new Error('no such file')), HELPER, true), 'unknown');
    assert.equal(await macIncoming(() => Promise.resolve('gibberish'), HELPER, true), 'unknown');
  });

  it('checks the exact unlisted helper without treating a default permitted verdict as an explicit grant', async () => {
    const firewall = mac(1, null, false);
    const withVerdict = (answer: string): Run => (file, args) => {
      if (args[0] !== '--getappblocked') return firewall.run(file, args);
      assert.deepEqual(args, ['--getappblocked', HELPER]);
      return Promise.resolve(answer);
    };
    assert.equal(await macIncoming(withVerdict(`Incoming connection to ${HELPER} is permitted.\n`), HELPER, false), 'unknown');
    assert.equal(await macIncoming(withVerdict(`Incoming connection to ${HELPER} is blocked.\n`), HELPER, false), 'blocked');
    assert.equal(await macIncoming(withVerdict(`Incoming connection to ${HELPER} is blocked \n`), HELPER, false), 'blocked');
    assert.equal(await macIncoming(withVerdict('Incoming connection to /other is permitted.'), HELPER, false), 'not-asked');
  });
});

describe('Allow incoming connections', () => {
  it('treats a direct incoming session or a permitted signed helper as reachable', async () => {
    const firewall = mac(1, null);
    const run: Run = (file, args) => {
      if (file !== '/usr/bin/codesign') return firewall.run(file, args);
      assert.match(args[2] ?? '', /^=anchor apple generic/);
      return Promise.resolve('');
    };
    assert.equal(await macIncoming(run, HELPER, false), 'allowed');
    const incoming = new IncomingConnections({ platform: 'darwin', execPath: EXEC, packaged: false,
      run: mac(1, 'Block').run, directIncoming: () => true, openPage: () => null,
      openExternal: () => { throw new Error('unexpected firewall settings'); } });
    assert.equal((await incoming.status()).state, 'allowed');
    assert.equal((await incoming.allow()).asked, false);
  });

  it('lets the system ask again when it has no answer on record', async () => {
    const m = mac(1, null);
    const p = pages((events) => events.ready());
    const opened: string[] = [];
    const incoming = new IncomingConnections({ platform: 'darwin', execPath: EXEC, packaged: false, run: m.run,
      openPage: () => p.open, openExternal: (url) => (opened.push(url), Promise.resolve()) });
    assert.deepEqual(await incoming.status(), { state: 'not-asked', system: 'macos', program: 'GateRook Helper' });
    const answer = await incoming.allow();
    assert.deepEqual(answer, { state: 'not-asked', system: 'macos', program: 'GateRook Helper', asked: true, settings: false });
    assert.deepEqual(p.made.map((x) => x.sent), [[{ t: 'probe' }]], 'the transport page opened a session\'s sockets once');
    assert.equal(p.made[0]!.destroyed, true, 'and went again');
    assert.deepEqual(opened, []);
  });

  it('opens the system\'s settings when the system recorded a refusal: it will not ask again', async () => {
    const m = mac(1, 'Block');
    const p = pages((events) => events.ready());
    const opened: string[] = [];
    const incoming = new IncomingConnections({ platform: 'darwin', execPath: EXEC, packaged: true, run: m.run,
      openPage: () => p.open, openExternal: (url) => (opened.push(url), Promise.resolve()) });
    assert.deepEqual(await incoming.allow(), { state: 'blocked', system: 'macos', program: 'GateRook Helper', asked: false,
      settings: true });
    assert.deepEqual(opened, [MAC_FIREWALL_SETTINGS]);
    assert.deepEqual(p.made, [], 'no sockets for a question that can\'t come');
  });

  it('asks once for two requests at a time, and says when the page could not', async () => {
    const p = pages((events) => events.ready());
    const incoming = new IncomingConnections({ platform: 'win32', execPath: 'C:\\GateRook\\GateRook.exe', packaged: true,
      openPage: () => p.open, openExternal: () => Promise.resolve() });
    const [one, two] = await Promise.all([incoming.allow(), incoming.allow()]);
    assert.deepEqual(one, { state: 'unknown', system: 'windows', asked: true, settings: false });
    assert.deepEqual(two, one);
    assert.equal(p.made.length, 1);

    const dead = pages((events) => events.gone('crashed'));
    const failing = new IncomingConnections({ platform: 'win32', execPath: 'x', packaged: true, openPage: () => dead.open,
      openExternal: () => Promise.resolve() });
    assert.equal((await failing.allow()).asked, false);
    assert.equal(dead.made[0]!.destroyed, true);

    const noSockets = pages((events) => events.report({ t: 'probed', candidates: 0 }));
    const offline = new IncomingConnections({ platform: 'win32', execPath: 'x', packaged: true, openPage: () => noSockets.open,
      openExternal: () => Promise.resolve() });
    assert.equal((await offline.allow()).asked, false);

    const silent = pages(() => undefined);
    const waiting = new IncomingConnections({ platform: 'win32', execPath: 'x', packaged: true, openPage: () => silent.open,
      openExternal: () => Promise.resolve(), probeTimeoutMs: 40 });
    assert.equal((await waiting.allow()).asked, false);
    await sleep(10);
    assert.equal(silent.made[0]!.destroyed, true);

    const none = new IncomingConnections({ platform: 'linux', execPath: 'x', packaged: true, openPage: () => null,
      openExternal: () => Promise.resolve() });
    assert.deepEqual(await none.status(), { state: 'allowed', system: 'other' });
    assert.equal((await none.allow()).asked, false);
  });
});
