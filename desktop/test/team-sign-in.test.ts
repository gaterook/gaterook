import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import type { CoreEndpoint } from '../src/main/proxy.ts';
import { VerificationGate, actionAnswer, grantId, orgId, policyOf, promptText, requestId, runTeamAction, shareId, teamAction, teamSignInId, teamSignInPage, teamSignInUrl } from '../src/main/team-sign-in.ts';

test('only sign-in ids the core makes are accepted', () => {
  assert.equal(teamSignInId('tsi_abc123def456'), 'tsi_abc123def456');
  assert.equal(teamSignInId('msi_abc123def456'), null);
  assert.equal(teamSignInId('tsi_ABC123DEF456'), null);
  assert.equal(teamSignInId(42), null);
});

test('main opens only Google’s or Microsoft’s sign-in page; a development build also its test provider', () => {
  assert.equal(teamSignInPage('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'),
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=x');
  assert.ok(teamSignInPage('https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?x=1'));
  assert.equal(teamSignInPage('http://127.0.0.1:4545/authorize?x=1'), null, 'a release opens no page on this computer');
  assert.equal(teamSignInPage('http://127.0.0.1:4545/authorize?x=1', true), 'http://127.0.0.1:4545/authorize?x=1');
  assert.equal(teamSignInPage('http://localhost:4545/authorize', true), 'http://localhost:4545/authorize');
  assert.equal(teamSignInPage('http://evil.example/authorize', true), null);
  assert.equal(teamSignInPage('https://ACCOUNTS.google.com:443/auth'), 'https://accounts.google.com/auth');
  assert.equal(teamSignInPage('https://accounts.google.com./auth'), null);
  assert.equal(teamSignInPage('https://accounts.google.com\\@evil.example/auth'),
    'https://accounts.google.com/@evil.example/auth', 'a backslash starts the path: the host stays Google’s');
  assert.equal(teamSignInPage('https://evil.example\\@accounts.google.com/auth'), null);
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
  assert.equal(orgId(ORG), ORG);
  assert.equal(orgId('og_acme00000000000000000000'), null, 'an id of before the organization log');
  assert.equal(orgId('og../x'), null);
});

const SHARE = 'sh_' + 'A'.repeat(22);
const ORG = 'og' + 'a2'.repeat(11) + 'b';
const MEMBER = 'M'.repeat(43);
const TEAM = 'tm_' + 'T'.repeat(22);
const DIGEST = 'd'.repeat(43);

test('host creation binds only the selected services and roles, including explicit permission to deliver credentials', () => {
  const change = { endpoint: 'dev-db', org: ORG, team: null, title: 'Reports', mode: 'remote', access: 'anytime', updates: 'confirm',
    approvals: 'host', expiresAt: null, invitees: [], tools: [{ connection: 'db', tool: 'query', ceiling: 'READ_ONLY' }],
    audience: { kind: 'people', teams: [], addresses: ['lee@company.example'] },
    participants: [{ address: 'lee@company.example', role: 'client' }, { address: 'sam@company.example', role: 'host' }],
    hostExchange: true };
  const action = { kind: 'share-create-hosts', org: ORG, change };
  assert.deepEqual(teamAction({ ...action, change: { ...change, label: 'builder supplied', secret: 'ignored' } }),
    { kind: 'share-create-hosts', org: ORG, create: change });
  assert.equal(teamAction({ ...action, change: { ...change, org: 'another' } }), null);
  assert.equal(teamAction({ ...action, change: { ...change, hostExchange: 'yes' } }), null);
  assert.equal(teamAction({ ...action, change: { ...change, tools: [{ connection: 'db', tool: 'query', ceiling: 'ALL' }] } }), null);
  // Every share an administrator manages is made here, one that leaves approvals to its people too: the core refuses
  // that for a copy and in production.
  const self = { ...change, approvals: 'recipient', hostExchange: false, participants: [{ address: 'lee@company.example', role: 'host' }] };
  assert.deepEqual(teamAction({ ...action, change: self }), { kind: 'share-create-hosts', org: ORG, create: self });
  for (const approvals of ['nobody', undefined]) {
    assert.equal(teamAction({ ...action, change: { ...change, approvals } }), null, String(approvals));
  }
});

test('host creation returns only the created share ID for navigation', () => {
  assert.deepEqual(actionAnswer('share-create-hosts', { id: SHARE, tools: [], credentials: 'ignored' }), { share: SHARE });
  assert.equal(actionAnswer('share-create-hosts', { id: '../untrusted' }), null);
});

test('native audience consent accepts a bounded selection at the reviewed share revision', () => {
  const audience = { kind: 'people', addresses: ['sam@company.example'], teams: [] };
  const action = { kind: 'share-audience', share: SHARE, revision: 4, audience };
  assert.deepEqual(teamAction({ ...action, text: 'discarded' }), action);
  for (const fields of [{ revision: 0 }, { share: 'unknown' }, { audience: { ...audience, kind: 'organization' } },
    { audience: { ...audience, addresses: ['a@company.example', 'A@company.example'] } },
    { audience: { ...audience, addresses: [] } }]) {
    assert.equal(teamAction({ ...action, ...fields }), null);
  }
});

test('a remote role change returns only its confirmed or pending state', () => {
  for (const state of ['approved', 'pending']) {
    assert.deepEqual(actionAnswer('org-share-participant', { state, recoveryCode: 'IGNORED', org: { id: ORG } }), { state });
  }
  assert.equal(actionAnswer('org-share-participant', { state: 'other' }), null);
});

test('a team action keeps only the members its kind has, in the core’s shapes', () => {
  assert.deepEqual(teamAction({ kind: 'approve-request', share: SHARE, request: 'req_abc123def456', who: 'Mallory',
    approvals: 'recipient' }), { kind: 'approve-request', share: SHARE, request: 'req_abc123def456' });
  assert.deepEqual(teamAction({ kind: 'accept-host', org: ORG, share: SHARE }), { kind: 'accept-host', org: ORG });
  assert.equal(teamAction({ kind: 'accept-proxy', org: ORG }), null, 'the action of before the organization log');
  const participant = { kind: 'share-participant', share: SHARE, address: 'sam@company.example', role: 'host', revision: 2 };
  assert.deepEqual(teamAction({ ...participant, text: 'page-supplied reason' }), participant);
  const remote = { ...participant, kind: 'org-share-participant', org: ORG };
  assert.deepEqual(teamAction({ ...remote, text: 'made up', ownerDevice: 'wrong' }), remote);
  assert.equal(teamAction({ ...remote, org: 'wrong' }), null);
  assert.equal(teamAction({ ...remote, revision: 0 }), null);
  const approveRole = { kind: 'share-role-approve', org: ORG, request: 'Aa12345678901234567890' };
  assert.deepEqual(teamAction({ ...approveRole, share: SHARE, role: 'host' }), approveRole);
  assert.equal(teamAction({ ...approveRole, request: 'req_123456789012' }), null);
  assert.equal(teamAction({ ...approveRole, org: undefined }), null);
  assert.equal(teamAction({ ...participant, share: 'another' }), null);
  assert.equal(teamAction({ ...participant, address: 'somebody' }), null);
  assert.equal(teamAction({ ...participant, role: 'admin' }), null);
  assert.deepEqual(teamAction({ ...participant, revision: 0 }), { ...participant, revision: 0 });
  assert.equal(teamAction({ ...participant, revision: -1 }), null);
  assert.equal(teamAction({ ...participant, revision: 1.5 }), null);
  assert.deepEqual(teamAction({ kind: 'share-settings', share: SHARE, approvals: 'recipient', updates: null }),
    { kind: 'share-settings', share: SHARE, approvals: 'recipient' });
  assert.deepEqual(teamAction({ kind: 'share-new-tools', share: SHARE, tools: ['sql_execute'] }),
    { kind: 'share-new-tools', share: SHARE });
  const GRANT = 'gr_' + 'C'.repeat(22);
  assert.equal(grantId(GRANT), GRANT);
  assert.equal(grantId('gr_short'), null);
  assert.deepEqual(teamAction({ kind: 'open-window', grant: GRANT, duration: '8h', share: SHARE }),
    { kind: 'open-window', grant: GRANT, duration: '8h' });
  assert.equal(teamAction({ kind: 'open-window', grant: GRANT, duration: '30d' }), null);
  assert.equal(teamAction({ kind: 'open-window', grant: 'gr_../x', duration: '1h' }), null);
  assert.deepEqual(teamAction({ kind: 'resume-share', share: SHARE, access: 'anytime' }), { kind: 'resume-share', share: SHARE });
  assert.equal(teamAction({ kind: 'share-settings', share: SHARE }), null, 'nothing to change');
  assert.equal(teamAction({ kind: 'share-settings', share: SHARE, approvals: 'everyone' }), null);
  assert.equal(teamAction({ kind: 'share-settings', share: SHARE, access: ['anytime'] }), null);
  assert.equal(teamAction({ kind: 'approve-request', share: 'sh_bad', request: 'req_abc123def456' }), null);
  assert.equal(teamAction({ kind: 'approve-request', share: SHARE, request: 'req_../../x' }), null);
  assert.equal(teamAction({ kind: 'accept-host', org: 'og_bad/../x' }), null);
  assert.equal(teamAction({ kind: 'revoke-everything', share: SHARE }), null);
  assert.equal(teamAction('approve-request'), null);
  assert.equal(teamAction([{ kind: 'share-new-tools', share: SHARE }]), null);
  assert.equal(teamAction(null), null);
});

test('adding a copy this computer hosts reaches the core as its grant, the package looked at and an endpoint name', () => {
  const GRANT = 'gr_' + 'C'.repeat(22);
  const action = { kind: 'copy-host', grant: GRANT, copy: { endpoint: 'host-data', version: 3, hash: DIGEST } };
  assert.deepEqual(teamAction({ ...action, title: 'Ignored', share: SHARE, copy: { ...action.copy, people: 9 } }), action);
  assert.deepEqual(teamAction({ ...action, copy: { version: 0, hash: DIGEST, endpoint: null } }),
    { kind: 'copy-host', grant: GRANT, copy: { version: 0, hash: DIGEST } });
  for (const copy of [undefined, { ...action.copy, endpoint: 'Host Data' }, { ...action.copy, endpoint: 'host-' },
    { ...action.copy, endpoint: 'x'.repeat(64) }, { ...action.copy, version: -1 }, { ...action.copy, version: 1.5 },
    { ...action.copy, version: '3' }, { ...action.copy, hash: 'short' }, { ...action.copy, hash: undefined }]) {
    assert.equal(teamAction({ ...action, copy }), null);
  }
  assert.equal(teamAction({ ...action, grant: 'gr_../x' }), null);
  assert.equal(teamAction({ ...action, grant: SHARE }), null);
});

test('pending invitation memberships carry an exact team set and a signed directory version through IPC', () => {
  const data = 'tm_' + 'D'.repeat(22);
  const edit = { kind: 'org-widen', org: ORG, change: { what: 'invite-teams', invitation: DIGEST, teams: [TEAM, data], version: '34' } };
  assert.deepEqual(teamAction(edit), edit);
  const cleared = { ...edit, change: { ...edit.change, teams: [] } };
  assert.deepEqual(teamAction(cleared), cleared);
  for (const wrong of [{ invitation: '../invite' }, { teams: [TEAM, TEAM] }, { teams: 'all' }, { teams: ['bad'] },
    { teams: Array(65).fill(TEAM) }, { version: 34 }, { version: '' }, { version: '3.4' }]) {
    assert.equal(teamAction({ ...edit, change: { ...edit.change, ...wrong } }), null);
  }
  const invite = { kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['member@acme.example'], teams: [TEAM, data] } };
  assert.deepEqual(teamAction(invite), invite);
  assert.equal(teamAction({ ...invite, change: { ...invite.change, team: TEAM } }), null);
  assert.equal(teamAction({ ...invite, change: { ...invite.change, role: 'host' } }), null);
  assert.equal(teamAction({ ...invite, change: { ...invite.change, teams: ['bad'] } }), null);
});

