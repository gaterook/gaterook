import {
  ChangeDetectionStrategy,
  Component,
  booleanAttribute,
  computed,
  contentChildren,
  forwardRef,
  inject,
  input,
  linkedSignal,
  numberAttribute,
} from '@angular/core';
import { GwToggle } from '../../disclosure';
import { GwIcon } from '../../icons';

let nextId = 0;

/**
 * `<section gwHowItWorks summary="…" stepsLabel="What happens to a secret" persist="secrets">`: three or four numbered steps that explain a mechanism before the user configures it, in a muted
 * card that folds away once the user knows it (the choice is remembered per `persist` key). Steps are
 * `<li gwHowItWorksStep icon="key-round" heading="Store or reference">text, <code class="gw-code">…</code></li>`;
 * an optional `<p class="gw-how-it-works__more" gwHowItWorksMore>` link goes after them. From lg the steps run across
 * with a chevron between them; `vertical` keeps the list in narrow columns (Settings).
 *
 * `cards` (Connectors' three ways to add a connector) stands the strip on a `gw-stage` and makes every step a card
 * that also says what there is and holds the thing to do there: a step's `count` badge beside its tile, then a
 * `<ul class="gw-how-it-works__marks">` (vendor marks that open adding that type, tag names or count badges) and a
 * `<div class="gw-how-it-works__actions">` on its bottom edge, both projected after the text. No chevron runs between
 * the cards: they are ways, not a sequence.
 */
@Component({
  selector: 'section[gwHowItWorks]',
  imports: [GwIcon, GwToggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-how-it-works',
    '[class.gw-card]': '!cards()',
    '[class.gw-card--muted]': '!cards()',
    '[class.gw-stage]': 'cards()',
    '[class.gw-how-it-works--cards]': 'cards()',
    '[class.gw-how-it-works--vertical]': 'vertical()',
    '[attr.aria-labelledby]': 'uid + "-title"',
  },
  template: `
    <div class="gw-how-it-works__body" [class.gw-card__body]="!cards()">
      <div class="gw-how-it-works__header">
        <div class="gw-card__heading">
          @switch (level()) {
            @case (2) { <h2 class="gw-card__title" [id]="uid + '-title'">{{ heading() }}</h2> }
            @case (4) { <h4 class="gw-card__title" [id]="uid + '-title'">{{ heading() }}</h4> }
            @default { <h3 class="gw-card__title" [id]="uid + '-title'">{{ heading() }}</h3> }
          }
          <p class="gw-card__description">{{ summary() }}</p>
        </div>
        <button class="gw-btn gw-btn--ghost gw-btn--sm gw-btn--icon gw-how-it-works__toggle" type="button" gwToggle [(expanded)]="open" [gwTogglePersist]="persist()" [attr.aria-controls]="uid + '-panel'" [attr.aria-labelledby]="uid + '-title'">
          <svg lucideIcon="chevron-up" class="gw-icon gw-how-it-works__toggle-icon gw-how-it-works__toggle-icon--collapse"></svg>
          <svg lucideIcon="chevron-down" class="gw-icon gw-how-it-works__toggle-icon gw-how-it-works__toggle-icon--expand"></svg>
        </button>
      </div>
      <div class="gw-how-it-works__panel" [id]="uid + '-panel'" [hidden]="!open()">
        <ol class="gw-how-it-works__steps" [attr.aria-label]="stepsLabel()"><ng-content select="[gwHowItWorksStep]" /></ol>
        <ng-content select="[gwHowItWorksMore]" />
      </div>
    </div>
  `,
})
export class GwHowItWorks {
  readonly heading = input('How it works');
  /** The one-line summary that stays when the card is folded. */
  readonly summary = input.required<string>();
  /** The list's accessible name: "What happens to a secret". */
  readonly stepsLabel = input.required<string>();
  readonly vertical = input(false, { transform: booleanAttribute });
  /** Each step a card on a stage, with what there is and its action (`gw-how-it-works--cards`). */
  readonly cards = input(false, { transform: booleanAttribute });
  /** localStorage key (`gw-toggle-<key>`) that remembers folded / open. */
  readonly persist = input<string | null>(null);
  /** Open at first (before a remembered choice). */
  readonly expanded = input(true, { transform: booleanAttribute });
  /** The title's heading level (3 inside a page section, 2 at the top of a page). */
  readonly level = input(3, { transform: numberAttribute });

  protected readonly uid = `hiw-${++nextId}`;
  protected readonly open = linkedSignal(() => this.expanded());
  readonly steps = contentChildren(forwardRef(() => GwHowItWorksStep));
}

/**
 * One step: icon tile, the chevron to the next step (not on the last), the number, the title and the text. As a card
 * (`cards` on the strip) its tile is large, `count` stands beside it, and its marks and actions follow the text.
 */
@Component({
  selector: 'li[gwHowItWorksStep]',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-how-it-works__step', '[class.gw-card]': 'cards()' },
  template: `
    @if (cards()) {
      <span class="gw-icon-tile gw-icon-tile--lg gw-icon-tile--brand gw-how-it-works__icon"><svg [lucideIcon]="icon()" class="gw-icon gw-icon--lg"></svg></span>
      @if (count(); as count) {
        <span class="gw-badge gw-badge--brand gw-how-it-works__count">{{ count }}</span>
      }
    } @else {
      <span class="gw-icon-tile gw-icon-tile--brand gw-how-it-works__icon"><svg [lucideIcon]="icon()" class="gw-icon"></svg></span>
      @if (!last()) {
        <span class="gw-how-it-works__arrow gw-fg-muted" aria-hidden="true"><svg lucideIcon="chevron-right" class="gw-icon gw-icon--sm"></svg></span>
      }
    }
    <p class="gw-how-it-works__title gw-text-h3"><span class="gw-counter" aria-hidden="true">{{ number() }}</span>{{ heading() }}</p>
    <p class="gw-how-it-works__text gw-text-small gw-fg-secondary"><ng-content /></p>
    <ng-content select=".gw-how-it-works__marks" />
    <ng-content select=".gw-how-it-works__actions" />
  `,
})
export class GwHowItWorksStep {
  private readonly parent = inject(GwHowItWorks);
  readonly icon = input.required<string>();
  readonly heading = input.required<string>();
  /** As a card: how much of it there is ("14 types"), beside the tile; nothing while it isn't known. */
  readonly count = input<string | null>(null);

  protected readonly cards = this.parent.cards;

  private readonly index = computed(() => this.parent.steps().indexOf(this));
  protected readonly number = computed(() => this.index() + 1);
  protected readonly last = computed(() => this.index() === this.parent.steps().length - 1);
}
