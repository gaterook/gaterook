import { describe, expect, it } from 'vitest';
import type { Run } from './model';
import { nextStep, waitsFor } from './next-step';
import type { Pull } from './run-reviews';
import type { RepoChanges } from './run-view';

const run = { id: 'r1', status: 'In review' } as Run;
const HEAD = '0f3c9d2b7a6e';
const repo = (name: string, over: Partial<RepoChanges> = {}): RepoChanges => ({
  id: name,
  name,
  base: 'main',
  branch: 'update/r1',
  head: HEAD,
  direct: false,
  merged: false,
  dirty: false,
  digest: 'd-' + name,
  truncated: false,
  patch: '',
  files: [],
  github: true,
  ...over,
});
const pull = (over: Partial<Pull> = {}): Pull => ({
  number: 7,
  state: 'open',
  url: 'https://github.example/acme/api/pull/7',
  title: 'Show the refund reason',
  body: '',
  draft: false,
  scope: 'acme/api',
  account: '@alex',
  head: 'update/r1',
  headSHA: HEAD,
  base: 'main',
  pushable: true,
  ...over,
});
const merged = { state: 'merged', landed: HEAD } as const;
interface Known {
  readonly pulls?: Readonly<Record<string, Pull>>;
  /** Pull requests that nobody has read yet. */
  readonly numbers?: Readonly<Record<string, number>>;
  readonly unread?: readonly string[];
  readonly failed?: boolean;
}
const stepOf = (repos: readonly RepoChanges[], known: Known = {}, of: Run = run) =>
  nextStep(of, {
    repos: () => repos,
    unread: () => known.unread ?? [],
    pull: (_, folder) => known.pulls?.[folder],
    pullNumber: (_, folder) => known.pulls?.[folder]?.number ?? known.numbers?.[folder],
    failure: () => (known.failed ? 'OFFLINE' : ''),
  });

