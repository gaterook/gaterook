import { Component, DestroyRef, ElementRef, afterNextRender, booleanAttribute, computed, inject, input, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';

/**
 * What an agent has open, as one quiet card in the conversation: a page of a browser or the window of an app. The one
 * who uses it brings the buttons. That with the class `studio-preview-open` covers the rest of the card.
 */
@Component({
  selector: 'section[gwPreview]',
  imports: [GwIcon],
  host: {
    class: 'gw-card gw-card--muted studio-preview',
    '[id]': 'gwPreview()',
    '[class.gw-card--interactive]': 'leads()',
    '[attr.data-past]': "past() ? '' : null",
    '[attr.aria-labelledby]': "gwPreview() + '-title'",
    '(document:visibilitychange)': 'hidden.set(document.hidden)',
  },
  template: `<div class="studio-preview-picture">
      @if (picture(); as src) {
        <img [src]="src" [alt]="alt()" decoding="sync" draggable="false" />
      } @else {
        <svg class="gw-icon gw-icon--lg" [lucideIcon]="glyph()"></svg>
      }
      <ng-content select="[mark]" />
    </div>
    <div class="gw-card__heading">
      <h2 class="studio-meta gw-text-h3" [id]="gwPreview() + '-title'" [title]="hint() || name()"
        ><ng-content select="[lead]" /><span class="gw-truncate">{{ name() }}</span></h2
      >
      @if (problem(); as words) {
        <p class="gw-text-small gw-fg-danger" role="alert">{{ words }}</p>
      } @else {
        <p class="gw-text-small gw-fg-muted gw-truncate" [title]="place()">{{ place() }}</p>
      }
    </div>
    @if (!bare()) {
      <div class="gw-card__actions"><ng-content /></div>
    }`,
})
export class PreviewCard {
  /** The id of the card. */
  readonly gwPreview = input.required<string>();
  readonly name = input.required<string>();
  /** More about it than the card has room for. */
  readonly hint = input('');
  /** Which browser it is, or what the window shows. */
  readonly place = input.required<string>();
  /** Why a button could not do what it says. */
  readonly problem = input('');
  readonly picture = input<string>();
  readonly alt = input('');
  /** Takes the place of a picture that is not there. */
  readonly glyph = input.required<string>();
  /** The picture is the last one. */
  readonly past = input(false, { transform: booleanAttribute });
  /** A press beside the buttons shows it large. */
  readonly leads = input(true);
  /** There is nothing to press. */
  readonly bare = input(false, { transform: booleanAttribute });
  protected readonly document = document;
  protected readonly hidden = signal(document.hidden);
  private readonly inside = signal(false);
  /** The person can see the card now. Nobody needs a new picture otherwise. */
  readonly seen = computed(() => this.inside() && !this.hidden());

  constructor() {
    const element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    let observer: IntersectionObserver | undefined;
    afterNextRender(() => {
      if (typeof IntersectionObserver === 'undefined') return this.inside.set(true);
      observer = new IntersectionObserver((news) => this.inside.set(news.at(-1)!.isIntersecting));
      observer.observe(element);
    });
    inject(DestroyRef).onDestroy(() => observer?.disconnect());
  }
}
