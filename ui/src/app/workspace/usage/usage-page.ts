import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, computed, inject, input, output, viewChild } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { Account, Run } from '../model';
import { AgentMark, agentName, agentRank } from '../parts';
import { contextLeft, count, plural, short } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { age } from '../work/work';
import { Quota } from './quota';
import {
  UsageView,
  clock,
  entriesOf,
  money,
  namesOf,
  numbersOf,
  ownerLabel,
  ownerOf,
  ownersOf,
  priceOf,
  readingOf,
  since,
  totalOf,
  usedSince,
  windowsOf,
} from './usage';

/** What every account and every run used, and what the plans still allow. */
@Component({
  selector: 'div[gwUsagePage]',
  imports: [AgentMark, GwIcon, NgTemplateOutlet, Quota],
  templateUrl: './usage-page.html',
  host: { class: 'gw-page gw-page--narrow studio-catalog', id: 'studio-usage' },
})
export class UsagePage {
  /** In the order they were started. */
  readonly runs = input.required<readonly Run[]>();
  readonly accounts = input<readonly Account[]>([]);
  /** The page of the runs instead of the accounts. */
  readonly byRun = input(false);
  /** The person asks for the details of a run. */
  readonly open = output<Run>();

  protected readonly view = inject(UsageView);
  private readonly tickets = inject(TicketsStore);
  private readonly now = clock();
  private readonly choice = viewChild<ElementRef<HTMLSelectElement>>('choice');
  protected readonly periods = [
    [1, 'Today'],
    [3, 'Last 3 days'],
    [7, 'Last 7 days'],
  ] as const;
  protected readonly agentName = agentName;
  protected readonly count = count;
  protected readonly short = short;
  protected readonly money = money;
  protected readonly priceOf = priceOf;
  protected readonly ownerLabel = ownerLabel;

  private readonly owners = computed(() => ownersOf(this.accounts(), this.runs()));
  /** What each account used in each run, on all of its days. */
  private readonly entries = computed(() =>
    entriesOf(this.runs()).map((entry) => ({
      ...entry,
      owner: ownerOf(entry.share, this.owners()),
    })),
  );
  /** The accounts that a run has used, in the order of the apps. */
  protected readonly used = computed(() => {
    const ids = new Set(this.entries().map(({ owner }) => owner.id));
    return [...this.owners().values()]
      .filter(({ id }) => ids.has(id))
      .sort((a, b) => agentRank(a.agent) - agentRank(b.agent) || a.name.localeCompare(b.name));
  });
  /** An account whose runs are gone cannot stay chosen. */
  protected readonly account = computed(() =>
    this.used().some(({ id }) => id === this.view.account()) ? this.view.account() : '',
  );
  private readonly numbers = computed(() => numbersOf(this.runs()));
  /** What was used in the chosen period by the chosen account. */
  private readonly shown = computed(() => {
    const from = since(this.view.days(), new Date(this.now()));
    return this.entries().flatMap((entry) => {
      const share = usedSince(entry.share, from);
      return share && (!this.account() || entry.owner.id === this.account())
        ? { ...entry, share }
        : [];
    });
  });
  protected readonly total = computed(() => totalOf(this.shown()));
  protected readonly split = computed(() => {
    const { input, output, tokens } = this.total();
    if (input !== undefined && output !== undefined)
      return `${short(input)} in · ${short(output)} out`;
    return tokens === undefined ? 'Not reported' : 'Split not reported';
  });
  protected readonly charge = computed(() => {
    const { estimated, cost } = this.total();
    if (estimated !== undefined) return money(estimated) + ' estimated';
    return cost ? 'Reported by agent' : 'No price reported';
  });

  /** The most expensive account comes first. */
  protected readonly accountRows = computed(() =>
    this.used()
      .map((owner) => {
        const total = totalOf(this.shown().filter((entry) => entry.owner.id === owner.id));
        return {
          owner,
          runs: plural(total.runs, 'run'),
          total,
          windows: windowsOf(owner.limits, this.now()),
          read: readingOf(owner.limits, this.now()),
        };
      })
      .filter(({ total }) => total.runs)
      .sort((a, b) => (b.total.cost?.micros ?? 0) - (a.total.cost?.micros ?? 0)),
  );
  /** When the oldest reading on the page was made, if that is a while ago. */
  protected readonly reading = computed(() => this.accountRows().find(({ read }) => read)?.read);
  protected readonly runRows = computed(() =>
    [...this.shown()]
      .sort((a, b) => b.share.updated.localeCompare(a.share.updated))
      .map((entry) => {
        const { run, share, owner } = entry;
        const { place, title } = namesOf(
          run,
          this.numbers().get(run.id)!,
          this.tickets.known(run.ticket),
        );
        const accessible = this.tickets.allows(run.ticket);
        // The context belongs to the account that works on the run now.
        const usage =
          share.account === run.account && share.agent === run.agent ? run.usage : undefined;
        return {
          key: run.id + ' ' + owner.id,
          run,
          title: accessible ? title : 'Unavailable task',
          note: (accessible ? place + ' · ' : '') + age(share.updated),
          owner,
          left: contextLeft({ usage }),
          free: usage ? short(usage.contextLeft) + ' left' : '',
          total: totalOf([entry]),
        };
      }),
  );

  protected choose(event: Event) {
    this.view.account.set((event.target as HTMLSelectElement).value);
  }
  protected period(event: Event) {
    this.view.days.set(Number((event.target as HTMLSelectElement).value));
  }
  protected openAccount(id: string) {
    this.view.account.set(id);
    location.hash = 'usage/runs';
  }
  protected reset() {
    this.view.account.set('');
    this.view.days.set(7);
    this.choice()?.nativeElement.focus({ preventScroll: true });
  }
}
