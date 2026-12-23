import { DatePipe } from '@angular/common';
import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';

/** Full minutes, so that the page never promises more time than there is. */
export function minutesLeft(until: string, now: number) {
  const minutes = Math.floor((Date.parse(until) - now) / 60_000);
  return minutes > 0 ? minutes + ' min' : 'less than a minute';
}

/** How long something still waits for the person. */
@Component({
  selector: 'gw-time-left',
  imports: [DatePipe],
  template: `<time [attr.datetime]="until()" [title]="until() | date: 'yyyy-MM-dd HH:mm z'">{{
    left()
  }}</time>`,
})
export class TimeLeft {
  readonly until = input.required<string>();
  private readonly now = signal(Date.now());
  protected readonly left = computed(() => minutesLeft(this.until(), this.now()));

  constructor() {
    const id = setInterval(() => this.now.set(Date.now()), 5000);
    inject(DestroyRef).onDestroy(() => clearInterval(id));
  }
}
