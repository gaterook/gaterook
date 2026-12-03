import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CoreEndpoint } from '../src/main/proxy.ts';
import { chatLinkPage, developmentCompareUrl, developmentRunId, developmentTrackerLink, httpsPage, openChatLink,
  openInApps, openWorktree, start, trackerConnectionId, type OpenWorktreeDeps } from '../src/main/development-runs.ts';

const RUN = 'dr_abc123def456';
const LOCAL = 'C:\\Users\\example\\AppData\\Local';
const WINDOWS = { LOCALAPPDATA: LOCAL, ProgramFiles: 'C:\\Program Files' };
const present = (...files: string[]) => (file: string): Promise<boolean> => Promise.resolve(files.includes(file));

test('only run ids the core makes are accepted', () => {
  assert.equal(developmentRunId(RUN), RUN);
  for (const id of ['dr_ABC123DEF456', 'dr_abc123def45', 'dr_abc123def4567', 'dsi_abc123def456', 'dr_../abc12345',
    `../${RUN}`, `${RUN}\n`, null, 7]) {
    assert.equal(developmentRunId(id), null, String(id));
  }
});

test('the apps offered are the editors found here, a terminal and the file manager', async () => {
  assert.deepEqual(await openInApps({ platform: 'darwin', home: '/Users/example', env: {},
    exists: present('/Applications/Cursor.app', '/Users/example/Applications/Zed.app') }), [
    { id: 'cursor', name: 'Cursor' }, { id: 'zed', name: 'Zed' }, { id: 'terminal', name: 'Terminal' },
    { id: 'files', name: 'Finder' }]);
  assert.deepEqual(await openInApps({ platform: 'win32', env: WINDOWS, exists: present('C:\\Program Files\\Microsoft VS Code\\Code.exe',
    `${LOCAL}\\Programs\\Windsurf\\Windsurf.exe`, `${LOCAL}\\Microsoft\\WindowsApps\\wt.exe`) }), [
    { id: 'vscode', name: 'VS Code' }, { id: 'windsurf', name: 'Windsurf' }, { id: 'terminal', name: 'Terminal' },
    { id: 'files', name: 'File Explorer' }]);
  // Windows Terminal and the editors are looked for only under an absolute folder.
  assert.deepEqual(await openInApps({ platform: 'win32', env: { LOCALAPPDATA: 'AppData\\Local' },
    exists: present('AppData\\Local\\Microsoft\\WindowsApps\\wt.exe', 'AppData\\Local\\Programs\\cursor\\Cursor.exe') }),
  [{ id: 'files', name: 'File Explorer' }]);
  assert.deepEqual(await openInApps({ platform: 'linux', env: { PATH: '/usr/local/bin:bin:/usr/bin' },
    exists: present('/usr/bin/code', '/usr/bin/zeditor', '/usr/bin/xterm', 'bin/cursor', 'bin/x-terminal-emulator') }), [
    { id: 'vscode', name: 'VS Code' }, { id: 'zed', name: 'Zed' }, { id: 'terminal', name: 'Terminal' },
    { id: 'files', name: 'Files' }]);
});

/** A project folder with a run's worktree, a file and nothing else in its `.worktrees`. */
async function project(t: TestContext) {
  // Real, as the core names worktrees (the temporary folder is behind a link on macOS).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gw-runs-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktrees = join(root, 'project', '.worktrees');
  await mkdir(join(worktrees, 'pay-311'), { recursive: true });
  await writeFile(join(worktrees, 'notes.md'), 'notes');
  return { root, worktrees, worktree: join(worktrees, 'pay-311') };
}

/** A core that answers the routes of runs and connections with `body` (or a problem), and records the paths main asked for. */
async function fakeCore(t: TestContext, body: unknown, status = 200) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? '');
    res.setHeader('X-Gateway-Instance', 'development-test');
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = req.url?.startsWith('/internal/development-') ? status : 404;
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const core: CoreEndpoint = { port: (server.address() as { port: number }).port,
    launchSecret: Buffer.alloc(32, 1).toString('base64url'), instanceNonce: 'development-test' };
  return { core, calls };
}

