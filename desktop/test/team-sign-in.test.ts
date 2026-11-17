import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptProxyRole, approveTeamRequest, orgId, requestId, shareId, teamSignInId, teamSignInPage } from '../src/main/team-sign-in.ts';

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

test('ids of shares and requests have the core’s shapes', () => {
  assert.equal(shareId('sh_' + 'A'.repeat(22)), 'sh_' + 'A'.repeat(22));
  assert.equal(shareId('sh_short'), null);
  assert.equal(requestId('req_abc123def456'), 'req_abc123def456');
  assert.equal(requestId('req_../../x'), null);
});

test('nothing is approved unless the person verified themself', async () => {
  const core = { url: 'http://127.0.0.1:1', secret: 'x' } as never;
  await assert.rejects(approveTeamRequest(core, async () => false, 'sh_' + 'A'.repeat(22), 'req_abc123def456',
    'bob@acme.example', 'Stage'), /cancelled/);
  await assert.rejects(approveTeamRequest(core, async () => true, 'sh_bad', 'req_abc123def456', 'b', 't'),
    /Unknown request/);
  let asked = '';
  await assert.rejects(approveTeamRequest(null, async (reason) => { asked = reason; return true; },
    'sh_' + 'A'.repeat(22), 'req_abc123def456', 'b', 't'), /core isn’t running/);
  assert.equal(asked, '', 'no prompt without a core');
});

test('a proxy role is accepted only after the person verified themself', async () => {
  assert.equal(orgId('og_acme00000000000000000000'), 'og_acme00000000000000000000');
  assert.equal(orgId('og_../x'), null);
  const core = { url: 'http://127.0.0.1:1', secret: 'x' } as never;
  await assert.rejects(acceptProxyRole(core, async () => false, 'og_acme00000000000000000000', 'Acme'), /cancelled/);
  await assert.rejects(acceptProxyRole(core, async () => true, 'og_bad/../x', 'Acme'), /Unknown organization/);
});
