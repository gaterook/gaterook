import { Component, computed, input, linkedSignal } from '@angular/core';
import { confusableTitle, inspectPlain, invisibleTitle } from '../code/unicode';
import type { DiffLine } from './run-view';

/** Enough for a normal file. A longer one opens at once and shows the rest on request. */
const PAGE = 400;
const markers = { add: '+', del: '−', context: '', hunk: '' };
const spoken = { add: 'Added: ', del: 'Removed: ', context: '', hunk: '' };

/** Boxes look-alike letters and writes out characters that nobody can see. */
function marked(text: string) {
  return inspectPlain(text).map(({ t, v }) => {
    if (t === 'invisible') return { text: v, look: 'gw-tok-invisible', title: invisibleTitle(v) };
    if (t === 'confusable')
      return { text: v, look: 'gw-tok-confusable', title: confusableTitle(v) };
    return { text: v, look: '', title: '' };
  });
}

/** The lines of one changed file. */
@Component({
  selector: 'gw-diff-lines',
  template: `@for (line of rows(); track $index) {
      <div [class]="'gw-diff__line gw-diff__line--' + line.kind">
        @if (line.kind !== 'hunk') {
          <span class="gw-diff__gutter" aria-hidden="true">{{ line.before }}</span
          ><span class="gw-diff__gutter" aria-hidden="true">{{ line.after }}</span
          ><span class="gw-diff__marker" aria-hidden="true">{{ markers[line.kind] }}</span>
        }
        @if (spoken[line.kind]) {
          <span class="gw-sr-only">{{ spoken[line.kind] }}</span>
        }
        <span class="gw-diff__text">
          @for (part of line.parts; track $index) {
            @if (part.look) {
              <span [class]="part.look" [title]="part.title">{{ part.text }}</span>
            } @else {
              {{ part.text }}
            }
          }
        </span>
      </div>
    }
    @if (rest(); as left) {
      <div class="gw-diff__line gw-diff__line--hunk">
        <span class="gw-diff__text"
          ><button type="button" class="gw-btn gw-btn--sm" (click)="limit.set(limit() + left)">
            Show {{ left }} more lines
          </button></span
        >
      </div>
    }`,
  host: {
    class: 'gw-diff__body',
    tabindex: '0',
    role: 'region',
    '[attr.aria-label]': 'label()',
  },
})
export class DiffLines {
  readonly lines = input.required<readonly DiffLine[]>();
  readonly label = input.required<string>();
  protected readonly limit = linkedSignal({ source: this.lines, computation: () => PAGE });
  protected readonly rows = computed(() =>
    this.lines()
      .slice(0, this.limit())
      .map((line) => ({ ...line, parts: marked(line.text) })),
  );
  protected readonly rest = computed(() => Math.max(0, this.lines().length - this.limit()));
  protected readonly markers = markers;
  protected readonly spoken = spoken;
}