/** Records what would start or open instead of starting it. */
function recorder(host: Omit<OpenWorktreeDeps, 'openPath'>) {
  const started: unknown[][] = [];
  const opened: string[] = [];
  const deps: OpenWorktreeDeps = { ...host,
    openPath: (dir) => { opened.push(dir); return Promise.resolve(''); },
    start: (...args) => { started.push(args); return Promise.resolve(true); } };
  return { deps, started, opened };
}

test('a worktree opens in the chosen app from an argument array', async (t) => {
  const { worktree } = await project(t);
  const { core, calls } = await fakeCore(t, { path: worktree });
  const mac = recorder({ platform: 'darwin', home: '/Users/example', env: {}, exists: present('/Users/example/Applications/Cursor.app') });
  await openWorktree(core, RUN, 'cursor', mac.deps);
  await openWorktree(core, RUN, 'terminal', mac.deps);
  await openWorktree(core, RUN, 'files', mac.deps);
  assert.deepEqual(mac.started, [
    ['/usr/bin/open', ['-a', '/Users/example/Applications/Cursor.app', worktree], undefined],
    ['/usr/bin/open', ['-a', 'Terminal', worktree], undefined],
  ]);
  assert.deepEqual(mac.opened, [worktree]);
  const win = recorder({ platform: 'win32', env: WINDOWS,
    exists: present('C:\\Program Files\\Microsoft VS Code\\Code.exe', `${LOCAL}\\Microsoft\\WindowsApps\\wt.exe`) });
  await openWorktree(core, RUN, 'vscode', win.deps);
  await openWorktree(core, RUN, 'terminal', win.deps);
  // A terminal starts in the folder: it never reads the folder from its command line.
  assert.deepEqual(win.started, [
    ['C:\\Program Files\\Microsoft VS Code\\Code.exe', [worktree], undefined],
    [`${LOCAL}\\Microsoft\\WindowsApps\\wt.exe`, ['-d', '.'], worktree],
  ]);
  // The distribution's terminal before another one, wherever PATH has them.
  const linux = recorder({ platform: 'linux', env: { PATH: '/usr/local/bin:/usr/bin' },
    exists: present('/usr/bin/zeditor', '/usr/local/bin/xterm', '/usr/bin/gnome-terminal') });
  await openWorktree(core, RUN, 'zed', linux.deps);
  await openWorktree(core, RUN, 'terminal', linux.deps);
  assert.deepEqual(linux.started, [['/usr/bin/zeditor', [worktree], undefined], ['/usr/bin/gnome-terminal', [], worktree]]);
  assert.deepEqual(calls, Array(7).fill(`/internal/development-runs/${RUN}/worktree`));
});