test('an organization’s action keeps the shapes of its kind and nothing else', () => {
  assert.deepEqual(teamAction({ kind: 'org-create', change: { name: ' Acme ', orgKind: 'company', recovery: true,
    code: 'X' } }), { kind: 'org-create', change: { name: 'Acme', orgKind: 'company', recovery: true } });
  assert.equal(teamAction({ kind: 'org-create', change: { name: 'Acme', orgKind: 'club' } }), null);
  assert.equal(teamAction({ kind: 'org-create', change: { name: 'Ac\u202Eme', orgKind: 'group' } }), null);
  assert.deepEqual(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite',
    addresses: ['bob@acme.example'], team: TEAM, member: MEMBER } }),
    { kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['bob@acme.example'], team: TEAM } });
  assert.deepEqual(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'device', member: MEMBER,
    device: DIGEST, addresses: ['x@y.example'], extra: 1 } }),
    { kind: 'org-admit', org: ORG, change: { what: 'device', member: MEMBER, device: DIGEST } });
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'device', member: MEMBER } }), null);
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: [] } }), null);
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['not an address'] } }),
    null);
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@b.example'],
    team: 'tm_../x' } }), null);
  // The role the invited take once they join: a host or an admin, and nothing else; without one, clients.
  for (const role of ['host', 'admin']) {
    assert.deepEqual(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@b.example'],
      team: TEAM, role } }), { kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@b.example'], team: TEAM, role } });
  }
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@b.example'],
    role: 'owner' } }), null, 'no other role');
  assert.deepEqual(teamAction({ kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@b.example'],
    role: null } }), { kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@b.example'] } });
  // People join only by accepting an invitation: no action admits somebody who asked to join.
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, request: 'jr_abcdef012345', change: { what: 'join' } }),
    null);
  // An invitation accepted by somebody whose address only an emailed code vouches for, named by its operation's
  // digest, which an admin lets in by hand.
  assert.deepEqual(teamAction({ kind: 'org-admit', org: ORG, request: DIGEST, change: { what: 'accepted' } }),
    { kind: 'org-admit', org: ORG, request: DIGEST, change: { what: 'accepted' } });
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, request: DIGEST + 'x', change: { what: 'accepted' } }), null);
  assert.equal(teamAction({ kind: 'org-admit', org: ORG, request: 'jr_abcdef012345', change: { what: 'accepted' } }),
    null);
  assert.deepEqual(teamAction({ kind: 'org-host', org: ORG, change: { member: MEMBER, roles: ['relay', 'serve'],
    device: 'D'.repeat(43), until: '2027-01-01T00:00:00Z', name: 'x' } }), { kind: 'org-host', org: ORG,
    change: { member: MEMBER, roles: ['relay', 'serve'], device: 'D'.repeat(43), until: '2027-01-01T00:00:00Z' } });
  assert.equal(teamAction({ kind: 'org-host', org: ORG, change: { member: MEMBER, roles: ['own'] } }), null);
  assert.equal(teamAction({ kind: 'org-host', org: ORG, change: { member: MEMBER, roles: ['serve', 'serve'] } }),
    null);
  assert.equal(teamAction({ kind: 'org-host', org: ORG, change: { member: 'ac_test', roles: ['serve'] } }), null);
  assert.equal(teamAction({ kind: 'org-host', org: ORG, change: { member: MEMBER, roles: ['serve'],
    until: 'tomorrow' } }), null);
  assert.deepEqual(teamAction({ kind: 'org-root', org: ORG, change: { what: 'admin', member: MEMBER,
    threshold: 9 } }), { kind: 'org-root', org: ORG, change: { what: 'admin', member: MEMBER } });
  assert.deepEqual(teamAction({ kind: 'org-root', org: ORG, change: { what: 'threshold', threshold: 2 } }),
    { kind: 'org-root', org: ORG, change: { what: 'threshold', threshold: 2 } });
  assert.equal(teamAction({ kind: 'org-root', org: ORG, change: { what: 'threshold', threshold: 1.5 } }), null);
  assert.deepEqual(teamAction({ kind: 'org-root', org: ORG, change: { what: 'computer', device: 'D'.repeat(43),
    member: MEMBER } }), { kind: 'org-root', org: ORG, change: { what: 'computer', device: 'D'.repeat(43) } });
  assert.equal(teamAction({ kind: 'org-root', org: ORG, change: { what: 'computer', device: 'short' } }), null);
  assert.deepEqual(teamAction({ kind: 'org-root', org: ORG, change: { what: 'delete', member: MEMBER } }),
    { kind: 'org-root', org: ORG, change: { what: 'delete' } });
  assert.deepEqual(teamAction({ kind: 'org-root', org: ORG, change: { what: 'sign', proposal: 'pr_' + 'P'.repeat(22) } }),
    { kind: 'org-root', org: ORG, change: { what: 'sign', proposal: 'pr_' + 'P'.repeat(22) } });
  assert.equal(teamAction({ kind: 'org-root', org: ORG, change: { what: 'sign', proposal: 'pr_x' } }), null);
  assert.equal(teamAction({ kind: 'org-root', org: ORG, change: { what: 'everything' } }), null);
  assert.equal(teamAction({ kind: 'org-root', org: ORG }), null);
  assert.deepEqual(teamAction({ kind: 'org-recovery', org: ORG, change: { code: 'aaaqe ayeau daoca jbifq ydiob 4' } }),
    { kind: 'org-recovery', org: ORG, change: { code: 'aaaqe ayeau daoca jbifq ydiob 4' } });
  assert.equal(teamAction({ kind: 'org-recovery', org: ORG, change: { code: 'not a code!' } }), null);
  assert.equal(teamAction({ kind: 'org-recovery', org: 'og_x', change: { code: 'AAAQE' } }), null);
});

