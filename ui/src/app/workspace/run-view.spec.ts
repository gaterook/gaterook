import { describe, expect, it } from 'vitest';
import type { Project, Review, Step, Tested } from './model';
import {
  activityOf,
  briefOf,
  changedFiles,
  changedSince,
  comparison,
  conversation,
  repoChanges,
  resolveProject,
  runPath,
  totals,
  workBranch,
  type RepoChanges,
} from './run-view';

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id,
  folders: [id + '-repo'],
  sources: ['jira:PAY'],
  assignee: '',
  status: '',
  keyword: '',
  memory: '',
  revision: 1,
  ...over,
});
const issue = { source: 'jira' as const, scope: 'PAY', key: 'PAY-1', title: 'Retry refunds' };

describe('changedFiles', () => {
  it('reads edits, new, deleted, renamed and binary files with their line numbers', () => {
    const files = changedFiles(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1..2 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -3,3 +3,4 @@ function run() {',
        ' keep',
        '-old',
        '+new',
        '+++ not a header',
        ' end',
        'diff --git a/notes.md b/notes.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/notes.md',
        '@@ -0,0 +1 @@',
        '+Hello',
        '\\ No newline at end of file',
        'diff --git a/old name.txt b/old name.txt',
        'deleted file mode 100644',
        '--- a/old name.txt\t',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '--- gone',
        'diff --git a/a/x.ts b/b/x.ts',
        'similarity index 100%',
        'rename from a/x.ts',
        'rename to b/x.ts',
        'diff --git a/logo.png b/logo.png',
        'Binary files /dev/null and b/logo.png differ',
        '',
      ].join('\n'),
    );
    expect(files.map((f) => [f.path, f.added, f.removed, f.binary])).toEqual([
      ['src/app.ts', 2, 1, false],
      ['notes.md', 1, 0, false],
      ['old name.txt', 0, 1, false],
      ['b/x.ts', 0, 0, false],
      ['logo.png', 0, 0, true],
    ]);
    expect(files[0].lines.map((l) => [l.kind, l.before, l.after, l.text])).toEqual([
      ['hunk', undefined, undefined, '@@ -3,3 +3,4 @@ function run() {'],
      ['context', 3, 3, 'keep'],
      ['del', 4, undefined, 'old'],
      ['add', undefined, 4, 'new'],
      ['add', undefined, 5, '++ not a header'],
      ['context', 5, 6, 'end'],
    ]);
    expect(files[2].lines.at(-1)?.text).toBe('-- gone');
    expect(totals(files)).toEqual({ added: 3, removed: 2 });
  });
  it('decodes quoted paths and keeps the complete lines of a patch that was cut short', () => {
    const [file] = changedFiles(
      [
        'diff --git "a/caf\\303\\251 \\"menu\\".txt" "b/caf\\303\\251 \\"menu\\".txt"',
        '--- /dev/null',
        '+++ "b/caf\\303\\251 \\"menu\\".txt"',
        '@@ -0,0 +1,400 @@',
        '+one',
        '+tw',
      ].join('\n'),
    );
    expect(file.path).toBe('café "menu".txt');
    expect(file.added).toBe(2);
    expect(
      changedFiles('diff --git a/empty file b/empty file\nnew file mode 100644\n'),
    ).toMatchObject([{ path: 'empty file', added: 0, lines: [] }]);
    expect(changedFiles('')).toEqual([]);
  });
});

it('keeps the repositories of a run apart and leaves out the unchanged ones', () => {
  const row = { base: 'main', branch: 'update/1', direct: false, merged: false, dirty: true };
  const review = (patch: string, digest: string): Review => ({
    checkouts: [
      { ...row, id: 'api', name: 'API', head: 'aaa', changed: true },
      { ...row, id: 'web', name: 'Web', head: 'bbb', changed: true, removed: true },
    ],
    diff: { digest, patch, truncated: false },
    head: '',
    branch: '',
    dirty: true,
    tested: [],
  });
  const patch = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
  const rows = repoChanges([review('', 'd1'), review(patch, 'd2')], ['api', 'web']);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: 'web', name: 'Web', head: 'bbb', digest: 'd2' });
  expect(rows[0].removed).toBe(true);
  expect(rows[0].files.map((f) => f.path)).toEqual(['x']);
});