test('an id, app or folder main refuses opens nothing, and no error names the folder', async (t) => {
  const { root, worktrees, worktree } = await project(t);
  const { core, calls } = await fakeCore(t, { path: worktree });
  const { deps, started, opened } = recorder({ platform: 'darwin', home: '/Users/example', env: {}, exists: present('/Applications/Cursor.app') });
  for (const id of ['dr_ABC123DEF456', 'dr_abc123def45', 'dsi_abc123def456', 'dr_../abc12345', `${RUN}\n`, null, 7]) {
    await assert.rejects(openWorktree(core, id, 'cursor', deps), /^Error: Unknown run$/, String(id));
  }
  for (const app of ['emacs', 'Cursor', '__proto__', 'constructor', 'toString', '', null, ['cursor']]) {
    await assert.rejects(openWorktree(core, RUN, app, deps), /^Error: Unknown app$/, String(app));
  }
  await assert.rejects(openWorktree(core, RUN, 'windsurf', deps), /^Error: Windsurf isn’t installed on this computer\.$/);
  assert.equal(calls.length, 0, 'nothing main refuses reaches the core');
  await assert.rejects(openWorktree(null, RUN, 'cursor', deps), /core isn’t running/);

  const notWorktrees = [42, null, 'project/.worktrees/pay-311', `${worktrees}/../.worktrees/pay-311`, `${worktree}/..`,
    `${worktree}/`, `${worktree}/.`, join(root, 'project'), join(worktrees, 'notes.md'), join(worktrees, 'line\nbreak')];
  if (process.platform !== 'win32') {
    await symlink(worktree, join(worktrees, 'link'));
    notWorktrees.push(join(worktrees, 'link'));
    // A `.worktrees` that the repository tracks as a link to another folder.
    await mkdir(join(root, 'elsewhere', 'pay-312'), { recursive: true });
    await mkdir(join(root, 'cloned'));
    await symlink(join(root, 'elsewhere'), join(root, 'cloned', '.worktrees'));
    notWorktrees.push(join(root, 'cloned', '.worktrees', 'pay-312'));
  }
  for (const path of notWorktrees) {
    const answer = await fakeCore(t, { path });
    for (const app of ['cursor', 'files']) {
      await assert.rejects(openWorktree(answer.core, RUN, app, deps),
        (e: Error) => e.message === 'GateRook opens only a run’s own worktree.', `${app}: ${String(path)}`);
    }
  }
  const gone = await fakeCore(t, { path: join(worktrees, 'gone') });
  await assert.rejects(openWorktree(gone.core, RUN, 'cursor', deps),
    (e: Error) => e.message === 'This run’s worktree isn’t there any more.');
  const over = await fakeCore(t, { title: 'Run over', detail: 'Its worktree was removed.' }, 409);
  await assert.rejects(openWorktree(over.core, RUN, 'files', deps), (e: Error) => e.message === 'Run over: Its worktree was removed.');
  assert.deepEqual([started, opened], [[], []]);

  const failing: OpenWorktreeDeps = { ...deps, openPath: () => Promise.resolve('Failed to open path'), start: () => Promise.resolve(false) };
  await assert.rejects(openWorktree(core, RUN, 'cursor', failing), (e: Error) => e.message === 'Cursor didn’t start. Try again.');
  await assert.rejects(openWorktree(core, RUN, 'files', failing), (e: Error) => e.message === 'Finder couldn’t open the worktree.');
});

test('a program starts without a shell, and one that isn’t there says so', async () => {
  assert.equal(await start(process.execPath, ['-e', '']), true);
  assert.equal(await start(join(tmpdir(), 'gw-no-such-program'), []), false);
});

const COMPARE = 'https://github.com/acme/web/compare/main...gaterook/pay-311';

test('the compare page is an https page at any host, without credentials or a fragment', () => {
  assert.equal(httpsPage(COMPARE), COMPARE);
  const gitlab = 'https://git.example.com:8443/acme/web/-/compare/main...gaterook%2Fpay-311?from_project_id=4';
  assert.equal(httpsPage(gitlab), gitlab);
  assert.equal(httpsPage('https://GitHub.com:443/acme/web/compare/main...x'), 'https://github.com/acme/web/compare/main...x');
  for (const raw of ['http://github.com/acme/web/compare/main...x', 'javascript:alert(1)', 'file:///etc/hosts',
    'data:text/html,x', 'https://user:pw@github.com/acme/web/compare/main...x', 'https://user@github.com/acme/web',
    'https://:pw@github.com/acme/web',
    `${COMPARE}#diff`, '/acme/web/compare/main...x', 'github.com/acme/web', `${COMPARE}?${'x'.repeat(8200)}`, 42, null]) {
    assert.equal(httpsPage(raw), null, String(raw).slice(0, 80));
  }
});

