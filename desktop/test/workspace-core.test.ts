import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Core } from '../src/workspace/core.ts';

// This opt-in boundary test uses the actual Go process with fresh, in-memory
// test keys. It neither unlocks the developer profile nor starts any provider.
test(
  'workspace private transport, process restart and profile isolation',
  {
    skip: process.env['GATEROOK_TEST_CORE'] !== '1',
    timeout: 180000,
  },
  async (t) => {
    const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
    const scratch = join(root, 'ai');
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, 'core-test-'));
    const exe = join(dir, process.platform === 'win32' ? 'gaterook-core.exe' : 'gaterook-core');
    const code = mkdtempSync(join(scratch, 'core-test-code-'));
    const profile = randomUUID();
    const key = randomBytes(32);
    const launch = async (id: string) => {
      const core = new Core();
      try {
        await core.start(dir, dir, key, id);
        return core;
      } catch (error) {
        core.stop();
        throw error;
      }
    };
    let active: Core | undefined;
    const pick = async (path: string) => {
      const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
      execFileSync('git', ['init', '-q', path]);
      execFileSync('git', ['-C', path, ...author, 'commit', '-q', '--allow-empty', '-m', 'Start']);
      return ((await active!.call('repository.pick', { path })) as { id: string }).id;
    };
    try {
      execFileSync('go', ['build', '-trimpath', '-o', exe, './cmd/gaterook-core'], {
        cwd: join(root, 'backend'),
      });
      writeFileSync(join(dir, 'core.sha256'), createHash('sha256').update(readFileSync(exe)).digest('hex'));
      // Folder trust checks the user's private GateRook and GRAI directories. Keep those inside the fixture.
      const home = join(dir, 'home');
      mkdirSync(home, { mode: 0o700 });
      t.mock.property(process, 'env', { ...process.env, HOME: home, USERPROFILE: home });
      active = await launch(profile);
      assert.equal(((await active.call('workspace.snapshot', {})) as { started: boolean }).started, false);
      await t.test('review requests reach the core while background reads fill the queue, and each read has its turn', async () => {
        const reads = Promise.all(Array.from({ length: 100 }, () => active!.call('workspace.snapshot', {})));
        assert.throws(() => active!.call('workspace.snapshot', {}), /BUSY/);
        await Promise.all([
          ...(['review.diff', 'review.commit'] as const).map((method) =>
            assert.rejects(active!.call(method, { id: 'unknown' }), /DENIED/),
          ),
          assert.rejects(active!.call('run.merge', { id: 'unknown', targets: { folder: 'main' } }), /STALE/),
        ]);
        assert.equal((await reads).length, 100);
      });
      await active.call('workspace.welcome', {});
      const update = { id: 'launch', draft: { text: 'Local persistence test', revision: 0, mode: 'manual' } };
      assert.equal(await active.call('draft.save', update), 1);
      await assert.rejects(active.call('draft.save', update), /STALE/);
      await assert.rejects(active.call('workspace.snapshot', { unexpected: true }), /INVALID_INPUT/);
      // A request that cannot be read at all costs only itself. The core goes on and notes which one it was.
      for (const odd of [undefined, null, { id: 'one', ID: 'two' }] as unknown as object[])
        await assert.rejects(active.call('workspace.snapshot', odd), /INVALID_INPUT/);
      assert.equal(((await active.call('workspace.snapshot', {})) as { started: boolean }).started, true);
      assert.match(readFileSync(join(dir, 'workspace', 'v1', 'crash.log'), 'utf8'), /^\S+ A request could not be read: workspace\.snapshot\n$/);
      await assert.rejects(active.call('repository.branches', { id: 'unknown' }), /DENIED/);
      // Nobody has said yet whether agents can use a folder everywhere. One with private data of GateRook never can.
      assert.deepEqual(await active.call('repository.folders', {}), []);
      await assert.rejects(active.call('repository.trust', { id: 'unknown', trusted: true }), /DENIED/);
      const own = await pick(join(dir, 'own'));
      const shop = await pick(join(code, 'shop'));
      await assert.rejects(active.call('repository.trust', { id: shop }), /INVALID_INPUT/);
      await assert.rejects(active.call('repository.trust', { id: own, trusted: true }), /DENIED/);
      assert.deepEqual(await active.call('repository.folders', {}), []);
      assert.equal(await active.call('repository.trust', { id: shop, trusted: true }), true);
      const { branch } = (await active.call('repository.branches', { id: shop })) as { branch: string };
      const defaultBranches = { [shop]: branch };
      await active.call('project.save', { name: 'Shop', folders: [shop], defaultBranches });
      // Agents can use every site until the person blocks one, and the list outlives a restart.
      const list = async () => (await active!.call('private.sites.settings', {})) as { version: number; blocked: string[] };
      const { version, blocked } = await list();
      assert.deepEqual(blocked, []);
      assert.deepEqual(await active.call('private.sites.next', { version: -1 }), {
        version,
        blocked,
        pages: [],
        commands: [],
        running: [],
      });
      await assert.rejects(active.call('private.sites.save', { block: 'https://bank.example/' }), /INVALID_INPUT/);
      await active.call('private.sites.save', { block: 'bank.example' });
      assert.deepEqual(await list(), { version: version + 1, blocked: ['bank.example'] });
      await active.stop();
      await assert.rejects(launch(randomUUID()), /INTEGRITY/);
      active = await launch(profile);
      const state = (await active.call('workspace.snapshot', {})) as {
        started: boolean;
        drafts: { launch: { text: string; revision: number } };
        projects: { defaultBranches: Record<string, string> }[];
      };
      assert.equal(state.started, true);
      assert.equal(state.drafts.launch.text, update.draft.text);
      assert.equal(state.drafts.launch.revision, 1);
      assert.deepEqual(state.projects[0]?.defaultBranches, defaultBranches);
      assert.deepEqual((await list()).blocked, ['bank.example']);
      assert((await list()).version > version, 'what the window knew before the restart is older');
      assert.equal(JSON.stringify(state).includes(key.toString('base64')), false);
      const folders = (await active.call('repository.folders', {})) as Record<string, unknown>[];
      assert.deepEqual(
        folders.map(({ id, name, trusted }) => ({ id, name, trusted })),
        [{ id: shop, name: 'shop', trusted: true }],
      );
      await active.stop();
      const db = readFileSync(join(dir, 'workspace', 'v1', 'workspace.db'));
      assert.equal(db.includes(update.draft.text) || db.includes(code), false);
      writeFileSync(join(dir, 'core.sha256'), '0'.repeat(64));
      await assert.rejects(launch(profile), /INTEGRITY/);
    } finally {
      await active?.stop();
      key.fill(0);
      rmSync(dir, { recursive: true, force: true });
      rmSync(code, { recursive: true, force: true });
    }
  },
);
