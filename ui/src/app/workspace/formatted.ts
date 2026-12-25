import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input, type TemplateRef } from '@angular/core';
import type { Token } from 'marked';
import type { Provider } from './tickets/tickets-store';
import { RichText } from './transcript';

/** A text from a tracker. It shows as plain lines unless there is more formatting for it. */
@Component({
  selector: 'gw-formatted',
  imports: [NgTemplateOutlet, RichText],
  template: `@if (formatted()) {
      @defer (on immediate) {
        <gw-rich-text
          [text]="text()"
          [rich]="rich()"
          [ticket]="ticket()"
          [part]="part()"
          [size]="size()"
          [lines]="lines()"
        />
      } @placeholder {
        <ng-container *ngTemplateOutlet="lines(); context: { $implicit: text() }" />
      }
    } @else {
      <ng-container *ngTemplateOutlet="lines(); context: { $implicit: text() }" />
    }`,
})
export class Formatted {
  readonly source = input.required<Provider>();
  readonly text = input.required<string>();
  /** The same text with the formatting that Jira has for it. GitHub has Markdown. */
  readonly rich = input<readonly Token[]>();
  /** The ticket id, enabling inline ticket media, downloads, and safe clickable links. */
  readonly ticket = input('');
  /** The acceptance criteria of a description have a place of their own. */
  readonly part = input<'all' | 'text' | 'criteria'>('all');
  readonly size = input('gw-text-body-read');
  /** The text without formatting. */
  readonly lines = input.required<TemplateRef<{ $implicit: string }>>();

  protected readonly formatted = computed(() => this.source() === 'github' || !!this.rich());
}
