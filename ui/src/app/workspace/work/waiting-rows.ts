import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, computed, inject, input, output, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { AssistStore, releasePath } from '../assist/assist-store';
import type { Run } from '../model';
import { SourceMark } from '../parts';
import { requestPath, runPath, splitTitle } from '../run-view';
import { TicketsStore } from '../tickets/tickets-store';
import { TimeLeft } from '../time-left';
import { Arrival, type Part } from './arrival';
import { reasonOf } from './stages';
import { sourceOf } from './work';

/**
 * What each run needs from the person and the way to it. Nothing is answered here, so a click by
 * mistake decides nothing.
 */
@Component({
  selector: 'ul[gwWaitingRows]',
  imports: [GwIcon, NgTemplateOutlet, SourceMark, TimeLeft],
  templateUrl: './waiting-rows.html',
  host: { class: 'studio-waiting' },
})
export class WaitingRows {
  readonly runs = input.required<readonly Run[]>();
  /** So many of them stand there at first. */
  readonly most = input(Infinity);
  /** The person follows a link of the list, which can lead to the page on screen. */
  readonly leave = output<void>();

  private readonly store = inject(TicketsStore);
  private readonly assist = inject(AssistStore);
  private readonly arrival = inject(Arrival);
  private readonly injector = inject(Injector);
  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private readonly whole = signal(false);
  private readonly shown = computed(() => (this.whole() ? this.runs() : this.runs().slice(0, this.most())));
  /** How many more there are. */
  readonly left = computed(() => this.runs().length - this.shown().length);
  protected readonly requestPath = requestPath;
  /** The releases that need the person. One that went wrong comes before everything else, and the others come last. */
  protected readonly releases = computed(() => this.assist.waiting().map((row) => ({ ...row, href: '#' + releasePath(row.release) })));
  protected readonly rows = computed(() =>
    this.shown().map((run) => {
      const { ticket } = run;
      const issue = this.store.known(ticket);
      const { key, title } =
        issue ?? (ticket ? splitTitle(run.title) : { key: '', title: run.title });
      const source = issue?.source ?? sourceOf(ticket, this.store);
      return { run, key, title, source, reason: reasonOf(run, issue)?.text, href: '#' + runPath(run) };
    }),
  );
  showAll() {
    const next = this.shown().length;
    this.whole.set(true);
    const row = () => this.host.querySelectorAll<HTMLElement>('.studio-subject')[next];
    afterNextRender(() => row()?.focus({ preventScroll: true }), { injector: this.injector });
  }
  /** The page of the run opens through the link, and this names the part that the person comes for. */
  protected lead(run: Run, part: Part) {
    this.arrival.to.set({ run, part });
  }
}
