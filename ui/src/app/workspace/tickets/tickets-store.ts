import { formatDate } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { Token } from 'marked';
import { Toasts } from '../../kit/toast';
import { codeOf, request } from '../client';
import type { Attachment } from '../model';
import { JiraStages, type Workflow } from './jira-stages';
import type { Metadata, TicketEdit } from './ticket-edit';
import { issueURL, ticketNames, type TicketName } from './ticket-name';

export type Provider = 'jira' | 'github';
export const providers = [
  {
    id: 'jira',
    name: 'Jira',
    label: 'Jira Cloud',
    noun: 'projects',
    icon: 'layers',
    token: 'API token',
  },
  {
    id: 'github',
    name: 'GitHub',
    label: 'GitHub Issues',
    noun: 'repositories',
    icon: 'circle-dot',
    token: 'Personal access token',
  },
] as const;
export interface Binding {
  id: string;
  provider: Provider;
  host: string;
  account: string;
  scopes: string[];
  checked: string;
  pending: boolean;
  method?: 'signin' | 'token';
  scopeNames?: Record<string, string>;
  truncated?: boolean;
  /** When the ticket system accepts requests again, as long as it refuses them. */
  limited?: string;
  /** The connected account that a pending one takes the place of. */
  replaces?: string;
}
/** The projects that an account can open. */
export type Projects = Pick<Binding, 'scopes' | 'scopeNames' | 'truncated'>;
/** An account as its ticket system writes it. */
export const accountName = ({ provider, account }: Pick<Binding, 'provider' | 'account'>) =>
  provider === 'github' ? '@' + account.replace(/^@/, '') : account;
export const systemName = (provider: Provider) => (provider === 'jira' ? 'Jira' : 'GitHub');
export interface Option {
  id: string;
  name: string;
}
/** An attachment of a Jira ticket. */
export interface TicketFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly type?: string;
}
export interface Sprint {
  id: number;
  name: string;
  state: string;
  startDate: string;
  endDate: string;
}
export interface LinkedIssue {
  readonly id?: string;
  readonly key: string;
  readonly title?: string;
  readonly status?: string;
  readonly phase?: 'todo' | 'active' | 'done';
  readonly type?: string;
  readonly relationship?: string;
  readonly url?: string;
}
export interface WebLink {
  readonly id?: string;
  readonly title: string;
  readonly url: string;
  readonly relationship?: string;
}
export interface Comment {
  id: string;
  revision: string;
  author: string;
  body: string;
  editable?: string;
  own: boolean;
  edited: boolean;
  rich?: readonly Token[];
  /** It is on its way to the ticket system. */
  sending?: boolean;
}
export interface Issue {
  id: string;
  key: string;
  revision: string;
  source: Provider;
  scope: string;
  project?: string;
  points?: string;
  due?: string;
  components?: string[];
  fixVersions?: string[];
  milestone?: string;
  title: string;
  description?: string;
  /** A Jira description with its formatting, when its lines do not show it. GitHub has Markdown. */
  rich?: readonly Token[];
  status: string;
  phase: 'todo' | 'active' | 'done';
  /** Local grouping only. The status and phase above always come from the tracker. */
  readonly workflow?: Workflow;
  /** When its phase changed last, where the ticket system says so. */
  moved?: string;
  type: string;
  priority?: string;
  assignees?: string[];
  reporter?: string;
  labels?: string[];
  sprints?: Sprint[];
  comments?: Comment[];
  /** The statuses that the ticket can get now, and where each one leads. */
  transitions?: (Option & { phase?: 'todo' | 'active' | 'done' })[];
  incomplete?: boolean;
  /** Markdown form of a Jira description when its ADF carries formatting. */
  editable?: string;
  /** Only Jira has files apart from the text. */
  files?: readonly TicketFile[];
  parent?: LinkedIssue;
  subtasks?: readonly LinkedIssue[];
  issueLinks?: readonly LinkedIssue[];
  webLinks?: readonly WebLink[];
}
/** Where a ticket is, and what it is called. A ticket system says that before all the rest. */
export type TicketPlace = Pick<Issue, 'id' | 'key' | 'title'>;
interface Page {
  issues: Issue[];
  partial: boolean;
  next?: string;
}
interface SourceState {
  binding: Binding;
  page?: Page;
  batches?: number;
  /** When the list was last brought up to date. */
  checked?: Date;
  /** When all of it was last asked for, and how many of these reads failed in a row. */
  asked?: number;
  failures?: number;
  /** The ticket system could not tell what has changed since the last read. */
  lost?: boolean;
  error?: string;
  denied?: boolean;
  /** The ticket system does not accept the token any more. */
  refused?: boolean;
}
/** The account and the project or repository of a new ticket. */
interface Place {
  readonly account: string;
  readonly scope: string;
}
/** What a read asks for: only what has changed, the loaded part again, or one batch more. */
type Extent = 'changes' | 'loaded' | 'more';
interface Draft {
  comment: string;
  /** `theirs` is what somebody else has made of the comment in the meantime. */
  editing?: { comment: Comment; text: string; theirs?: string };
  issue?: TicketEdit;
}
/**
 * The last change of a ticket. While it is on its way, `part` says what it is about and `pending`
 * which status the ticket will have.
 */