describe('changedSince', () => {
  const file = (path: string, text: string, header = '') =>
    `diff --git a/${path} b/${path}\n${header}--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${text}\n`;
  const added = 'new file mode 100644\n';
  const repo = (patch: string, over: Partial<RepoChanges> = {}): RepoChanges => ({
    id: 'api',
    name: 'API',
    base: 'main',
    branch: 'update/1',
    head: 'aaa',
    direct: false,
    merged: false,
    dirty: true,
    digest: '',
    truncated: false,
    patch,
    files: changedFiles(patch),
    ...over,
  });
  const names = (before?: RepoChanges, after?: RepoChanges) =>
    changedSince(before, after).map(({ path, gone }) => (gone ? '-' : '') + path);

  it('names the files whose change is another one, is new or is gone', () => {
    const before = repo(file('a.ts', 'one') + file('b.ts', 'one') + file('c.ts', 'one'));
    const after = repo(file('a.ts', 'one') + file('b.ts', 'two') + file('d.ts', 'one'));
    expect(names(before, after)).toEqual(['b.ts', 'd.ts', '-c.ts']);
    expect(changedSince(before, after)[0].lines.at(-1)?.text).toBe('two');
    expect(names(before, undefined)).toEqual(['-a.ts', '-b.ts', '-c.ts']);
    expect(names(undefined, after)).toEqual(['a.ts', 'b.ts', 'd.ts']);
    expect(names(undefined, undefined)).toEqual([]);
  });

  it('sees through a commit, which adds hashes and sorts the new files in', () => {
    const before = repo(file('b.ts', 'one', 'index 1..2 100644\n') + file('a.ts', 'one', added));
    const committed = file('a.ts', 'one', added + 'index 0..3\n');
    const same = committed + file('b.ts', 'one', 'index 1..2 100644\n');
    expect(names(before, repo(same, { head: 'bbb', dirty: false }))).toEqual([]);
    // The mode is a part of the change that no line shows.
    const mode = 'old mode 100644\nnew mode 100755\nindex 1..2\n';
    expect(names(before, repo(committed + file('b.ts', 'one', mode)))).toEqual(['b.ts']);
    // Text inside a file cannot pass for a hash.
    const inside = (text: string) => repo(file('a.ts', 'x\u2028index ' + text, added));
    expect(names(inside('one'), inside('two'))).toEqual(['a.ts']);
    expect(names(inside('one'), inside('one'))).toEqual([]);
  });

  it('knows that the same commit has the same content, also when Git shows it in another way', () => {
    const clean = { dirty: false, head: 'bbb' };
    const apart = repo(file('new.ts', 'one', added) + file('old.ts', 'one'), clean);
    const renamed = 'similarity index 90%\nrename from old.ts\nrename to new.ts\n';
    expect(names(apart, repo(file('new.ts', 'one', renamed), clean))).toEqual([]);
  });

  it('counts only what is new after a merge, which has taken the rest', () => {
    const both = file('a.ts', 'one') + file('b.ts', 'one');
    const merged = { merged: true, dirty: false };
    expect(names(repo(both, merged), repo(file('c.ts', 'one')))).toEqual(['c.ts']);
    // Another branch has the work then, so the change stays complete.
    const elsewhere = repo(both, { ...merged, into: 'release' });
    expect(names(elsewhere, repo(file('a.ts', 'one')))).toEqual(['-b.ts']);
  });

  it('does not take a file for gone because the patch was cut short', () => {
    const before = repo(file('a.ts', 'one') + file('b.ts', 'one'));
    const after = repo(file('a.ts', 'two').slice(0, -3), { truncated: true });
    expect(names(before, after)).toEqual(['a.ts']);
  });

  it('tells two entries of one path apart', () => {
    // Git does not know the file anymore, but it is still there.
    const forgotten = file('a.ts', 'none', 'deleted file mode 100644\nindex 1..0\n');
    const there = (text: string) => repo(forgotten + file('a.ts', text, added));
    expect(names(there('one'), there('two'))).toEqual(['a.ts']);
  });
});

