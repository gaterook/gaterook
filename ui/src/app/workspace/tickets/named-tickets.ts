import { computed, effect, inject, signal, untracked } from '@angular/core';
import type { TicketName } from './ticket-name';
import {
  TicketsStore,
  failure,
  limitText,
  systemName,
  type Issue,
  type TicketPlace,
} from './tickets-store';

/** Somebody who types does not pause for this long. Each part of a key is a key as well. */
const PAUSE = 300;

/** Where the ticket with a name is, if there is one, and what kept it from being read. */
interface Answer {
  readonly place?: TicketPlace;
  readonly error?: string;
}
/** A name with what is known about it. */
export interface NamedTicket extends TicketName {
  /** What its ticket system is called. */
  readonly source: string;
  /** The first answer has the title. The ticket itself follows, or an error. */
  readonly place?: TicketPlace;
  readonly issue?: Issue;
  readonly error?: string;
}

/**
 * The tickets that a search names with a key or an address. The lists hold only a part of a tracker, so the ticket
 * system is asked for one that they do not have.
 */
export class NamedTickets {
  private readonly store = inject(TicketsStore);
  private readonly answers = signal<ReadonlyMap<string, Answer>>(new Map());
  private readonly asking = new Map<string, { place: Promise<unknown>; issue: Promise<void> }>();
  /** What the search names, whether there is such a ticket or not. */
  readonly names;
  /** A name is gone from here once its ticket system has said that there is no such ticket. */
  readonly all = computed(() =>
    this.names().flatMap((name, _, { length }): NamedTicket[] => {
      const answer = this.answers().get(name.url);
      // A ticket that was moved has another key now.
      const issue = this.store.at(name) ?? this.store.known(answer?.place?.id ?? '');
      const place = issue ?? answer?.place;
      const error = issue ? undefined : answer?.error;
      if (answer && !place && !error) return [];
      const binding = this.store.bindings().find((b) => b.id === name.account)!;
      const source = length > 1 ? this.store.sourceName(binding) : systemName(binding.provider);
      return [{ ...name, source, place, issue, error }];
    }),
  );
  /** The tickets that are here by now. */
  readonly issues = computed(() => this.all().flatMap(({ issue }) => issue ?? []));
  readonly failed = computed(() => this.all().filter(({ error }) => error));
  /** The names whose ticket is still on its way. */
  readonly open = computed(() => this.all().filter(({ issue, error }) => !issue && !error));
  /** Those of them that can turn out to be no ticket at all. */
  readonly sought = computed(() => this.open().filter(({ place }) => !place));

  constructor(text: () => string) {
    this.names = computed(() => this.store.names(text()), {
      equal: (a, b) => a.length === b.length && a.every((name, i) => name.url === b[i].url),
    });
    effect((renewed) => {
      if (!this.names().length) return;
      const timer = setTimeout(() => void this.ask(), PAUSE);
      renewed(() => {
        clearTimeout(timer);
        // The next time there can be another answer.
        this.answers.set(new Map());
      });
    });
  }

  /** Asks at once for everything that is unknown, and again for what has failed. */
  async ask() {
    await Promise.all(this.begin().map(({ issue }) => issue));
  }
  /** The same, but it does not wait for more than the places of the tickets. */
  async locate() {
    await Promise.all(this.begin().map(({ place }) => place));
  }
  private begin() {
    const failed = this.failed().map(({ url }) => url);
    if (failed.length)
      this.answers.update((all) => new Map([...all].filter(([url]) => !failed.includes(url))));
    return this.open().map((name) => this.askFor(name));
  }
  private askFor(name: TicketName) {
    const { url, account } = name;
    const asked = this.asking.get(url);
    if (asked) return asked;
    const answered = (answer: Answer) => {
      if (untracked(this.names).some((n) => n.url === url))
        this.answers.update((all) => new Map(all).set(url, answer));
    };
    const read = async () => {
      let place: TicketPlace | undefined;
      try {
        place = await located;
        answered({ place });
        if (place) this.store.keep(await this.store.load(place.id));
      } catch (e) {
        const limited = this.store.bindings().find((b) => b.id === account && b.limited);
        answered({ place, error: limited ? limitText(limited) : failure(e) });
      } finally {
        this.asking.delete(url);
      }
    };
    const located = this.store.locate(name);
    const asking = { issue: read(), place: located.catch(() => undefined) };
    this.asking.set(url, asking);
    return asking;
  }
}