interface Change {
  busy: boolean;
  part: '' | 'fields' | 'comment' | 'status';
  pending: string;
  error: string;
  unknown: boolean;
  /** What the ticket will say. The pages and the lists show it from the press on, and a refusal takes it back. */
  shows?: Partial<Issue>;
}
const settled: Change = { busy: false, part: '', pending: '', error: '', unknown: false };

export function hasError(e: unknown, ...codes: string[]) {
  return e instanceof Error && 'code' in e && typeof e.code === 'string' && codes.includes(e.code);
}
export function failure(e: unknown) {
  return e instanceof Error ? e.message : 'Check your connection and try again.';
}
/** The tracker or the profile no longer lets this account see the ticket. */
export const lostAccess = (e: unknown) => hasError(e, 'DENIED', 'AUTH_REQUIRED', 'INTEGRITY');

/** What a ticket says once it has taken a transition. */
export const moved = ({ phase }: Pick<Issue, 'phase'>, to: { name: string; phase?: Issue['phase'] }): Partial<Issue> => ({
  status: to.name,
  phase: to.phase ?? phase,
});

/** Enough for a day's work without holding a whole tracker in memory. */
const OPENED_TICKETS = 60;
/** How often GateRook tries to move a ticket that others change at the same time. */
const MOST_TRIES = 3;
/**
 * The one change that closes a ticket. A choice between several final statuses stays with the person, unless one of them
 * is called Done.
 */
export function ending({ phase, transitions = [] }: Issue) {
  if (phase === 'done') return undefined;
  const finals = transitions.filter((t) => t.phase === 'done');
  return finals.length === 1 ? finals[0] : finals.find((t) => t.name.trim().toLowerCase() === 'done');
}

const MINUTE = 60_000;
/** Why a ticket system did not take a file. */
const NOT_ATTACHED: Readonly<Record<string, string>> = {
  '': 'Check the ticket, then add the file again.',
  AUTH_REQUIRED: 'Reconnect this account in Settings.',
  DENIED: 'This account cannot add files there.',
  FILE_CHANGED: 'The file has changed since you chose it.',
  FILE_TOO_LARGE: 'The ticket system takes only smaller files.',
};
interface Offer {
  readonly metadata?: Metadata;
  readonly at: number;
  readonly reading?: Promise<Metadata>;
}
/**
 * Jira gives everybody who signs in to GateRook one common quota and counts each ticket of an answer. So an open
 * window asks only for what has changed, and reads a whole list again just as often as it has to.
 */
const EVERY = 2 * MINUTE;
/** A person who comes back sees the latest state, unless it was read a moment ago. */
export const RECENT = MINUTE / 2;
/** A list that could not be completed or followed is read again after this time. */
const REPEAT = 15 * MINUTE;
/** Nothing tells about a deleted ticket, so a list does not live on changes alone. */
const WHOLE = 6 * 60 * MINUTE;
/** The search of Jira can be a few minutes behind a change that is already in the list. */
const LAG = 5 * MINUTE;

/** A clock that was set back must not stop the reads. */
const since = (at: number) => Math.abs(Date.now() - at);
const same = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);
/** What an account may read. It stays the same when the account is checked again or limited for a while. */
export const grantOf = ({ checked, limited, ...grant }: Binding) => JSON.stringify(grant);
/** Says until when a ticket system refuses requests. A minute that has only begun counts in full. */
export function limitText({ provider, limited }: Binding) {
  if (!limited) return '';
  const end = Math.ceil(Date.parse(limited) / MINUTE) * MINUTE;
  return `${systemName(provider)} limits requests until ${formatDate(end, 'shortTime', 'en-US')}.`;
}
/** A token ends some day. Jira lets one live for a year at most. */
export const refusedText = ({ provider }: Pick<Binding, 'provider'>) =>
  (provider === 'jira'
    ? 'Jira no longer accepts your API token.'
    : 'GitHub no longer accepts your personal access token.') +
  ' It may have expired or been revoked. Replace it in Settings.';
/** Everybody who signs in to Jira through GateRook uses up the same hourly limit. A token has none. */
export const sharesLimit = ({ provider, method }: Pick<Binding, 'provider' | 'method'>) =>
  provider === 'jira' && method === 'signin';
/** A ticket keeps this part of its id in another project. */
const ticketOf = ({ id }: Issue) => id.split('.')[2] ?? id;
const time = ({ revision }: Issue) => Date.parse(revision) || 0;
/** The lists hold neither long texts nor what only the page of a ticket shows. */
const rowOf = ({
  description,
  rich,
  comments,
  transitions,
  points,
  due,
  fixVersions,
  milestone,
  incomplete,
  ...row
}: Issue): Issue => row;

/** The move when an agent starts on a ticket. One that is further already stays where the team has put it. */
export const beginning = ({ phase, transitions = [] }: Pick<Issue, 'phase' | 'transitions'>) =>
  phase === 'todo' ? transitions.find(({ name }) => name.trim().toLowerCase() === 'in progress') : undefined;

/** A ticket as it is with a change that is on its way. */
const changed = (issue: Issue, { shows }: Change) => (shows ? { ...issue, ...shows } : issue);