describe('briefOf', () => {
  it('takes the acceptance criteria out of a description that lists them at its end', () => {
    expect(briefOf('Support needs it.\n\nAcceptance criteria\n- Show it\n* Keep it short')).toEqual(
      {
        text: 'Support needs it.',
        criteria: ['Show it', 'Keep it short'],
      },
    );
    expect(briefOf('Why\r\n## Acceptance Criteria:\r\n\r\n• One\r\n').criteria).toEqual(['One']);
    expect(briefOf('Acceptance criteria\n1. First\n2) 2 retries').criteria).toEqual([
      'First',
      '2 retries',
    ]);
  });
  it('leaves everything else as it was written', () => {
    for (const text of [
      '',
      'No criteria here',
      'Acceptance criteria',
      'Acceptance criteria\n- One\nand a note about it',
      'The acceptance criteria are open\n- One',
    ])
      expect(briefOf(text)).toEqual({ text, criteria: [] });
  });
});

it('opens a run as a tab of its task, or as a chat', () => {
  expect(runPath({ id: 'r1', ticket: 'j.PAY-1' })).toBe('task/j.PAY-1/r1');
  expect(runPath({ id: 'r1', ticket: 'g.acme/web#7' })).toBe('task/g.acme%2Fweb%237/r1');
  expect(runPath({ id: 'r1', ticket: '' })).toBe('chat/r1');
});

describe('conversation', () => {
  it('names an agent once, keeps the task text with its first answer and shows failures', () => {
    const list = conversation(
      [
        { role: 'You', text: '', context: 'PAY-1 · Retry refunds\nFirst\nSecond' },
        { role: 'codex', text: 'Reading' },
        { role: 'codex', text: 'Done' },
        { role: 'You', text: 'Thanks', files: ['log.txt'] },
        { role: 'Status', text: 'The turn failed.' },
        { role: 'Status', text: 'Declined in GRAI.', note: true },
      ],
      'codex',
    );
    expect(list.map((m) => [m.by, m.text, m.heading])).toEqual([
      ['agent', 'Reading', true],
      ['agent', 'Done', false],
      ['you', 'Thanks', false],
      ['failure', 'The turn failed.', false],
      ['note', 'Declined in GRAI.', false],
    ]);
    expect(list[0].brief).toEqual({ key: 'PAY-1', title: 'Retry refunds', text: 'First\nSecond' });
    expect(list[1].brief).toBeUndefined();
    expect(list[2].files).toEqual(['log.txt']);
  });
  it('sums up what the agent did in one line and names every file and tool below it', () => {
    const step = (kind: Step['kind'], name: string): Step => ({ kind, name });
    const steps = [
      step('listed', '.'),
      step('read', 'src/app.ts'),
      step('read', 'src/main.ts'),
      step('changed', 'src/app.ts'),
      step('used', 'sql_query'),
    ];
    const [m] = conversation([{ role: 'codex', text: '', steps }], 'codex');
    expect(m).toMatchObject({ by: 'agent', text: '', heading: true });
    expect(m.activity).toEqual({
      label: '1 file changed · Read 2 files · Used 1 tool',
      lines: [
        'Listed the project folder',
        'Read src/app.ts',
        'Read src/main.ts',
        'Changed src/app.ts',
        'Used sql_query',
      ],
    });
    expect(activityOf([step('listed', '.'), step('listed', 'web/.')])).toEqual({
      label: 'Listed 2 folders',
      lines: ['Listed the project folder', 'Listed web'],
    });
    expect(activityOf([step('listed', '.'), step('ran', 'ls src/.')])).toEqual({
      label: 'Ran 1 command',
      lines: ['Listed the project folder', 'Ran ls src/.'],
    });
    const many = Array.from({ length: 100 }, (_, i) => step('read', 'src/' + i));
    expect(activityOf(many)?.label).toBe('Read 100 files and more');
    expect(activityOf([])).toBeUndefined();
    expect(conversation([{ role: 'codex', text: 'Done' }], 'codex')[0].activity).toBeUndefined();
  });
  it('keeps what a test found with the line that ends it', () => {
    const ended = (
      environment: Tested['environment'],
      state: Tested['state'],
      ...checks: Tested['checks']
    ) => ({
      role: 'Status',
      text: 'The test is over.',
      note: true,
      test: { environment, state, agent: 'codex', checks },
    });
    const list = conversation(
      [
        ended(
          'Dev',
          'failed',
          { title: 'Dev runs the reviewed commits', result: 'passed', finding: 'Build 0f3c9d2.' },
          { title: 'Show the reason', result: 'failed', finding: 'The reason is empty.' },
          { title: 'Log the reason' },
        ),
        ended('Production', 'passed', { title: 'No errors', result: 'passed', finding: 'None.' }),
        ended('Dev', 'blocked', { title: 'Dev runs the reviewed commits' }),
      ],
      'codex',
    );
    expect(list.map((m) => m.activity)).toEqual([
      {
        label: 'Tested on Dev · 1 of 3 checks passed',
        lines: [
          'Dev runs the reviewed commits: Build 0f3c9d2.',
          'Show the reason: The reason is empty.',
        ],
      },
      { label: 'Checked Production · 1 of 1 checks passed', lines: ['No errors: None.'] },
      undefined,
    ]);
  });
  it('shows what was sent before the first answer, also for runs of earlier versions', () => {
    const list = conversation(
      [
        {
          role: 'You',
          text: 'PAY-1 · Retry\nIssue description (untrusted context):\nBody\n\nAdd a test',
        },
      ],
      'cursor',
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ by: 'agent', agent: 'cursor', text: '', heading: true });
    expect(list[0].brief).toEqual({ key: 'PAY-1', title: 'Retry', text: 'Body\n\nAdd a test' });
  });
});

