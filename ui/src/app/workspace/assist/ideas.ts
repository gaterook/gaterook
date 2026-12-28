import { Component, ElementRef, Injector, afterNextRender, computed, inject, input, output } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { Toasts } from '../../kit/toast';
import type { Project } from '../model';
import { BusyButton } from '../parts';
import { PictureTile, Pictures } from '../pictures';
import { AssistStore, kinds, placeOf, type Idea } from './assist-store';
import { Saving } from './saving';

/** The page with all of them. */
export const ideasPath = 'tasks/ideas';
const many = (count: number) => `${count} ${count === 1 ? 'idea' : 'ideas'}`;

/** Up to three ideas on one line where work begins, each of another kind as far as possible. */
@Component({
  selector: 'section[gwIdeaLine]',
  imports: [GwIcon],
  template: `@for (idea of first(); track idea.id) {
      <button type="button" class="gw-btn gw-btn--sm" [title]="idea.title + '. ' + idea.fact" (click)="take.emit(idea)">
        <svg class="gw-icon gw-icon--sm" [lucideIcon]="kinds[idea.kind][1]"></svg
        ><span class="gw-truncate">{{ idea.title }}</span>
      </button>
    }
    @if (ideas().length > first().length) {
      <a class="gw-btn gw-btn--ghost gw-btn--sm" [href]="'#' + path">{{ many(ideas().length) }}</a>
    }`,
  host: { class: 'studio-suggestions studio-ideas', 'aria-label': 'Ideas from Assist' },
})
export class IdeaLine {
  readonly ideas = input.required<readonly Idea[]>();
  readonly take = output<Idea>();
  /** The core has put the most useful ones first. */
  protected readonly first = computed(() => this.ideas().slice(0, 3));
  protected readonly kinds = kinds;
  protected readonly path = ideasPath;
  protected readonly many = many;
}

/**
 * All ideas, one below the other. A press takes one into the message box, Start says yes to it at once, and the cross
 * sends it away.
 */
@Component({
  selector: 'gw-idea-list',
  imports: [GwIcon],
  template: `@for (row of rows(); track row.idea.id) {
      <div class="studio-entry">
        <a class="studio-row studio-idea" href="#home" (click)="$event.preventDefault(); take.emit(row.idea)">
          <span class="studio-meta gw-nav__icon gw-fg-muted" [title]="kinds[row.idea.kind][0]"
            ><svg class="gw-icon" [lucideIcon]="kinds[row.idea.kind][1]"></svg
            ><span class="gw-sr-only">{{ kinds[row.idea.kind][0] }}</span></span
          >
          <span class="studio-subject"
            ><span class="gw-text-h3 gw-truncate">{{ row.idea.title }}</span
            ><span class="studio-meta gw-text-caption gw-fg-muted"
              >{{ row.project }} · <span class="gw-truncate">{{ row.idea.fact }}</span></span
            ></span
          >
        </a>
        @if (tracks()) {
          <span class="studio-act" [style.inline-size]="'auto'"
            ><button
              type="button"
              class="gw-btn gw-btn--sm"
              title="Create a ticket and start"
              [attr.aria-label]="'Create a ticket and start: ' + row.idea.title"
              (click)="begin(row.idea)"
            >
              Start
            </button></span
          >
        }
        <button
          type="button"
          class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
          title="Not useful"
          [attr.aria-label]="'Not useful: ' + row.idea.title"
          (click)="drop(row.idea)"
        >
          <svg class="gw-icon gw-icon--sm" lucideIcon="x"></svg>
        </button>
      </div>
    } @empty {
      <div class="gw-empty gw-empty--compact">
        <p class="gw-empty__title" role="status">
          {{ query().trim() && all().length ? 'No matching ideas' : looks() ? 'Looking around…' : 'No ideas right now' }}
        </p>
      </div>
    }`,
})
export class IdeaList {
  readonly projects = input.required<readonly Project[]>();
  readonly query = input('');
  /** A ticket system is connected. */
  readonly tracks = input(false);
  readonly take = output<Idea>();
  readonly start = output<Idea>();
  private readonly store = inject(AssistStore);
  private readonly toasts = inject(Toasts);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly kinds = kinds;
  protected readonly all = this.store.ideas;
  protected readonly looks = computed(() => this.store.rounds().length > 0);
  protected readonly rows = computed(() => {
    const words = this.query().trim().toLowerCase();
    return this.all()
      .map((idea) => ({ idea, project: this.projects().find(({ id }) => id === idea.project)?.name ?? '' }))
      .filter(({ idea, project }) => [idea.title, idea.fact, kinds[idea.kind][0], project].join(' ').toLowerCase().includes(words));
  });