/** A sprint starts and ends without a change of its tickets, so what one of them says is true for all. */
function sprintsOf(rows: Iterable<Issue>, latest: readonly Issue[]) {
  const sprints = new Map(latest.flatMap((i) => i.sprints ?? []).map((s) => [s.id, s]));
  const current = (s: Sprint) => {
    const now = sprints.get(s.id);
    return now && JSON.stringify(now) !== JSON.stringify(s) ? now : s;
  };
  return [...rows].map((row) => {
    const next = row.sprints?.map(current);
    return next && !same(next, row.sprints!) ? { ...row, sprints: next } : row;
  });
}

/**
 * Puts rows into a list. Each ticket is there once, in its latest version, and in the order that the ticket systems
 * use: one project after the other, the last change first.
 */
function merge(old: readonly Issue[], rows: readonly Issue[], { scopes }: Binding): Issue[] {
  const all = new Map(old.map((i) => [ticketOf(i), i]));
  for (const row of rows) {
    const known = all.get(ticketOf(row));
    if (known && (time(known) > time(row) || JSON.stringify(known) === JSON.stringify(row)))
      continue;
    all.set(ticketOf(row), row);
  }
  return sprintsOf(all.values(), rows).sort(
    (a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope) || time(b) - time(a),
  );
}

/** No issues, account details or drafts go to browser storage. The backend owns the binding. */
@Injectable({ providedIn: 'root' })
export class TicketsStore {
  readonly stages = new JiraStages();
  private readonly sources = signal<SourceState[]>([]);
  readonly bindings = signal<Binding[]>([]);
  /** Where the last new ticket went, or the account that the person has chosen for them since. */
  private readonly place = signal<Place>({ account: '', scope: '' });
  /** Where one starts before there is such a place. */
  private readonly near = signal<Place>({ account: '', scope: '' });
  /** The account that a new ticket starts with, and the project or repository there. */
  readonly usual = computed(() => {
    const all = this.bindings();
    const { account, scope } = this.place().account ? this.place() : this.near();
    const chosen = all.find((b) => b.id === account);
    const binding = chosen ?? all.find((b) => b.provider === 'jira') ?? all.at(0);
    if (!binding) return undefined;
    return { binding, scope: binding.scopes.includes(scope) ? scope : binding.scopes[0] };
  });
  readonly pending = signal<Binding[]>([]);
  readonly issues = computed(
    () => {
      const changes = this.changes();
      const rows = this.sources().flatMap((s) => s.page?.issues ?? []);
      const sent = [...changes.values()].some(({ shows }) => shows);
      return rows.map((row) => this.stages.apply(sent ? rowOf(changed(row, changes.get(row.id) ?? settled)) : row));
    },
    { equal: same },
  );
  private readonly listed = computed(() => new Map(this.issues().map((i) => [i.id, i])));
  readonly more = computed(() =>
    this.sources()
      .filter((s) => s.page?.next)
      .map((s) => s.binding),
  );
  readonly warnings = computed(() =>
    this.sources().filter((s) => s.error || s.page?.partial || s.binding.limited),
  );
  readonly denied = computed(
    () =>
      this.sources()
        .filter((s) => s.denied)
        .map((s) => s.binding.id),
    { equal: same },
  );
  /** The accounts that need a new token. */
  readonly refused = computed(
    () =>
      this.sources()
        .filter((s) => s.refused)
        .map((s) => s.binding.id),
    { equal: same },
  );
  readonly busy = signal(false);
  readonly ready = signal(false);
  /** A list has not been read since it was connected or since the start, so nobody can say what is not there. */
  readonly reading = computed(
    () => !this.ready() || this.sources().some(({ page, error, binding }) => !page && !error && !binding.limited),
  );
  readonly error = signal('');
  readonly drafts = new Map<string, Draft>();
  /** Tickets opened in this session, most recent last. A return visit starts from them. */
  private readonly opened = signal<ReadonlyMap<string, Issue>>(new Map());
  /** What was known about the tickets of runs before this start. It counts until a ticket system says more. */
  private readonly before = signal<ReadonlyMap<string, Issue>>(new Map());
  /** Changes with everything that `known` depends on besides the lists. */
  readonly seen = computed(() => [
    this.opened(), this.before(), this.bindings(), this.denied(), this.ready(),
    ...this.stages.projects().map((p) => p.workflow()),
  ]);
  /** A change goes on while the person looks at something else, so its state is not in the page. */
  private readonly changes = signal<ReadonlyMap<string, Change>>(new Map());
  /** How many changes of a ticket were saved. */
  private readonly versions = new Map<string, number>();
  /** Several parts of the page can ask for the same ticket at once. */
  private readonly loads = new Map<string, Promise<Issue>>();
  /** Files on their way to a ticket. Each one changes it when it arrives. */
  private readonly uploads = new Map<string, Promise<unknown>>();
  private epoch = 0;
  private readonly toasts = inject(Toasts);
  private dirty = false;
  /** When the lists were last asked for. */
  private asked = 0;
  private wake = 0;

  /** Something has changed the connections or tickets, even if an older read is still in flight. */
  changed() {
    if (this.busy()) this.dirty = true;
    else void this.renew();
  }

  constructor() {
    const active = () => {
      if (!document.hidden && this.bindings().length) void this.renew(RECENT);
    };
    const id = window.setInterval(active, EVERY);
    window.addEventListener('focus', active);
    inject(DestroyRef).onDestroy(() => {
      window.clearInterval(id);
      window.clearTimeout(this.wake);
      window.removeEventListener('focus', active);
      this.epoch++;
      this.stages.connect([]);
    });
  }

