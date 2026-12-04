import { Org, OrgHistoryEntry, OrgKey, OrgMember } from '../../core/api/teams.api';
import { adminsCounted, historyLines, listed, memberNames, proposalWords, rootChangeWords, rootStateOf } from './org-words';

/**
 * An organization's history in words: one sentence for every operation of the log (docs/teams.md §11), made from the
 * entry's operation, fields and signers alone.
 */

const alex = { provider: 'google', key: 'google:alex' };
const priya = { provider: 'google', key: 'google:priya' };
const sam = { provider: 'google', key: 'google:sam' };
const lena = { provider: 'entra', key: 'entra:lena' };
const PLATFORM = 'tm_platform';
const DATA = 'tm_data';

function member(name: string, email: string): OrgMember {
  return { person: { id: email, name, email, organization: null, provider: 'google' }, role: 'member', external: false, state: 'active' };
}

/** Acme as it is now: Lena left, so only the history still knows her address. */
const acme: Pick<Org, 'name' | 'members'> = {
  name: 'Acme',
  members: [member('Alex Morgan', 'alex@acme.example'), member('Priya Nair', 'priya@acme.example'), member('Sam Lee', 'sam@acme.example')],
};

function root(id: string, account: { provider: string; key: string }, address: string): Record<string, unknown> {
  return { id, jwk: {}, account, address, organization: 'acme.example', certificate: 'c' };
}

let seq = 0;
function entry(op: string, by: string | string[], fields: Record<string, unknown>): OrgHistoryEntry {
  return { seq: seq++, at: '2026-10-20T08:30:00Z', op, signedBy: Array.isArray(by) ? by : [by], fields };
}

/** The sentences of a history written oldest first, as the page shows them: newest first. */
function told(entries: OrgHistoryEntry[]): string[] {
  return historyLines([...entries].reverse(), acme).map((l) => l.text).reverse();
}

beforeEach(() => (seq = 0));

