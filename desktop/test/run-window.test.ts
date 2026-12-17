import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { manageRunWindow } from '../src/main/run-window.ts';

const run = 'dr_123456789abc';
const instance = 'e'.repeat(64);
const signal = new AbortController().signal;
const mac = process.platform === 'darwin';

describe('window action requests', () => {
  it('refuses an unknown run or an action outside the allowlist before starting any helper', async () => {
    await assert.rejects(manageRunWindow('/missing', 'bad', run, 'focus', signal), { code: 'invalid_request' });
    for (const [runId, action] of [[run, 'type'], [run, 'focus\n'], ['unknown', 'left'], [run, 'close'], [run, 'screenshot']]) {
      await assert.rejects(manageRunWindow('/missing', instance, runId!, action, signal), { code: 'invalid_request' });
    }
  });

  it('rejects a request which was revoked before the helper starts', async () => {
    await assert.rejects(manageRunWindow('/missing', instance, run, 'focus', AbortSignal.abort()), { code: 'cancelled' });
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
