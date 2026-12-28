import { Directive, ElementRef, afterRenderEffect, inject, input, signal } from '@angular/core';
import { codeOf } from '../client';

/** One change at a time, and why the last one did not go through. */
export class Saving {
  readonly busy = signal(false);
  readonly error = signal('');
  /** Goes up with each answer, so that the controls show what counts then. */
  readonly answers = signal(0);

  /** Returns whether it went through. A person who closes the window of the system has answered, so that is no problem. */
  async run(change: () => Promise<unknown>) {
    if (this.busy()) return false;
    this.busy.set(true);
    this.error.set('');
    try {
      await change();
      return true;
    } catch (e) {
      if (codeOf(e) !== 'CANCELLED') this.error.set(e instanceof Error ? e.message : 'Unavailable. Try again.');
      return false;
    } finally {
      this.busy.set(false);
      this.settle();
    }
  }
  /** Every control shows again what counts. */
  settle() {
    this.answers.update((n) => n + 1);
  }
}

/**
 * A control that keeps what was pressed until the answer is there, and then shows what counts. It stays in its place and
 * keeps the focus, also after a refusal.
 */
@Directive({ selector: 'input[gwCounts],select[gwCounts]' })
export class Counts {
  readonly gwCounts = input.required<string | number | boolean>();
  readonly saving = input.required<Saving>();

  constructor() {
    const control = inject<ElementRef<HTMLInputElement | HTMLSelectElement>>(ElementRef).nativeElement;
    afterRenderEffect(() => {
      this.saving().answers();
      const value = this.gwCounts();
      if (control instanceof HTMLSelectElement) control.value = String(value);
      else control.checked = value === true;
    });
  }
}
