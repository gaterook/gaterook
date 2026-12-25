import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Review, Run } from './model';
import { RunReviews, type Pull } from './run-reviews';
import type { ChangedFile } from './run-view';

interface Repo {
  name: string;
  base: string;
  head: string;
  dirty: boolean;
  merged: boolean;
  patch: string;
}
const patchOf = (path: string, text: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${text}\n`;

describe('RunReviews', () => {
  let repos: Record<string, Repo>;
  let revision: number;
  /** Where the last test was about the present work. */
  let tested: string[];
  let calls: string[];
  /** The repositories that fit into the answer about another one. */
  let fitting: string[];
  /** The repositories that left the run and whose worktree cannot be read. */
  let unread: string[] | null;
  /** Errors to answer with, by method and folder. */
  let failing: Record<string, string>;
  const pull: Pull = {
    number: 0,
    state: 'open',
    url: '',
    title: 'Retry refunds',
    body: '',
    draft: false,
    scope: 'acme/api',
    account: '@alex',
    head: 'update/r1',
    headSHA: 'aaa',
    base: 'main',
  };
  let found: Pull;
  /** The numbers that the backend keeps for a run, by folder. */
  let opened: Record<string, number>;
  /** The repositories on GitHub, by folder. */
  let origins: Record<string, string>;
  let reviews: RunReviews;

  const run = (): Run => ({
    id: 'r1',
    title: 'Retry refunds',
    ticket: '',
    linked: '',
    project: 'p',
    agent: 'codex',
    model: '',
    effort: '',
    mode: 'manual',
    status: 'In review',
    revision,
    branch: '',
    base: '',
    repository: '',
    tokens: 0,
    updated: '',
    checkouts: rows().map(({ id, name, base, branch, direct, merged }) => ({
      id,
      name,
      base,
      branch,
      direct,
      merged,
      pull: opened[id],
    })),
  });
  const rows = () =>
    Object.entries(repos).map(([id, { name, base, head, dirty, merged, patch }]) => ({
      id,
      name,
      base,
      head,
      dirty,
      merged,
      branch: 'update/r1',
      direct: false,
      changed: !!patch,
    }));
  // The digest covers the content of all repositories and the revision of the run, as in the core.
  const digest = (folder: string) => {
    const content = Object.values(repos).map(({ head, dirty, patch }) => [head, dirty, patch]);
    return [folder, content, revision].join('|');
  };

  beforeEach(() => {
    revision = 4;
    tested = [];
    calls = [];
    fitting = [];
    unread = null;
    failing = {};
    found = { ...pull };
    opened = {};
    origins = { api: 'acme/api', web: 'acme/web' };
    repos = {
      api: {
        name: 'API',
        base: 'main',
        head: 'aaa',
        dirty: true,
        merged: false,
        patch: patchOf('retry.ts', 'new'),
      },
      docs: { name: 'Docs', base: 'main', head: 'ddd', dirty: false, merged: false, patch: '' },
      web: {
        name: 'Web',
        base: 'master',
        head: 'bbb',
        dirty: false,
        merged: false,
        patch: patchOf('app.ts', 'new'),
      },
    };
    type Input = Record<string, never>;
    const on =
      (name: string, act: (input: Input) => unknown, checked = true) =>
      async (raw: object) => {
        const input = raw as Input;
        const error = failing[name + ' ' + input['folder']];
        if (error) return { error };
        if (checked && input['digest'] !== digest(input['folder'])) return { error: 'STALE' };
        return { value: act(input) };
      };
    window.workspace = {
      'repository.origins': async (raw: object) => {
        const { ids } = raw as { ids: string[] };
        calls.push('read origins ' + ids);
        const known = ids.flatMap((id) => (origins[id] ? [[id, origins[id]]] : []));
        return { value: Object.fromEntries(known) };
      },
      'review.diff': on(
        'diff',
        ({ folder }) => {
          calls.push('read ' + folder);
          const { head, dirty } = repos[folder];
          const diff = (id: string) => ({
            digest: digest(id),
            patch: repos[id].patch,
            truncated: false,
          });
          return {
            checkouts: rows(),
            diff: diff(folder),
            others: Object.fromEntries(fitting.map((id) => [id, diff(id)])),
            unread,
            head,
            branch: 'update/r1',
            dirty,
            tested,
          };
        },
        false,
      ),
      'review.commit': on('commit', ({ folder, title }) => {
        calls.push(`commit ${folder} "${title}"`);
        Object.assign(repos[folder], { head: 'new-' + folder, dirty: false });
        revision++;
        return repos[folder].head;
      }),
      'review.execute': on('merge', ({ folder, target }) => {
        if (repos[folder].dirty) throw new Error('Only committed work can be merged');
        calls.push(`merge ${folder} into ${target}`);
        repos[folder].merged = true;
        revision++;
        return null;
      }),
      'pull.preview': on('preview', ({ folder }) => {
        calls.push('preview ' + folder);
        return { preview: 'p1', pull: found };
      }),
      'pull.create': on('create', ({ folder, preview }) => {
        calls.push(`create ${folder} ${preview}`);
        return { ...found, number: 7, url: 'https://github.example/7' };
      }),
      'pull.read': on(
        'pull',
        ({ folder }) => {
          calls.push('read pull ' + folder);
          return { ...found, number: opened[folder] };
        },
        false,
      ),
      'pull.merge': on(
        'merge pull',
        ({ folder }) => {
          calls.push('merge pull ' + folder);
          found = { ...found, state: 'merged' };
          return { ...found, number: opened[folder] };
        },
        false,
      ),
      'pull.draft': on(
        'draft pull',
        ({ folder }) => {
          calls.push('draft pull ' + folder);
          found = { ...found, draft: true };
          return { ...found, number: opened[folder] };
        },
        false,
      ),
      'check.start': on('test', ({ environment, folder, checks }) => {
        calls.push(`test ${folder} on ${environment}: ${checks}`);
        return null;
      }),
      'check.stop': on('stop', () => calls.push('stop'), false),
      'check.fix': on('fix', () => calls.push('fix'), false),
    };
    reviews = TestBed.inject(RunReviews);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    delete window.workspace;
  });
  const actions = () => calls.filter((call) => !call.startsWith('read'));

  it('reads the changed repositories once for each revision of a run', async () => {
    await reviews.load(run());
    await reviews.load(run());
    // The first repository answers for all of them, so the unchanged one is not read.
    expect(calls).toEqual(['read api', 'read origins api,docs,web', 'read web']);
    expect(reviews.repos(run()).map((r) => [r.name, r.base, r.files[0].path])).toEqual([
      ['API', 'main', 'retry.ts'],
      ['Web', 'master', 'app.ts'],
    ]);
    revision++;
    await reviews.load(run());
    expect(calls).toHaveLength(6);
    expect(reviews.repos(undefined)).toEqual([]);
  });

  it('names the repositories that cannot be read, also without other changes', async () => {
    await reviews.load(run());
    expect(reviews.unread(run())).toEqual([]);
    unread = ['Billing'];
    for (const repo of Object.values(repos)) repo.patch = '';
    revision++;
    await reviews.load(run());
    expect([reviews.repos(run()), reviews.unread(run())]).toEqual([[], ['Billing']]);
    expect(reviews.unread(undefined)).toEqual([]);
  });

  it('takes what fits from one answer and reads the rest one at a time', async () => {
    for (const id of ['app', 'cli']) repos[id] = { ...repos['web'], name: id };
    fitting = ['web'];
    const read = window.workspace!['review.diff'];
    let open = 0;
    let most = 0;
    window.workspace!['review.diff'] = async (input) => {
      most = Math.max(most, ++open);
      const reply = await read(input);
      open--;
      return reply;
    };
    await reviews.load(run());
    expect(calls.filter((call) => !call.includes('origins'))).toEqual([
      'read api',
      'read app',
      'read cli',
    ]);
    expect(most).toBe(1);
    expect(reviews.repos(run()).map((r) => r.id)).toEqual(['api', 'web', 'app', 'cli']);
    expect(reviews.repos(run()).every((r) => r.digest === digest(r.id))).toBe(true);
  });

  it('asks again after a turn that kept the files busy and remembers a failure', async () => {
    failing = { 'diff api': 'BUSY' };
    await reviews.load(run());
    expect(reviews.failure(run())).toBe('');
    failing = { 'diff api': 'GIT_REQUIRED' };
    await reviews.load(run());
    expect(reviews.failure(run())).toBe('GIT_REQUIRED');
    failing = {};
    await reviews.load(run());
    expect(reviews.repos(run())).toEqual([]);
    await reviews.load(run(), true);
    expect(reviews.failure(run())).toBe('');
    expect(reviews.repos(run())).toHaveLength(2);
  });

  it('knows which repositories are on GitHub, also after a remote was added', async () => {
    origins = { api: 'acme/api' };
    await reviews.load(run());
    expect(['api', 'web', 'docs'].map((id) => reviews.hosted(id))).toEqual([true, false, false]);
    origins = { web: 'acme/web' };
    await reviews.readOrigins(run());
    expect(calls.at(-1)).toBe('read origins web');
    expect(['api', 'web'].map((id) => reviews.hosted(id))).toEqual([true, true]);
    const read = calls.length;
    await reviews.readOrigins(run());
    expect(calls).toHaveLength(read);
  });

  it('commits what is open and merges each repository into the branch it started from', async () => {
    await reviews.load(run());
    await reviews.merge(run(), reviews.repos(run()), 'Retry refunds');
    expect(actions()).toEqual([
      'commit api "Retry refunds"',
      'merge api into main',
      'merge web into master',
    ]);
    expect(reviews.repos(run()).map((r) => [r.name, r.merged, r.dirty])).toEqual([
      ['API', true, false],
      ['Web', true, false],
    ]);
  });

  it('merges into the branches that the person chose and explains why one refuses', async () => {
    await reviews.load(run());
    const [api, web] = reviews.repos(run());
    await reviews.merge(run(), [web], 'Retry refunds', { web: 'develop' });
    expect(actions()).toEqual(['merge web into develop']);
    for (const [code, reason] of [
      ['CONFLICT', 'conflict with develop'],
      ['TARGET_BEHIND', 'develop does not have the commit'],
      ['TARGET_DIRTY', 'has develop open with uncommitted changes'],
      ['TARGET_OPEN', 'Another folder has develop open'],
      ['BUSY', 'This operation is busy'],
    ]) {
      failing = { 'merge api': code };
      const merge = reviews.merge(run(), [reviews.repos(run())[0]], 'Retry', { api: 'develop' });
      await expect(merge).rejects.toMatchObject({ code, message: expect.stringContaining(reason) });
    }
    expect(api.merged).toBe(false);
  });

  it('acts only on the content that was reviewed', async () => {
    await reviews.load(run());
    const reviewed = reviews.repos(run());
    repos['api'].patch = patchOf('retry.ts', 'something else');
    for (const act of [
      () => reviews.merge(run(), reviewed, 'Retry refunds'),
      () => reviews.commit(run(), reviewed, 'Retry refunds'),
      () => reviews.publish(run(), reviewed[0], { title: 'Retry', body: '', draft: false }),
    ])
      await expect(act()).rejects.toThrow('retry.ts in API changed in the meantime.');
    expect(actions()).toEqual([]);
    // The commit itself must be the one that was made, too.
    repos['api'].patch = reviewed[0].patch;
    const commit = window.workspace!['review.commit'];
    window.workspace!['review.commit'] = async (input) => {
      const reply = await commit(input);
      repos['api'].head = 'another';
      return reply;
    };
    await expect(reviews.merge(run(), reviewed, 'Retry refunds')).rejects.toThrow(
      'the commits of this run changed in the meantime',
    );
    expect(actions()).toEqual(['commit api "Retry refunds"']);
  });

  describe('when the run changes outside GateRook', () => {
    const text = { title: 'Retry refunds', body: '', draft: false };
    const shown = (id = 'api') => reviews.repos(run()).find((repo) => repo.id === id)!;
    /** The three actions, each on what the page shows at that moment. */
    const acts: Record<string, () => Promise<unknown>> = {
      commit: () => reviews.commit(run(), [shown()], 'Retry refunds'),
      merge: () => reviews.merge(run(), [shown()], 'Retry refunds'),
      publish: () => reviews.publish(run(), shown(), text),
    };
    /** A test is about all repositories together. */
    const start = () => reviews.test(run(), 'Dev', ['It works']);
    const started = 'test api on Dev: It works';
    const refused = (act: () => Promise<unknown>) =>
      act().then(
        () => {
          throw new Error('The action went on.');
        },
        (e: Error & { code?: string; files?: readonly ChangedFile[] }) => e,
      );
    const byHand = patchOf('by-hand.ts', 'mine');
    /** Another file, which is not committed unless the person did that too. */
    const add = (id: string, state: Partial<Repo> = { dirty: true }) =>
      Object.assign(repos[id], { patch: repos[id].patch + byHand }, state);
    beforeEach(() => reviews.load(run()));

    it.each([
      ['commit', { dirty: true }, ['commit api "Retry refunds"']],
      ['merge', { dirty: true }, ['commit api "Retry refunds"', 'merge api into main']],
      ['publish', { head: 'theirs' }, ['preview api', 'create api p1']],
    ])(
      'shows the new content before the next try to %s, without another turn',
      async (name, state, done) => {
        repos['api'].dirty = name !== 'publish';
        await reviews.load(run(), true);
        add('api', state);
        const e = await refused(acts[name]);
        expect(e.message).toBe(
          'by-hand.ts in API changed in the meantime. Check the changes, then try again.',
        );
        expect(e.code).toBe('STALE');
        // The lines are there to be checked, and the file that is the same is not among them.
        expect(e.files).toMatchObject([{ path: 'by-hand.ts in API', added: 1, removed: 1 }]);
        expect(actions()).toEqual([]);
        expect(shown().files.map((file) => file.path)).toEqual(['retry.ts', 'by-hand.ts']);
        await acts[name]();
        expect(actions()).toEqual(done);
      },
    );

    it('names what changed in the other repositories too, which the next try can take along', async () => {
      add('api');
      Object.assign(repos['docs'], { dirty: true, patch: patchOf('guide.md', 'mine') });
      Object.assign(repos['web'], { head: 'reset', patch: '' });
      const e = await refused(acts['commit']);
      expect(e.message).toBe(
        'by-hand.ts in API, app.ts in Web, and guide.md in Docs changed in the meantime. Check the changes, then try again.',
      );
      expect(e.files?.map(({ path, gone }) => [path, !!gone])).toEqual([
        ['by-hand.ts in API', false],
        ['app.ts in Web', true],
        ['guide.md in Docs', false],
      ]);
    });

    it('names what a window did not show, although the page has read it since', async () => {
      const began = shown();
      add('api');
      await reviews.load(run(), true);
      const e = await refused(() => reviews.commit(run(), [began], 'Retry refunds'));
      expect(e.files?.map(({ path }) => path)).toEqual(['by-hand.ts in API']);
      expect(actions()).toEqual([]);
      await acts['commit']();
      expect(actions()).toEqual(['commit api "Retry refunds"']);
    });

    it('counts the files when there are many', async () => {
      for (const n of [1, 2, 3, 4, 5]) repos['api'].patch += patchOf(n + '.ts', 'mine');
      const e = await refused(acts['commit']);
      expect(e.message).toContain('1.ts in API, 2.ts in API, and 3 more files changed');
      expect(e.files).toHaveLength(5);
    });

    it.each([
      ['merge', 'review.execute'],
      ['publish', 'pull.create'],
    ])('notices it while the system asks before a %s', async (name, method) => {
      repos['api'].dirty = false;
      await reviews.load(run(), true);
      const act = window.workspace![method];
      window.workspace![method] = (input) => {
        add('api');
        return act(input);
      };
      const e = await refused(acts[name]);
      expect(e.message).toContain('by-hand.ts in API changed in the meantime.');
      expect(shown()).toMatchObject({ dirty: true, files: [{}, { path: 'by-hand.ts' }] });
      expect(actions()).toEqual(name === 'merge' ? [] : ['preview api']);
    });

    it('tells the desktop about the merges while the press of the button lasts', async () => {
      const allow = vi.fn(async (_input: object) => ({ value: true }));
      window.workspace!['review.allow'] = allow;
      repos['api'].dirty = false;
      await reviews.load(run(), true);
      const merging = reviews.merge(run(), [shown()], '', { api: 'release' });
      // The press is over as soon as somebody waits for something.
      expect(allow).toHaveBeenCalledExactlyOnceWith({ id: run().id, targets: { api: 'release' } });
      expect(actions()).toEqual([]);
      await merging;
      expect(actions()).toEqual(['merge api into release']);
      // Where the desktop has not seen the press, the system asks about the merge itself.
      allow.mockRejectedValueOnce(new Error('DENIED'));
      repos['api'].merged = false;
      await reviews.load(run(), true);
      await reviews.merge(run(), [shown()], '');
      expect(actions().at(-1)).toBe('merge api into main');
    });

    it('goes on from a commit that the person made in a terminal', async () => {
      Object.assign(repos['api'], { head: 'theirs', dirty: false });
      const e = await refused(acts['merge']);
      expect(e.message).toBe(
        'The files are the same, but the commits of this run changed in the meantime. Check the commit, then try again.',
      );
      expect([e.code, e.files]).toEqual(['STALE', []]);
      expect(shown()).toMatchObject({ head: 'theirs', dirty: false });
      await acts['merge']();
      expect(actions()).toEqual(['merge api into main']);
    });

    it('keeps the commit it made and shows what came after it', async () => {
      const commit = window.workspace!['review.commit'];
      window.workspace!['review.commit'] = async (input) => {
        const reply = await commit(input);
        add('api');
        return reply;
      };
      const e = await refused(acts['merge']);
      expect(e.message).toContain('by-hand.ts in API changed in the meantime.');
      expect(e.files).toHaveLength(1);
      window.workspace!['review.commit'] = commit;
      await acts['merge']();
      expect(actions()).toEqual([
        'commit api "Retry refunds"',
        'commit api "Retry refunds"',
        'merge api into main',
      ]);
    });

    it('says what was merged before, and merges the rest with the next try', async () => {
      const merge = window.workspace!['review.execute'];
      window.workspace!['review.execute'] = async (input) => {
        const reply = await merge(input);
        Object.assign(repos['web'], { dirty: true, patch: patchOf('app.ts', 'mine') });
        return reply;
      };
      const e = await refused(() => reviews.merge(run(), reviews.repos(run()), 'Retry refunds'));
      expect(e.message).toBe(
        'Merged API → main. The rest stopped: app.ts in Web changed in the meantime. Check the changes, then try again.',
      );
      expect(e.files?.map((file) => file.path)).toEqual(['app.ts in Web']);
      expect(shown().merged).toBe(true);
      window.workspace!['review.execute'] = merge;
      await reviews.merge(run(), [shown('web')], 'Retry refunds');
      expect(actions()).toEqual([
        'commit api "Retry refunds"',
        'merge api into main',
        'commit web "Retry refunds"',
        'merge web into master',
      ]);
    });

    it.each([
      [
        'commit',
        'commit',
        'STALE',
        'Git could not commit this. If a merge, a rebase or another Git',
      ],
      ['commit', 'commit', 'CHANGES_STAGED', 'staged changes. Commit or unstage them in your Git'],
      ['merge', 'merge', 'STALE', 'main changed at that moment, or it is not there anymore. Try'],
      ['publish', 'create', 'STALE', 'GateRook sent nothing to GitHub. The question was open for'],
    ])(
      'explains why a %s stopped after %s ended with %s, although the files are the same',
      async (name, step, code, why) => {
        failing = { [step + ' api']: code };
        const e = await refused(acts[name]);
        expect([e.code, e.message]).toEqual([code, expect.stringContaining(why)]);
        failing = {};
        await expect(acts[name]()).resolves.not.toThrow();
      },
    );

    it('goes on when Git only lists the same files in another way', async () => {
      const { patch } = repos['api'];
      repos['api'].patch = patch.replace('\n---', '\nindex 1..2 100644\n---');
      const e = await refused(acts['commit']);
      expect(e.message).toBe('The folder of this run changed at that moment. Try again.');
      await acts['commit']();
      expect(actions()).toEqual(['commit api "Retry refunds"']);
    });

    it('waits until the folder can be read again', async () => {
      failing = { 'diff api': 'STALE' };
      const e = await refused(acts['commit']);
      expect(e.message).toBe(
        'The changes did not load. Check that the folder of this run is still there, on its branch and without new links or very large files. Then try again.',
      );
      expect(reviews.failure(run())).toBe('STALE');
      expect(shown().files).toHaveLength(1);
      failing = {};
      await acts['commit']();
      expect(actions()).toEqual(['commit api "Retry refunds"']);
      expect(reviews.failure(run())).toBe('');
    });

    /** Makes the core answer that it cannot show the whole change of a repository. */
    const cut = (id: string) => {
      const diff = window.workspace!['review.diff'];
      const { patch, dirty } = repos[id];
      repos[id].patch +=
        'diff --git a/logo.png b/logo.png\nnew file mode 100644\nBinary files /dev/null and b/logo.png differ\n';
      repos[id].dirty = true;
      window.workspace!['review.diff'] = async (input) => {
        const { value } = (await diff(input)) as { value: Review };
        const truncated = (input as { folder: string }).folder === id;
        return { value: { ...value, diff: { ...value.diff, truncated } } };
      };
      return () => {
        Object.assign(repos[id], { patch, dirty });
        window.workspace!['review.diff'] = diff;
      };
    };

    it.each([
      [
        'cannot be checked here',
        () => cut('api'),
        'logo.png in API changed in the meantime, and GateRook cannot check that here. Undo it and try again, or finish in your Git client.',
      ],
      [
        'is gone',
        () => {
          const { patch } = repos['api'];
          repos['api'].patch = '';
          return () => (repos['api'].patch = patch);
        },
        'The changes in API are not in the folder of this run anymore. Put them back, then try again.',
      ],
    ])('keeps what was there while the change %s', async (_, change, text) => {
      const before = shown();
      const undo = change();
      for (let n = 0; n < 2; n++) {
        const e = await refused(acts['commit']);
        expect([e.code, e.message]).toEqual(['STALE', text]);
        expect(shown()).toEqual(before);
      }
      undo();
      // The page has kept the digest too, which counts again now.
      await start();
      await acts['commit']();
      expect(actions()).toEqual([started, 'commit api "Retry refunds"']);
    });

    it('goes on with the other repositories', async () => {
      cut('api');
      const all = () => reviews.repos(run()).filter((repo) => !repo.truncated);
      const e = await refused(() => reviews.merge(run(), all(), 'Retry refunds'));
      expect(e.message).toBe(
        'logo.png in API changed in the meantime. Check the changes, then try again.',
      );
      expect(shown().truncated).toBe(true);
      await reviews.merge(run(), all(), 'Retry refunds');
      expect(actions()).toEqual(['merge web into master']);
    });

    it.each([
      [
        'a file',
        () => add('api'),
        'by-hand.ts in API changed in the meantime. Check the changes, then try again.',
      ],
      [
        'a repository without changes',
        () => add('docs'),
        'by-hand.ts in Docs changed in the meantime. Check the changes, then try again.',
      ],
      [
        'one repository back',
        () => Object.assign(repos['web'], { head: 'reset', patch: '' }),
        'app.ts in Web changed in the meantime. Check the changes, then try again.',
      ],
      [
        // The core covers it with the digest, and the agent can test what the page cannot show.
        'a file that cannot be shown here',
        () => cut('docs'),
        'logo.png in Docs changed in the meantime. Check the changes, then try again.',
      ],
      [
        'only the commits',
        () => Object.assign(repos['api'], { head: 'theirs', dirty: false }),
        'The files are the same, but the commits of this run changed in the meantime. Check the commit, then try again.',
      ],
      [
        'nothing that is on screen',
        () => Object.assign(repos['docs'], { dirty: true }),
        'This run changed in the meantime, so nothing was started. Look at its changes, then try again.',
      ],
    ])('starts a test with the next try after somebody changed %s', async (_, change, why) => {
      change();
      const e = await refused(start);
      expect([e.code, e.message]).toEqual(['STALE', why]);
      expect(actions()).toEqual([]);
      await start();
      expect(actions()).toEqual([started]);
    });

    it('starts no test while the work is gone', async () => {
      const before = reviews.repos(run());
      const patches = Object.values(repos).map((repo) => [repo, repo.patch] as const);
      for (const [repo] of patches) repo.patch = '';
      for (let n = 0; n < 2; n++) {
        const e = await refused(start);
        expect([e.code, e.message]).toEqual([
          'STALE',
          'The changes in API and Web are not in the folder of this run anymore. Put them back, then try again.',
        ]);
        expect(reviews.repos(run())).toEqual(before);
      }
      for (const [repo, patch] of patches) repo.patch = patch;
      await start();
      expect(actions()).toEqual([started]);
    });

    it('reads nothing again after a refusal that has another reason', async () => {
      calls = [];
      failing = { 'commit api': 'AUTHOR_REQUIRED', 'test api': 'BUSY' };
      await expect(acts['commit']()).rejects.toMatchObject({ code: 'AUTHOR_REQUIRED' });
      await expect(start()).rejects.toMatchObject({ code: 'BUSY' });
      expect(calls).toEqual(['read api']);
    });
  });

  it('says what was merged when a later repository stops', async () => {
    await reviews.load(run());
    failing = { 'merge web': 'CANCELLED' };
    await expect(reviews.merge(run(), reviews.repos(run()), 'Retry refunds')).rejects.toMatchObject(
      { code: 'CANCELLED', message: 'Merged API → main. The rest stopped: Cancelled.' },
    );
    expect(reviews.repos(run()).map((r) => [r.name, r.merged])).toEqual([
      ['API', true],
      ['Web', false],
    ]);
  });

  it('creates a pull request, or shows the one that is open already', async () => {
    await reviews.load(run());
    const [api, web] = reviews.repos(run());
    const text = { title: 'Retry refunds', body: '', draft: false };
    expect(await reviews.publish(run(), api, text)).toMatchObject({ number: 7 });
    expect(actions()).toEqual(['preview api', 'create api p1']);
    expect(reviews.pull(run(), 'api')?.number).toBe(7);
    found = { ...pull, number: 3, url: 'https://github.example/3' };
    expect(await reviews.publish(run(), web, text)).toBeUndefined();
    expect(actions().at(-1)).toBe('preview web');
    expect(reviews.pull(run(), 'web')?.number).toBe(3);
    // GitHub has the pull request, but not the newest commit of its branch.
    found = { ...found, push: true };
    expect(await reviews.publish(run(), web, text)).toBeUndefined();
    expect(actions().slice(-2)).toEqual(['preview web', 'create web p1']);
    expect(reviews.pull(run(), 'web')?.number).toBe(7);
    failing = { 'preview web': 'STALE' };
    await expect(reviews.publish(run(), web, text)).rejects.toThrow(
      'GitHub does not have this commit on update/r1. Push the branch',
    );
    failing = { 'preview web': 'RATE_LIMITED' };
    await expect(reviews.publish(run(), web, text)).rejects.toThrow('rate limiting');
    failing = { 'preview web': 'GITHUB_SIGN_IN' };
    await expect(reviews.publish(run(), web, text)).rejects.toMatchObject({
      code: 'GITHUB_SIGN_IN',
      message: expect.stringContaining('Sign in to GitHub'),
    });
  });

  it.each(['preview', 'create'])('asks for another account when %s is refused', async (step) => {
    await reviews.load(run());
    failing = { [step + ' api']: 'DENIED' };
    const text = { title: 'Retry refunds', body: '', draft: false };
    await expect(reviews.publish(run(), reviews.repos(run())[0], text)).rejects.toMatchObject({
      code: 'GITHUB_ACCESS',
      message: 'Your GitHub account cannot push to acme/api or open a pull request there.',
    });
  });

  it.each([
    ['BRANCH_DIVERGED', 'GitHub has commits on update/r1 that this run does not have'],
    ['BASE_MISSING', 'GitHub has no branch main in acme/api. Push it yourself'],
    ['PUSH_REFUSED', 'GitHub refused update/r1.'],
    ['PUSH_WORKFLOW', 'changes a GitHub Actions workflow'],
    ['PUSH_LFS', 'Git LFS files that GitHub does not have'],
    ['PUSH_FAILED', 'update/r1 did not reach GitHub. Check your connection'],
    ['PULL_MISSING', 'update/r1 is on GitHub now, but it has no pull request yet. Try again.'],
  ])('says what stopped the branch after %s', async (code, message) => {
    await reviews.load(run());
    found = { ...found, push: true };
    failing = { 'create api': code };
    const text = { title: 'Retry refunds', body: '', draft: false };
    const sent = () => reviews.publish(run(), reviews.repos(run())[0], text);
    await expect(sent()).rejects.toMatchObject({
      code,
      message: expect.stringContaining(message),
    });
    expect(reviews.pull(run(), 'api')).toBeUndefined();
    // The next attempt starts with a new preview, because the branch can be there by now.
    failing = {};
    expect(await sent()).toMatchObject({ number: 7 });
    expect(actions()).toEqual(['preview api', 'preview api', 'create api p1']);
  });

  describe('with an open pull request', () => {
    /** The run went on after its pull request was opened. */
    beforeEach(async () => {
      opened = { api: 7 };
      Object.assign(repos['api'], { dirty: false, head: 'bbb' });
      found = { ...pull, number: 7, pushable: true };
      await reviews.load(run());
      await reviews.readPulls(run());
      found = { ...found, headSHA: 'bbb', push: true };
      calls = [];
    });
    const update = () => reviews.update(run(), reviews.repos(run())[0]);
    const shown = () => reviews.pull(run(), 'api');

    it('pushes the commits that GitHub does not have', async () => {
      const preview = vi.spyOn(window.workspace!, 'pull.preview');
      expect(shown()?.headSHA).toBe('aaa');
      expect(await update()).toMatchObject({ number: 7, headSHA: 'bbb' });
      expect(shown()?.headSHA).toBe('bbb');
      expect(actions()).toEqual(['preview api', 'create api p1']);
      // The page names no number and sends no text. The core knows the pull request.
      const target = { id: 'r1', folder: 'api', digest: digest('api') };
      expect(preview).toHaveBeenCalledExactlyOnceWith({ ...target, update: true });
    });

    it('says nothing about a merge until GitHub has looked at the new commits', async () => {
      found = { ...found, pushable: true };
      await update();
      expect(shown()?.waits).toEqual(['unknown']);
      // The next answer of GitHub decides.
      await reviews.readPulls(run(), 0);
      expect(shown()?.waits).toBeUndefined();
    });

    it('shows the update while it runs, and only for its own repository', async () => {
      let answer!: () => void;
      const create = window.workspace!['pull.create'];
      window.workspace!['pull.create'] = async (input: object) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return create(input);
      };
      const sent = update();
      await vi.waitFor(() => expect(answer).toBeDefined());
      expect(reviews.doing(run(), 'api')).toBe('update');
      expect(reviews.doing(run(), 'web')).toBeUndefined();
      expect(reviews.doing({ ...run(), id: 'r2' }, 'api')).toBeUndefined();
      answer();
      await sent;
      expect(reviews.doing(run(), 'api')).toBeUndefined();
      failing = { 'preview api': 'DENIED' };
      await expect(update()).rejects.toThrow();
      expect(reviews.doing(run(), 'api')).toBeUndefined();
    });

    it('asks nothing when the commits got there in another way', async () => {
      found = { ...found, push: false };
      expect(await update()).toMatchObject({ number: 7, headSHA: 'bbb' });
      expect(shown()?.headSHA).toBe('bbb');
      expect(actions()).toEqual(['preview api']);
    });

    it.each([
      ['preview', 'CONFLICT', 'CONFLICT', 'is not open for update/r1 anymore, so GateRook pushed'],
      ['create', 'CONFLICT', 'CONFLICT', 'is not open for update/r1 anymore, so GateRook pushed'],
      ['preview', 'DENIED', 'GITHUB_ACCESS', 'Your GitHub account cannot push to acme/api.'],
      ['preview', 'BRANCH_DIVERGED', 'BRANCH_DIVERGED', 'has commits on update/r1 that this run'],
      ['preview', 'STALE', '', 'GitHub does not have this commit on update/r1. Push the branch'],
      [
        'create',
        'STALE',
        'STALE',
        'GateRook pushed nothing. The changes are different now, or the',
      ],
      ['create', 'PUSH_REFUSED', 'PUSH_REFUSED', 'GitHub refused update/r1.'],
    ])(
      'says why after %s ended with %s, and reads both sides again',
      async (at, code, kept, why) => {
        failing = { [at + ' api']: code };
        const refused = update();
        await expect(refused).rejects.toThrow(why);
        await expect(refused).rejects.toSatisfy((e: { code?: string }) => (e.code ?? '') === kept);
        // By the time the person reads the reason, the page has the state behind it.
        const again = ['read pull api', 'read api', 'read origins api,docs,web', 'read web'];
        expect(calls.slice(-again.length)).toEqual(again);
      },
    );

    it('changes nothing when the person closes the question', async () => {
      failing = { 'create api': 'CANCELLED' };
      await expect(update()).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(calls).toEqual(['read api', 'preview api']);
      expect(shown()?.headSHA).toBe('aaa');
    });

    it('pushes only the content that is on screen', async () => {
      const [old] = reviews.repos(run());
      repos['api'].head = 'ccc';
      await expect(reviews.update(run(), old)).rejects.toThrow('The changes are different now');
      expect(actions()).toEqual([]);
      // The person has the new content on screen by then and can push again.
      expect(reviews.repos(run())[0].head).toBe('ccc');
      await expect(update()).resolves.toMatchObject({ number: 7 });
    });

    it('notices commits and pushes from a terminal', async () => {
      await reviews.refresh(run());
      // The pull request was read a moment ago, so only the changes are read again.
      expect(calls).toEqual(['read api', 'read origins api,docs,web', 'read web']);
      const later = Date.now() + 6_000;
      const now = vi.spyOn(Date, 'now').mockReturnValue(later);
      repos['api'].head = 'ccc';
      found = { ...found, headSHA: 'ccc' };
      await reviews.refresh(run());
      expect(reviews.repos(run())[0].head).toBe('ccc');
      expect(shown()?.headSHA).toBe('ccc');
      // Both sides have the same commit, so GitHub is left alone.
      now.mockReturnValue(later + 6_000);
      calls = [];
      await reviews.refresh(run());
      expect(calls).not.toContain('read pull api');
      // The agent has the files now, and nothing else waits for a terminal.
      calls = [];
      await reviews.refresh({ ...run(), status: 'Running' });
      opened = {};
      await reviews.refresh({ ...run(), id: 'r2' });
      expect(calls).toEqual([]);
      now.mockRestore();
    });

    it('does not keep an answer about commits that only GitHub had', async () => {
      found = { ...found, headSHA: 'theirs', ahead: true };
      await reviews.readPulls(run(), 0);
      expect(shown()).toMatchObject({ headSHA: 'theirs', ahead: true });
      // A moment later the person has pulled them in a terminal and gone on.
      repos['api'].head = 'ccc';
      found = { ...found, ahead: undefined };
      await reviews.refresh(run());
      expect(reviews.repos(run())[0].head).toBe('ccc');
      expect(shown()?.ahead).toBeUndefined();
    });
  });

  it('reads the pull requests of a run once for each revision, and again when time passed', async () => {
    await reviews.readPulls(run());
    expect(calls).toEqual([]);
    opened = { api: 7, web: 9 };
    expect(reviews.pullNumber(run(), 'api')).toBe(7);
    await reviews.readPulls(run());
    await reviews.readPulls(run());
    await reviews.readPulls(run(), 30_000);
    expect(calls).toEqual(['read pull api', 'read pull web']);
    expect(reviews.pull(run(), 'web')).toMatchObject({ number: 9, state: 'open' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    found = { ...found, state: 'closed' };
    await reviews.readPulls(run());
    expect(calls).toHaveLength(2);
    await reviews.readPulls(run(), 30_000);
    now.mockRestore();
    expect(calls).toHaveLength(4);
    expect(reviews.pull(run(), 'web')?.state).toBe('closed');
    revision++;
    await reviews.readPulls(run());
    expect(calls).toHaveLength(6);
  });

  it('keeps the pull request of a repository that left the run', async () => {
    opened = { api: 7, web: 9 };
    const { checkouts, ...rest } = run();
    const left = {
      ...rest,
      checkouts: checkouts!.filter((c) => c.id !== 'web'),
      removed: checkouts!.filter((c) => c.id === 'web'),
    };
    expect(reviews.pullNumber(left, 'web')).toBe(9);
    await reviews.readPulls(left);
    expect(calls).toEqual(['read pull api', 'read pull web']);
    expect(reviews.pull(left, 'web')).toMatchObject({ number: 9, state: 'open' });
    // It starts again on another branch, which this pull request does not have.
    const web = { ...left.removed[0], branch: 'update/r1-2', pull: 0 };
    const again = { ...rest, checkouts: [...left.checkouts, web] };
    expect(reviews.pull(again, 'web')).toBeUndefined();
    expect(reviews.pull(again, 'api')).toMatchObject({ number: 7 });
  });

  it('takes no answer about a pull request from before the last change of it', async () => {
    opened = { api: 7 };
    const read = window.workspace!['pull.read'];
    const answers: (() => void)[] = [];
    window.workspace!['pull.read'] = async (input) => {
      const reply = await read(input);
      await new Promise<void>((answer) => answers.push(answer));
      return reply;
    };
    const state = () => reviews.pull(run(), 'api')?.state;
    const first = reviews.readPulls(run(), 0);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await reviews.changePull(run(), 'api', 'pull.merge');
    expect(state()).toBe('merged');
    answers[0]();
    await first;
    expect(state()).toBe('merged');
    // Two readings can answer in the other order as well.
    const second = reviews.readPulls(run(), 0);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    found = { ...found, state: 'closed' };
    const third = reviews.readPulls(run(), -1);
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]();
    await third;
    answers[1]();
    await second;
    expect(state()).toBe('closed');
  });

  it('says why the pull request of another branch cannot be read', async () => {
    opened = { api: 7 };
    await reviews.readPulls(run());
    // The repository has started again in this run, and nobody knows the new one yet.
    const [api, ...rest] = run().checkouts!;
    const again = { ...run(), checkouts: [{ ...api, branch: 'update/r1-2', pull: 8 }, ...rest] };
    failing = { 'pull api': 'OFFLINE' };
    await reviews.readPulls(again);
    expect(reviews.pull(again, 'api')).toBeUndefined();
    expect(reviews.failure(again, 'api')).toBe('OFFLINE');
  });

  it('keeps what GitHub said last while it does not answer', async () => {
    opened = { api: 7 };
    failing = { 'pull api': 'OFFLINE' };
    await reviews.readPulls(run());
    expect(reviews.failure(run(), 'api')).toBe('OFFLINE');
    expect(reviews.failure(run())).toBe('');
    expect(reviews.pullNumber(run(), 'api')).toBe(7);
    failing = { 'pull api': 'DENIED' };
    await reviews.readPulls(run(), 0);
    expect(reviews.failure(run(), 'api')).toBe('GITHUB_ACCESS');
    failing = {};
    await reviews.readPulls(run(), 0);
    expect(reviews.failure(run(), 'api')).toBe('');
    failing = { 'pull api': 'OFFLINE' };
    await reviews.readPulls(run(), 0);
    expect(reviews.failure(run(), 'api')).toBe('');
    expect(reviews.pull(run(), 'api')?.state).toBe('open');
  });

  it('changes a pull request on GitHub and explains a refusal', async () => {
    opened = { api: 7 };
    const drafted = reviews.changePull(run(), 'api', 'pull.draft');
    expect(reviews.doing(run(), 'api')).toBe('pull.draft');
    expect(await drafted).toMatchObject({ number: 7, draft: true });
    expect(reviews.doing(run(), 'api')).toBeUndefined();
    expect(reviews.pull(run(), 'api')).toMatchObject({ number: 7, draft: true });
    await reviews.changePull(run(), 'api', 'pull.merge');
    expect(reviews.pull(run(), 'api')?.state).toBe('merged');
    expect(calls).toEqual(['draft pull api', 'merge pull api']);
    failing = { 'merge pull api': 'CANCELLED' };
    await expect(reviews.changePull(run(), 'api', 'pull.merge')).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(calls).toHaveLength(2);
    // Another person may have changed it, so its state is read again.
    failing = { 'merge pull api': 'REFUSED' };
    await expect(reviews.changePull(run(), 'api', 'pull.merge')).rejects.toMatchObject({
      code: 'REFUSED',
      message: expect.stringContaining('required checks'),
    });
    expect(calls.at(-1)).toBe('read pull api');
    failing = { 'merge pull api': 'DENIED' };
    await expect(reviews.changePull(run(), 'api', 'pull.merge')).rejects.toMatchObject({
      code: 'GITHUB_ACCESS',
      message: expect.stringContaining('Your GitHub account cannot change this pull request.'),
    });
  });

  it('lets work whose pull request does not stand for it anymore have another one', async () => {
    repos['api'].dirty = false;
    await reviews.load(run());
    const stands = () => reviews.published(run(), reviews.repos(run())[0]);
    expect(stands()).toBe(false);
    opened = { api: 7 };
    // Until GitHub answers, a second one must not be offered.
    expect(stands()).toBe(true);
    for (const [state, headSHA, expected] of [
      ['open', 'aaa', true],
      ['open', 'older', true],
      ['merged', 'aaa', true],
      ['merged', 'older', false],
      ['closed', 'aaa', false],
    ] as const) {
      found = { ...found, state, headSHA };
      await reviews.readPulls(run(), 0);
      expect([state, headSHA, stands()]).toEqual([state, headSHA, expected]);
    }
    // GitHub can merge a commit of its own on top, or leave the branch behind. The core compares the work.
    found = { ...found, state: 'merged', headSHA: 'older', landed: 'aaa' };
    await reviews.readPulls(run(), 0);
    expect(stands()).toBe(true);
    // Work after the merge needs another one.
    Object.assign(repos['api'], { head: 'bbb' });
    revision++;
    await reviews.load(run());
    expect(stands()).toBe(false);
  });

  it('tests only the work that the person sees', async () => {
    const test = () => reviews.test(run(), 'Dev', ['It works', 'It is fast']);
    await reviews.load(run());
    // A terminal can change the work, and the run keeps its revision then.
    repos['api'].head = 'bbb';
    await expect(test()).rejects.toMatchObject({ code: 'STALE' });
    revision++;
    await expect(test()).rejects.toMatchObject({ code: 'STALE' });
    expect(actions()).toEqual([]);
    // Each refusal has brought the present work, so that the next request is about it.
    expect(reviews.repos(run())[0].head).toBe('bbb');
    await test();
    expect(actions()).toEqual(['test api on Dev: It works,It is fast']);
  });

  it('reads the changes for a test that starts before they are on the page', async () => {
    failing = { 'diff api': 'GIT_REQUIRED' };
    await expect(reviews.test(run(), 'Dev', [])).rejects.toMatchObject({
      code: 'GIT_REQUIRED',
      message: expect.stringContaining('The changes did not load.'),
    });
    expect(actions()).toEqual([]);
    failing = {};
    await reviews.test(run(), 'Dev', []);
    expect(calls).toEqual([
      ...['read origins api,docs,web', 'read api', 'read origins api,docs,web', 'read web'],
      'test api on Dev: ',
    ]);
  });

  it.each([
    ['CONFLICT', 'STALE', '', 'This run changed in the meantime, so nothing was started. Look at'],
    ['STALE', 'STALE', '', 'This run changed in the meantime, so nothing was started. Look at'],
    ['DENIED', 'DENIED', '', 'that its AI app is connected and its folders are still there, then'],
    [
      ...(['DENIED', 'DENIED', 'b.PAY-1'] as const),
      'that its AI app is connected, its ticket system is connected, and its folders are still there',
    ],
    ['BUSY', 'BUSY', '', 'This operation is busy'],
  ])('says why the agent did not start after %s', async (code, kept, ticket, why) => {
    const work = { ...run(), ticket };
    const reason = { code: kept, message: expect.stringContaining(why) };
    await reviews.load(work);
    failing = { 'test api': code, 'fix undefined': code };
    await expect(reviews.test(work, 'Dev', [])).rejects.toMatchObject(reason);
    await expect(reviews.repair(work)).rejects.toMatchObject(reason);
    failing = {};
    await reviews.repair(work);
    expect(actions()).toEqual(['fix']);
  });

  it('knows whether the last test was about the present work', async () => {
    expect(reviews.covers(run(), 'Dev')).toBeUndefined();
    tested = ['Dev'];
    await reviews.load(run());
    expect(reviews.covers(run(), 'Dev')).toBe(true);
    expect(reviews.covers(run(), 'Production')).toBe(false);
    // Nobody can tell until the changes of the next turn are there.
    revision++;
    expect(reviews.covers(run(), 'Dev')).toBeUndefined();
    tested = [];
    await reviews.load(run());
    expect(reviews.covers(run(), 'Dev')).toBe(false);
  });

  it('notices work from a terminal after a test, also without a pull request', async () => {
    tested = ['Dev'];
    await reviews.load(run());
    // The core has nothing on record about these commits.
    repos['api'].head = 'bbb';
    tested = [];
    calls = [];
    await reviews.refresh(run());
    expect(calls).toEqual([]);
    const test = { environment: 'Dev', state: 'passed', done: 1, total: 1 } as const;
    await reviews.refresh({ ...run(), test });
    expect(reviews.repos(run())[0].head).toBe('bbb');
    expect(reviews.covers(run(), 'Dev')).toBe(false);
  });

  it('stops a test, which can have ended by itself', async () => {
    expect(await reviews.stopTest(run())).toBe(true);
    failing['stop undefined'] = 'STALE';
    expect(await reviews.stopTest(run())).toBe(false);
    failing['stop undefined'] = 'UNAVAILABLE';
    await expect(reviews.stopTest(run())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('keeps the changes of the runs opened last', async () => {
    const other = (n: number) => ({ ...run(), id: 'run-' + n });
    for (let n = 0; n < 9; n++) await reviews.load(other(n));
    expect(reviews.repos(other(0))).toEqual([]);
    expect(reviews.repos(other(1))).toHaveLength(2);
    // A dropped one is read again when the person returns to it.
    await reviews.load(other(0));
    expect(reviews.repos(other(0))).toHaveLength(2);
  });
});
