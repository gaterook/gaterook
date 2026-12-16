import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { ComputerUse } from '../src/main/computer-use.ts';
import { readDesktopConfig, writeDesktopConfig, DEFAULTS } from '../src/main/desktop-config.ts';
import { tempDir } from './helpers.ts';

const tmp = tempDir('computer-use');
after(tmp.remove);

it('persists an explicit opt-in only, separately from the macOS grant', () => {
  writeDesktopConfig(tmp.dir, { ...DEFAULTS, computerUse: true });
  assert.equal(readDesktopConfig(tmp.dir).config.computerUse, true);
  writeFileSync(join(tmp.dir, 'desktop.json'), '{"computerUse":"true"}');
  assert.equal(readDesktopConfig(tmp.dir).config.computerUse, undefined);
});

describe('Computer Use on macOS', { skip: process.platform !== 'darwin' }, () => {
  const run = 'dr_123456789abc';
  const signal = new AbortController().signal;
  const helper = join(tmp.dir, 'helper');
  function setup(enabled = false) {
    const use = new ComputerUse(helper, () => enabled, value => { enabled = value; });
    return { use, enabled: () => enabled };
  }
  function fake(body: string) {
    writeFileSync(helper, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  }

  it('refreshes the open panel from new helper processes and validates the grant after Continue', async () => {
    const { use, enabled } = setup();
    fake(`case "$1" in
      --enable) read -r -t 7 -n 1 first && read -r -t 7 -n 1 second && test "$first$second" = 01 || exit 7;;
      --permissions)
        if [ -f "$0.probed" ]; then printf 1; else touch "$0.probed"; printf 0; fi;;
      --screen-access) test "$2" = "$PPID" || exit 7;;
      *) exit 7;;
    esac`);
    assert.equal(await use.settings('enable'), 'on');
    assert.equal(enabled(), true);
  });

  it('does not enable or clear a request if access was revoked at Continue', async () => {
    let enabled: boolean | undefined;
    const use = new ComputerUse(helper, () => enabled, on => { enabled = on; });
    fake('case "$1" in --task-screen|--task-control|--enable) exit 0;; --screen-access|--control-access) exit 2;; *) exit 7;; esac');
    assert.equal(await use.settings('enable'), 'off');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    await use.retry(run);
    assert.equal(use.pending(run), 'screen');
    assert.equal(enabled, undefined);
    use.forget(run);
    await assert.rejects(use.prepare(run, 'control', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'control');
  });

  it('discards a malformed status instead of forwarding a false grant to the open panel', async () => {
    const { use, enabled } = setup();
    fake(`case "$1" in
      --enable) read -r -t 7 -n 1 status && test "$status" = 0 || exit 7; exit 1;;
      --permissions) printf 33;;
      *) exit 7;;
    esac`);
    assert.equal(await use.settings('enable'), 'off');
    assert.equal(enabled(), false);
  });

  it('keeps the setup separate from the task and stores only a completed choice', async () => {
    const { use, enabled } = setup();
    assert.equal(await use.settings('status'), 'off');
    await assert.rejects(use.capture(run, signal), { code: 'not_granted' });
    await assert.rejects(use.settings('screenshot'));
    await assert.rejects(use.settings(['enable']));
    fake('exit 1');
    assert.equal(await use.settings('enable'), 'off');
    assert.equal(enabled(), false);
    fake('test "$2" = "$PPID" && { test "$1" = --enable || test "$1" = --screen-access; } || exit 7');
    assert.equal(await use.settings('enable'), 'on');
    assert.equal(enabled(), true);
    fake('test "$1" = --screen-access || exit 7; exit 2');
    assert.equal(await use.settings('status'), 'needs-access');
    fake('test "$1" = --review || test "$1" = --screen-access || exit 7');
    assert.equal(await use.settings('review'), 'on');
    assert.equal(await use.settings('disable'), 'off');
    assert.equal(enabled(), false);
    fake('exit 0');
    await assert.rejects(use.settings('review'));
    assert.equal(enabled(), false);
  });

  it('asks once per task, offers a manual retry after refusal and never replays the task action', async () => {
    let enabled: boolean | undefined;
    const changed: string[] = [];
    const use = new ComputerUse(helper, () => enabled, on => { enabled = on; }, id => changed.push(id));
    fake('test "$1" = --task-screen || exit 7; exit 1');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted', message: /Grant access/ });
    assert.equal(use.pending(run), 'screen');
    assert.equal(enabled, undefined);
    fake('exit 7');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    await assert.rejects(use.retry('dr_000000000000'));
    assert.deepEqual(changed, [run]);
    fake('test "$1" = --task-screen || exit 7; exit 1');
    await use.retry(run);
    assert.equal(use.pending(run), 'screen');
    fake('test "$1" = --task-screen || test "$1" = --screen-access || exit 7');
    await use.retry(run);
    assert.equal(enabled, true);
    assert.equal(use.pending(run), null);
    assert.deepEqual(changed, [run, run]);
    await assert.rejects(use.retry(run));
    fake('test "$1" = --screen-access || exit 7');
    await use.prepare(run, 'screen', signal);
  });

  it('a first-use approval enables Computer Use but still requires a separate Share once decision', async () => {
    let enabled: boolean | undefined;
    const use = new ComputerUse(helper, () => enabled, on => { enabled = on; });
    fake('test "$1" = --task-screen || test "$1" = --screen-access || exit 7');
    await use.prepare(run, 'screen', signal);
    assert.equal(enabled, true);
    fake('test "$2" = screenshot || exit 7; exit 1');
    await assert.rejects(use.capture(run, signal), { code: 'denied' });
    assert.equal(use.pending(run), null);
  });

  it('detects withdrawn access and requires a click after an explicit opt-out', async () => {
    const { use, enabled } = setup(true);
    fake('case "$1" in --screen-access) exit 2;; --task-screen) exit 1;; *) exit 7;; esac');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'screen');
    await use.settings('disable');
    assert.equal(use.pending(run), null);
    fake('exit 7');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    assert.equal(enabled(), false);
    assert.equal(use.pending(run), 'screen');
    use.forget(run);
    assert.equal(use.pending(run), null);
    await assert.rejects(use.retry(run));
  });

  it('targets the most recent missing permission without requiring an unrelated grant', async () => {
    let enabled: boolean | undefined;
    const use = new ComputerUse(helper, () => enabled, on => { enabled = on; });
    fake('case "$1" in --control-access) exit 2;; --task-control) exit 1;; *) exit 7;; esac');
    await assert.rejects(use.prepare(run, 'control', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'control');
    fake('exit 7');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'screen');
    fake('test "$1" = --task-screen || test "$1" = --screen-access || exit 7');
    await use.retry(run);
    assert.equal(enabled, true);
    fake('test "$1" = --control-access || exit 7; exit 2');
    await assert.rejects(use.prepare(run, 'control', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'control');
  });

  it('handles window control separately and cancels task setup on revocation', async () => {
    const use = new ComputerUse(helper, () => undefined, () => assert.fail('no screenshot opt-in'));
    fake('case "$1" in --control-access) exit 2;; --task-control) exit 1;; *) exit 7;; esac');
    await assert.rejects(use.prepare(run, 'control', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'control');
    fake('test "$1" = --task-control || test "$1" = --control-access || exit 7');
    await use.retry(run);
    assert.equal(use.pending(run), null);
    fake('test "$1" = --control-access || exit 7');
    await use.prepare(run, 'control', signal);
    fake('exec /bin/sleep 10');
    const lease = new AbortController();
    const waiting = use.prepare(run, 'screen', lease.signal);
    lease.abort();
    await assert.rejects(waiting, { code: 'cancelled' });
    assert.equal(use.pending(run), null);
  });

  it('refuses unexpected replies and never exposes raw errors', async () => {
    const { use, enabled } = setup();
    for (const bad of ['echo private-field', 'echo private-path >&2; exit 7']) {
      fake(bad);
      await assert.rejects(use.settings('enable'), (e: Error) => !e.message.includes('private'));
      assert.equal(enabled(), false);
    }
  });

  it('aborts setup on shutdown and refuses overlapping requests', async () => {
    const { use, enabled } = setup();
    fake('exec /bin/sleep 10');
    const pending = use.settings('enable');
    await assert.rejects(use.settings('enable'));
    use.cancel();
    await assert.rejects(pending);
    assert.equal(enabled(), false);
  });

  it('returns only a bounded JPEG from the signed chooser, never stderr or other contents', async () => {
    const { use } = setup(true);
    fake(`test "$2" = screenshot || exit 7
grep -q GR-95 || exit 7
printf '\\377\\330\\377\\340\\377\\331'`);
    assert.deepEqual(await use.capture(run, signal, 'GR-95'), {
      text: 'One screenshot shared by the person.', mime: 'image/jpeg', image: '/9j/4P/Z',
    });
    for (const script of ['echo private-path', 'head -c 1048577 /dev/zero', 'exit 0']) {
      fake(script);
      await assert.rejects(use.capture(run, signal), { code: 'unavailable' });
    }
    fake('exit 2');
    await assert.rejects(use.capture(run, signal), { code: 'not_granted', message: /Screen/ });
    fake('exit 1');
    await assert.rejects(use.capture(run, signal), { code: 'denied' });
  });

  it('discards a pending screenshot when switched off, even after re-enabling', async () => {
    const { use } = setup(true);
    fake('exec /bin/sleep 10');
    const pending = use.capture(run, signal);
    const rejected = assert.rejects(pending, { code: 'cancelled' });
    assert.equal(await use.settings('disable'), 'off');
    fake('exit 0');
    assert.equal(await use.settings('enable'), 'on');
    await rejected;
    await assert.rejects(use.capture(run, AbortSignal.abort()), { code: 'cancelled' });
  });
});
