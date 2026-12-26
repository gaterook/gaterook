import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { GwCopy } from '../kit/copy';
import { GwIcon } from '../kit/icons';
import { request } from './client';
import { keyAt } from './tickets/ticket-name';
import { TicketsStore } from './tickets/tickets-store';
import { addressParts, textParts } from './address';

/** An address as a link shows it: the key of a ticket, or the site and the page. */
@Component({
  selector: 'gw-address',
  preserveWhitespaces: false,
  template: `@for (part of parts(); track $index) {
    @switch (part.out) {
      @case ('cut') {
        <span class="studio-address__cut"
          ><span class="studio-address__rest" aria-hidden="true">{{ part.text }}</span></span
        >
      }
      @case ('quiet') {
        <span class="studio-address__rest" aria-hidden="true">{{ part.text }}</span>
      }
      @default {
        <ng-container>{{ part.text }}</ng-container>
      }
    }
  }`,
  host: { class: 'studio-address' },
})
export class Address {
  private readonly tickets = inject(TicketsStore);
  readonly href = input.required<string>();
  protected readonly parts = computed(() =>
    addressParts(this.href(), keyAt(this.href(), this.tickets.bindings())),
  );
}

/** A mouse that only passes a link shows nothing. */
const REST_MS = 300;
/** The card waits for a mouse on its way there. */
const LEAVE_MS = 200;

/**
 * A link in a ticket. It opens a ticket that is known here, and anything else in the browser. Under the mouse and with
 * the focus of the keyboard it shows a card with the whole address, which can be copied.
 */
@Component({
  selector: 'gw-address-link',
  imports: [Address, GwCopy, GwIcon],
  preserveWhitespaces: false,
  template: `<a
      #link
      [class]="look()"
      [href]="here() || href()"
      [attr.data-external-link]="here() ? null : ''"
      (click)="follow($event)"
      ><ng-content><gw-address [href]="href()" /></ng-content
    ></a>
    @if (shown()) {
      <span
        #card
        class="gw-popover studio-address-card"
        popover="hint"
        (beforetoggle)="closed($event)"
      >
        <span class="studio-address-card__text">{{ href() }}</span>
        <button
          type="button"
          class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
          aria-label="Copy link"
          title="Copy link"
          [gwCopy]="href()"
        >
          <svg class="gw-icon gw-icon--sm gw-btn__copy" lucideIcon="copy"></svg>
          <svg class="gw-icon gw-icon--sm gw-btn__copied" lucideIcon="check"></svg>
        </button>
      </span>
    }`,
  host: {
    '[style.display]': '"contents"',
    '(pointerenter)': 'rest($event)',
    '(pointerleave)': 'leave()',
    '(focusin)': 'focused()',
    '(focusout)': 'left()',
  },
})
export class AddressLink {
  private readonly tickets = inject(TicketsStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly link = viewChild.required<ElementRef<HTMLElement>>('link');
  private readonly card = viewChild<ElementRef<HTMLElement>>('card');

  /** An address that `safeWebHref` accepts. Without other words the link shows it. */
  readonly href = input.required<string>();
  readonly look = input('gw-link');
  /** The page of the ticket that the address leads to. */
  protected readonly here = computed(() => {
    const ticket = this.tickets.local(this.href());
    return ticket ? page(ticket.id) : '';
  });
  protected readonly shown = signal(false);
  private timer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      this.card()?.nativeElement.showPopover?.({ source: this.link().nativeElement });
    });
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  protected follow(event: MouseEvent) {
    this.hide();
    if (this.here()) return;
    event.preventDefault();
    void request<{ ticket?: string }>('link.open', { url: this.href() })
      .then((opened) => {
        if (opened?.ticket) location.hash = page(opened.ticket);
      })
      .catch(() => {});
  }

  protected rest({ buttons, pointerType }: PointerEvent) {
    clearTimeout(this.timer);
    // Somebody who selects text passes links as well.
    if (!buttons && pointerType !== 'touch')
      this.timer = setTimeout(() => this.shown.set(true), REST_MS);
  }
  protected leave() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.hide(), LEAVE_MS);
  }
  protected focused() {
    if (this.link().nativeElement.matches(':focus-visible')) this.shown.set(true);
  }
  protected left() {
    // To copy, the page takes the focus away for a moment.
    setTimeout(() => {
      if (!this.host.contains(document.activeElement)) this.hide();
    });
  }
  /** Escape closes the card too, and so does the card of another link. */
  protected closed({ newState }: ToggleEvent) {
    if (newState === 'closed') this.hide();
  }
  protected hide() {
    clearTimeout(this.timer);
    if (this.card()?.nativeElement.contains(document.activeElement))
      this.link().nativeElement.focus({ preventScroll: true });
    this.shown.set(false);
  }
}
const page = (ticket: string) => '#task/' + encodeURIComponent(ticket) + '/issue';

/** A text of a ticket without formatting. Its addresses are links. */
@Component({
  selector: 'gw-linked',
  imports: [AddressLink],
  preserveWhitespaces: false,
  template: `@for (part of parts(); track $index) {
    @if (part.href; as href) {
      <gw-address-link [href]="href" />
    } @else {
      <ng-container>{{ part.text }}</ng-container>
    }
  }`,
})
export class Linked {
  readonly text = input.required<string>();
  protected readonly parts = computed(() => textParts(this.text()));
}