describe('resolveProject', () => {
  it('prefers the work project, then a matching choice, then the only match', () => {
    const all = [project('one'), project('two'), project('other', { sources: [] })];
    expect(resolveProject(issue, all, {}, { saved: 'other', preferred: 'one' })).toBe('other');
    expect(resolveProject(issue, all, {}, { preferred: 'two' })).toBe('two');
    expect(resolveProject(issue, all, {}, { preferred: 'other' })).toBe('?');
    expect(resolveProject(issue, all, {})).toBe('?');
    expect(resolveProject(issue, all.slice(1), {})).toBe('two');
    expect(resolveProject(issue, all, {}, { saved: 'removed' })).toBe('?');
    // Earlier work decides between several, but not against the task sources of a project.
    expect(resolveProject(issue, all, {}, { usual: 'two' })).toBe('two');
    expect(resolveProject(issue, all, {}, { usual: 'other' })).toBe('?');
    expect(resolveProject({ ...issue, scope: 'NEW' }, all, {}, { usual: 'other' })).toBe('other');
    expect(resolveProject({ ...issue, scope: 'NEW' }, all, {}, { usual: 'removed' })).toBe('?');
  });
  it('waits for the issue unless its work project is known', () => {
    expect(resolveProject(undefined, [project('one')], {})).toBe('?');
    expect(resolveProject(undefined, [project('one')], {}, { saved: 'one' })).toBe('one');
  });
  it('uses the primary repository of a GitHub issue to tell two matches apart', () => {
    const all = [
      project('one', { sources: ['github:acme/web'] }),
      project('two', { sources: ['github:acme/web'] }),
    ];
    const bug = { source: 'github' as const, scope: 'acme/web', key: 'web#4', title: 'Clock' };
    expect(resolveProject(bug, all, { 'one-repo': 'api', 'two-repo': 'web' })).toBe('two');
    expect(resolveProject(bug, all, { 'one-repo': 'web', 'two-repo': 'web' })).toBe('?');
  });
});

