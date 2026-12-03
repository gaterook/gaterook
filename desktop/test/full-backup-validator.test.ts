import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { callCoreOk } from '../src/main/core-client.ts';
import { CoreSupervisor, type ReadyCore } from '../src/main/core-supervisor.ts';
import { FileKeyUnlock, type UnlockState } from '../src/main/file-key-unlock.ts';
import { keysetPath, oskPath, type FileKeyPlan, type SafeStorageLike } from '../src/main/file-key.ts';
import { restoreFullBackup, type FullBackupHost, type RestoreContext } from '../src/main/full-backup.ts';
import { encryptFullBackup } from '../src/main/full-backup-archive.ts';
import { packBackup } from '../src/main/full-backup-files.ts';
import { RestoreValidation, startRestoreValidator, type RestoreValidatorOptions } from '../src/main/full-backup-validator.ts';
import { NativeUnlockError, type NativeReply, type NativeRequest } from '../src/main/native-unlock.ts';
import { OsFileKey } from '../src/main/os-file-key.ts';
import { FAKE_CORE, tempDir, waitFor } from './helpers.ts';

const t = tempDir('restore-validator');
after(t.remove);
// A failed assertion must not leave a validator or a live core running (it would keep the test process alive).
const opened: RestoreContext[] = [];
const cores: CoreSupervisor[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((context) => context.close()));
  await Promise.all(cores.splice(0).map((core) => core.stop()));
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const fakeCore = (home: string) => ({ file: process.execPath, args: [FAKE_CORE, `-Dgateway.home=${home}`],
  env: { PATH: process.env['PATH'] ?? '' } });
const RUNNING: ReadyCore = { port: 7465, publicPort: 7466, launchSecret: Buffer.alloc(32, 1).toString('base64url'),
  instanceNonce: 'live-instance-0001', pid: null, locked: null, version: '0.4.0', runtime: 'jvm', firstRun: false };

/** A stand-in for the live core's supervisor that records what the validator asked of it. */
function liveCore(running: boolean) {
  const calls: string[] = [];
  return { calls, endpoint: () => (running ? RUNNING : null), awaitingKey: () => false,
    pause: async () => { calls.push('pause'); },
    resume: async (start?: boolean) => { calls.push(`resume(${start})`); } };
}

/** An unlock gate whose OS key store answers with `plan`; every access and every published state is counted. */
function unlockGate(plan: () => FileKeyPlan) {
  const seen = { loads: 0, states: [] as (UnlockState | null)[] };
  const gate = new FileKeyUnlock({ load: async () => { seen.loads++; return plan(); },
    changed: (state) => seen.states.push(state), log: () => undefined, denied: () => undefined });
  return { gate, seen };
}

let n = 0;
/** A live home and a validator on the fake core, whose behaviour is `control` (fixtures/fake-core.mjs). */
function setup(control: Record<string, unknown> = {}, over: Partial<RestoreValidatorOptions> = {}) {
  const home = join(t.dir, `home-${++n}`);
  mkdirSync(home, { recursive: true });
  const live = liveCore(false);
  const validation = new RestoreValidation();
  const homes: string[] = [];
  const options: RestoreValidatorOptions = {
    home, version: '0.4.0', live, ports: () => ({ port: RUNNING.port, publicPort: RUNNING.publicPort }),
    command: (validatorHome) => {
      homes.push(validatorHome);
      writeFileSync(join(validatorHome, 'fake-core.json'), JSON.stringify(control));
      return fakeCore(validatorHome);
    },
    sessionKey: () => null, signal: validation.signal, ...over,
  };
  /** A file the validator's core wrote in its home, or '' while there is none. */
  const written = (name: string): string => {
    try {
      return homes[0] ? readFileSync(join(homes[0], name), 'utf8') : '';
    } catch {
      return '';
    }
  };
  /** What the validator's core got at its start: the ports, the protection, whether a file key came. */
  const run = (): { pid: number; port: number; publicPort: number; protection: string; fileKey: boolean } =>
    JSON.parse(written('fake-core-runs.jsonl'));
  return { home, live, validation, options, homes, written, run };
}