describe('an organization’s history in words', () => {
  it('tells every operation of the log, naming people and teams as the history had them', () => {
    const A = 'alex@acme.example';
    const P = 'priya@acme.example';
    const entries = [
      entry('org.create', A, { kind: 'company', name: 'Acme Inc', k: 1, sources: [], policy: {}, roots: [root('d-alex', alex, A), { id: 'recovery:one', jwk: {} }] }),
      entry('org.update', A, { name: 'Acme' }),
      entry('org.update', A, { allowExternal: true, admission: { hosts: 'internal' } }),
      entry('source.add', A, { provider: 'google', domain: 'acme.example' }),
      entry('source.add', A, { provider: 'entra', tenant: '11111111-2222-3333-4444-555555555555' }),
      entry('source.remove', A, { provider: 'google', domain: 'old.example' }),
      entry('policy.set', A, { policy: {}, version: 2 }),
      entry('team.create', A, { team: PLATFORM, name: 'Platform' }),
      entry('team.create', A, { team: DATA, name: 'Numbers' }),
      entry('team.update', A, { team: DATA, name: 'Data' }),
      entry('policy.set', A, { team: DATA, policy: {}, version: 1 }),
      entry('member.invite', A, { address: P, external: false, until: 1 }),
      entry('member.add', A, { account: priya, address: P, external: false, device: { id: 'd-priya', jwk: {} }, certificate: 'c', invite: 'op' }),
      entry('member.invite', A, { address: 'sam@acme.example', external: false, team: DATA, until: 1 }),
      entry('member.uninvite', A, { invite: 'op' }),
      entry('member.add', A, { account: sam, address: 'sam@acme.example', external: false, device: { id: 'd-sam', jwk: {} }, certificate: 'c', request: 'jr_1' }),
      entry('member.add', P, { account: lena, address: 'lena@partner.example', external: true, device: { id: 'd-lena', jwk: {} }, certificate: 'c', offer: 'sh_1' }),
      entry('team.add', A, { team: PLATFORM, account: priya, role: 'member' }),
      entry('team.add', A, { team: DATA, account: sam, role: 'admin' }),
      entry('team.remove', A, { team: PLATFORM, account: priya }),
      entry('team.remove', 'sam@acme.example', { team: DATA, account: sam }),
      entry('host.designate', A, { account: priya, team: PLATFORM, device: { id: 'd-priya', jwk: {} }, certificate: 'c', roles: ['relay', 'serve'], until: 1 }),
      entry('host.accept', P, { designation: 'op', device: 'd-priya' }),
      entry('host.designate', A, { account: sam, device: { id: 'd-sam', jwk: {} }, certificate: 'c', roles: ['relay'], until: 1 }),
      entry('host.accept', 'sam@acme.example', { designation: 'op', device: 'd-sam' }),
      entry('host.end', A, { account: priya }),
      entry('host.end', 'sam@acme.example', { account: sam }),
      entry('member.device', A, { account: sam, device: { id: 'd-sam-2', jwk: {} }, certificate: 'c' }),
      entry('device.remove', A, { account: sam, device: 'd-sam-1' }),
      entry('device.remove', 'sam@acme.example', { account: sam, device: 'd-sam-3' }),
      entry('member.remove', A, { account: lena, reason: 'removed' }),
      entry('member.remove', 'sam@acme.example', { account: sam, reason: 'left' }),
      entry('team.delete', A, { team: DATA }),
      entry('org.delete', [A, P], {}),
    ];
    expect(told(entries)).toEqual([
      'Alex Morgan created Acme Inc, with a recovery code',
      'Alex Morgan renamed Acme Inc to Acme',
      'Alex Morgan allowed external members and let hosts admit colleagues of the company’s own domains',
      'Alex Morgan trusted the domain acme.example',
      'Alex Morgan trusted the Microsoft tenant 11111111-2222-3333-4444-555555555555',
      'Alex Morgan stopped trusting the domain old.example',
      'Alex Morgan changed the policy',
      'Alex Morgan created the team Platform',
      'Alex Morgan created the team Numbers',
      'Alex Morgan renamed the team Numbers to Data',
      'Alex Morgan changed the policy of the team Data',
      'Alex Morgan invited priya@acme.example',
      'Priya Nair joined Acme, invited by Alex Morgan',
      'Alex Morgan invited sam@acme.example, for the team Data',
      'Alex Morgan withdrew an invitation',
      'Alex Morgan let Sam Lee join Acme',
      // Somebody who left since is named by the address the history holds for them.
      'lena@partner.example joined Acme as an external member when Priya Nair approved their request for a share',
      'Alex Morgan added Priya Nair to the team Platform',
      'Alex Morgan made Sam Lee an admin of the team Data',
      'Alex Morgan removed Priya Nair from the team Platform',
      'Sam Lee left the team Data',
      'Alex Morgan made Priya Nair a host for Platform',
      'Priya Nair accepted the host role for Platform',
      'Alex Morgan asked Sam Lee to pass sessions along for Acme',
      'Sam Lee agreed to pass sessions along for Acme',
      'Alex Morgan ended Priya Nair’s host role for Platform',
      'Sam Lee stopped passing sessions along',
      'Alex Morgan put another computer of Sam Lee in the place of the one they joined from',
      'Alex Morgan took a computer of Sam Lee out: it was removed from their account',
      'Sam Lee took one of their computers out: it was removed from their account',
      'Alex Morgan removed lena@partner.example from Acme',
      'Sam Lee left Acme',
      'Alex Morgan deleted the team Data',
      'Alex Morgan deleted Acme',
    ]);
  });

  it('tells changes to the admins by what they do to the people, their computers, the recovery code and the rule', () => {
    const A = 'alex@acme.example';
    const P = 'priya@acme.example';
    const entries = [
      entry('org.create', A, { kind: 'company', name: 'Acme', k: 1, sources: [], policy: {}, roots: [root('d-alex', alex, A)] }),
      entry('member.add', A, { account: priya, address: P, external: false, device: { id: 'd-priya', jwk: {} }, certificate: 'c', invite: 'op' }),
      entry('root.change', A, { add: [root('d-priya', priya, P)], remove: [], k: 1 }),
      entry('root.change', P, { add: [root('d-priya-2', priya, P)], remove: [], k: 1 }),
      entry('root.change', A, { add: [{ id: 'recovery:one', jwk: {} }], remove: [], k: 1 }),
      entry('root.change', A, { add: [], remove: [], k: 2 }),
      entry('root.change', [A, P], { add: [{ id: 'recovery:two', jwk: {} }], remove: ['recovery:one'], k: 2 }),
      entry('root.change', [P, A], { add: [], remove: ['d-priya-2'], k: 2 }),
      entry('root.change', [A, P], { add: [], remove: ['d-priya'], k: 1 }),
      entry('root.change', ['the recovery code'], { add: [root('d-alex-2', alex, A)], remove: [], k: 1 }),
      entry('root.change', A, { add: [], remove: ['recovery:two'], k: 1 }),
    ];
    const lines = historyLines([...entries].reverse(), acme).reverse();
    expect(lines.map((l) => l.text).slice(2)).toEqual([
      'Alex Morgan made Priya Nair an admin',
      'Priya Nair added another admin computer of their own',
      'Alex Morgan created a recovery code',
      // Three computers sign for two admins, and each signs by itself.
      'Alex Morgan set changes to admins to need 2 of 3 admin computers',
      'Alex Morgan replaced the recovery code',
      'Priya Nair took one of their own computers out of the admins',
      'Alex Morgan stopped Priya Nair being an admin and set changes to admins to need 1 of 1 admin',
      'Alex Morgan recovered admin access with the recovery code',
      'Alex Morgan removed the recovery code',
    ]);
    expect(lines.map((l) => l.signed).slice(6, 10)).toEqual([
      'Signed by Alex Morgan and Priya Nair',
      'Signed by Priya Nair and Alex Morgan',
      'Signed by Alex Morgan and Priya Nair',
      'Signed with the recovery code',
    ]);
  });

  it('keeps an address as it is written, and says so about an operation it doesn’t know', () => {
    const entries = [
      entry('org.create', 'dana@elsewhere.example', { kind: 'group', name: 'Checkout', k: 1, sources: [], policy: {}, roots: [] }),
      entry('team.merge', 'dana@elsewhere.example', {}),
      entry('team.add', [], { team: 'tm_gone', account: { provider: 'google', key: 'google:nobody' }, role: 'member' }),
    ];
    expect(told(entries)).toEqual([
      'dana@elsewhere.example created Checkout',
      'dana@elsewhere.example made a change this version of GateRook doesn’t describe (team.merge)',
      'Someone added someone to a team',
    ]);
  });
});

