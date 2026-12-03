import { Iso } from '../../core/api/types';
import { Org, OrgHistoryEntry, OrgKey, OrgProposal } from '../../core/api/teams.api';

/**
 * An organization's history and the changes to its admins, in words (docs/teams.md §11). The core answers each
 * entry with its operation and fields; the sentences are made here, from the entries alone: who a change names is
 * found in the entries before it, so somebody who left since still has a name.
 */

/** One change of an organization's history, as the History card writes it. */
export interface HistoryLine {
  readonly seq: number;
  readonly at: Iso;
  /** "Alex Morgan made Sam Lee a host for Data". */
  readonly text: string;
  /** "Signed by Alex Morgan", "Signed by Priya Nair and Alex Morgan", "Signed with the recovery code". */
  readonly signed: string;
  readonly target?: string;
}

/** How a person is named: by the name their member row shows for the address the history holds, else the address. */
export type NameOf = (address: string) => string;

/**
 * The admins' computers and the recovery key at one point of the history: each signer's id with the address the
 * history holds for its admin, or null for the recovery key; and how many of them a change to the admins needs.
 */
export interface RootState {
  readonly signers: ReadonlyMap<string, string | null>;
  readonly k: number;
}

type Fields = Readonly<Record<string, unknown>>;

/** How the history writes the recovery key among an entry's signers, and the prefix of its signer id. */
const RECOVERY_SIGNER = 'the recovery code';
const RECOVERY_ID = 'recovery:';

function text(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function object(v: unknown): Fields | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Fields) : null;
}

function list(v: unknown): readonly unknown[] {
  return Array.isArray(v) ? v : [];
}

function accountKey(v: unknown): string | null {
  return text(object(v)?.['key']);
}

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

/** "a", "a and b", "a, b and c". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** A sentence's first letter as a capital; an address that starts one stays as it is written. */
function capitalized(sentence: string): string {
  if (sentence.length === 0 || sentence.split(' ', 1)[0].includes('@')) return sentence;
  return sentence[0].toUpperCase() + sentence.slice(1);
}

/** Names people by the organization's members: the name beside the address the history holds for them. */
export function memberNames(org: Pick<Org, 'members'>): NameOf {
  const names = new Map<string, string>();
  for (const m of org.members) {
    if (m.person.email && m.person.name) names.set(m.person.email.toLowerCase(), m.person.name);
  }
  return (address) => names.get(address.toLowerCase()) ?? address;
}

/**
 * "3 admins", or "4 admin computers" once an admin signs from more than one: a change to the admins counts
 * computers, so two computers of one admin are two signatures.
 */
export function adminsCounted(signers: Iterable<string | null>): string {
  const addresses = [...signers].filter((a): a is string => a !== null);
  const people = new Set(addresses.map((a) => a.toLowerCase())).size;
  if (people === addresses.length) return addresses.length === 1 ? '1 admin' : `${addresses.length} admins`;
  return `${addresses.length} admin computers`;
}

/** The admins' computers as the organization's key has them now. */
export function rootStateOf(key: Pick<OrgKey, 'admins' | 'recovery' | 'threshold'>): RootState {
  const signers = new Map<string, string | null>();
  for (const a of key.admins) signers.set(a.device, a.address);
  if (key.recovery) signers.set(RECOVERY_ID, null);
  return { signers, k: key.threshold };
}

/**
 * What a change to the admins does (`root.change`: `add`, `remove`, `k`), against the admins before it: each part
 * as "made Sam Lee an admin" (`past`) or "make Sam Lee an admin", and the admins after it. `actor` is the address of
 * who made the change, where a sentence starts with them: what they did to their own computers reads as theirs.
 */