  private accept(bindings: Binding[]) {
    const active = bindings.filter((b) => !b.pending);
    if (JSON.stringify(this.bindings()) !== JSON.stringify(active)) {
      this.bindings.set(active);
      this.sources.update((rows) =>
        active.map((binding) => {
          const old = rows.find((s) => s.binding.id === binding.id);
          if (!old || grantOf(old.binding) !== grantOf(binding)) return { binding };
          // Somebody has just connected it again, so nothing has to wait any longer.
          const failures = old.binding.checked === binding.checked ? old.failures : 0;
          return { ...old, binding, failures };
        }),
      );
    }
    this.stages.connect(active.filter((b) => !this.denied().includes(b.id)));
    this.stages.restore(this.before().values());
    this.pending.set(bindings.filter((b) => b.pending));
    this.forget((id) => !active.some((b) => id.startsWith(b.id + '.')));
    this.ready.set(true);
    this.resume(active);
  }
  /** Goes on as soon as a ticket system accepts requests again. */
  private resume(bindings: Binding[]) {
    window.clearTimeout(this.wake);
    const ends = bindings.flatMap((b) => (b.limited ? Date.parse(b.limited) : []));
    if (!ends.length) return;
    this.wake = window.setTimeout(
      () => {
        if (!document.hidden) this.changed();
      },
      Math.max(0, Math.min(...ends) - Date.now()) + 1000,
    );
  }

  async configure(method: string, input: object, current = () => true) {
    const bindings = await request<Binding[]>(method, input);
    if (!current()) return;
    this.epoch++;
    this.busy.set(false);
    this.error.set('');
    this.offers.clear();
    this.accept(bindings);
    if (method !== 'integration.begin') void this.renew();
  }

  /** What the ticket systems last offered for a new ticket, by account and project. */
  private readonly offers = new Map<string, Offer>();
  offered(account: string, scope: string) {
    return this.offers.get(account + ' ' + scope)?.metadata;
  }
  /** Asks what a new ticket can have there, unless an answer is younger than `age`. Everybody who asks meanwhile waits for the same one. */
  async offer(account: string, scope: string, age = 5 * MINUTE): Promise<Metadata> {
    const key = account + ' ' + scope;
    const known = this.offers.get(key);
    if (known?.reading) return known.reading;
    if (known?.metadata && since(known.at) < age) return known.metadata;
    const reading = request<Metadata>('issue.fields', { id: account, scope });
    const asked: Offer = { at: 0, ...known, reading };
    const settle = (next?: Offer) => {
      if (this.offers.get(key) !== asked) return;
      if (next) this.offers.set(key, next);
      else this.offers.delete(key);
    };
    this.offers.set(key, asked);
    try {
      const metadata = await reading;
      settle({ metadata, at: Date.now() });
      return metadata;
    } catch (e) {
      settle(known);
      throw e;
    }
  }
  /** The window for a new ticket is complete at once when the fields of its usual place are here already. */
  private prepare() {
    const { binding, scope } = this.usual() ?? {};
    if (binding && !binding.limited && scope && !this.offered(binding.id, scope))
      this.offer(binding.id, scope).catch(() => undefined);
  }

  /** Adds files to a ticket. The person has gone on by then, and hears only of a file that did not get there. */
  async attach({ id, key }: Pick<Issue, 'id' | 'key'>, files: readonly Attachment[]) {
    let missing: readonly { readonly name: string; readonly problem: string }[];
    const adding = request<typeof missing>('issue.attach', { id, files: files.map((f) => f.id) });
    const uploads = Promise.allSettled([this.uploads.get(id), adding]);
    this.uploads.set(id, uploads);
    try {
      missing = await adding;
    } catch (e) {
      missing = files.map(({ name }) => ({ name, problem: codeOf(e) }));
    }
    if (this.uploads.get(id) === uploads) this.uploads.delete(id);
    if (missing.length) {
      const names = missing.length === 1 ? missing[0].name : missing.length + ' files';
      const why = [
        ...new Set(missing.map((f) => NOT_ATTACHED[f.problem] ?? NOT_ATTACHED[''])),
      ].join(' ');
      const link = { href: '#task/' + encodeURIComponent(id), label: 'Open' };
      this.toasts.report(`${key} did not get ${names}`, why, 'warning', link);
    }
    if (missing.length < files.length && this.detail(id)) {
      try {
        this.keep(await this.load(id, true));
      } catch {
        // The page of the ticket reads it again.
      }
    }
  }

  /** The app that writes the tickets. Only a pick of the person changes it, and a slow read never replaces one. */
  readonly drafter = signal('');
  private savingDrafter = Promise.resolve();
  preferDrafter(agent: string) {
    this.drafter.set(agent);
    // The last of several quick picks is the one that stays.
    this.savingDrafter = this.savingDrafter
      .then(() => request<void>('preferences.save', { id: 'ticketDrafter', value: { agent } }))
      .catch(() => undefined);
  }
  private async recallDrafter() {
    try {
      const saved = await request<{ agent?: string } | null>('preferences.get', { id: 'ticketDrafter' });
      if (saved?.agent && !this.drafter()) this.drafter.set(saved.agent);
    } catch {
      // The app of the message box is the default.
    }
  }
  private recalledDrafter?: Promise<void>;