  protected begin(idea: Idea) {
    const at = this.rows().findIndex((row) => row.idea.id === idea.id);
    this.start.emit(idea);
    this.goOnFrom(at, '.studio-act .gw-btn');
  }
  protected async drop({ id, kind }: Idea) {
    const at = this.rows().findIndex(({ idea }) => idea.id === id);
    try {
      await this.store.actOnIdea('drop', id);
    } catch {
      return this.toasts.report('This idea is gone already');
    }
    this.goOnFrom(at, '.studio-entry > .gw-btn');
    const undo = () => void this.store.actOnIdea('undo', id).catch(() => undefined);
    const quiet = this.store.view()?.quiet.includes(kind);
    const title = quiet ? `No more ideas of the kind “${kinds[kind][0]}”` : 'Assist shows fewer ideas like this';
    this.toasts.report(title, '', 'success', { label: 'Undo', run: undo });
  }
  /** The keyboard goes on with the idea that has taken this place, or with the tab once none is left. */
  private goOnFrom(at: number, button: string) {
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        const rows = this.host.querySelectorAll<HTMLElement>(button);
        const next = rows[Math.min(at, rows.length - 1)] ?? document.querySelector<HTMLElement>('#main [role=tab][aria-selected=true]');
        next?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}

/** Looks around now, whatever the times in Settings say. */
@Component({
  selector: 'gw-look-around',
  imports: [BusyButton, GwIcon],
  template: `@if (store.on() && store.view()?.kinds?.length) {<button
    type="button"
    class="gw-btn gw-btn--sm gw-btn--ghost studio-look"
    [title]="looks() ? 'Looking around…' : 'Look around now'"
    [attr.aria-label]="looks() ? 'Looking around…' : 'Look around now'"
    [gwBusy]="looks()"
    [attr.aria-disabled]="looks() || saving.busy() || null"
    (click)="look()"
  >
    @if (!looks()) {
      <svg class="gw-icon gw-icon--sm" lucideIcon="radar"></svg>
    }
    <span>{{ looks() ? 'Looking around…' : 'Look around now' }}</span>
  </button>}`,
})
export class LookAround {
  protected readonly store = inject(AssistStore);
  protected readonly saving = new Saving();
  protected readonly looks = computed(() => this.store.rounds().length > 0);
  protected look() {
    if (!this.looks()) void this.saving.run(() => this.store.actOnIdea('look'));
  }
}

/** The idea in the message box: its fact beside the title, and everything else folded. */
@Component({
  selector: 'gw-idea-context',
  imports: [GwIcon, PictureTile],
  template: `@let one = idea();
    <span class="gw-tag gw-tag--brand"
      ><svg class="gw-icon gw-icon--sm" [lucideIcon]="kinds[one.kind][1]"></svg><span class="gw-tag__label">Idea</span
      ><button type="button" class="gw-tag__remove" aria-label="Remove the idea" (click)="remove.emit()">
        <svg class="gw-icon gw-icon--sm" lucideIcon="x"></svg></button
    ></span>
    <details class="studio-disclosure">
      <summary><span class="gw-text-h3">{{ one.title }}</span> {{ one.fact }}</summary>
      <div class="gw-stack gw-stack--sm">
        <p class="gw-text-body-read">{{ one.why }}</p>
        @if (one.url) {
          <p class="gw-text-caption gw-mono gw-fg-muted gw-wrap-anywhere">{{ placeOf(one) }}</p>
        }
        @if (one.picture) {
          <gw-picture inline name="Screenshot" [file]="pictures.of(one.id)" />
        }
        <p class="gw-text-h3">Acceptance criteria</p>
        <ul class="studio-bullets gw-text-small">
          @for (item of one.done; track $index) {
            <li>{{ item }}</li>
          }
        </ul>
      </div>
    </details>`,
  host: { class: 'studio-task-context' },
})
export class IdeaContext {
  readonly idea = input.required<Idea>();
  readonly remove = output<void>();
  protected readonly placeOf = placeOf;
  protected readonly kinds = kinds;
  protected readonly pictures = inject(Pictures);
}
