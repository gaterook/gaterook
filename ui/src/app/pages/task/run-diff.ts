import { ChangeDetectionStrategy, Component, booleanAttribute, computed, input, linkedSignal } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { FileDiff, diffLines } from './task.data';

const LINES_PER_BATCH = 500;

/** One file's changes as the kit's `gw-diff`: its lines with their old and new numbers, the text as it is. */
@Component({
  selector: 'div[gwRunDiff]',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-diff gw-diff--wrap' },
  template: `
    @if (showHeader()) {
      <div class="gw-diff__header">
        <span class="gw-diff__filename">{{ file().path }}</span>
        @if (file().protectedPlace) {
          <span class="gw-badge gw-badge--warning gw-badge--sm"
            ><svg lucideIcon="shield-alert" class="gw-icon gw-badge__icon"></svg>Protected</span
          >
        }
        <span class="gw-diff__summary">+{{ file().insertions }} −{{ file().deletions }}</span>
      </div>
    }
    <div
      class="gw-diff__body"
      tabindex="0"
      role="region"
      [attr.aria-label]="'Changes to ' + name() + (file().protectedPlace ? ', protected' : '')"
    >
      @for (l of visibleLines(); track $index) {
        @switch (l.kind) {
          @case ('hunk') {
            @if (numbered()) {
              <div class="gw-diff__line gw-diff__line--hunk">
                <span class="gw-diff__text">{{ l.text }}</span>
              </div>
            } @else if (!$first) {
              <div class="gw-diff__line gw-diff__line--hunk">
                <span class="gw-diff__text">…</span>
              </div>
            }
          }
          @case ('del') {
            <div class="gw-diff__line gw-diff__line--del">
              <span class="gw-diff__gutter" aria-hidden="true">{{ numbered() ? l.old : '' }}</span
              ><span class="gw-diff__gutter" aria-hidden="true"></span
              ><span class="gw-diff__marker" aria-hidden="true">−</span
              ><span class="gw-sr-only">Removed: </span
              ><span class="gw-diff__text">{{ l.text }}</span>
            </div>
          }
          @case ('add') {
            <div class="gw-diff__line gw-diff__line--add">
              <span class="gw-diff__gutter" aria-hidden="true"></span
              ><span class="gw-diff__gutter" aria-hidden="true">{{ numbered() ? l.new : '' }}</span
              ><span class="gw-diff__marker" aria-hidden="true">+</span
              ><span class="gw-sr-only">Added: </span
              ><span class="gw-diff__text">{{ l.text }}</span>
            </div>
          }
          @default {
            <div class="gw-diff__line gw-diff__line--context">
              <span class="gw-diff__gutter" aria-hidden="true">{{ numbered() ? l.old : '' }}</span
              ><span class="gw-diff__gutter" aria-hidden="true">{{ numbered() ? l.new : '' }}</span
              ><span class="gw-diff__marker" aria-hidden="true"></span
              ><span class="gw-diff__text">{{ l.text }}</span>
            </div>
          }
        }
      } @empty {
        <p class="gw-text-small gw-fg-muted empty-diff">
          @if (file().binary) {Binary file. No line preview is available.}
          @else if (file().patch === null) {This file is outside the combined diff preview.}
          @else if (file().insertions || file().deletions) {No lines are available in this preview.}
          @else {No text changes in this file.}
        </p>
      }
    </div>
    @if (visibleLines().length < lines().length) {
      <div class="more-lines">
        <span class="gw-text-caption gw-fg-muted">{{ visibleLines().length }} of {{ lines().length }} lines</span>
        <button class="gw-btn gw-btn--sm" type="button" (click)="showMore()">Show more lines</button>
      </div>
    }
  `,
  styles: `
    .gw-diff__line--hunk { color: var(--gw-color-info-fg); }
    .empty-diff { grid-column: 1 / -1; margin: 0; padding-inline: var(--gw-space-4); }
    .more-lines {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--gw-space-2);
      padding: var(--gw-space-2) var(--gw-space-4);
    }
  `,
})
export class GwRunDiff {
  readonly file = input.required<FileDiff>();
  readonly showHeader = input(true);
  /** Off for a change the agent asks to make: its lines are numbered from the change, not the file. */
  readonly numbered = input(true, { transform: booleanAttribute });
  protected readonly lines = computed(() => diffLines(this.file().patch));
  private readonly limit = linkedSignal({ source: () => this.file().path, computation: () => LINES_PER_BATCH });
  protected readonly visibleLines = computed(() => this.lines().slice(0, this.limit()));
  protected showMore(): void {
    this.limit.update(n => n + LINES_PER_BATCH);
  }
  protected readonly name = computed(
    () => this.file().path.split(/[\\/]/).pop() ?? this.file().path,
  );
}
