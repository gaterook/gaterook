import {
  Component,
  afterNextRender,
  booleanAttribute,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import type { Account, Run } from '../model';
import { AgentMark } from '../parts';
import { contextLeft, count, runPath } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { Quota } from './quota';
import {
  clock,
  money,
  namesOf,
  numbersOf,
  ownerLabel,
  ownerOf,
  ownersOf,
  readingOf,
  splitOf,
  windowsOf,
} from './usage';

/** Everything that is known about the tokens, the price and the limits of a run. */
@Component({
  selector: 'gw-usage-dialog',
  imports: [AgentMark, GwDialog, GwIcon, Quota],
  templateUrl: './usage-dialog.html',
})
export class UsageDialog {
  readonly run = input.required<Run>();
  /** Every run, in the order they were started. */
  readonly runs = input.required<readonly Run[]>();
  readonly accounts = input<readonly Account[]>([]);
  /** The model that the numbers belong to. */
  readonly model = input('');
  /** The conversation is somewhere else, so the window leads to it. */
  readonly away = input(false, { transform: booleanAttribute });
  readonly dismiss = output<void>();

  private readonly tickets = inject(TicketsStore);
  private readonly dialog = viewChild.required(GwDialog);
  private readonly now = clock();
  protected readonly count = count;
  protected readonly money = money;
  protected readonly path = runPath;
  protected readonly accessible = computed(() => this.tickets.allows(this.run().ticket));
  protected readonly subtitle = computed(() => {
    const run = this.run();
    if (!this.accessible()) return 'Unavailable task';
    const number = numbersOf(this.runs()).get(run.id) ?? 1;
    const { place, title } = namesOf(run, number, this.tickets.known(run.ticket));
    return place + ' · ' + title;
  });
  private readonly owner = computed(() =>
    ownerOf(this.run(), ownersOf(this.accounts(), this.runs())),
  );
  protected readonly account = computed(() => ownerLabel(this.owner()));
  protected readonly parts = computed(() => splitOf(this.run()));
  protected readonly left = computed(() => contextLeft(this.run()));
  protected readonly context = computed(() => {
    const usage = this.run().usage;
    return usage
      ? `${count(usage.contextLeft)} of ${count(usage.contextSize)} tokens available`
      : '';
  });
  protected readonly windows = computed(() => windowsOf(this.owner().limits, this.now()));
  protected readonly reported = computed(() => this.windows().some((w) => w.left !== undefined));
  /** When the plan was read, if that is a while ago. */
  protected readonly reading = computed(() => readingOf(this.owner().limits, this.now()));

  constructor() {
    afterNextRender(() => this.dialog().open());
  }
  protected close() {
    this.dialog().close();
  }
}