  /** The next new ticket starts here, also after a restart. */
  prefer(account: string, scope = '') {
    const place = { account, scope };
    this.recalled ??= Promise.resolve();
    this.place.set(place);
    // The window of the next ticket still shows the choice when it was not saved.
    request('preferences.save', { id: 'newTicket', value: place }).catch(() => undefined);
  }
  /** Until the person has chosen a place, a new ticket starts next to this one. */
  suggest(ticket: string) {
    const account = this.binding(ticket)?.id;
    const scope = this.known(ticket)?.scope;
    if (account && scope) this.near.set({ account, scope });
  }
  private recalled?: Promise<void>;
  private async recall() {
    try {
      const saved = await request<Place | null>('preferences.get', { id: 'newTicket' });
      if (saved) this.place.set(saved);
    } catch {
      // The first account is as good as any other.
    }
  }

  /** What a connected Jira account with a token can choose from. */
  projects(id: string) {
    return request<Projects>('integration.scopes', { id });
  }

  /** Reads the loaded lists again from their start. */
  refresh() {
    return this.sync(undefined, 'loaded');
  }
  /** Brings the lists up to date, unless that happened less than `age` ago. */
  async renew(age = 0) {
    if (since(this.asked) >= age) await this.sync(undefined, 'changes');
  }
  /** Tries again what has failed. A list that is complete needs only its changes for that. */
  retry(id: string) {
    const source = this.sources().find((s) => s.binding.id === id);
    const whole = !source?.page || source.page.partial || source.failures || source.lost;
    return this.sync(id, whole ? 'loaded' : 'changes');
  }
  async loadMore(id: string) {
    if (this.more().some((b) => b.id === id)) await this.sync(id, 'more');
  }

  /** What to ask a ticket system for now. Nothing comes of a request that it is going to refuse. */
  private due(source: SourceState, wanted: Extent): Extent | undefined {
    const { binding, page, asked = 0, failures = 0, lost } = source;
    if (binding.limited) return undefined;
    if (wanted !== 'changes') return page ? wanted : 'loaded';
    const age = since(asked);
    if (!page) {
      const pause = failures && Math.min(REPEAT, 2 ** (failures - 1) * MINUTE);
      return age >= pause ? 'loaded' : undefined;
    }
    if (age >= (page.partial || failures || lost ? REPEAT : WHOLE)) return 'loaded';
    return lost ? undefined : 'changes';
  }

  private async sync(only: string | undefined, wanted: Extent) {
    if (this.busy()) return;
    const epoch = ++this.epoch;
    if (!only) this.asked = Date.now();
    this.busy.set(true);
    this.error.set('');
    try {
      this.recalled ??= this.recall();
      const [current] = await Promise.all([
        request<Binding[]>('integration.status'),
        this.recalled,
        (this.recalledDrafter ??= this.recallDrafter()),
      ]);
      if (epoch !== this.epoch) return;
      this.accept(current);
      for (const { binding } of this.sources()) {
        if (only && only !== binding.id) continue;
        await this.read(binding.id, wanted, epoch);
        if (epoch !== this.epoch) return;
      }
      this.prepare();
    } catch (e) {
      if (epoch === this.epoch) {
        this.accept([]);
        this.error.set(failure(e));
      }
    } finally {
      if (epoch === this.epoch) {
        this.busy.set(false);
        if (this.dirty) {
          this.dirty = false;
          void this.renew();
        }
      }
    }
  }

  /** The list can have changed while an answer was on its way, so the answer goes into what is there now. */
  private publish(id: string, change: (now: SourceState) => SourceState) {
    this.sources.update((rows) => rows.map((s) => (s.binding.id === id ? change(s) : s)));
  }

  private async read(id: string, wanted: Extent, epoch: number, depth?: number): Promise<void> {
    const source = this.sources().find((s) => s.binding.id === id);
    const extent = source && this.due(source, wanted);
    if (!source || !extent) return;
    const started = Date.now();
    try {
      if (extent === 'changes') {
        const { issues } = await request<Page>('issue.list', {
          id,
          since: source.checked!.toISOString(),
        });
        if (epoch !== this.epoch) return;
        this.stages.observe(issues);
        this.publish(id, (now) => ({
          ...this.put(now, issues),
          checked: new Date(started),
          error: undefined,
        }));
        return;
      }
      const more = extent === 'more' ? source.page : undefined;
      const answer = await this.batches(source, more, depth ?? source.batches ?? 1, epoch);
      if (!answer) return;
      const { issues, partial, next, batches } = answer;
      // A full list restores access after a denial.
      if (source.denied) this.stages.connect(this.bindings().filter((b) => b.id === id || !this.denied().includes(b.id)));
      this.stages.observe(issues);
      this.publish(id, (now) => {
        const { page, binding } = now;
        if (more) {
          const rows = merge(page?.issues ?? [], issues, binding);
          return { ...now, page: { issues: rows, partial, next }, batches, error: undefined };
        }
        // Jira finds a change a little later than this list, which can have it already.
        const newer = page?.issues.filter((i) => time(i) > started - LAG) ?? [];
        const rows = merge(newer, issues, binding);
        const checked = new Date(started);
        return { binding, page: { issues: rows, partial, next }, batches, checked, asked: started };
      });
    } catch (e) {
      if (epoch !== this.epoch) return;
      await this.fail(source, extent, e, epoch);
    }
  }