test('an organization’s widening keeps the shape of its change and nothing else', () => {
  for (const what of ['external', 'admission', 'source']) {
    assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what, member: MEMBER, policy: {} }, share: SHARE }),
      { kind: 'org-widen', org: ORG, change: { what } });
  }
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'team', team: TEAM, member: MEMBER,
    addresses: ['x@y.example'] } }), { kind: 'org-widen', org: ORG, change: { what: 'team', team: TEAM, member: MEMBER } });
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'team', team: TEAM, member: MEMBER, role: 'admin' } }),
    { kind: 'org-widen', org: ORG, change: { what: 'team', team: TEAM, member: MEMBER, role: 'admin' } });
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'team', team: TEAM, member: MEMBER, role: 'owner' } }), null);
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'team', team: 'tm_../x', member: MEMBER } }), null);
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'team', member: MEMBER } }), null);
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'team', team: TEAM, member: 'priya@acme.example' } }), null);
  const policy = { sharing: { enabled: true, external: { dev: 'allowed' } }, reconfirm: { days: { prod: 30 } }, transport: { relay: 'relay-only' } };
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'policy', team: TEAM, policy, member: MEMBER } }),
    { kind: 'org-widen', org: ORG, change: { what: 'policy', team: TEAM, policy } });
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'policy', policy } }),
    { kind: 'org-widen', org: ORG, change: { what: 'policy', policy } });
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'policy' } }), null, 'no policy');
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'policy', policy, team: 'x' } }), null);
  assert.equal(teamAction({ kind: 'org-widen', org: 'og_x', change: { what: 'external' } }), null);
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'domain', domain: 'acme.io', member: MEMBER } }),
    { kind: 'org-widen', org: ORG, change: { what: 'domain', domain: 'acme.io' } });
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'domain', domain: 'bücher.example' } }),
    { kind: 'org-widen', org: ORG, change: { what: 'domain', domain: 'bücher.example' } });
  for (const domain of [undefined, '', 'acme io', 'alex@acme.io', 'https://acme.io', 'acme.io/x', 'a\u200bcme.io', 'x'.repeat(254)]) {
    assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'domain', domain } }), null, String(domain));
  }
  assert.equal(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'everything' } }), null);
  assert.equal(teamAction({ kind: 'org-widen', org: ORG }), null);
});