describe('Next step of finished work', () => {
  const api = [repo('api')];
  it.each<[when: string, repos: RepoChanges[], known: Known, stage: string, note: string]>([
    ['nobody has the work', api, {}, 'create', ''],
    ['nothing is committed', [repo('api', { dirty: true })], {}, 'create', ''],
    ['GitHub can merge it', api, { pulls: { api: pull() } }, 'merge', ''],
    ['GitHub has not answered', api, { numbers: { api: 7 } }, 'reading', ''],
    [
      'GitHub cannot be read',
      api,
      { numbers: { api: 7 }, failed: true },
      'view',
      'GateRook could not read PR #7 on GitHub.',
    ],
    [
      'the pull request is a draft',
      api,
      { pulls: { api: pull({ draft: true, waits: ['unknown'] }) } },
      'view',
      'PR #7 is a draft. Mark it as ready on GitHub before merging.',
    ],
    [
      'required checks run',
      api,
      { pulls: { api: pull({ waits: ['checks'], running: 2 }) } },
      'view',
      'PR #7 can’t be merged yet: 2 checks are still running on GitHub.',
    ],
    [
      'only optional checks run',
      api,
      { pulls: { api: pull({ running: 1, failed: 2 }) } },
      'merge',
      '1 check is still running on GitHub and 2 checks failed on GitHub.',
    ],
    [
      'the run has new commits',
      [repo('api', { head: 'fe12dc34ba56' })],
      { pulls: { api: pull({ waits: ['checks'], running: 1 }) } },
      'update',
      'PR #7 doesn’t have the latest changes yet.',
    ],
    [
      'a file is not committed',
      [repo('api', { dirty: true })],
      { pulls: { api: pull() } },
      'update',
      'PR #7 doesn’t have the latest changes yet.',
    ],
    [
      'GitHub has other commits',
      [repo('api', { head: 'fe12dc34ba56' })],
      { pulls: { api: pull({ ahead: true }) } },
      'view',
      'This PR has commits that this run does not have. Pull them in its worktree first.',
    ],
    [
      'only the person can push',
      [repo('api', { head: 'fe12dc34ba56' })],
      { pulls: { api: pull({ pushable: false }) } },
      'view',
      'This run has new commits. Without a sign-in in the GitHub CLI, push the branch yourself.',
    ],
    [
      'the pull request was closed',
      api,
      { pulls: { api: pull({ state: 'closed' }) } },
      'create',
      '',
    ],
    ['it is merged', api, { pulls: { api: pull(merged) } }, 'merged', 'PR #7 is merged into main.'],
    [
      'it was merged before GitHub answers now',
      [repo('api', { landed: true, done: true })],
      { numbers: { api: 7 } },
      'merged',
      'PR #7 is merged into main.',
    ],
    [
      'it was merged without the newest commit',
      [repo('api', { head: 'fe12dc34ba56' })],
      { pulls: { api: pull(merged) } },
      'create',
      '',
    ],
    [
      'it was merged before a file changed',
      [repo('api', { dirty: true })],
      { pulls: { api: pull(merged) } },
      'create',
      '',
    ],
    [
      'a local branch has the work and GitHub does not',
      [repo('api', { merged: true })],
      {},
      'create',
      '',
    ],
    ['nobody can use GitHub', [repo('api', { github: false })], {}, 'local', ''],
    [
      'a local branch has the work and nobody can use GitHub',
      [repo('api', { github: false, merged: true, done: true })],
      {},
      'merged',
      '',
    ],
    ['the edits are direct', [repo('api', { direct: true, github: false })], {}, 'none', ''],
    // The agent does not need the page to show what it merges.
    ['the change was cut', [repo('api', { truncated: true })], {}, 'local', ''],
    [
      'the change was cut and a local branch has it',
      [repo('api', { truncated: true, merged: true })],
      {},
      'none',
      'GateRook cannot check these changes here. Finish them in your Git client.',
    ],
    ['nothing changed', [], {}, 'none', ''],
  ])('knows the stage when %s', (_when, repos, known, stage, note) => {
    expect(stepOf(repos, known)).toMatchObject({ stage, note });
  });

  it.each<[when: string, repos: RepoChanges[], known: Known, stage: string, note: string]>([
    ['none has a pull request', [repo('api'), repo('web')], {}, 'create', ''],
    [
      'one has a pull request',
      [repo('api'), repo('web')],
      { pulls: { api: pull() } },
      'several',
      '',
    ],
    [
      'one is merged',
      [repo('api'), repo('web')],
      { pulls: { api: pull(merged), web: pull({ number: 8 }) } },
      'several',
      '1 of 2 PRs merged.',
    ],
    [
      'one is merged and the other has new work',
      [repo('api'), repo('web', { dirty: true })],
      { pulls: { api: pull(merged), web: pull({ number: 8 }) } },
      'several',
      '1 of 2 PRs merged. PR #8 doesn’t have the latest changes yet.',
    ],
    [
      'only one has new work',
      [repo('api', { head: 'fe12dc34ba56' }), repo('web')],
      { pulls: { api: pull(), web: pull({ number: 8 }) } },
      'several',
      'PR #7 doesn’t have the latest changes yet.',
    ],
    [
      'both have new work and the same number',
      [repo('api', { dirty: true }), repo('web', { dirty: true })],
      { pulls: { api: pull(), web: pull() } },
      'several',
      'PR #7 in api and PR #7 in web don’t have the latest changes yet.',
    ],
    [
      'GitHub has other commits of one',
      [repo('api', { head: 'fe12dc34ba56' }), repo('web', { dirty: true })],
      { pulls: { api: pull({ ahead: true }), web: pull({ number: 8 }) } },
      'several',
      'PR #8 doesn’t have the latest changes yet. PR #7 has commits that this run does not have.',
    ],
    [
      'GitHub has other commits of both',
      [repo('api', { head: 'fe12dc34ba56' }), repo('web', { head: 'fe12dc34ba56' })],
      { pulls: { api: pull({ ahead: true }), web: pull({ number: 8, ahead: true }) } },
      'several',
      'PR #7 and PR #8 have commits that this run does not have.',
    ],
    [
      'both are merged',
      [repo('api'), repo('web')],
      { pulls: { api: pull(merged), web: pull({ ...merged, number: 8 }) } },
      'merged',
      'PR #7 and PR #8 are merged.',
    ],
    [
      'the other one has the work in a local branch',
      [repo('api'), repo('web', { github: false, merged: true, done: true })],
      { pulls: { api: pull() } },
      'merge',
      '',
    ],
    [
      'the other one is not on GitHub',
      [repo('api'), repo('web', { github: false })],
      { pulls: { api: pull(merged) } },
      'local',
      'PR #7 is merged into main.',
    ],
    [
      'the other one has direct edits',
      [repo('api'), repo('web', { direct: true, github: false })],
      { pulls: { api: pull() } },
      'merge',
      '',
    ],
    [
      'only direct edits are left',
      [repo('api'), repo('web', { direct: true, github: false })],
      { pulls: { api: pull(merged) } },
      'none',
      'PR #7 is merged into main.',
    ],
  ])('counts several repositories when %s', (_when, repos, known, stage, note) => {
    expect(stepOf(repos, known)).toMatchObject({ stage, note });
  });

  it('names a pull request only when the next step is about it', () => {
    const web = repo('web', { github: false });
    const { stage, work } = stepOf([repo('api'), web], { pulls: { api: pull(merged) } });
    expect([stage, work]).toEqual(['local', undefined]);
    expect(stepOf([repo('api')], { pulls: { api: pull() } }).work?.number).toBe(7);
  });

  it('leads back to the repositories that left the run', () => {
    const gone = { removed: true };
    expect(stepOf([repo('api', gone), repo('web')])).toMatchObject({
      stage: 'away',
      note: 'Add api back to the run to finish its changes.',
      back: ['api'],
      merges: [{ name: 'web' }],
    });
    expect(
      stepOf([repo('api', gone), repo('web', gone)], { pulls: { api: pull() } }),
    ).toMatchObject({
      stage: 'several',
      note: 'Add api and web back to the run to finish their changes.',
    });
    expect(stepOf([], { unread: ['docs'] })).toMatchObject({
      stage: 'away',
      note: 'The changes in docs cannot be read. Add it back to the run to finish them.',
      back: ['docs'],
    });
    // Work that can go on does not wait for them.
    expect(stepOf([repo('api')], { unread: ['docs', 'web'] })).toMatchObject({
      stage: 'create',
      note: 'The changes in docs and web cannot be read. Add them back to the run to finish them.',
    });
    // GitHub has all the work of this one.
    expect(stepOf([repo('api', gone)], { pulls: { api: pull(merged) } })).toMatchObject({
      stage: 'merged',
      back: [],
    });
  });

  it('offers a merge on this computer until the branch that the run started from has the work', () => {
    const mergeable = (over: Partial<RepoChanges>, known?: Known) =>
      stepOf([repo('api', over)], known).merges.length > 0;
    expect(mergeable({})).toBe(true);
    expect(mergeable({ merged: true, into: 'develop', github: false, done: true })).toBe(true);
    expect(mergeable({ merged: true, into: 'main' })).toBe(false);
    // The agent also merges what the page cannot show.
    expect(mergeable({ truncated: true })).toBe(true);
    expect(mergeable({ removed: true })).toBe(false);
    expect(mergeable({ direct: true, github: false })).toBe(false);
    expect(mergeable({}, { pulls: { api: pull(merged) } })).toBe(false);
  });

  it('says in words what GitHub still wants', () => {
    const words = (over: Partial<Pull>) => waitsFor(pull(over));
    expect(words({})).toBe('');
    expect(words({ waits: ['failed', 'review'], failed: 1 })).toBe(
      '1 check failed on GitHub and it needs an approving review',
    );
    expect(words({ waits: ['changes'] })).toBe('a reviewer asked for changes');
    expect(words({ waits: ['conflicts'] })).toBe('it has conflicts with main');
    expect(words({ waits: ['behind'] })).toBe('it needs the latest commits of main first');
    expect(words({ waits: ['unknown'] })).toBe('GitHub is still checking it');
    // A newer core can know more reasons than this window.
    expect(words({ waits: ['queue'] })).toBe('the rules of its repository do not allow it');
  });
});
