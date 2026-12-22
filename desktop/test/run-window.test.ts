import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { captureRunScreen, developmentRunId, isWindowInput, manageRunWindow, selectRunWindow, sendWindowInput } from '../src/main/run-window.ts';

const run = 'dr_123456789abc';
const instance = 'e'.repeat(64);
const signal = new AbortController().signal;
const mac = process.platform === 'darwin';

describe('window action requests', () => {
  it('takes only the run ids that the core makes', () => {
    assert.equal(developmentRunId(run), run);
    for (const id of ['dr_ABC123DEF456', 'dr_abc123def45', 'dr_abc123def4567', 'dsi_abc123def456', 'dr_../abc12345',
      `../${run}`, `${run}\n`, null, 7]) {
      assert.equal(developmentRunId(id), null, String(id));
    }
  });

  it('requires a pinned target, exact point shapes and printable Unicode for input', async () => {
    for (const args of [
      { action: 'click' }, { action: 'mouse_move', x: 1, y: false },
      { action: 'click', x: -1, y: 0 }, { action: 'click', x: 1.5, y: 0 },
      { action: 'double_click', x: 0, y: 1000 }, { action: 'scroll', x: 0, y: 0, delta: 0 },
      { action: 'scroll', x: 23, y: 555, delta: -11 }, { action: 'drag', x: 5, y: 2, endX: 5, endY: 2 },
      { action: 'drag', x: 9, y: 2, endX: 5, endY: Infinity }, { action: 'click', x: 1, y: 0, app: 'Other' },
      { action: 'type_text', text: 'do not send', submit: true }, { action: 'key_down', key: 'Enter' },
    ]) assert.equal(isWindowInput(args), false);
    for (const text of ['', 'ok\n', '\t', '\ud800', 'a\u202eb', '\u2029', '💡'.repeat(129)])
      assert(!isWindowInput({ action: 'type_text', text }));
    assert(isWindowInput({ action: 'type_text', text: '💡'.repeat(128) }));
    const command = { action: 'click', x: 1, y: 0 } as const;
    await assert.rejects(sendWindowInput('/missing', instance, run, '', command, signal, Date.now() + 3000,
      async () => assert.fail('not pinned')), { code: 'invalid_request' });
    for (const action of ['mouse_move', 'click', 'double_click', 'drag', 'scroll', 'type_text']) {
      await assert.rejects(manageRunWindow('/missing', instance, run, action, signal), { code: 'invalid_request' });
    }
  });

  it('never acknowledges a missing or malformed input review', { skip: !mac }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-window-review-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const helper = join(dir, 'chooser');
    let reviews = 0;
    for (const output of ['', 'unexpected', '??']) {
      await writeFile(helper, '#!/bin/sh\nprintf "%s" "' + output + '"\n', { mode: 0o700 });
      await assert.rejects(sendWindowInput(helper, instance, run, 'a'.repeat(64),
        { action: 'scroll', x: 0, y: 500, delta: 4 }, signal, Date.now() + 5000, async () => { reviews++; }));
    }
    assert.equal(reviews, 0);
  });

  it('refuses an unknown run or an action outside the allowlist before starting any helper', async () => {
    await assert.rejects(manageRunWindow('/missing', 'bad', run, 'focus', signal), { code: 'invalid_request' });
    for (const [runId, action] of [[run, 'type'], [run, 'focus\n'], ['unknown', 'left'], [run, 'close'], [run, 'screenshot']]) {
      await assert.rejects(manageRunWindow('/missing', instance, runId!, action, signal), { code: 'invalid_request' });
    }
  });

  it('rejects a request which was revoked before the helper starts', async () => {
    await assert.rejects(manageRunWindow('/missing', instance, run, 'focus', AbortSignal.abort()), { code: 'cancelled' });
  });

  it('rejects invalid window bindings instead of falling back to the foreground window', async () => {
    for (const token of ['', 'bad', 'a'.repeat(64) + '\n', 'A'.repeat(64)]) {
      const expires = Date.now() + 10_000;
      await assert.rejects(manageRunWindow('/missing', instance, run, 'focus', signal, undefined, undefined, expires, token),
        { code: 'invalid_request' });
      await assert.rejects(captureRunScreen('/missing', instance, run, signal, expires, undefined, token),
        { code: 'invalid_request' });
    }
    await assert.rejects(manageRunWindow('/missing', instance, run, 'select_window', signal), { code: 'invalid_request' });
  });

  it('uses the native selection on every workspace command and bounds the private image reply', { skip: !mac }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-window-choice-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const helper = join(dir, 'chooser');
    const deadline = Date.now() + 30_000;
    const script = `#!/usr/bin/env node
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const token = '9'.repeat(64);
if (process.argv.length !== 5 || process.argv[2] !== 'dr_123456789abc' || input.instance !== 'e'.repeat(64)) process.exit(7);
if (process.argv[3] === 'select_window' && !('windowToken' in input)) process.stdout.write(token);
else if (input.windowToken !== token || process.argv.includes(token)) process.exit(7);
else if (process.argv[3] === 'screenshot') process.stdout.write(Buffer.from([255,216,255,1,255,217]));
else if (process.argv[3] !== 'focus') process.exit(7);
`;
    await writeFile(helper, script, { mode: 0o700 });
    const token = await selectRunWindow(helper, instance, run, signal, deadline);
    assert.equal(token, '9'.repeat(64));
    await manageRunWindow(helper, instance, run, 'focus', signal, undefined, undefined, deadline, token);
    const capture = () => captureRunScreen(helper, instance, run, signal, deadline, undefined, token);
    assert.equal(await capture(), '/9j/Af/Z');
    await writeFile(helper, '#!/bin/sh\necho private-window-title\n');
    await assert.rejects(selectRunWindow(helper, instance, run, signal, deadline), { code: 'unavailable' });
    await writeFile(helper, script.replace('1,255,217', '...Buffer.alloc(512 * 1024),255,217'));
    await assert.rejects(capture(), { code: 'unavailable' });
  });

  it('reports the platform without starting a helper', { skip: mac }, async () => {
    await assert.rejects(manageRunWindow('/missing', instance, run, 'focus', signal), { message: /requires macOS/ });
  });

  it('keeps native error details and window names out of the reply', { skip: !mac }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-window-'));
    try {
      const helper = join(dir, 'chooser');
      for (const [status, code] of [[1, 'denied'], [2, 'not_granted'], [3, 'window_gone'], [6, 'cancelled'],
        [8, 'stale_button'], [9, 'not_granted'], [100, 'unavailable']] as const) {
        await writeFile(helper, '#!/bin/sh\necho private-title >&2\nexit ' + status + '\n', { mode: 0o700 });
        await assert.rejects(manageRunWindow(helper, instance, run, 'left', signal), (error: Error & { code?: string }) => {
          assert.equal(error.code, code);
          assert.doesNotMatch(error.message, /private-title/);
          return true;
        });
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('passes the task and button label only through the private pipe', { skip: !mac }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-window-label-'));
    try {
      const helper = join(dir, 'chooser');
      const script = `#!/usr/bin/env node
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
if (input.instance !== 'e'.repeat(64) || process.argv.length !== 5 || process.argv[2] !== 'dr_123456789abc' || !Number.isSafeInteger(input.expiresAtMs)) process.exit(7);
if (process.argv[3] === 'press_button' && input.taskLabel === 'example/repo#12' && input.button === 'Save') process.exit(0);
if (process.argv[3] === 'maximize' && !('taskLabel' in input) && !('button' in input)) process.exit(0);
process.exit(7);
`;
      await writeFile(helper, script, { mode: 0o700 });
      await manageRunWindow(helper, instance, run, 'press_button', signal, 'example/repo#12', 'Save');
      await manageRunWindow(helper, instance, run, 'maximize', signal, 'Choose this window\nAllow once');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('accepts a button label only for a press with a live deadline', async () => {
    for (const label of [undefined, '', ' A', 'A\nB', 'A\u202eB', 'A'.repeat(101)]) {
      await assert.rejects(manageRunWindow('/missing', instance, run, 'press_button', signal, 'EX-1', label), { code: 'invalid_request' });
    }
    await assert.rejects(manageRunWindow('/missing', instance, run, 'list_buttons', signal, 'EX-1', 'A'), { code: 'invalid_request' });
    await assert.rejects(manageRunWindow('/missing', instance, run, 'press_button', signal, 'EX-1', 'A', Date.now() - 1), { code: 'cancelled' });
  });

  it('returns only the approved list and refuses malformed, oversized or unsolicited output', { skip: !mac }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-window-buttons-'));
    try {
      const helper = join(dir, 'chooser');
      const emit = (data: unknown) => writeFile(helper,
        '#!/usr/bin/env node\nprocess.stdout.write(' + JSON.stringify(JSON.stringify(data)) + ');\n', { mode: 0o700 });
      await emit({ buttons: ['Back', 'Save'] });
      assert.deepEqual(JSON.parse(await manageRunWindow(helper, instance, run, 'list_buttons', signal)), { buttons: ['Back', 'Save'] });
      await assert.rejects(manageRunWindow(helper, instance, run, 'focus', signal), { code: 'unavailable' });
      for (const invalid of [{ buttons: ['A', 'A'] }, { buttons: ['A\nB'] }, { buttons: ['A'], title: 'private' },
        { buttons: ['X'.repeat(33_000)] }]) {
        await emit(invalid);
        await assert.rejects(manageRunWindow(helper, instance, run, 'list_buttons', signal), { code: 'unavailable' });
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('cancels a pending action and keeps other runs from sharing its approval', { skip: !mac }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-window-abort-'));
    try {
      const helper = join(dir, 'chooser');
      await writeFile(helper, '#!/bin/sh\nexec /bin/sleep 10\n', { mode: 0o700 });
      const request = new AbortController();
      const pending = manageRunWindow(helper, instance, run, 'right', request.signal);
      await assert.rejects(manageRunWindow(helper, instance, 'dr_abc123456789', 'right', signal), { code: 'busy' });
      request.abort();
      await assert.rejects(pending, { code: 'cancelled' });
      await assert.rejects(manageRunWindow('/missing', instance, run, 'right', signal), { code: 'unavailable' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