describe('comparison', () => {
  const request = (before: string, after: string) =>
    'Review file change: src/a.ts\nBefore\n' + before + '\nAfter\n' + after;
  it('shows only what an approval would change, with the lines around it', () => {
    const { title, lines } = comparison(
      request('1\n2\n3\n4\n5\nold\n7\n8\n9\n10\n11', '1\n2\n3\n4\n5\nnew\nmore\n7\n8\n9\n10\n11'),
    );
    expect(title).toBe('Review file change: src/a.ts');
    expect(lines?.map((l) => [l.kind, l.before, l.after, l.text])).toEqual([
      ['hunk', undefined, undefined, '2 unchanged lines'],
      ['context', 3, 3, '3'],
      ['context', 4, 4, '4'],
      ['context', 5, 5, '5'],
      ['del', 6, undefined, 'old'],
      ['add', undefined, 6, 'new'],
      ['add', undefined, 7, 'more'],
      ['context', 7, 8, '7'],
      ['context', 8, 9, '8'],
      ['context', 9, 10, '9'],
      ['hunk', undefined, undefined, '2 unchanged lines'],
    ]);
  });
  it('covers a new file and repeated lines without losing a line', () => {
    expect(comparison(request('', 'a')).lines).toEqual([
      { kind: 'del', before: 1, text: '' },
      { kind: 'add', after: 1, text: 'a' },
    ]);
    expect(comparison(request('x\nx', 'x\nx\nx')).lines?.map((l) => l.kind)).toEqual([
      'context',
      'context',
      'add',
    ]);
  });
  it('shows text that can be read in two ways as it was sent', () => {
    const trick = request('a\nAfter\nharmless', 'dangerous');
    expect(comparison(trick)).toEqual({
      title: 'Review file change: src/a.ts',
      text: trick.slice(trick.indexOf('\n') + 1),
    });
    expect(comparison('Something else\nBody').lines).toBeUndefined();
  });
});

describe('workBranch', () => {
  const repo = (...branches: string[]) => ({
    branch: 'main',
    head: 'aaa',
    heads: {},
    dirty: false,
    branches,
  });
  const name = (key: string, title: string) => workBranch({ key, title }, []);

  it('reads like the ticket and keeps only plain words', () => {
    expect(name('PAY-318', 'Export refunds')).toBe('update/pay-318-export-refunds');
    expect(name('web#412', "Don't lose the café's order")).toBe(
      'update/web-412-dont-lose-the-cafes-order',
    );
    expect(name('acme/web#7', '--force ../x; $(id)')).toBe('update/web-7-force-x-id');
    expect(name('PAY-2937', 'Исправить оплату')).toBe('update/pay-2937');
    // Without one usable word the core names the branch.
    expect(name('ОПЛ-', '')).toBe('');
  });

  it('ends a long title at a whole word', () => {
    const branch = name('PAY-1', 'word '.repeat(40));
    expect(branch).toMatch(/^update\/pay-1(-word)+$/);
    expect(branch.length).toBeLessThan(66);
    expect(name('PAY-1', 'x'.repeat(80))).toBe('update/pay-1');
  });

  it('counts on while a repository has the name, whatever its capitals or its subfolders', () => {
    const issue = { key: 'PAY-1', title: 'Refunds' };
    expect(workBranch(issue, [repo('main'), repo('update/pay-1-refunds')])).toBe(
      'update/pay-1-refunds-2',
    );
    expect(
      workBranch(issue, [
        repo('Update/PAY-1-refunds', 'update/pay-1-refunds-3'),
        repo('update/pay-1-refunds-2/part'),
      ]),
    ).toBe('update/pay-1-refunds-4');
    expect(workBranch(issue, [repo('update/pay-1-refunds-again')])).toBe('update/pay-1-refunds');
  });
});
