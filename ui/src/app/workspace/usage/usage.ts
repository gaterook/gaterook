import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { Account, Cost, PlanLimit, Run, Share } from '../model';
import { agentName } from '../parts';
import { count, splitTitle } from '../run-view';
import type { Issue } from '../tickets/tickets-store';
import { age } from '../work/work';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fraction = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumSignificantDigits: 1,
});
/** Less than a cent keeps its first digit, so that it does not look like a measured zero. */
export function money(micros: number) {
  return (micros > 0 && micros < 10_000 ? fraction : dollars).format(micros / 1e6);
}
/** An estimate always says that it is one. */
export function priceOf(cost?: Cost) {
  return cost ? (cost.estimated ? '≈' : '') + money(cost.micros) : '';
}
/** The price in a description, which has the room to say that a part of it is missing. */
export const fullPrice = (cost?: Cost) => priceOf(cost) + (cost?.partial ? ' (partial)' : '');

/** How much worry the rest of a context window or of a plan deserves. */
export const toneOf = (left: number) => (left <= 10 ? 'danger' : left <= 20 ? 'warning' : 'brand');
export const levelOf = (left: number) => (left <= 10 ? 'critical' : left <= 20 ? 'warn' : '');

/** The sum of the values that were reported. Without any there is no sum, not even a zero. */
function sum(values: readonly (number | undefined)[]) {
  const known = values.filter((n) => n !== undefined);
  return known.length ? known.reduce((all, n) => all + n, 0) : undefined;
}

/** Who answers the next message of a run. */
export const answering = (run: Run): Pick<Share, 'agent' | 'account'> =>
  run.next ? { agent: run.next.agent, account: run.nextAccount } : run;
/** What each account used in a run. Most runs stay with one. The numbers belong to the model that reported them. */
export const sharesOf = (run: Run): readonly Share[] =>
  run.shares ?? [
    { ...run, model: run.previous?.model ?? run.model, updated: run.used ?? run.updated },
  ];
/** What a share used since the start of a day. Nothing if the last report is older. */
export function usedSince(share: Share, from: number): Share | undefined {
  if (Date.parse(share.updated) < from) return undefined;
  const used = share.since?.find(({ updated }) => Date.parse(updated) >= from);
  return used
    ? { ...share, counts: undefined, cost: undefined, ...used, updated: share.updated }
    : share;
}
/** What one account used in one run. */
export interface Entry {
  readonly run: Run;
  readonly share: Share;
}
export const entriesOf = (runs: readonly Run[]): readonly Entry[] =>
  runs.flatMap((run) => sharesOf(run).map((share) => ({ run, share })));
const distinct = (entries: readonly Entry[]) => new Set(entries.map((e) => e.run.id)).size;

/** What several accounts used together in their runs, in full units. Only a view rounds it. */
export function totalOf(entries: readonly Entry[]) {
  const shares = entries.map((e) => e.share);
  const runs = distinct(entries);
  const costs = shares.flatMap((s) => s.cost ?? []);
  const micros = sum(costs.map((c) => c.micros));
  const estimated = sum(costs.filter((c) => c.estimated).map((c) => c.micros));
  return {
    runs,
    /** The runs whose price covers all of their tokens. */
    priced: runs - distinct(entries.filter(({ share }) => !share.cost || share.cost.partial)),
    tokens: sum(shares.map((s) => s.tokens || undefined)),
    input: sum(shares.map((s) => s.counts?.input)),
    output: sum(shares.map((s) => s.counts?.output)),
    /** The part of the cost that is an estimate. */
    estimated,
    cost:
      micros === undefined
        ? undefined
        : {
            micros,
            estimated: estimated !== undefined,
            partial: costs.length < shares.length || costs.some((c) => c.partial),
          },
  };
}
export type Total = ReturnType<typeof totalOf>;

/** An AI account under the name that the person knows it by. */
export interface Owner {
  readonly id: string;
  readonly agent: string;
  readonly name: string;
  readonly limits: Account['limits'];
}
const owner = ({ account, agent }: Pick<Share, 'agent' | 'account'>) => account ?? agent;
/** What the account that answers next has used in a run, which can be nothing yet, and what the others have. */
export function usedBy(run: Run): { current: Share; others: readonly Share[] } {
  const { agent, account } = answering(run);
  const all = sharesOf(run);
  const own = all.find((share) => owner(share) === owner({ agent, account }));
  const { model } = run.next ?? run;
  return {
    current: own ?? { agent, account, model, tokens: 0, updated: '' },
    others: all.filter((share) => share !== own && (share.tokens || share.cost)),
  };
}

