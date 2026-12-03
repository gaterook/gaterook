import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import type { CoreEndpoint } from '../src/main/proxy.ts';
import { developmentSignInEnded, developmentSignInId, developmentSignInPage, developmentSignInUrl } from '../src/main/development-sign-in.ts';

const ATLASSIAN = 'https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=a&scope=read%3Ajira-work&state=s1';
const GITHUB = 'https://github.com/login/oauth/authorize?client_id=g&scope=repo+read%3Auser&state=s2&code_challenge_method=S256';

test('only ticket system sign-in ids the core makes are accepted', () => {
  assert.equal(developmentSignInId('dsi_abc123def456'), 'dsi_abc123def456');
  for (const id of ['dsi_ABC123DEF456', 'dsi_abc123def45', 'dsi_abc123def4567', 'tsi_abc123def456', 'msi_abc123def456',
    'dsi_../abc12345', '../dsi_abc123def456', 'dsi_abc123def456\n', null, 7]) {
    assert.equal(developmentSignInId(id), null, String(id));
  }
});

test('main opens only Atlassian’s or GitHub’s authorization page, with any query', () => {
  assert.equal(developmentSignInPage(ATLASSIAN), ATLASSIAN);
  assert.equal(developmentSignInPage(GITHUB), GITHUB);
  assert.equal(developmentSignInPage('https://AUTH.atlassian.com:443/authorize?x=1'), 'https://auth.atlassian.com/authorize?x=1');
  for (const raw of [
    'https://evil.example/authorize', 'https://api.github.com/login/oauth/authorize', 'https://atlassian.com/authorize',
    'https://auth.atlassian.com.evil.example/authorize', 'https://github.com.evil.example/login/oauth/authorize',
    'https://auth.atlassian.com./authorize', 'https://evil.example\\@auth.atlassian.com/authorize',
    'http://auth.atlassian.com/authorize', 'http://github.com/login/oauth/authorize',
    'https://auth.atlassian.com:8443/authorize', 'https://github.com:444/login/oauth/authorize',
    'https://user:pw@auth.atlassian.com/authorize', 'https://user@github.com/login/oauth/authorize',
    'https://auth.atlassian.com/authorize/', 'https://auth.atlassian.com/oauth/token', 'https://github.com/login/device',
    'https://github.com/login/oauth/authorize/../access_token', 'https://github.com/login/oauth/Authorize',
    'https://auth.atlassian.com/authorize#state=s', 'javascript:alert(1)', 'http://127.0.0.1:4545/authorize',
    ATLASSIAN + 'x'.repeat(9000), 42, null,
  ]) {
    assert.equal(developmentSignInPage(raw), null, String(raw).slice(0, 80));
  }
});

test('a development build also opens a stand-in provider on this computer, at any port', () => {
  assert.equal(developmentSignInPage('http://127.0.0.1:4545/authorize?state=s', true), 'http://127.0.0.1:4545/authorize?state=s');
  assert.equal(developmentSignInPage('http://localhost:8080/login/oauth/authorize', true), 'http://localhost:8080/login/oauth/authorize');
  assert.equal(developmentSignInPage(GITHUB, true), GITHUB);
  for (const raw of ['http://evil.example/authorize', 'https://evil.example/authorize', 'http://localhost.evil.example/authorize',
    'http://127.0.0.2:4545/authorize', 'http://user:pw@127.0.0.1:4545/authorize', 'file:///etc/passwd']) {
    assert.equal(developmentSignInPage(raw, true), null, raw);
  }
});

/** A core that answers the authorization route with `page` (or a problem), and records the paths main asked for. */
async function fakeCore(t: TestContext, page: unknown = { url: ATLASSIAN }, status = 200) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? '');
    res.setHeader('X-Gateway-Instance', 'development-test');
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = req.url?.startsWith('/internal/development-sign-ins/') ? status : 404;
    res.end(JSON.stringify(page));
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

test('the authorization page comes from the core and is checked here, without showing it in an error', async (t) => {
  const { core, calls } = await fakeCore(t);
  assert.equal(await developmentSignInUrl(core, 'dsi_abc123def456'), ATLASSIAN);
  assert.deepEqual(calls, ['/internal/development-sign-ins/dsi_abc123def456/authorization']);
  await assert.rejects(developmentSignInUrl(core, 'dsi_../x'), /Unknown sign-in/);
  assert.equal(calls.length, 1, 'an id main refuses never reaches the core');
  await assert.rejects(developmentSignInUrl(null, 'dsi_abc123def456'), /core isn’t running/);
  const local = await fakeCore(t, { url: 'http://127.0.0.1:4545/authorize?state=s3' });
  await assert.rejects(developmentSignInUrl(local.core, 'dsi_abc123def456'),
    (e: Error) => /only Atlassian’s or GitHub’s sign-in page/.test(e.message) && !/127\.0\.0\.1|state/.test(e.message));
  assert.equal(await developmentSignInUrl(local.core, 'dsi_abc123def456', true), 'http://127.0.0.1:4545/authorize?state=s3');
  const lookalike = await fakeCore(t, { url: 'https://auth.atlassian.com.evil.example/authorize?state=s4' });
  await assert.rejects(developmentSignInUrl(lookalike.core, 'dsi_abc123def456', true),
    (e: Error) => /only Atlassian’s or GitHub’s/.test(e.message) && !/evil|state/.test(e.message));
  const empty = await fakeCore(t, null);
  await assert.rejects(developmentSignInUrl(empty.core, 'dsi_abc123def456'), /only Atlassian’s or GitHub’s/);
  const over = await fakeCore(t, { title: 'Sign-in over', detail: 'This sign-in is done. Start a new one.' }, 409);
  await assert.rejects(developmentSignInUrl(over.core, 'dsi_abc123def456'),
    (e: Error) => e.name === 'Error' && e.message === 'Sign-in over: This sign-in is done. Start a new one.');
});

test('the window comes forward when the browser’s part of a ticket system sign-in ends', () => {
  for (const state of ['done', 'failed', 'choose-site']) {
    assert.equal(developmentSignInEnded('development.sign-in', { flowId: 'dsi_abc123def456', state }), true, state);
  }
  assert.equal(developmentSignInEnded('development.sign-in', { flowId: 'dsi_abc123def456', state: 'waiting' }), false);
  assert.equal(developmentSignInEnded('development.sign-in', { flowId: 'dsi_abc123def456', state: 'cancelled' }), false,
    'cancelled in GateRook itself, where the person already is');
  assert.equal(developmentSignInEnded('development.sign-in', { state: 'done' }), false);
  assert.equal(developmentSignInEnded('development.sign-in', null), false);
  assert.equal(developmentSignInEnded('mcp-server.sign-in', { flowId: 'dsi_abc123def456', state: 'done' }), false);
});
