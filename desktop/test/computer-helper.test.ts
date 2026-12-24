import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ComputerHelper, HelperRefusal, MessageReader, type HelperEvent } from '../src/main/computer-helper.ts';
import { MacPermissions } from '../src/main/mac-permissions.ts';
import { tempDir } from './helpers.ts';

const mac = { skip: process.platform === 'win32' && 'the helper runs on macOS only' };

/** A program in place of the native helper. */
function program(t: TestContext, code: string): string {
  const { dir, remove } = tempDir('helper');
  t.after(remove);
  const path = join(dir, 'helper.cjs');
  writeFileSync(path, `#!${process.execPath}\n${code}`);
  chmodSync(path, 0o755);
  return path;
}

test('messages and pictures arrive whole, however the pipe cuts them', () => {
  const picture = Buffer.from([0xff, 0xd8, 0x0a, 0x7b, 0x0a, 0x00]);
  const stream = Buffer.concat([
    Buffer.from('{"id":1,"text":"Привет 💡"}\n'),
    Buffer.from(JSON.stringify({ event: 'frame', window: 7, bytes: picture.length }) + '\n'),
    picture,
    Buffer.from('{"id":2}\n'),
  ]);
  for (const size of [1, 3, 7, stream.length]) {
    const got: Record<string, unknown>[] = [];
    const reader = new MessageReader((message) => got.push(message));
    for (let at = 0; at < stream.length; at += size) reader.read(stream.subarray(at, at + size));
    assert.equal(got.length, 3, String(size));
    assert.equal(got[0]!['text'], 'Привет 💡');
    assert.deepEqual(got[1]!['picture'], picture);
    assert.deepEqual(got[2], { id: 2 });
  }
});

test('a stream that breaks the format is refused', () => {
  for (const text of ['nonsense\n', '[1]\n', 'null\n', '{"bytes":0}\n', '{"bytes":3000000}\n', '{"bytes":"9"}\n', '{"bytes":1.5}\n'])
    assert.throws(() => new MessageReader(() => assert.fail('must not arrive')).read(Buffer.from(text)), text);
  assert.throws(() => new MessageReader(() => undefined).read(Buffer.alloc((1 << 20) + 1, 97)), /INVALID/);
});

test('answers find their question, and refusals keep their reason', mac, async (t) => {
  const events: HelperEvent[] = [];
  const path = program(
    t,
    `let rest = '';
    const send = (message, picture) => { process.stdout.write(JSON.stringify(message) + '\\n'); if (picture) process.stdout.write(picture); };
    process.stdin.on('data', (data) => {
      rest += data;
      for (let end; (end = rest.indexOf('\\n')) >= 0; rest = rest.slice(end + 1)) {
        const call = JSON.parse(rest.slice(0, end));
        if (call.op === 'late') setTimeout(() => send({ id: call.id, text: 'late' }), 60);
        else if (call.op === 'refuse') send({ id: call.id, error: 'stale', words: 'Take a new screenshot.' });
        else if (call.op === 'picture') { send({ event: 'pointer', window: 3 }); send({ id: call.id, bytes: 3 }, Buffer.from('jpg')); }
        else if (call.op === 'end') process.exit(call.code);
        else if (call.op === 'wait') continue;
        else if (call.op === 'cancel') send({ event: 'cancelled', window: call.target });
        else send({ id: call.id, args: process.argv.slice(2), text: call.text });
      }
    });`,
  );
  const helper = new ComputerHelper(path, (event) => events.push(event));
  t.after(() => helper.stop());
  assert.equal(helper.running, false);
  const [late, echo, picture] = await Promise.all([helper.call('late'), helper.call('echo', { text: 'a\nb' }), helper.call('picture')]);
  assert.deepEqual([late['text'], echo['text'], picture.picture?.toString()], ['late', 'a\nb', 'jpg']);
  assert.deepEqual(echo['args'], ['--serve', String(process.pid)]);
  assert.deepEqual(events, [{ event: 'pointer', window: 3 }]);
  await assert.rejects(helper.call('refuse'), { code: 'stale', message: 'Take a new screenshot.' });

  // An action that was cancelled ends at once here, and the helper hears of it.
  const stop = new AbortController();
  const waiting = helper.call('wait', {}, stop.signal);
  stop.abort('The access ended.');
  await assert.rejects(waiting, { code: 'cancelled', message: 'The access ended.' });
  await helper.call('echo');
  assert.equal(events.at(-1)!.event, 'cancelled');
  await assert.rejects(helper.call('echo', {}, stop.signal), { code: 'cancelled' });

  // Everything that waits hears about the end, and the next request starts a new helper.
  const lost = helper.call('wait');
  await assert.rejects(helper.call('end', { code: 0 }), { code: 'ended' });
  await assert.rejects(lost, { code: 'ended' });
  assert.equal(helper.running, false);
  assert.equal(events.at(-1)!.event, 'ended');
  await assert.rejects(helper.call('end', { code: 5 }), /macOS 14/);
  assert.equal((await helper.call('echo', { text: 'again' }))['text'], 'again');
  helper.stop();
  assert.equal(helper.running, false);
});

test('a helper that is missing or speaks nonsense leaves nobody waiting', mac, async (t) => {
  const missing = new ComputerHelper(join(tmp(t), 'none'), () => undefined);
  await assert.rejects(missing.call('apps'), HelperRefusal);
  const broken = new ComputerHelper(program(t, `process.stdout.write('nonsense\\n'); setInterval(() => {}, 1000);`), () => undefined);
  await assert.rejects(broken.call('apps'), { code: 'ended' });
});
function tmp(t: TestContext): string {
  const { dir, remove } = tempDir('helper');
  t.after(remove);
  return dir;
}

test('macOS decides about its permissions, whatever the window for them answers', mac, async (t) => {
  const path = program(
    t,
    `const { existsSync, writeFileSync } = require('node:fs');
    const given = __dirname + '/given';
    if (process.argv[2] === '--permissions') process.stdout.write(existsSync(given) ? '3' : '1');
    else { writeFileSync(given, ''); process.exit(1); }`,
  );
  const permissions = new MacPermissions(path);
  assert.deepEqual(await permissions.state(), { screen: true, control: false });
  const open = permissions.open();
  await assert.rejects(permissions.open(), /BUSY/);
  // The person closed the window with its own button, and what they changed in System Settings counts all the same.
  assert.deepEqual(await open, { screen: true, control: true });
  assert.deepEqual(await new MacPermissions(join(tmp(t), 'none')).state(), { screen: false, control: false });
  assert.deepEqual(await new MacPermissions(program(t, `process.stdout.write('33')`)).state(), { screen: false, control: false });
});
