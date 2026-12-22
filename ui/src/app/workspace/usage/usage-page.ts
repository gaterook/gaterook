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
  /** The accounts that a run has used, in the order of the apps. */
  protected readonly used = computed(() => {
    const ids = new Set(this.runs().map((run) => ownerOf(run, this.owners()).id));
    return [...this.owners().values()]
      .filter(({ id }) => ids.has(id))
      .sort((a, b) => agentRank(a.agent) - agentRank(b.agent) || a.name.localeCompare(b.name));
  });
  /** An account whose runs are gone cannot stay chosen. */
  protected readonly account = computed(() =>
    this.used().some(({ id }) => id === this.view.account()) ? this.view.account() : '',
  );
  private readonly numbers = computed(() => numbersOf(this.runs()));
  private readonly shown = computed(() => {
    const from = since(this.view.days(), new Date(this.now()));
    return this.runs().filter(
      (run) =>
        Date.parse(run.updated) >= from &&
        (!this.account() || ownerOf(run, this.owners()).id === this.account()),
    );
  });
  protected readonly total = computed(() => totalOf(this.shown()));
  protected readonly split = computed(() => {
    const { input, output, tokens } = this.total();
    if (input !== undefined && output !== undefined)
      return `${short(input)} in · ${short(output)} out`;
    return tokens === undefined ? 'Not reported' : 'Split not reported';
  });
  protected readonly charge = computed(() => {
    const { estimated, priced } = this.total();
    if (estimated !== undefined) return money(estimated) + ' estimated';
    return priced ? 'Reported by agent' : 'No price reported';
  });

  /** The most expensive account comes first. */
  protected readonly accountRows = computed(() =>
    this.used()
      .map((owner) => {
        const runs = this.shown().filter((run) => ownerOf(run, this.owners()).id === owner.id);
        return {
          owner,
          runs: plural(runs.length, 'run'),
          total: totalOf(runs),
          windows: windowsOf(owner.limits, this.now()),
          read: readingOf(owner.limits, this.now()),
          empty: !runs.length,
        };
      })
      .filter(({ empty }) => !empty)
      .sort((a, b) => (b.total.cost?.micros ?? 0) - (a.total.cost?.micros ?? 0)),
  );
  /** When the oldest reading on the page was made, if that is a while ago. */
  protected readonly reading = computed(() => this.accountRows().find(({ read }) => read)?.read);
  protected readonly runRows = computed(() =>
    [...this.shown()]
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .map((run) => {
        const { place, title } = namesOf(
          run,
          this.numbers().get(run.id)!,
          this.tickets.known(run.ticket),
        );
        const accessible = this.tickets.allows(run.ticket);
        return {
          run,
          title: accessible ? title : 'Unavailable task',
          note: (accessible ? place + ' · ' : '') + age(run.updated),
          owner: ownerOf(run, this.owners()),
          left: contextLeft(run),
          total: totalOf([run]),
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