  /** Reads one more batch, or everything that was loaded before from its start. */
  private async batches(
    { binding: { id }, batches: loaded = 1 }: SourceState,
    more: Page | undefined,
    depth: number,
    epoch: number,
  ) {
    const issues: Issue[] = [];
    let partial = more?.partial ?? false;
    let next = more?.next;
    let batches = more ? loaded : 0;
    const limit = more ? loaded + 1 : depth;
    do {
      const page = await request<Page>('issue.list', { id, ...(next ? { cursor: next } : {}) });
      if (epoch !== this.epoch) return undefined;
      issues.push(...page.issues);
      batches++;
      partial ||= page.partial;
      if (next && next === page.next) {
        partial = true;
        next = undefined;
        break;
      }
      next = page.next;
    } while (next && batches < limit);
    return { issues, partial, next, batches };
  }

  /** Only lost access takes a list away. Anything else leaves what was read before, with its time. */
  private async fail(
    source: SourceState,
    extent: Extent,
    e: unknown,
    epoch: number,
  ): Promise<void> {
    const { id } = source.binding;
    if (hasError(e, 'STALE') && extent === 'more')
      // The next batch has no place to start from any more.
      return this.read(id, 'loaded', epoch, (source.batches ?? 1) + 1);
    if (hasError(e, 'STALE') && extent === 'changes') {
      this.publish(id, (now) => ({ ...now, lost: true }));
      return this.read(id, 'changes', epoch);
    }
    if (hasError(e, 'RATE_LIMITED')) {
      await this.check();
      if (epoch !== this.epoch || this.bindings().some((b) => b.id === id && b.limited)) return;
    }
    const denied = lostAccess(e);
    const refused = hasError(e, 'AUTH_REQUIRED');
    const error = refused ? refusedText(source.binding) : failure(e);
    if (denied) {
      this.forget((ticket) => ticket.startsWith(id + '.'));
      this.stages.connect(this.bindings().filter((b) => b.id !== id && !this.denied().includes(b.id)));
    }
    this.publish(id, (now) => {
      const state = { ...(denied ? { binding: now.binding } : now), error, denied, refused };
      if (!denied && extent !== 'loaded') return state;
      return { ...state, asked: Date.now(), failures: (now.failures ?? 0) + 1 };
    });
  }

  /** Learns how long a ticket system refuses requests. That takes no request. */
  async check() {
    const { epoch } = this;
    try {
      const current = await request<Binding[]>('integration.status');
      if (epoch === this.epoch) this.accept(current);
    } catch {
      // The next read of the lists says what is wrong.
    }
  }

  private put(source: SourceState, rows: readonly Issue[]): SourceState {
    const { page, binding } = source;
    if (!page) return source;
    const issues = merge(page.issues, rows, binding);
    return same(issues, page.issues) ? source : { ...source, page: { ...page, issues } };
  }
  /** Shows the latest version of a ticket in the lists without asking for it again. */
  private list(issue: Issue) {
    const id = this.binding(issue.id)?.id;
    if (id) this.publish(id, (now) => this.put(now, [rowOf(issue)]));
  }