/**
 * The accounts of the runs and of the connected apps. Two accounts of an app can have the same name,
 * so the later one gets a number.
 */
export function ownersOf(accounts: readonly Account[], runs: readonly Run[]) {
  const known = [...accounts];
  for (const who of runs.flatMap((run) => [...sharesOf(run), answering(run)]))
    if (!known.some((a) => a.id === owner(who)))
      known.push({ id: owner(who), agent: who.agent, limits: {} });
  const used = new Map<string, number>();
  return new Map(
    known.map(({ id, agent, name = 'Unnamed account', limits }): [string, Owner] => {
      const n = (used.get(agent + ' ' + name) ?? 0) + 1;
      used.set(agent + ' ' + name, n);
      return [id, { id, agent, name: name + (n > 1 ? ` (${n})` : ''), limits }];
    }),
  );
}
export const ownerOf = (who: Parameters<typeof owner>[0], owners: ReadonlyMap<string, Owner>) =>
  owners.get(owner(who))!;
export const ownerLabel = ({ agent, name }: Owner) => agentName(agent) + ' · ' + name;

/** The time, to the minute. A page can stay open for hours without anything else changing on it. */
export function clock() {
  const now = signal(Date.now());
  const id = setInterval(() => now.set(Date.now()), MINUTE);
  inject(DestroyRef).onDestroy(() => clearInterval(id));
  return now.asReadonly();
}
const ended = ({ reset }: PlanLimit, now: number) => !!reset && Date.parse(reset) <= now;
/** The windows of a plan that go on. Nobody knows what the next one has left. */
export function windowsOf({ fiveHour, weekly }: Account['limits'], now: number) {
  return [fiveHour, weekly].map((limit, i) => ({
    label: i ? 'Weekly' : '5-hour',
    short: i ? '7d' : '5h',
    left: limit && !ended(limit, now) ? limit.left : undefined,
    reset: limit ? resetOf(limit, now) : '',
  }));
}
/** When the plan gives the rest back: soon, on a day of this week, or later. */
export function resetOf({ reset }: PlanLimit, now: number) {
  const at = reset ? Date.parse(reset) : NaN;
  if (!Number.isFinite(at)) return '';
  if (at - now < DAY) {
    const minutes = Math.max(1, Math.ceil((at - now) / MINUTE));
    const hours = Math.floor(minutes / 60);
    return 'in ' + (hours ? hours + 'h ' : '') + (minutes % 60) + 'm';
  }
  const date = new Date(at);
  const day: Intl.DateTimeFormatOptions =
    at - now < 7 * DAY ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return date.toLocaleDateString('en-US', day) + ', ' + time;
}

/** A reading of this age is no longer called current. */
const OLD = 15 * MINUTE;
/** When a plan was last read, once that is a while ago. */
export function readingOf(limits: Account['limits'], now: number) {
  const times = [limits.fiveHour, limits.weekly].flatMap((l) => (l ? Date.parse(l.checked) : []));
  const oldest = Math.min(...times);
  return times.length && now - oldest >= OLD ? age(new Date(oldest).toISOString()) + ' ago' : '';
}
/** The first moment of a period that ends today. */
export function since(days: number, now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).getTime();
}

/** The parts of the reported tokens. A missing one was not reported. */
export function splitOf({ counts }: Pick<Share, 'counts'>) {
  return [
    ['Input', counts?.input],
    ['Output', counts?.output],
    ['Cache reads', counts?.cacheReads],
    ['Cache writes', counts?.cacheWrites],
  ].map(([label, n]) => ({ label, text: typeof n === 'number' ? count(n) : '—' }));
}

/** The place of each run among the runs of its ticket, from 1. The runs come in the order they started. */
export function numbersOf(runs: readonly Run[]) {
  const last = new Map<string, number>();
  return new Map(
    runs.map(({ id, ticket }): [string, number] => {
      const n = ticket ? (last.get(ticket) ?? 0) + 1 : 1;
      last.set(ticket, n);
      return [id, n];
    }),
  );
}
/** What names a run where the runs of several tickets are together. */
export function namesOf(run: Run, number: number, issue?: Pick<Issue, 'key' | 'title'>) {
  const { key, title } = issue ?? splitTitle(run.title);
  return {
    place: (run.ticket ? key || 'Task' : 'Quick chat') + ' · Run ' + number,
    title: run.ticket ? title : run.title,
  };
}

/** What the usage page shows. The choice stays while the application is open. */
@Injectable({ providedIn: 'root' })
export class UsageView {
  readonly account = signal('');
  readonly days = signal(7);
}