test('the Teams page’s policy editor sends a whole policy with its version, which main passes on as it is', () => {
  const env = <T>(dev: T, stage: T, prod: T) => ({ dev, stage, prod });
  // Every setting of GateRook's default policy, as the core answers it and the editor sends it back.
  const whole = {
    sharing: { enabled: true, external: env('allowed', 'allowed', 'not-allowed') },
    modes: { remote: env('allowed', 'allowed', 'allowed'), copy: env('allowed', 'allowed', 'allowed') },
    remote: { access: env('anytime', 'anytime', 'ask'), limits: { callsPerMinute: 60, concurrent: 4, bytesPerHour: 67_108_864 } },
    lease: { days: { dev: { default: 7, max: 30 }, stage: { default: 7, max: 30 }, prod: { default: 1, max: 3 } } },
    verification: { code: env('never', 'never', 'new-devices') },
    reconfirm: { days: env(30, 30, 7) },
    copy: { requireProtection: true }, recipient: { showSettings: false }, transport: { relay: 'direct-only' },
    invite: { members: true }, join: { auto: false },
    share: { maxDays: env(365, 365, 120) },
    updates: { widen: env('auto', 'auto', 'confirm') },
    proxies: { relay: 'not-allowed', serve: env('allowed', 'allowed', 'not-allowed') },
    version: 7,
  };
  assert.deepEqual(policyOf(whole), whole);
  assert.deepEqual(teamAction({ kind: 'org-widen', org: ORG, change: { what: 'policy', policy: whole } }),
    { kind: 'org-widen', org: ORG, change: { what: 'policy', policy: whole } });
  assert.equal(policyOf({ ...whole, version: 7.5 }), null, 'a version is a whole number');
});