  /** Reads a ticket. `latest` never joins a read that began before something changed. */
  load(id: string, latest = false): Promise<Issue> {
    const running = !latest && this.loads.get(id);
    if (running) return running;
    const load = this.ask(id).finally(() => {
      if (this.loads.get(id) === load) this.loads.delete(id);
    });
    this.loads.set(id, load);
    return load;
  }
  private async ask(id: string): Promise<Issue> {
    const version = this.versions.get(id);
    let issue: Issue;
    try {
      issue = await request<Issue>('issue.get', { id });
    } catch (e) {
      if (hasError(e, 'RATE_LIMITED')) await this.check();
      // A refused token concerns every ticket of the account.
      const source = this.sources().find((s) => s.binding.id === this.binding(id)?.id);
      if (source && hasError(e, 'AUTH_REQUIRED')) await this.fail(source, 'changes', e, this.epoch);
      throw e;
    }
    if (!this.visible(issue))
      throw Object.assign(new Error('This ticket is no longer available.'), { code: 'DENIED' });
    // An answer from before a change that was saved in the meantime is out of date.
    if (version !== this.versions.get(id)) return this.stored(id) ?? this.ask(id);
    return issue;
  }
  /**
   * Work on a ticket has started, so a ticket in To do goes to In Progress. GateRook makes no other move by itself: the person
   * makes every later one. A run can start before the ticket page has loaded the transitions. A ticket that is further already
   * stays where the team has put it.
   */
  async begin(id: string) {
    const { busy, unknown } = this.change(id);
    if (busy || unknown || this.binding(id)?.provider !== 'jira') return;
    try {
      await this.advance(
        id,
        beginning,
        this.known(id)?.phase === 'todo' ? { status: 'In Progress', phase: 'active' } : undefined,
      );
    } catch (e) {
      if (!this.binding(id)) return;
      this.toasts.report('Could not confirm In Progress in Jira', failure(e), 'warning');
    }
  }
  /** The tickets that `finish` is closing. */
  readonly finishing = signal(false);
  /** Closes tickets whose work is merged, one after the other. A person asks for it with a press. */
  async finish(issues: readonly Issue[]) {
    if (this.finishing() || !issues.length) return;
    this.finishing.set(true);
    const [done, left]: [string[], string[]] = [[], []];
    let reason = '';
    const open = issues.filter(({ id }) => !this.change(id).busy);
    // All of them are done from the press on. They still go one after the other.
    for (const { id } of open) this.mark(id, { shows: { status: 'Done', phase: 'done' } });
    for (const { id, key } of open) {
      try {
        const closed = await this.advance(id, ending, { status: 'Done', phase: 'done' });
        (closed ? done : left).push(key);
        if (!closed) reason ||= 'It has several final statuses. Choose one on its page.';
      } catch (e) {
        left.push(key);
        reason = failure(e);
        if (hasError(e, 'RATE_LIMITED', 'AUTH_REQUIRED')) break;
      }
    }
    for (const { id } of open) if (this.change(id).shows) this.mark(id, { shows: undefined });
    this.finishing.set(false);
    const list = (keys: string[]) => new Intl.ListFormat('en').format(keys);
    if (done.length) this.toasts.report(done.length > 3 ? `${done.length} tickets moved to Done` : `${list(done)} moved to Done`);
    if (left.length) this.toasts.report(`${list(left)} did not move`, reason, 'warning');
  }
  /**
   * Moves a ticket along one of its transitions, or leaves it when there is none to take. Closed ones are fine. A ticket
   * that has just changed, for instance because its files arrived, did not move. What it is now decides again.
   */
  private async advance(
    id: string,
    choose: (issue: Issue) => { id: string; name: string; phase?: Issue['phase'] } | undefined,
    shows?: Partial<Issue>,
  ) {
    this.mark(id, { busy: true, part: 'status', error: '', shows });
    try {
      for (let tries = 1; ; tries++) {
        const issue = await this.load(id, tries > 1);
        const target = choose(issue);
        if (!target) return issue.phase === 'done';
        this.mark(id, { pending: target.name, shows: moved(issue, target) });
        try {
          const updated = await request<Issue>('issue.transition', {
            id,
            revision: issue.revision,
            status: target.id,
          });
          if (this.visible(updated)) this.saved(updated);
          return true;
        } catch (e) {
          if (!hasError(e, 'STALE')) throw e;
          if (tries === MOST_TRIES) throw new Error('The ticket kept changing at that moment. Choose its status by hand.');
        }
        await this.uploads.get(id);
      }
    } catch (e) {
      if (hasError(e, 'RATE_LIMITED')) await this.check();
      if (this.binding(id)) this.mark(id, { error: failure(e), unknown: hasError(e, 'OUTCOME_UNKNOWN') });
      throw e;
    } finally {
      this.mark(id, { busy: false, part: '', pending: '', shows: undefined });
    }
  }

  /** Keeps what a change has made of a ticket, or a new one. The lists show it at once. */
  saved(issue: Issue) {
    this.versions.set(issue.id, (this.versions.get(issue.id) ?? 0) + 1);
    this.list(issue);
    this.keep(issue);
    this.learn(issue);
  }
  /** The next new ticket can have a label that this one was the first to get. */
  private learn({ id, labels = [] }: Issue) {
    const [account] = id.split('.');
    for (const [place, offer] of this.offers) {
      const { metadata } = offer;
      if (!metadata?.newLabels || !place.startsWith(account + ' ')) continue;
      const known = metadata.labels ?? [];
      const fresh = labels.filter((name) => !known.some((label) => label.id === name)).map((name) => ({ id: name, name }));
      if (fresh.length) this.offers.set(place, { ...offer, metadata: { ...metadata, labels: [...known, ...fresh] } });
    }
  }
  change(id: string) {
    return this.changes().get(id) ?? settled;
  }
  mark(id: string, change: Partial<Change>) {
    this.changes.update((all) => new Map(all).set(id, { ...this.change(id), ...change }));
  }

