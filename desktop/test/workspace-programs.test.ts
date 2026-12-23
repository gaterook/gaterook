import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageBoxOptions } from 'electron';
import { addFolder, GitHubSignIn, installProgram } from '../src/workspace/programs.ts';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';

const offer = { version: '2.56.1', source: 'example.org/git', size: 63_505_301 };

/** A core that answers from a list, and a person who presses the given buttons. */
function setup(answers: Record<string, unknown[]>, ...presses: number[]) {
  const calls: [string, object][] = [];
  const dialogs: MessageBoxOptions[] = [];
  return {
    calls,
    dialogs,
    core: {
      call: async (method: string, input: object) => {
        calls.push([method, input]);
        const answer = answers[method]?.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    ask: async (options: MessageBoxOptions) => {
      dialogs.push(options);
      return { response: presses.shift() ?? 0 };
    },
  };
}
const yes = () => true;
const code = (message: string) => new Error(message);

test('the page can only ask for a program or a sign-in', () => {
  assert(rendererMethods.includes('program.install') && rendererMethods.includes('github.signin'));
  assert(!rendererMethods.some((m) => /^private\.(program|github)\./.test(m)));
});

test('a download needs an answer that names its version, size and source', async () => {
  const wrong = setup({});
  for (const input of [{}, { id: 'curl' }, { id: 'git', url: 'https://example.org' }, { ID: 'git' }])
    await assert.rejects(installProgram(wrong.ask, input, wrong.core, yes), /INVALID_INPUT/);
  assert.deepEqual([wrong.calls, wrong.dialogs], [[], []]);

  const refused = setup({ 'private.program.offer': [offer] }, 0);
  await assert.rejects(installProgram(refused.ask, { id: 'git' }, refused.core, yes), /CANCELLED/);
  assert.deepEqual(refused.calls, [['private.program.offer', { id: 'git' }]]);
  const { message, detail, buttons, defaultId, cancelId } = refused.dialogs[0]!;
  assert.equal(message, 'Download Git for GateRook?');
  assert.match(detail!, /^Git 2\.56\.1, 64 MB, from example\.org\/git\.\n/);
  assert.deepEqual([buttons, defaultId, cancelId], [['Cancel', 'Download'], 0, 0]);

  // One request never has to wait for the whole download.
  const slow = setup(
    { 'private.program.offer': [offer], 'private.program.install': [{ done: false }, { done: true }] },
    1,
  );
  assert.equal(await installProgram(slow.ask, { id: 'gh' }, slow.core, yes), true);
  assert.equal(slow.dialogs[0]!.message, 'Download the GitHub CLI for GateRook?');
  assert.equal(slow.calls.length, 3);

  const damaged = setup(
    { 'private.program.offer': [offer], 'private.program.install': [code('INTEGRITY')] },
    1,
  );
  await assert.rejects(installProgram(damaged.ask, { id: 'git' }, damaged.core, yes), /INTEGRITY/);
  const elsewhere = setup({ 'private.program.offer': [code('INCOMPATIBLE')] });
  await assert.rejects(installProgram(elsewhere.ask, { id: 'git' }, elsewhere.core, yes), /INCOMPATIBLE/);
  assert.equal(elsewhere.dialogs.length, 0);
  // The person installed it in the meantime.
  const there = setup({ 'private.program.offer': [{ ready: true }] });
  assert.equal(await installProgram(there.ask, { id: 'gh' }, there.core, yes), true);
  assert.deepEqual([there.calls.length, there.dialogs.length], [1, 0]);
});

test('a page that left gets no program', async () => {
  let valid = true;
  const { ask, core, calls } = setup({ 'private.program.offer': [offer] }, 1);
  await assert.rejects(
    installProgram(
      async (options) => {
        valid = false;
        return ask(options);
      },
      { id: 'git' },
      core,
      () => valid,
    ),
    /CANCELLED/,
  );
  assert.equal(calls.length, 1);
});

test('a folder is added without a question where Git is no problem', async () => {
  const { ask, core, calls, dialogs } = setup({ 'repository.pick': [{ id: 'one', name: 'notes' }] });
  assert.deepEqual(await addFolder(ask, '/work/notes', core, yes), { id: 'one', name: 'notes' });
  assert.deepEqual([calls, dialogs], [[['repository.pick', { path: '/work/notes' }]], []]);
  const closed = setup({ 'repository.pick': [code('FOLDER_PRIVATE')] });
  await assert.rejects(addFolder(closed.ask, '/work', closed.core, yes), /FOLDER_PRIVATE/);
  assert.equal(closed.dialogs.length, 0);
});

test('a repository without an installed Git leaves the choice to the person', async () => {
  const path = '/work/app';
  const added = { id: 'one', name: 'app' };
  const missing = () => ({
    'repository.pick': [code('GIT_REQUIRED'), added],
    'private.program.offer': [offer],
  });
  const cancelled = setup(missing(), 0);
  await assert.rejects(addFolder(cancelled.ask, path, cancelled.core, yes), /CANCELLED/);
  assert.equal(cancelled.calls.length, 2);
  assert.deepEqual(cancelled.dialogs[0]!.buttons, ['Cancel', 'Add without Git', 'Download Git']);
  assert.match(
    cancelled.dialogs[0]!.detail!,
    /^"\/work\/app"\nGit 2\.56\.1, 64 MB, from example\.org\/git\.\n/,
  );

  const without = setup(missing(), 1);
  assert.equal(await addFolder(without.ask, path, without.core, yes), added);
  assert.deepEqual(without.calls.at(-1), ['repository.pick', { path, withoutGit: true }]);

  const downloaded = setup({ ...missing(), 'private.program.install': [{ done: false }, { done: true }] }, 2);
  assert.equal(await addFolder(downloaded.ask, path, downloaded.core, yes), added);
  assert.deepEqual(downloaded.calls.at(-1), ['repository.pick', { path }]);

  // This system has no build to offer.
  const elsewhere = setup({ ...missing(), 'private.program.offer': [code('INCOMPATIBLE')] }, 1);
  assert.equal(await addFolder(elsewhere.ask, path, elsewhere.core, yes), added);
  assert.deepEqual(elsewhere.dialogs[0]!.buttons, ['Cancel', 'Add without Git']);
});

/** A desk whose waiting box stays open until its signal closes it or the person cancels. */
function desk(first: number) {
  const seen: string[] = [];
  const dialogs: MessageBoxOptions[] = [];
  let cancel = () => {};
  return {
    seen,
    dialogs,
    cancel: () => cancel(),
    tools: {
      ask: (options: MessageBoxOptions) => {
        dialogs.push(options);
        if (dialogs.length === 1) return Promise.resolve({ response: first });
        return new Promise<{ response: number }>((resolve) => {
          cancel = () => resolve({ response: 0 });
          options.signal!.addEventListener('abort', cancel);
        });
      },
      copy: (text: string) => seen.push('copy ' + text),
      open: async (url: string) => void seen.push('open ' + url),
    },
  };
}
const begun = () => ({ 'private.github.begin': [{ code: 'AB12-CD34' }] });

test('a sign-in shows its code, opens only the page of GitHub and ends its question', async () => {
  const { core, calls } = setup({ ...begun(), 'private.github.finish': [{ done: false }, { done: true }] });
  const d = desk(1);
  const signIn = new GitHubSignIn();
  await assert.rejects(signIn.run({ host: 'example.org' }, d.tools, core, yes), /INVALID_INPUT/);
  assert.equal(await signIn.run({}, d.tools, core, yes), true);
  assert.deepEqual(d.seen, ['copy AB12-CD34', 'open https://github.com/login/device']);
  assert.match(d.dialogs[0]!.message, /AB12-CD34/);
  assert.match(d.dialogs[0]!.detail!, /it counts in your terminal too/);
  assert(d.dialogs[1]!.signal!.aborted, 'the waiting box stays open');
  assert.deepEqual(
    calls.map(([method]) => method),
    ['private.github.begin', 'private.github.finish', 'private.github.finish'],
  );
});

test('a sign-in of the own copy says what it can do to another GitHub CLI', async () => {
  const { core } = setup({
    'private.github.begin': [{ code: 'AB12-CD34', own: true }],
    'private.github.finish': [{ done: true }],
  });
  const d = desk(1);
  assert.equal(await new GitHubSignIn().run({}, d.tools, core, yes), true);
  assert.match(
    d.dialogs[0]!.detail!,
    /belongs to GateRook keeps the sign-in\. Another GitHub CLI on this computer may then ask you to sign in again/,
  );
});

test('a sign-in that the person, the page or GitHub ends leaves nothing behind', async () => {
  const refused = setup(begun());
  const no = desk(0);
  await assert.rejects(new GitHubSignIn().run({}, no.tools, refused.core, yes), /CANCELLED/);
  assert.deepEqual([no.seen, refused.calls.at(-1)], [[], ['private.github.cancel', {}]]);

  const missing = setup({ 'private.github.begin': [code('GITHUB_CLI_REQUIRED')] });
  await assert.rejects(new GitHubSignIn().run({}, desk(1).tools, missing.core, yes), /GITHUB_CLI_REQUIRED/);
  assert.equal(missing.calls.length, 1);

  // The person closes the waiting box, or the window goes away, while GitHub waits.
  for (const end of ['box', 'window'] as const) {
    const calls: string[] = [];
    const d = desk(1);
    const signIn = new GitHubSignIn();
    const waiting = Promise.withResolvers<void>();
    const core = {
      call: (method: string, _input: object, signal?: AbortSignal): Promise<unknown> => {
        calls.push(method);
        if (method === 'private.github.begin') return Promise.resolve({ code: 'AB12-CD34' });
        if (method !== 'private.github.finish') return Promise.resolve(true);
        waiting.resolve();
        return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(code('CANCELLED'))));
      },
    };
    const run = signIn.run({}, d.tools, core, yes);
    await waiting.promise;
    await assert.rejects(signIn.run({}, d.tools, core, yes), /BUSY/);
    if (end === 'box') d.cancel();
    else signIn.cancel();
    await assert.rejects(run, /CANCELLED/);
    assert.equal(calls.at(-1), 'private.github.cancel');
    assert(d.dialogs[1]!.signal!.aborted);
  }
});