describe('the full-restore validator', () => {
  it('validates in an empty home and on ports of its own, and leaves nothing behind', async () => {
    const { home, live, options, homes, run } = setup();
    const context = await startRestoreValidator(options);
    opened.push(context);
    assert.deepEqual(live.calls, ['pause'], 'a live core that does not run must not start meanwhile');
    assert.deepEqual(homes, [context.home]);
    assert.ok(context.home.startsWith(join(home, 'tmp', 'full-validator-')));
    assert.equal(context.current()?.instanceNonce, context.core.instanceNonce);
    assert.equal((await callCoreOk<{ status: string }>(context.core, 'GET', '/api/health')).status, 'ok');
    const { pid, port, publicPort } = run();
    assert.equal(port, context.core.port);
    assert.ok(![RUNNING.port, RUNNING.publicPort, port].includes(publicPort) && port !== RUNNING.port);
    await context.close();
    assert.equal(alive(pid), false);
    assert.equal(existsSync(context.home), false);
    assert.deepEqual(live.calls, ['pause', 'resume(false)'], 'the live core may start again, but is not started');
  });

  it('leaves a running live core alone', async () => {
    const live = liveCore(true);
    const { options } = setup({}, { live });
    const context = await startRestoreValidator(options);
    opened.push(context);
    await context.close();
    assert.deepEqual(live.calls, []);
  });

  it('gets the file key this session unlocked, without asking the gate or the OS key store again', async () => {
    const { gate, seen } = unlockGate(() => ({ fileKey: Buffer.alloc(32, 7), protection: 'os', note: null }));
    const first = gate.prepare();
    await gate.unlock();
    (await first).fileKey!.fill(0); // the live core's bootstrap writer zeroes its copy
    const before = { loads: seen.loads, states: seen.states.length };
    const { options, run } = setup({}, { sessionKey: () => gate.unlocked() });
    const context = await startRestoreValidator(options);
    opened.push(context);
    const { protection, fileKey } = run();
    assert.deepEqual({ protection, fileKey }, { protection: 'os', fileKey: true });
    assert.deepEqual({ loads: seen.loads, states: seen.states.length }, before,
      'no OS key-store access, no unlock screen: the live key file is not read, rewritten or replaced');
    assert.equal(gate.state(), null);
    assert.deepEqual((await gate.prepare()).fileKey, Buffer.alloc(32, 7), 'the session keeps its own copy');
  });

  it('runs without a file key when the session has none, and still asks nobody', async () => {
    // The key store answered without a key (protection unavailable, or the key is lost and recovery is under way).
    const { gate, seen } = unlockGate(() => ({ fileKey: null, protection: 'off', note: 'the protected key is missing' }));
    const first = gate.prepare();
    await gate.unlock();
    await first;
    const before = { loads: seen.loads, states: seen.states.length };
    const { options, run } = setup({}, { sessionKey: () => gate.unlocked() });
    const context = await startRestoreValidator(options);
    opened.push(context);
    const { protection, fileKey } = run();
    assert.deepEqual({ protection, fileKey }, { protection: 'off', fileKey: false });
    assert.deepEqual({ loads: seen.loads, states: seen.states.length }, before,
      'the key store is not asked a second time: no prompt, and no new key file for the live home');
    assert.equal(gate.state(), null);
  });

  it('leaves the live home\'s key file as it is, also where a new unlock would replace it', async () => {
    const { home, options, run } = setup();
    const osk = oskPath(home);
    // A macOS vault whose Keychain item is gone: the reference stays, the keyset is encrypted, the core starts locked.
    writeFileSync(osk, JSON.stringify({ format: 'gaterook-native-key-v1', account: 'lost-item' }) + '\n');
    writeFileSync(keysetPath(home), '{"encryptedKeyset":"example"}');
    const asked: NativeRequest[] = [];
    const native = async (request: NativeRequest): Promise<NativeReply> => {
      asked.push(request);
      if (request.operation === 'check') return { ok: true, available: true, touchId: true };
      if (request.operation === 'get') throw new NativeUnlockError('missing');
      return { ok: true };
    };
    const safe: SafeStorageLike = { isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (text) => Buffer.from(text),
      decryptStringAsync: async (bytes) => ({ result: bytes.toString(), shouldReEncrypt: false }) };
    const osFileKey = new OsFileKey({ home, platform: 'darwin', native, safe, windowHandle: () => '1',
      keychainService: 'GateRook Dev Safe Storage' });
    const gate = new FileKeyUnlock({ load: () => osFileKey.load(), changed: () => undefined, log: () => undefined,
      denied: () => undefined });
    const first = gate.prepare();
    await gate.unlock();
    assert.equal((await first).fileKey, null, 'this session has no file key');
    // The person chose Create a new key in the locked core: the keyset is cleartext now, and the next unlock would
    // make a new Keychain item and write a new reference to it.
    writeFileSync(keysetPath(home), '{"primaryKeyId":1,"key":[]}');
    const before = { osk: readFileSync(osk, 'utf8'), asked: asked.length };
    const context = await startRestoreValidator({ ...options, sessionKey: () => gate.unlocked() });
    opened.push(context);
    assert.equal(run().fileKey, false);
    await context.close(); // the person cancels the restore
    assert.equal(readFileSync(osk, 'utf8'), before.osk);
    assert.equal(asked.length, before.asked, 'the native key store was not asked for anything');
  });

  it('refuses a restore before GateRook is unlocked, and unlocking still starts the core', async () => {
    const liveHome = join(t.dir, `live-${++n}`);
    mkdirSync(liveHome, { recursive: true });
    writeFileSync(join(liveHome, 'fake-core.json'), '{}');
    const { gate, seen } = unlockGate(() => ({ fileKey: Buffer.alloc(32, 7), protection: 'os', note: null }));
    const port = await freePort();
    const live = new CoreSupervisor({ version: '0.4.0', home: liveHome, ports: () => ({ port, publicPort: port + 1 }),
      command: () => fakeCore(liveHome), fileKey: () => gate.prepare(), log: () => undefined });
    cores.push(live);
    const starting = live.start(); // as after the app's start: the core waits for the person to unlock
    assert.equal(gate.state()?.kind, 'unlock-required');
    assert.equal(live.awaitingKey(), true);
    const { options, homes } = setup({}, { home: liveHome, live, sessionKey: () => gate.unlocked() });
    const attempt = startRestoreValidator(options);
    try {
      // Waiting for that start would never end: unlocking is refused while a restore runs.
      let timer: NodeJS.Timeout | undefined;
      const refused = await Promise.race([
        attempt.then(() => 'started', (error: Error) => error.message),
        new Promise<string>((resolve) => { timer = setTimeout(() => resolve('still waiting for the unlock'), 2_000); }),
      ]);
      clearTimeout(timer);
      assert.match(refused, /^Unlock GateRook first/);
      assert.deepEqual(homes, [], 'no validator was started');
      assert.equal(seen.loads, 0, 'and the key store was not opened');
      assert.equal(existsSync(join(liveHome, 'tmp')), false);
      // Nothing was paused or left waiting: the person unlocks, and the live core starts.
      await gate.unlock();
      await starting;
      assert.equal(live.awaitingKey(), false);
      await waitFor('the live core', () => live.endpoint());
    } finally {
      // Whatever still waits at the gate is released, so a failed run stops its cores instead of hanging.
      gate.close();
      await attempt.then((context) => context.close(), () => undefined);
    }
  });
});

