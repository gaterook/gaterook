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

  it('keeps the setup separate from the task and stores only a completed choice', async () => {
    const { use, enabled } = setup();
    assert.equal(await use.settings('status'), 'off');
    await assert.rejects(use.capture(run, signal), { code: 'not_granted' });
    await assert.rejects(use.settings('screenshot'));
    await assert.rejects(use.settings(['enable']));
    fake('exit 1');
    assert.equal(await use.settings('enable'), 'off');
    assert.equal(enabled(), false);
    fake('test "$1" = --enable && test "$2" = "$PPID" || exit 7');
    assert.equal(await use.settings('enable'), 'on');
    assert.equal(enabled(), true);
    fake('test "$1" = --screen-access || exit 7; exit 2');
    assert.equal(await use.settings('status'), 'needs-access');
    fake('test "$1" = --review || exit 7');
    assert.equal(await use.settings('review'), 'on');
    assert.equal(await use.settings('disable'), 'off');
    assert.equal(enabled(), false);
    fake('exit 0');
    await assert.rejects(use.settings('review'));
    assert.equal(enabled(), false);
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
