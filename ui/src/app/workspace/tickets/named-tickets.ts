import { computed, effect, inject, signal, untracked } from '@angular/core';
import type { TicketName } from './ticket-name';
import { TicketsStore, failure, limitText, type Issue } from './tickets-store';

/** Somebody who types does not pause for this long. Each part of a key is a key as well. */
const PAUSE = 300;

/** The ticket that a ticket system has for a name, if any, or why it could not be asked. */
interface Answer {
  readonly ticket?: string;
  readonly error?: string;
}
/** A name with what is known about it. Without a ticket and an error, the answer is on its way. */
export interface NamedTicket extends TicketName {
  /** What the ticket system is called. */
  readonly source: string;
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
  private readonly asking = new Map<string, Promise<void>>();
  /** What the search names, whether there is such a ticket or not. */
  readonly names;
  /** A name is gone from here once its ticket system has said that there is no such ticket. */
  readonly all = computed(() =>
    this.names().flatMap((name): NamedTicket[] => {
      const answer = this.answers().get(name.url);
      // A ticket that was moved has another key now.
      const issue = this.store.at(name) ?? this.store.known(answer?.ticket ?? '');
      const error = issue ? undefined : answer?.error;
      if (answer && !issue && !error) return [];
      const binding = this.store.bindings().find((b) => b.id === name.account)!;
      return [{ ...name, source: this.store.sourceName(binding), issue, error }];
    }),
  );
  readonly issues = computed(() => this.all().flatMap(({ issue }) => issue ?? []));
  readonly failed = computed(() => this.all().filter(({ error }) => error));
  /** The names that wait for an answer. */
  readonly open = computed(() => this.all().filter(({ issue, error }) => !issue && !error));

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
    const failed = this.failed().map(({ url }) => url);
    if (failed.length)
      this.answers.update((all) => new Map([...all].filter(([url]) => !failed.includes(url))));
    await Promise.all(this.open().map((name) => this.askFor(name)));
  }
  private askFor(name: TicketName) {
    const { url, account } = name;
    const asked = this.asking.get(url);
    if (asked) return asked;
    const answered = (answer: Answer) => {
      this.asking.delete(url);
      if (untracked(this.names).some((n) => n.url === url))
        this.answers.update((all) => new Map(all).set(url, answer));
    };
    const asking = this.store.find(name).then(
      (issue) => answered({ ticket: issue?.id }),
      (e: unknown) => {
        const limited = this.store.bindings().find((b) => b.id === account && b.limited);
        answered({ error: limited ? limitText(limited) : failure(e) });
      },
    );
    this.asking.set(url, asking);
    return asking;
  }
}
