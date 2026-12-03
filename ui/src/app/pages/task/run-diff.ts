import {
  ChangeDetectionStrategy,
  Component,
  booleanAttribute,
  computed,
  input,
} from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { FileDiff, diffLines } from './task.data';

/** One file's changes as the kit's `gw-diff`: its lines with their old and new numbers, the text as it is. */
@Component({
  selector: 'div[gwRunDiff]',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-diff gw-diff--wrap' },
  template: `
    <div class="gw-diff__header">
      <span class="gw-diff__filename">{{ file().path }}</span>
      @if (file().protectedPlace) {
        <span class="gw-badge gw-badge--warning gw-badge--sm"
          ><svg lucideIcon="shield-alert" class="gw-icon gw-badge__icon"></svg>Protected</span
        >
      }
      <span class="gw-diff__summary">+{{ file().insertions }} −{{ file().deletions }}</span>
    </div>
    <div
      class="gw-diff__body"
      tabindex="0"
      role="region"
      [attr.aria-label]="'Changes to ' + name() + (file().protectedPlace ? ', protected' : '')"
    >
      @for (l of lines(); track $index) {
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
      }
    </div>
  `,
})
export class GwRunDiff {
  readonly file = input.required<FileDiff>();
  /** Off for a change the agent asks to make: its lines are numbered from the change, not the file. */
  readonly numbered = input(true, { transform: booleanAttribute });
  protected readonly lines = computed(() => diffLines(this.file().patch));
  protected readonly name = computed(
    () => this.file().path.split(/[\\/]/).pop() ?? this.file().path,
  );
}