export function rootChangeWords(fields: Fields, before: RootState, nameOf: NameOf, past: boolean, actor: string | null = null): { readonly words: string[]; readonly after: RootState } {
  const after = new Map(before.signers);
  const added: string[] = [];
  let recoveryAdded = false;
  for (const raw of list(fields['add'])) {
    const entry = object(raw);
    const id = text(entry?.['id']);
    if (!entry || !id) continue;
    const address = text(entry['address']);
    if (!address || id.startsWith(RECOVERY_ID)) {
      recoveryAdded = true;
      after.set(id, null);
    } else {
      added.push(address);
      after.set(id, address);
    }
  }
  const removed: string[] = [];
  let recoveryRemoved = false;
  let unknownRemoved = 0;
  for (const raw of list(fields['remove'])) {
    const id = text(raw);
    if (!id) continue;
    const address = before.signers.get(id);
    // The recovery key: by its id, or by its place in a root set that only says that one exists.
    if (id.startsWith(RECOVERY_ID) || address === null) {
      recoveryRemoved = true;
      // The key that was there goes, under whatever id the root set lists it; one this very change adds stays.
      for (const [signer, of] of before.signers) if (of === null) after.delete(signer);
    } else if (address === undefined) {
      unknownRemoved++;
    } else {
      removed.push(address);
    }
    after.delete(id);
  }

  const words: string[] = [];
  const seen = new Set<string>();
  for (const address of added) {
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const admin = [...before.signers.values()].some((a) => same(a, address));
    if (admin) words.push(`${past ? 'added' : 'add'} another admin computer${same(address, actor) ? ' of their own' : ` for ${nameOf(address)}`}`);
    else words.push(`${past ? 'made' : 'make'} ${nameOf(address)} an admin`);
  }
  seen.clear();
  for (const address of removed) {
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const stays = [...after.values()].some((a) => same(a, address));
    const own = same(address, actor);
    if (stays) words.push(`${past ? 'took' : 'take'} ${own ? 'one of their own computers' : `a computer of ${nameOf(address)}`} out of the admins`);
    else words.push(own ? `${past ? 'stopped' : 'stop'} being an admin` : `${past ? 'stopped' : 'stop'} ${nameOf(address)} being an admin`);
  }
  if (unknownRemoved > 0) words.push(`${past ? 'took' : 'take'} ${unknownRemoved === 1 ? 'a computer' : `${unknownRemoved} computers`} out of the admins`);
  if (recoveryAdded && recoveryRemoved) words.push(`${past ? 'replaced' : 'replace'} the recovery code`);
  else if (recoveryAdded) words.push(`${past ? 'created' : 'create'} a recovery code`);
  else if (recoveryRemoved) words.push(`${past ? 'removed' : 'remove'} the recovery code`);
  const k = typeof fields['k'] === 'number' ? (fields['k'] as number) : before.k;
  if (k !== before.k) {
    words.push(`${past ? 'set changes to admins to need' : 'make changes to admins need'} ${k} of ${adminsCounted(after.values())}`);
  }
  if (words.length === 0) words.push(past ? 'changed nothing about the admins' : 'change nothing about the admins');
  return { words, after: { signers: after, k } };
}

/** What a proposal does, after "… proposes to": "make Sam Lee an admin", "delete Acme". */
export function proposalWords(p: Pick<OrgProposal, 'op' | 'payload'>, org: Pick<Org, 'name' | 'members' | 'key'>): string {
  if (p.op === 'org.delete' || p.op === 'company.delete') return `delete ${org.name}`;
  if (!p.payload || !org.key) return 'change the admins';
  return listed(rootChangeWords(p.payload, rootStateOf(org.key), memberNames(org), false).words);
}

/**
 * The history in words, newest first as the core answers it. Every sentence starts with who signed the entry, and
 * names people, teams and the admins as the history had them at that entry.
 */
