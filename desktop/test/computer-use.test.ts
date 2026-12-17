import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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
  const scope = '00000000-0000-4000-8000-000000000001';
  const viewer = { name: 'Viewer', bundleId: 'org.test.viewer', instance: 'a'.repeat(64), identity: null };
  const perform = (use: ComputerUse, action = 'screenshot', lease = signal) =>
    use.perform(run, scope, { action, app: viewer.name }, lease, Date.now() + 30_000, 'GR-95', () => true);
  async function answer(use: ComputerUse, choice: 'allow' | 'deny') {
    for (let i = 0; i < 100 && !use.apps.state(run).pending; ++i) await delay(25);
    const prompt = use.apps.state(run).pending!;
    assert.ok(prompt);
    if (choice === 'allow') await delay(720);
    await use.apps.respond(choice, run, prompt.token, choice === 'allow' ? prompt.choices[0]!.id : undefined);
  }
  function actionHelper(body: string) {
    fake(`case "$1" in
      --screen-access|--control-access) exit 0;;
      --apps) printf '%s' '${JSON.stringify([viewer])}'; exit 0;;
    esac
    grep -q '"instance":"${viewer.instance}".*GR-95' || exit 7
    ${body}`);
  }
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
    await assert.rejects(perform(use), { code: 'not_granted' });
    await assert.rejects(perform(use, 'focus'), { code: 'not_granted' });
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
    fake('case "$1" in --screen-access) exit 2;; --task-screen) exit 1;; *) exit 7;; esac');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted', message: /Grant access/ });
    assert.equal(use.pending(run), 'screen');
    assert.equal(enabled, undefined);
    fake('test "$1" = --screen-access || exit 7; exit 2');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    await assert.rejects(use.retry('dr_000000000000'));
    assert.deepEqual(changed, [run]);
    fake('case "$1" in --screen-access) exit 2;; --task-screen) exit 1;; *) exit 7;; esac');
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

  it('requires an explicit app decision when macOS already granted access and skips the setup window', async () => {
    let enabled: boolean | undefined;
    const use = new ComputerUse(helper, () => enabled, on => { enabled = on; });
    actionHelper('exit 7');
    const pending = perform(use);
    await answer(use, 'deny');
    await assert.rejects(pending, { code: 'denied' });
    assert.equal(enabled, undefined);
    assert.equal(use.pending(run), null);
  });

  it('detects withdrawn access and requires a click after an explicit opt-out', async () => {
    const { use, enabled } = setup(true);
    fake('case "$1" in --screen-access) exit 2;; --task-screen) exit 1;; *) exit 7;; esac');
    await assert.rejects(use.prepare(run, 'screen', signal), { code: 'not_granted' });
    assert.equal(use.pending(run), 'screen');
    await use.settings('disable');
    assert.equal(use.pending(run), null);
    fake('test "$1" = --screen-access || exit 7; exit 2');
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
    fake('test "$1" = --screen-access || exit 7; exit 2');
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
    let enabled: boolean | undefined;
    const use = new ComputerUse(helper, () => enabled, on => { enabled = on; });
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

  it('uses one approval for controls and repeated app screenshots, returns only bounded JPEGs', async () => {
    const { use } = setup(true);
    actionHelper('test "$2" = list_buttons || exit 7; echo \'{"buttons":["Save"]}\'');
    const first = perform(use, 'list_buttons');
    await answer(use, 'allow');
    assert.deepEqual(JSON.parse((await first).text), { buttons: ['Save'] });
    actionHelper('test "$2" = screenshot || exit 7; printf "\\377\\330\\377\\340\\377\\331"');
    for (let i = 0; i < 2; ++i) {
      assert.deepEqual(await perform(use), {
        text: 'Screenshot of the approved application window.', mime: 'image/jpeg', image: '/9j/4P/Z',
      });
      assert.equal(use.apps.state(run).pending, null);
    }
    for (const script of ['echo private-path', 'head -c 1048577 /dev/zero', 'exit 0']) {
      actionHelper(script);
      await assert.rejects(perform(use), { code: 'unavailable' });
    }
    actionHelper('exit 2');
    await assert.rejects(perform(use), { code: 'not_granted', message: /Screen/ });
    actionHelper('exit 1');
    await assert.rejects(perform(use), { code: 'denied' });
  });

  it('discards an active screenshot when switched off, even after re-enabling', async () => {
    const { use } = setup(true);
    actionHelper('exec /bin/sleep 10');
    const pending = perform(use);
    const rejected = assert.rejects(pending, { code: 'cancelled' });
    await answer(use, 'allow');
    await delay(100);
    assert.equal(await use.settings('disable'), 'off');
    assert.deepEqual(use.apps.state(run), { active: [], pending: null });
    fake('exit 0');
    assert.equal(await use.settings('enable'), 'on');
    await rejected;
    await assert.rejects(perform(use, 'screenshot', AbortSignal.abort()), { code: 'cancelled' });
  });
});