describe('changes to the admins that wait', () => {
  const key: Pick<OrgKey, 'admins' | 'recovery' | 'threshold'> = {
    threshold: 2, recovery: true,
    admins: [
      { device: 'd-alex', member: 'm-alex', address: 'alex@acme.example', thisComputer: true },
      { device: 'd-priya', member: 'm-priya', address: 'priya@acme.example', thisComputer: false },
    ],
  };
  const org = { ...acme, key: { ...key, companyCode: '', verifiedAt: null, problem: null, signsHere: true, namedHere: true } };

  it('says what a proposal does, as it follows "proposes to"', () => {
    const proposes = (payload: Record<string, unknown>, op = 'root.change'): string => proposalWords({ op, payload }, org);
    expect(proposes({ add: [root('d-sam', sam, 'sam@acme.example')], remove: [], k: 2 })).toBe('make Sam Lee an admin');
    expect(proposes({ add: [root('d-alex-2', alex, 'alex@acme.example')], remove: [], k: 2 })).toBe('add another admin computer for Alex Morgan');
    expect(proposes({ add: [], remove: ['d-priya'], k: 1 })).toBe('stop Priya Nair being an admin and make changes to admins need 1 of 1 admin');
    expect(proposes({ add: [{ id: 'recovery:new', jwk: {} }], remove: ['recovery:old'], k: 2 })).toBe('replace the recovery code');
    expect(proposes({ add: [], remove: ['recovery:old'], k: 2 })).toBe('remove the recovery code');
    expect(proposes({ add: [], remove: [], k: 1 })).toBe('make changes to admins need 1 of 2 admins');
    expect(proposes({ add: [], remove: ['d-unknown'], k: 2 })).toBe('take a computer out of the admins');
    expect(proposes({ add: [], remove: [], k: 2 })).toBe('change nothing about the admins');
    expect(proposes({}, 'org.delete')).toBe('delete Acme');
    expect(proposalWords({ op: 'root.change', payload: null }, org)).toBe('change the admins');
  });

  it('says what a change did to the admins, and who they are afterwards', () => {
    const before = rootStateOf(key);
    const change = rootChangeWords({ add: [root('d-sam', sam, 'sam@acme.example')], remove: ['d-alex'], k: 2 }, before, memberNames(acme), true);
    expect(change.words).toEqual(['made Sam Lee an admin', 'stopped Alex Morgan being an admin']);
    expect([...change.after.signers.values()]).toEqual(['priya@acme.example', null, 'sam@acme.example']);
    expect(change.after.k).toBe(2);
  });

  it('counts admins, and computers once an admin signs from more than one', () => {
    expect(adminsCounted(['a@x.example'])).toBe('1 admin');
    expect(adminsCounted(['a@x.example', 'b@x.example', null])).toBe('2 admins');
    expect(adminsCounted(['a@x.example', 'A@x.example', 'b@x.example'])).toBe('3 admin computers');
  });

  it('lists names as a sentence does', () => {
    expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map(listed)).toEqual(['', 'a', 'a and b', 'a, b and c']);
  });
});