test('a policy is rebuilt from settings of the forms a policy has, and nothing else', () => {
  const nested = { a: { b: { c: { d: { e: { f: { g: { h: true } } } } } } } };
  assert.deepEqual(policyOf(nested), nested, 'eight levels, the policy itself counted');
  assert.equal(policyOf({ a: nested }), null, 'nine levels');
  assert.equal(policyOf([{ sharing: true }]), null);
  assert.equal(policyOf('{"sharing":true}'), null);
  assert.equal(policyOf({ sharing: { enabled: 'yes please' } }), null, 'text that is no setting’s word');
  assert.equal(policyOf({ sharing: { enabled: null } }), null);
  assert.equal(policyOf({ share: { maxDays: { prod: 1.5 } } }), null);
  assert.equal(policyOf({ share: { maxDays: { prod: 2 ** 60 } } }), null);
  assert.equal(policyOf({ modes: ['copy'] }), null);
  assert.equal(policyOf({ __proto__x: true }), null);
  assert.equal(policyOf({ 'sharing.enabled': true }), null, 'a name is one setting’s');
  assert.equal(policyOf(JSON.parse('{"__proto__":{"polluted":true}}')), null);
  const many: Record<string, number> = {};
  for (let i = 0; i < 300; i++) many[`s${i}`] = i;
  assert.equal(policyOf(many), null);
  assert.deepEqual(policyOf({}), {});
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
async function fakeCore(t: TestContext, answer: { text?: unknown; confirmed?: unknown; comparison?: string; detail?: string; refuse?: number;
    refuseRun?: number; stallRun?: boolean; page?: unknown; ran?: unknown } = {}) {
  const calls: Array<{ path: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body: unknown = text ? JSON.parse(text) : null;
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
        confirmed: 'confirmed' in answer ? answer.confirmed : DIGEST, comparison: answer.comparison, detail: answer.detail }));
    } else if (req.url === '/internal/teams/actions') {
      if (answer.stallRun) return;
      if (answer.refuseRun) {
        res.statusCode = answer.refuseRun;
        res.end(JSON.stringify({ title: 'Changed meanwhile', detail: 'This changed while you were confirming it.' }));
        return;
      }
      res.end(JSON.stringify('ran' in answer ? answer.ran : { id: 'gr_' + 'B'.repeat(22) }));
    } else if (req.url?.startsWith('/internal/team-sign-ins/')) {
      res.end(JSON.stringify('page' in answer ? answer.page : { url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const core: CoreEndpoint = { port: (server.address() as { port: number }).port,
    launchSecret: Buffer.alloc(32, 1).toString('base64url'), instanceNonce: 'team-test' };
  return { core, calls };
}

const approve = { kind: 'approve-request', share: SHARE, request: 'req_abc123def456' };

test('a long native host roster must be shown and accepted before confirmation can create the share', async t => {
  const detail = 'This share includes two services and three named hosts.';
  const { core, calls } = await fakeCore(t, { detail });
  const change = { endpoint: 'dev', org: ORG, team: null, title: 'Data', mode: 'remote', access: 'anytime',
    updates: 'confirm', approvals: 'host', hostExchange: true, expiresAt: null, invitees: [],
    tools: [{ connection: 'db', tool: 'query', ceiling: 'READ_ONLY' }],
    audience: { kind: 'organization', teams: [], addresses: [] }, participants: [{ address: 'sam@company.example', role: 'host' }] };
  const action = { kind: 'share-create-hosts', org: ORG, change };
  const shown: string[] = [];
  assert.equal(await runTeamAction(core, async () => assert.fail('An unreviewed share cannot be verified'), action,
    1000, async text => { shown.push(text); return false; }), 'cancelled');
  assert.deepEqual(shown, [detail]);
  assert.deepEqual(calls.map(c => c.path), ['/internal/teams/actions/description']);
});

test('editing the audience requires a review of the affected participants before verification', async t => {
  const prior = { kind: 'share-audience', share: SHARE, revision: 1, audience: {
    kind: 'people', addresses: ['sam@company.example'], teams: [],
  } };
  const missing = await fakeCore(t, {});
  const unexpected = async () => assert.fail('Unreviewed access changes cannot run');
  await assert.rejects(runTeamAction(missing.core, unexpected, prior), /could not display/);
  const detail = 'Reviewed roster before and after the change';
  const { core, calls } = await fakeCore(t, { detail });
  assert.equal(await runTeamAction(core, unexpected, prior, 1000, async shown => {
    assert.equal(shown, detail);
    return false;
  }), 'cancelled');
  assert.deepEqual(calls.map(c => c.path), ['/internal/teams/actions/description']);
});

test('what a prompt names only in part is shown whole before it, and only for the actions that widen by a list', async t => {
  const detail = 'Everyone it invites: a@acme.example, b@acme.example, c@acme.example, d@acme.example.';
  const { core, calls } = await fakeCore(t, { detail });
  const lists = [{ kind: 'share-invite', share: SHARE, invitees: [{ address: 'a@acme.example', external: false }] },
    { kind: 'share-tools', share: SHARE, tools: [{ connection: 'db', tool: 'query', ceiling: 'BYPASS' }] },
    { kind: 'org-admit', org: ORG, change: { what: 'invite', addresses: ['a@acme.example'] } },
    { kind: 'org-widen', org: ORG, change: { what: 'policy', policy: { sharing: { enabled: true } } } }];
  for (const action of lists) {
    const shown: string[] = [];
    assert.equal(await runTeamAction(core, async () => assert.fail('Nothing is verified before the list was seen'), action,
      1000, async (text, kind) => { shown.push(`${kind}: ${text}`); return false; }), 'cancelled');
    assert.deepEqual(shown, [`${action.kind}: ${detail}`]);
  }
  assert.deepEqual(calls.map(c => c.path), lists.map(() => '/internal/teams/actions/description'));
  await assert.rejects(runTeamAction(core, async () => true, approve, 1000, async () => true), /could not display/);
});

test('a required device comparison must be confirmed before the grant is approved', async (t) => {
  const comparison = 'confirm that the device code matches the one compared with Bob';
  const { core, calls } = await fakeCore(t, { comparison });
  const asked: string[] = [];
  const outcome = await runTeamAction(core, async (reason) => { asked.push(reason); return false; }, approve);
  assert.equal(outcome, 'cancelled');
  assert.deepEqual(asked, [comparison]);
  assert.deepEqual(calls.map((c) => c.path), ['/internal/teams/actions/description']);
});

test('main shows the core’s description, and runs only what the person confirmed', async (t) => {
  const { core, calls } = await fakeCore(t);
  const prompts: string[] = [];
  const result = await runTeamAction(core, async (reason) => { prompts.push(reason); return true; },
    { ...approve, who: 'the page’s words', title: 'never shown' });
  assert.deepEqual(prompts, ['share “Stage” with bob@acme.example']);
  assert.equal(result, 'done');
  assert.deepEqual(calls, [
    { path: '/internal/teams/actions/description', body: approve },
    { path: '/internal/teams/actions', body: { action: approve, confirmed: DIGEST } },
  ]);
});

test('of an organization’s action, the page gets the state, the new organization and a recovery code, nothing else', async (t) => {
  // A code as the core makes it now: five groups of eight base32 characters (OrgRecovery.newCode).
  const code = 'ABCDEFGH IJKLMNOP QRSTUVWX YZ234567 ABCDEFGH';
  const created = { org: { id: ORG, name: 'Acme', members: [{ person: { email: 'alex@acme.example' } }] }, recoveryCode: code };
  const made = await fakeCore(t, { ran: created });
  assert.deepEqual(await runTeamAction(made.core, async () => true, { kind: 'org-create', change: { name: 'Acme',
    orgKind: 'company', recovery: true } }), { outcome: 'done', answer: { org: { id: ORG }, recoveryCode: code } });
  const waiting = await fakeCore(t, { ran: { id: 'pr_' + 'P'.repeat(22), state: 'open', payload: { add: [] } } });
  assert.deepEqual(await runTeamAction(waiting.core, async () => true, { kind: 'org-root', org: ORG,
    change: { what: 'threshold', threshold: 2 } }), { outcome: 'done', answer: { state: 'open' } });
  // A code of another form, and the answer of any other action, stay in main.
  const odd = await fakeCore(t, { ran: { recoveryCode: '<b>code</b>', state: 'Done!' } });
  assert.equal(await runTeamAction(odd.core, async () => true, { kind: 'org-root', org: ORG,
    change: { what: 'recovery' } }), 'done');
  const share = await fakeCore(t, { ran: { recoveryCode: code, state: 'open' } });
  assert.equal(await runTeamAction(share.core, async () => true, approve), 'done');
});

test('a change of a share\'s tools reaches the core only as tools, each a connection, a tool and a known ceiling', () => {
  const tools = [{ connection: 'shop-db', tool: 'sql_query', ceiling: 'APPROVAL' }, { connection: 'shop-db', tool: 'sql_execute', ceiling: 'OFF' }];
  assert.deepEqual(teamAction({ kind: 'share-tools', share: SHARE, tools, title: 'ignored' }), { kind: 'share-tools', share: SHARE, tools });
  assert.deepEqual(teamAction({ kind: 'share-tools', share: SHARE, tools: [{ ...tools[0], extra: 'dropped' }] }),
    { kind: 'share-tools', share: SHARE, tools: [tools[0]] });
  for (const bad of [[], [{ ...tools[0], ceiling: 'FORWARD' }], [{ ...tools[0], tool: '' }], [{ ...tools[0], connection: 'a\u202eb' }],
    [{ connection: 'x', tool: 'y' }], 'sql_query', Array.from({ length: 501 }, () => tools[0])]) {
    assert.equal(teamAction({ kind: 'share-tools', share: SHARE, tools: bad }), null, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(teamAction({ kind: 'share-tools', share: '../x', tools }), null);
});

test('people added to a share reach the core only as addresses with their external flag, at most 50', () => {
  const invitees = [{ address: 'sam@acme.example', external: false }, { address: 'jo@partner.example', external: true }];
  assert.deepEqual(teamAction({ kind: 'share-invite', share: SHARE, invitees, note: 'ignored' }), { kind: 'share-invite', share: SHARE, invitees });
  for (const bad of [[], [{ address: 'not-an-address', external: false }], [{ address: 'sam@acme.example' }],
    [{ address: 'sam@acme.example', external: 'no' }], Array.from({ length: 51 }, () => invitees[0])]) {
    assert.equal(teamAction({ kind: 'share-invite', share: SHARE, invitees: bad }), null, JSON.stringify(bad).slice(0, 80));
  }
});

test('a recovery code reaches the page only as the core writes one: groups of eight now, an earlier code in fives', () => {
  for (const code of ['ABCDEFGH IJKLMNOP QRSTUVWX YZ234567 ABCDEFGH', 'AAAQE AYEAU DAOCA JBIFQ YDIOB 4']) {
    assert.deepEqual(actionAnswer('org-create', { recoveryCode: code, org: { id: ORG } }), { org: { id: ORG }, recoveryCode: code });
    assert.deepEqual(actionAnswer('org-root', { recoveryCode: code }), { recoveryCode: code });
  }
  for (const odd of ['ABCDE FGHIJ KLMNO PQRST UVWXY Z2345', 'ABCDEFGH IJKLMNOP QRSTUVWX YZ234567', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGH',
    'abcdefgh ijklmnop qrstuvwx yz234567 abcdefgh', 'ABCDEFGH-IJKLMNOP-QRSTUVWX-YZ234567-ABCDEFGH', 'ABCDEFG1 IJKLMNOP QRSTUVWX YZ234567 ABCDEFGH',
    ' ABCDEFGH IJKLMNOP QRSTUVWX YZ234567 ABCDEFGH', 'ABCDEFGH IJKLMNOP QRSTUVWX YZ234567 ABCDEFGH\n']) {
    assert.equal(actionAnswer('org-create', { recoveryCode: odd }), null, odd);
  }
});

test('nothing runs unless the person confirmed, and saying no is an answer, not an error', async (t) => {
  const { core, calls } = await fakeCore(t);
  assert.equal(await runTeamAction(core, async () => false, approve), 'cancelled');
  assert.deepEqual(calls.map((c) => c.path), ['/internal/teams/actions/description']);
});

test('one prompt at a time, and none right after the person said no', async () => {
  let now = 1_000;
  let release: (confirmed: boolean) => void = () => {};
  const prompts: string[] = [];
  const gate = new VerificationGate((reason) => {
    prompts.push(reason);
    return new Promise<boolean>((resolve) => { release = resolve; });
  }, () => now, 3_000);
  const first = gate.verify('share “Stage” with bob@acme.example');
  await assert.rejects(gate.verify('share everything'), /Another confirmation is open/);
  assert.deepEqual(prompts, ['share “Stage” with bob@acme.example'], 'the second request showed nothing');
  release(false);
  assert.equal(await first, false);
  await assert.rejects(gate.verify('share “Stage” with bob@acme.example'), /Wait a few seconds/);
  assert.equal(prompts.length, 1);
  now += 3_000;
  const again = gate.verify('share “Stage” with bob@acme.example');
  release(true);
  assert.equal(await again, true);
  const next = gate.verify('accept');
  release(true);
  assert.equal(await next, true, 'no pause after a confirmation');
});

test('what the core refuses after the prompt is told in its words; no answer is told as unknown, not as failed', async (t) => {
  const refused = await fakeCore(t, { refuseRun: 409 });
  await assert.rejects(runTeamAction(refused.core, async () => true, approve),
    (e: Error) => e.name === 'Error' && e.message === 'Changed meanwhile: This changed while you were confirming it.');
  const stalled = await fakeCore(t, { stallRun: true });
  await assert.rejects(runTeamAction(stalled.core, async () => true, approve, 200),
    (e: Error) => /can’t tell whether this was done/.test(e.message) && !/ECONN|socket|127\.0\.0\.1/.test(e.message));
  const gone: CoreEndpoint = { ...stalled.core, port: 1 };
  await assert.rejects(runTeamAction(gone, async () => true, approve, 200),
    (e: Error) => /didn’t answer\. Nothing was changed/.test(e.message) && !/ECONN|127\.0\.0\.1/.test(e.message));
});

test('the sign-in page comes from the core and is checked here', async (t) => {
  const { core } = await fakeCore(t);
  assert.equal(await teamSignInUrl(core, 'tsi_abc123def456'), 'https://accounts.google.com/o/oauth2/v2/auth?x=1');
  await assert.rejects(teamSignInUrl(core, 'tsi_../x'), /Unknown sign-in/);
  await assert.rejects(teamSignInUrl(null, 'tsi_abc123def456'), /core isn’t running/);
  const local = await fakeCore(t, { page: { url: 'http://127.0.0.1:4545/authorize' } });
  await assert.rejects(teamSignInUrl(local.core, 'tsi_abc123def456'), /only Google’s or Microsoft’s/);
  assert.equal(await teamSignInUrl(local.core, 'tsi_abc123def456', true), 'http://127.0.0.1:4545/authorize');
  const empty = await fakeCore(t, { page: null });
  await assert.rejects(teamSignInUrl(empty.core, 'tsi_abc123def456'),
    (e: Error) => e.name === 'Error' && /only Google’s or Microsoft’s/.test(e.message));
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