test('a link in a conversation is an http or https page without credentials', () => {
  for (const page of ['https://github.com/acme/web/pull/7#discussion_r1', 'http://localhost:4200/',
    'https://docs.example.com/guide?section=2']) {
    assert.equal(chatLinkPage(page), page);
  }
  assert.equal(chatLinkPage('HTTPS://GitHub.com:443/acme'), 'https://github.com/acme');
  for (const raw of ['javascript:alert(1)', 'file:///etc/hosts', 'data:text/html,x', 'vscode://file/etc/hosts',
    'mailto:someone@example.com', 'https://user:pw@github.com/', 'https://user@github.com/', '//github.com/acme',
    'github.com/acme', '/approvals/ap_0123456789ab', `https://example.com/?${'x'.repeat(8200)}`, 42, null]) {
    assert.equal(chatLinkPage(raw), null, String(raw).slice(0, 80));
  }
});

test('a link in a conversation opens only after the person confirms its address', async () => {
  const shown: string[] = [];
  const opened: string[] = [];
  const deps = (yes: boolean) => ({
    confirm: (page: string) => {
      shown.push(page);
      return Promise.resolve(yes);
    },
    open: (page: string) => {
      opened.push(page);
      return Promise.resolve();
    },
  });
  assert.equal(await openChatLink('https://GitHub.com/acme/web/pull/7', deps(false)), false);
  assert.deepEqual(opened, []);
  assert.equal(await openChatLink('http://localhost:4200', deps(true)), true);
  assert.deepEqual(shown, ['https://github.com/acme/web/pull/7', 'http://localhost:4200/']);
  assert.deepEqual(opened, ['http://localhost:4200/']);
  await assert.rejects(openChatLink('file:///etc/hosts', deps(true)), /^Error: GateRook opens only http and https/);
  assert.deepEqual(shown.length, 2, 'a refused link is never shown for confirmation');
});

test('the compare page comes from the core, for a run id main accepts', async (t) => {
  const { core, calls } = await fakeCore(t, { url: COMPARE });
  assert.equal(await developmentCompareUrl(core, RUN), COMPARE);
  assert.deepEqual(calls, [`/internal/development-runs/${RUN}/compare-url`]);
  await assert.rejects(developmentCompareUrl(core, 'dr_../x'), /^Error: Unknown run$/);
  assert.equal(calls.length, 1, 'an id main refuses never reaches the core');
  const folder = 'a'.repeat(64);
  assert.equal(await developmentCompareUrl(core, RUN, folder, 'pull-request'), COMPARE);
  assert.equal(calls.at(-1), `/internal/development-runs/${RUN}/pull-request-url?folderId=${folder}`);
  await assert.rejects(developmentCompareUrl(core, RUN, '../other'), /Unknown project folder/);
  await assert.rejects(developmentCompareUrl(core, RUN, folder, '../site'), /Unknown run page/);
  assert.equal(calls.length, 2);
  await assert.rejects(developmentCompareUrl(null, RUN), /core isn’t running/);
  for (const body of [{ url: 'http://github.com/acme/web/compare/main...x' }, { url: 42 }, {}, null]) {
    const answer = await fakeCore(t, body);
    await assert.rejects(developmentCompareUrl(answer.core, RUN),
      (e: Error) => e.message === 'GateRook opens only an https page to compare a run’s changes.', JSON.stringify(body));
  }
  const over = await fakeCore(t, { title: 'No changes yet', detail: 'This run hasn’t pushed its branch.' }, 409);
  await assert.rejects(developmentCompareUrl(over.core, RUN),
    (e: Error) => e.message === 'No changes yet: This run hasn’t pushed its branch.');
});

const CONNECTION = 'tk_abc123def456';
const JIRA = 'https://acme.atlassian.net/browse/PAY-311';
const offSite = (e: Error): boolean => e.message === 'GateRook opens only links of this connection’s site.';