export function historyLines(newestFirst: readonly OrgHistoryEntry[], org: Pick<Org, 'name' | 'members'>): HistoryLine[] {
  const nameOf = memberNames(org);
  const addresses = new Map<string, string>();
  const teams = new Map<string, string>();
  const inviters = new Map<string, string>();
  const hosts = new Map<string, { readonly team: string | null; readonly serve: boolean }>();
  let roots: RootState = { signers: new Map(), k: 1 };
  let orgName = '';
  const out: HistoryLine[] = [];

  const person = (account: unknown): string => {
    const key = accountKey(account);
    const address = key ? addresses.get(key) : undefined;
    return address ? nameOf(address) : 'someone';
  };
  const addressOf = (account: unknown): string | null => {
    const key = accountKey(account);
    return (key && addresses.get(key)) || null;
  };
  const teamWords = (id: unknown): string => {
    const name = typeof id === 'string' ? teams.get(id) : undefined;
    return name ? `the team ${name}` : 'a team';
  };
  const scope = (team: string | null): string => (team ? (teams.get(team) ?? 'a team') : 'everyone');
  const rootEntries = (entries: unknown): void => {
    for (const raw of list(entries)) {
      const entry = object(raw);
      const key = accountKey(entry?.['account']);
      const address = text(entry?.['address']);
      if (key && address) addresses.set(key, address);
    }
  };

  for (const e of [...newestFirst].reverse()) {
    const f = e.fields ?? {};
    const signedBy = e.signedBy ?? [];
    const byPeople = signedBy.filter((s) => s !== RECOVERY_SIGNER);
    const who = byPeople.length > 0 ? nameOf(byPeople[0]) : signedBy.length > 0 ? 'someone with the recovery code' : 'someone';
    const self = (account: unknown): boolean => same(addressOf(account), byPeople[0]);
    const org0 = (): string => orgName || org.name;
    let line: string;
    switch (e.op) {
      case 'org.create': {
        orgName = text(f['name']) ?? orgName;
        rootEntries(f['roots']);
        const made = rootChangeWords({ add: f['roots'], remove: [], k: f['k'] }, { signers: new Map(), k: 1 }, nameOf, true);
        roots = made.after;
        const recovery = [...roots.signers.values()].some((a) => a === null);
        line = `${who} created ${org0()}${recovery ? ', with a recovery code' : ''}`;
        break;
      }
      case 'root.change': {
        rootEntries(f['add']);
        const change = rootChangeWords(f, roots, nameOf, true, byPeople[0] ?? null);
        roots = change.after;
        const recovered = byPeople.length === 0 ? list(f['add']).map((a) => text(object(a)?.['address'])).find((a) => !!a) : null;
        line = recovered ? `${nameOf(recovered)} recovered admin access with the recovery code` : `${who} ${listed(change.words)}`;
        break;
      }
      case 'org.update': {
        const parts: string[] = [];
        const renamed = text(f['name']);
        if (renamed) {
          parts.push(`renamed ${org0()} to ${renamed}`);
          orgName = renamed;
        }
        if (f['allowExternal'] === true) parts.push('allowed external members');
        if (f['allowExternal'] === false) parts.push('stopped allowing external members');
        const admits = text(object(f['admission'])?.['hosts']);
        if (admits === 'internal') parts.push('let hosts admit colleagues of the company’s own domains');
        if (admits === 'none') parts.push('stopped hosts admitting people');
        line = `${who} ${parts.length > 0 ? listed(parts) : `changed ${org0()}`}`;
        break;
      }
      case 'company.delete':
      case 'org.delete':
        line = `${who} deleted ${org0()}`;
        break;
      case 'source.add':
      case 'source.remove': {
        // A domain or tenant the company trusts: the people it invites there count as its own (docs/teams.md §6).
        const tenant = text(f['tenant']);
        const what = tenant ? `the Microsoft tenant ${tenant}` : `the domain ${text(f['domain']) ?? ''}`.trimEnd();
        line = `${who} ${e.op === 'source.add' ? 'trusted' : 'stopped trusting'} ${what}`;
        break;
      }
      case 'policy.set':
        line = f['team'] ? `${who} changed the policy of ${teamWords(f['team'])}` : `${who} changed the policy`;
        break;
      case 'member.invite': {
        const address = text(f['address']) ?? 'someone';
        inviters.set(address.toLowerCase(), who);
        const teams = Array.isArray(f['teams']) ? f['teams'] : f['team'] ? [f['team']] : [];
        line = `${who} invited ${address}${teams.length ? `, for ${listed(teams.map(teamWords))}` : ''}`;
        break;
      }
      case 'member.invite-teams': {
        const teams = list(f['teams']).map(teamWords);
        line = teams.length ? `${who} updated a pending invitation to include ${listed(teams)}`
          : `${who} removed team memberships from a pending invitation`;
        break;
      }
      case 'member.uninvite':
        line = `${who} withdrew an invitation`;
        break;
      case 'member.add': {
        const key = accountKey(f['account']);
        const address = text(f['address']);
        if (key && address) addresses.set(key, address);
        const joined = address ? nameOf(address) : 'Someone';
        const as = f['external'] === true ? ' as an external member' : '';
        if (f['invite']) {
          const by = address ? inviters.get(address.toLowerCase()) : undefined;
          line = `${joined} joined ${org0()}${as}${by ? `, invited by ${by}` : ''}`;
        } else if (f['request']) {
          line = `${who} let ${joined} join ${org0()}${as}`;
        } else if (f['offer']) {
          line = `${joined} joined ${org0()}${as} when ${who} approved their request for a share`;
        } else {
          line = `${joined} joined ${org0()}${as}`;
        }
        break;
      }
      case 'member.remove':
        line = f['reason'] === 'left' || self(f['account']) ? `${person(f['account'])} left ${org0()}` : `${who} removed ${person(f['account'])} from ${org0()}`;
        break;
      case 'member.device':
        line = `${who} put another computer of ${person(f['account'])} in the place of the one they joined from`;
        break;
      case 'team.create': {
        const name = text(f['name']) ?? '';
        if (typeof f['team'] === 'string') teams.set(f['team'], name);
        line = `${who} created the team ${name}`.trimEnd();
        break;
      }
      case 'team.update': {
        const was = teamWords(f['team']);
        const name = text(f['name']) ?? '';
        if (typeof f['team'] === 'string') teams.set(f['team'], name);
        line = `${who} renamed ${was} to ${name}`.trimEnd();
        break;
      }
      case 'team.delete':
        line = `${who} deleted ${teamWords(f['team'])}`;
        break;
      case 'team.add':
        line = f['role'] === 'admin'
          ? `${who} made ${person(f['account'])} an admin of ${teamWords(f['team'])}`
          : `${who} added ${person(f['account'])} to ${teamWords(f['team'])}`;
        break;
      case 'team.remove':
        line = self(f['account']) ? `${person(f['account'])} left ${teamWords(f['team'])}` : `${who} removed ${person(f['account'])} from ${teamWords(f['team'])}`;
        break;
      case 'host.designate': {
        const key = accountKey(f['account']);
        const serve = list(f['roles']).includes('serve');
        const team = text(f['team']);
        if (key) hosts.set(key, { team, serve });
        line = serve ? `${who} made ${person(f['account'])} a host for ${scope(team)}` : `${who} asked ${person(f['account'])} to pass sessions along for ${org0()}`;
        break;
      }
      case 'host.accept': {
        // The acceptance names its designation by an id the entries don't carry: it is the signer's own latest one.
        const key = [...addresses].find(([, address]) => same(address, byPeople[0]))?.[0];
        const role = key ? hosts.get(key) : undefined;
        if (!role) line = `${who} accepted a host role`;
        else line = role.serve ? `${who} accepted the host role for ${scope(role.team)}` : `${who} agreed to pass sessions along for ${org0()}`;
        break;
      }
      case 'host.end': {
        const key = accountKey(f['account']);
        const role = key ? hosts.get(key) : undefined;
        if (key) hosts.delete(key);
        const what = !role || role.serve ? `hosting${role ? ` for ${scope(role.team)}` : ''}` : 'passing sessions along';
        line = self(f['account'])
          ? `${person(f['account'])} stopped ${what}`
          : `${who} ended ${person(f['account'])}’s ${!role || role.serve ? `host role${role ? ` for ${scope(role.team)}` : ''}` : 'relaying'}`;
        break;
      }
      case 'device.remove':
        // A computer that was removed from its account signs for its person no longer; a host role on it ends.
        line = self(f['account'])
          ? `${person(f['account'])} took one of their computers out: it was removed from their account`
          : `${who} took a computer of ${person(f['account'])} out: it was removed from their account`;
        break;
      default:
        line = `${who} made a change this version of GateRook doesn’t describe (${e.op})`;
    }
    const recoverySigned = signedBy.includes(RECOVERY_SIGNER);
    const people = listed(byPeople.map(nameOf));
    const signed = recoverySigned
      ? `Signed with the recovery code${people ? ` and by ${people}` : ''}`
      : `Signed by ${people || 'a computer the history names'}`;
    const address = addressOf(f['account']) ?? text(f['address']);
    const team = text(f['team']);
    const target = address ? nameOf(address) : (team && teams.get(team)) || text(f['name']) || text(f['domain']);
    out.push({ seq: e.seq, at: e.at, text: capitalized(line), signed, ...(target ? { target } : {}) });
  }
  return out.reverse();
}