describe('quitting while a full backup is validated', () => {
  it('ends the restore only until the person is asked to confirm it', () => {
    const early = new RestoreValidation();
    assert.equal(early.signal.aborted, false);
    early.quit();
    early.quit();
    assert.equal(early.signal.aborted, true);
    assert.match(String(early.signal.reason), /GateRook is closing/);
    assert.throws(() => early.confirming(), /GateRook is closing/, 'the question never shows');
    const late = new RestoreValidation();
    late.confirming();
    late.quit();
    assert.equal(late.signal.aborted, false, 'from the confirmation on, quit waits for the restore as before');
  });

  it('starts no validator once quit was requested', async () => {
    const { live, validation, options, homes } = setup();
    validation.quit();
    await assert.rejects(startRestoreValidator(options), /GateRook is closing/);
    assert.deepEqual(homes, []);
    assert.deepEqual(live.calls, []);
  });

  it('ends a validator that never becomes ready', async () => {
    const { home, live, validation, options, written } = setup({ hang: true });
    const began = Date.now();
    const closing = assert.rejects(startRestoreValidator(options), /GateRook is closing/);
    const pid = await waitFor('the validator to hang', () => Number(written('fake-core.pid')) || null);
    assert.equal(alive(pid), true);
    validation.quit();
    await closing;
    assert.ok(Date.now() - began < 20_000, 'quit does not wait the 60 s the validator has to become ready');
    assert.equal(alive(pid), false);
    assert.deepEqual(readdirSync(join(home, 'tmp')), [], 'its home is gone');
    assert.deepEqual(live.calls, ['pause', 'resume(false)']);
  });

  it('stops a ready validator at once, so nothing waits for its answer', async () => {
    const { validation, options, run } = setup();
    const context = await startRestoreValidator(options);
    opened.push(context);
    const { pid } = run();
    validation.quit();
    await waitFor('the validator to stop', () => !alive(pid));
    assert.equal(context.current(), null);
    await assert.rejects(callCoreOk(context.core, 'GET', '/api/health'));
  });

  it('ends a restore whose validator never answers, and replaces nothing', async () => {
    const passphrase = 'A long unique recovery phrase';
    const { home, live, validation, options, written } = setup({ fullBackupValidate: 'hang' });
    writeFileSync(join(home, 'gateway.db'), 'live database');
    writeFileSync(join(home, 'master.keyset'), 'live key');
    writeFileSync(join(home, 'master.keyset.osk'), 'live key reference');
    writeFileSync(join(home, 'desktop.json'), JSON.stringify({ port: 7465, publicPort: 7466 }));
    const snapshot = join(t.dir, `snapshot-${n}`);
    mkdirSync(snapshot);
    writeFileSync(join(snapshot, 'gateway.db'), 'database from the backup');
    const packed = packBackup(home, snapshot, Buffer.from('portable key').toString('base64'), '0.4.0');
    const archive = join(t.dir, `backup-${n}.grbackup`);
    writeFileSync(archive, await encryptFullBackup(packed, passphrase));
    const events: string[] = [];
    const host: FullBackupHost = {
      home, version: '0.4.0', core: () => null,
      saveDialog: async () => ({ canceled: true, filePath: '' }),
      openDialog: async () => ({ canceled: false, filePaths: [archive] }),
      confirmRestore: async () => { events.push('confirm'); return { response: 1, checkboxChecked: false }; },
      restoreContext: () => startRestoreValidator(options),
      pause: async () => { events.push('pause'); }, resume: async () => { events.push('resume'); },
      stop: async () => { events.push('stop'); }, restored: async () => { events.push('restored'); },
    };
    let failure: unknown = null;
    const ended = restoreFullBackup(host, passphrase, 'RESTORE').then(() => 'restored', (error: unknown) => {
      failure = error;
      return 'failed';
    });
    // The validator has the request and will never answer it (main would wait two minutes for the answer).
    await waitFor('the validation request', () => {
      if (failure) throw failure;
      return written('fake-core-requests.jsonl').includes('/internal/full-backup/validate');
    });
    const began = Date.now();
    validation.quit();
    assert.equal(await ended, 'failed');
    assert.ok(Date.now() - began < 20_000, 'quit does not wait for the answer');
    assert.deepEqual(events, [], 'the person was never asked, and nothing was stopped or replaced');
    assert.equal(readFileSync(join(home, 'gateway.db'), 'utf8'), 'live database');
    assert.equal(readFileSync(join(home, 'master.keyset'), 'utf8'), 'live key');
    assert.equal(readFileSync(join(home, 'master.keyset.osk'), 'utf8'), 'live key reference');
    assert.equal(existsSync(join(home, '.full-restore')), false);
    assert.deepEqual(readdirSync(join(home, 'tmp')), [], 'the validator and the unpacked backup are gone');
    assert.deepEqual(live.calls, ['pause', 'resume(false)']);
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}