test('only ticket system connection ids the core makes are accepted', () => {
  assert.equal(trackerConnectionId(CONNECTION), CONNECTION);
  for (const id of ['tk_ABC123DEF456', 'tk_abc123def45', 'tk_abc123def4567', RUN, 'tk_../abc12345', `${CONNECTION}\n`, null, 7]) {
    assert.equal(trackerConnectionId(id), null, String(id));
  }
});

test('a ticket system link opens only at the origin the core keeps for its connection', async (t) => {
  const cloud = await fakeCore(t, { origin: 'https://acme.atlassian.net' });
  assert.equal(await developmentTrackerLink(cloud.core, CONNECTION, JIRA), JIRA);
  assert.equal(await developmentTrackerLink(cloud.core, CONNECTION, 'https://ACME.atlassian.net:443/browse/PAY-311?focusedCommentId=7'),
    'https://acme.atlassian.net/browse/PAY-311?focusedCommentId=7');
  assert.deepEqual(cloud.calls, Array(2).fill(`/internal/development-connections/${CONNECTION}/web-origin`));
  for (const url of ['https://evil.example/browse/PAY-311', 'https://acme.atlassian.net.evil.example/browse/PAY-311',
    'https://other.atlassian.net/browse/PAY-311', 'https://jira.acme.atlassian.net/browse/PAY-311',
    'https://acme.atlassian.net:8443/browse/PAY-311']) {
    await assert.rejects(developmentTrackerLink(cloud.core, CONNECTION, url), offSite, url);
  }
  const asked = cloud.calls.length;
  for (const url of ['http://acme.atlassian.net/browse/PAY-311', 'https://user:pw@acme.atlassian.net/browse/PAY-311',
    'https://user@acme.atlassian.net/browse/PAY-311', 'https://:pw@acme.atlassian.net/browse/PAY-311', `${JIRA}#comment-7`,
    `${JIRA}?${'x'.repeat(8200)}`, 'javascript:alert(1)', '/browse/PAY-311', 42, null]) {
    await assert.rejects(developmentTrackerLink(cloud.core, CONNECTION, url), offSite, String(url).slice(0, 80));
  }
  for (const id of ['tk_ABC123DEF456', RUN, null]) {
    await assert.rejects(developmentTrackerLink(cloud.core, id, JIRA), /^Error: Unknown connection$/, String(id));
  }
  assert.equal(cloud.calls.length, asked, 'what main refuses by itself never reaches the core');

  const dataCenter = await fakeCore(t, { origin: 'https://jira.example.com:8443' });
  assert.equal(await developmentTrackerLink(dataCenter.core, CONNECTION, 'https://jira.example.com:8443/browse/OPS-7'),
    'https://jira.example.com:8443/browse/OPS-7');
  await assert.rejects(developmentTrackerLink(dataCenter.core, CONNECTION, 'https://jira.example.com/browse/OPS-7'), offSite);
  const enterprise = await fakeCore(t, { origin: 'https://github.example.com' });
  assert.equal(await developmentTrackerLink(enterprise.core, CONNECTION, 'https://github.example.com/acme/web/issues/412'),
    'https://github.example.com/acme/web/issues/412');

  // An origin the core gives other than exactly as a URL's origin opens nothing.
  for (const body of [{ origin: 'https://acme.atlassian.net/' }, { origin: 'https://acme.atlassian.net:443' },
    { origin: 'http://acme.atlassian.net' }, { origin: 'https://ACME.atlassian.net' }, { origin: 42 }, {}, null]) {
    const answer = await fakeCore(t, body);
    await assert.rejects(developmentTrackerLink(answer.core, CONNECTION, JIRA), offSite, JSON.stringify(body));
  }
  await assert.rejects(developmentTrackerLink(null, CONNECTION, JIRA), /core isn’t running/);
  const gone = await fakeCore(t, { title: 'Connection not found', detail: 'Connect the ticket system again.' }, 404);
  await assert.rejects(developmentTrackerLink(gone.core, CONNECTION, JIRA),
    (e: Error) => e.message === 'Connection not found: Connect the ticket system again.');
});
