import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import type { CoreEndpoint } from '../src/main/proxy.ts';
import { orgId, promptText, requestId, runTeamAction, shareId, teamAction, teamSignInId, teamSignInPage } from '../src/main/team-sign-in.ts';

test('only sign-in ids the core makes are accepted', () => {
  assert.equal(teamSignInId('tsi_abc123def456'), 'tsi_abc123def456');
  assert.equal(teamSignInId('msi_abc123def456'), null);
  assert.equal(teamSignInId('tsi_ABC123DEF456'), null);
  assert.equal(teamSignInId(42), null);
});

test('main opens only Google’s or Microsoft’s sign-in page, or a loopback test provider', () => {
  assert.equal(teamSignInPage('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'),
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=x');
  assert.ok(teamSignInPage('https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?x=1'));
  assert.equal(teamSignInPage('http://127.0.0.1:4545/authorize?x=1'), 'http://127.0.0.1:4545/authorize?x=1');
  assert.equal(teamSignInPage('https://accounts.google.com.evil.example/auth'), null);
  assert.equal(teamSignInPage('https://evil.example/auth'), null);
  assert.equal(teamSignInPage('http://accounts.google.com/auth'), null);
  assert.equal(teamSignInPage('https://accounts.google.com:8443/auth'), null);
  assert.equal(teamSignInPage('https://user:pw@accounts.google.com/auth'), null);
  assert.equal(teamSignInPage('https://accounts.google.com/auth#fragment'), null);
  assert.equal(teamSignInPage('javascript:alert(1)'), null);
  assert.equal(teamSignInPage('x'.repeat(9000)), null);
});

test('ids of shares, requests and organizations have the core’s shapes', () => {
  assert.equal(shareId('sh_' + 'A'.repeat(22)), 'sh_' + 'A'.repeat(22));
  assert.equal(shareId('sh_short'), null);
  assert.equal(requestId('req_abc123def456'), 'req_abc123def456');
  assert.equal(requestId('req_../../x'), null);
  assert.equal(orgId('og_acme00000000000000000000'), 'og_acme00000000000000000000');
  assert.equal(orgId('og_../x'), null);
});

const SHARE = 'sh_' + 'A'.repeat(22);
const DIGEST = 'd'.repeat(43);

test('a team action keeps only the members its kind has, in the core’s shapes', () => {
  assert.deepEqual(teamAction({ kind: 'approve-request', share: SHARE, request: 'req_abc123def456', who: 'Mallory',
    approvals: 'recipient' }), { kind: 'approve-request', share: SHARE, request: 'req_abc123def456' });
  assert.deepEqual(teamAction({ kind: 'accept-proxy', org: 'og_acme00000000000000000000', share: SHARE }),
    { kind: 'accept-proxy', org: 'og_acme00000000000000000000' });
  assert.deepEqual(teamAction({ kind: 'share-settings', share: SHARE, approvals: 'recipient', updates: null }),
    { kind: 'share-settings', share: SHARE, approvals: 'recipient' });
  assert.deepEqual(teamAction({ kind: 'share-new-tools', share: SHARE, tools: ['sql_execute'] }),
    { kind: 'share-new-tools', share: SHARE });
  assert.equal(teamAction({ kind: 'share-settings', share: SHARE }), null, 'nothing to change');
  assert.equal(teamAction({ kind: 'share-settings', share: SHARE, approvals: 'everyone' }), null);
  assert.equal(teamAction({ kind: 'share-settings', share: SHARE, access: ['anytime'] }), null);
  assert.equal(teamAction({ kind: 'approve-request', share: 'sh_bad', request: 'req_abc123def456' }), null);
  assert.equal(teamAction({ kind: 'approve-request', share: SHARE, request: 'req_../../x' }), null);
  assert.equal(teamAction({ kind: 'accept-proxy', org: 'og_bad/../x' }), null);
  assert.equal(teamAction({ kind: 'revoke-everything', share: SHARE }), null);
  assert.equal(teamAction('approve-request'), null);
  assert.equal(teamAction([{ kind: 'share-new-tools', share: SHARE }]), null);
  assert.equal(teamAction(null), null);
});

test('the prompt shows one plain line of the core’s words', () => {
  assert.equal(promptText('share “Stage” with bob@acme.example'), 'share “Stage” with bob@acme.example');
  assert.equal(promptText('share “Stage\u202E” with\nbob\u0000@acme.example\u2028 now'),
    'share “Stage ” with bob @acme.example now');
  assert.equal(promptText(''), null);
  assert.equal(promptText(' \n '), null);
  assert.equal(promptText('x'.repeat(601)), null);
  assert.equal(promptText({ text: 'share' }), null);
});

/** A core that describes and runs team actions, and records what main asked it. */
async function fakeCore(t: TestContext, answer: { text?: unknown; confirmed?: unknown; refuse?: number } = {}) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ path: req.url ?? '', body });
    res.setHeader('X-Gateway-Instance', 'team-test');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/internal/teams/actions/description') {
      if (answer.refuse) {
        res.statusCode = answer.refuse;
        res.end(JSON.stringify({ title: 'Can’t approve', detail: 'mallory@evil.example wasn’t invited to this share.' }));
        return;
      }
      res.end(JSON.stringify({ text: 'text' in answer ? answer.text : 'share “Stage” with bob@acme.example',
        confirmed: 'confirmed' in answer ? answer.confirmed : DIGEST }));
    } else if (req.url === '/internal/teams/actions') {
      res.end(JSON.stringify({ id: 'gr_' + 'B'.repeat(22) }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const core: CoreEndpoint = { port: (server.address() as { port: number }).port,
    launchSecret: Buffer.alloc(32, 1).toString('base64url'), instanceNonce: 'team-test' };
  return { core, calls };
}

const approve = { kind: 'approve-request', share: SHARE, request: 'req_abc123def456' };

test('main shows the core’s description, and runs only what the person confirmed', async (t) => {
  const { core, calls } = await fakeCore(t);
  const prompts: string[] = [];
  const result = await runTeamAction(core, async (reason) => { prompts.push(reason); return true; },
    { ...approve, who: 'the page’s words', title: 'never shown' });
  assert.deepEqual(prompts, ['share “Stage” with bob@acme.example']);
  assert.deepEqual(result, { id: 'gr_' + 'B'.repeat(22) });
  assert.deepEqual(calls, [
    { path: '/internal/teams/actions/description', body: approve },
    { path: '/internal/teams/actions', body: { action: approve, confirmed: DIGEST } },
  ]);
});

test('nothing runs unless the person verified themself', async (t) => {
  const { core, calls } = await fakeCore(t);
  await assert.rejects(runTeamAction(core, async () => false, approve), /verification was cancelled/);
  assert.deepEqual(calls.map((c) => c.path), ['/internal/teams/actions/description']);
});

test('no prompt for an action main doesn’t know, without a core, or when the core refuses it', async (t) => {
  let asked = 0;
  const verify = async (): Promise<boolean> => { asked++; return true; };
  const { core, calls } = await fakeCore(t, { refuse: 409 });
  await assert.rejects(runTeamAction(core, verify, { kind: 'approve-request', share: 'sh_bad', request: 'req_abc123def456' }),
    /Unknown action/);
  await assert.rejects(runTeamAction(null, verify, approve), /core isn’t running/);
  await assert.rejects(runTeamAction(core, verify, approve),
    (e: Error) => e.name === 'Error' && e.message === 'Can’t approve: mallory@evil.example wasn’t invited to this share.');
  assert.equal(asked, 0);
  assert.deepEqual(calls.map((c) => c.path), ['/internal/teams/actions/description']);
});

test('a description main can’t show, or one without its digest, runs nothing', async (t) => {
  let asked = 0;
  const verify = async (): Promise<boolean> => { asked++; return true; };
  for (const answer of [{ text: '' }, { text: 42 }, { text: 'x'.repeat(700) }, { confirmed: 'short' }, { confirmed: null }]) {
    const { core, calls } = await fakeCore(t, answer);
    await assert.rejects(runTeamAction(core, verify, approve), /couldn’t describe/);
    assert.deepEqual(calls.map((c) => c.path), ['/internal/teams/actions/description']);
  }
  assert.equal(asked, 0);
});