  /** What is known about a ticket, if only from before this start. */
  known(id: string) {
    return this.told(id) ?? this.remembered(id);
  }
  /** What its ticket system has said since the start: a ticket from the lists, or one that was opened. */
  told(id: string) {
    return this.listed().get(id) ?? this.detail(id);
  }
  /** The core has already left out what no account here may show. */
  remember(issues: readonly Issue[]) {
    this.before.set(new Map(issues.map((issue) => [issue.id, issue])));
  }
  private remembered(id: string) {
    const issue = this.before().get(id);
    return issue && (!this.ready() || this.visible(issue)) ? this.stages.apply(changed(issue, this.change(id))) : undefined;
  }
  /**
   * Reads tickets that no list has, one after the other, because a ticket system limits how much it answers. `asked`
   * gets those that need no other try.
   */
  async complete(ids: readonly string[], asked: Set<string>) {
    for (const id of ids) asked.add(id);
    for (const id of ids) {
      try {
        this.keep(await this.load(id));
      } catch (e) {
        // Its own page says what went wrong. After a limit the ticket comes with a later list.
        if (hasError(e, 'RATE_LIMITED')) return ids.slice(ids.indexOf(id)).forEach((left) => asked.delete(left));
        if (lostAccess(e)) this.forget((other) => other === id);
      }
    }
  }
  /** Reads tickets again that the core has moved by itself. The next list has those that do not answer now. */
  async follow(ids: readonly string[]) {
    for (const id of ids) {
      try {
        this.keep(await this.load(id, true));
      } catch {
        return;
      }
    }
  }
  /** The last full version of a ticket, while its connection still allows it, with a change that is on its way. */
  detail(id: string) {
    const issue = this.stored(id);
    return issue && this.stages.apply(changed(issue, this.change(id)));
  }
  /** What the ticket system has said about it last. */
  private stored(id: string) {
    const issue = this.opened().get(id);
    return issue && this.visible(issue) ? issue : undefined;
  }
  keep(issue: Issue) {
    this.stages.observe([issue]);
    const rows = [...this.opened()].filter(([id]) => id !== issue.id);
    rows.push([issue.id, issue]);
    this.opened.set(new Map(rows.slice(-OPENED_TICKETS)));
    if (this.listed().has(issue.id)) this.list(issue);
  }
  /** Removes private text together with access to it. */
  forget(gone: (id: string) => boolean) {
    for (const id of this.drafts.keys()) if (gone(id)) this.drafts.delete(id);
    const without = <T>(rows: ReadonlyMap<string, T>) =>
      [...rows.keys()].some(gone) ? new Map([...rows].filter(([id]) => !gone(id))) : rows;
    this.opened.update(without);
    this.before.update(without);
    this.changes.update(without);
    if (this.issues().some((i) => gone(i.id)))
      this.sources.update((rows) =>
        rows.map((s) => {
          const issues = s.page?.issues.filter((i) => !gone(i.id));
          return s.page && issues!.length < s.page.issues.length
            ? { ...s, page: { ...s.page, issues: issues! } }
            : s;
        }),
      );
  }

  visible(issue: Issue) {
    return this.bindings().some(
      (b) =>
        !this.denied().includes(b.id) &&
        issue.id.startsWith(b.id + '.') &&
        b.provider === issue.source &&
        b.scopes.includes(issue.scope),
    );
  }

  source(issue: Issue) {
    return this.binding(issue.id);
  }
  /** The connection that a ticket belongs to. */
  binding(ticket: string) {
    return this.bindings().find((b) => ticket.startsWith(b.id + '.'));
  }
  /** What a list calls an account: its ticket system, and more only where the person has several accounts there. */
  sourceName(binding: Binding) {
    const { id, provider, host } = binding;
    const name = systemName(provider);
    const others = this.bindings().filter((b) => b.provider === provider && b.id !== id);
    if (!others.length) return name;
    return name + ' · ' + (others.some((b) => b.host === host) ? accountName(binding) : host);
  }
  /** The projects or repositories that other accounts already show, each with its account. */
  taken({ id, provider, host, pending, replaces }: Binding) {
    const own = pending ? replaces : id;
    const others = this.bindings().filter(
      (b) => b.id !== own && b.provider === provider && b.host === host,
    );
    return new Map(others.flatMap((b) => b.scopes.map((scope) => [scope, b] as const)));
  }
  /** Whether this computer may still name a ticket. Nothing is hidden before the connections are known. */
  allows(ticket: string) {
    if (!ticket || !this.ready()) return true;
    const binding = this.binding(ticket);
    return !!binding && !this.denied().includes(binding.id);
  }
  scopeName(issue: Issue) {
    return issue.project || this.source(issue)?.scopeNames?.[issue.scope] || issue.scope;
  }
  /** The name that the ticket system of an issue has for somebody. */
  person(issue: Issue, name: string) {
    return name === 'You' ? this.source(issue)?.account || name : name;
  }
  /** The name of the person at this computer. Jira has the full one, GitHub only a login. */
  readonly me = computed(() => {
    const names = this.bindings()
      .filter((b) => !b.pending && b.account)
      .map((b) => b.account);
    return names.find((name) => name.trim().includes(' ')) ?? names[0] ?? '';
  });
  /** The name that gives an avatar its letters. The person has the same ones everywhere. */
  avatar(name: string) {
    return name === 'You' ? this.me() || name : name;
  }

  /** What a text names with a key or an address, in the projects and repositories that this computer may show. */
  names(text: string) {
    const bindings = this.bindings().filter((b) => !this.denied().includes(b.id));
    return ticketNames(text, bindings);
  }
  /** The ticket with this name, if a list or an earlier visit has it. */
  at({ account, url }: TicketName) {
    const bindings = this.bindings();
    const named = (i: Issue) => i.id.startsWith(account + '.') && issueURL(i, bindings) === url;
    const listed = this.issues().find(named);
    if (listed) return listed;
    const opened = [...this.opened().values()].find(named);
    return opened && this.detail(opened.id);
  }
  /** The ticket that an address leads to, if it is known. */
  local(url: string) {
    return this.names(url)
      .map((name) => this.at(name))
      .find((issue) => !!issue);
  }
  /** Asks the ticket system where the ticket with this name is. There is none when nothing comes back. */
  async locate({ url }: TicketName): Promise<TicketPlace | undefined> {
    try {
      const place = await request<TicketPlace>('issue.resolve', { url });
      return place.id ? place : undefined;
    } catch (e) {
      if (hasError(e, 'RATE_LIMITED')) await this.check();
      throw e;
    }
  }

  draft(id: string) {
    if (!this.drafts.has(id)) this.drafts.set(id, { comment: '' });
    return this.drafts.get(id)!;
  }
}
