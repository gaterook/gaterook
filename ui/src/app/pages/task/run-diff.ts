import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, booleanAttribute, computed, input, linkedSignal, model } from '@angular/core';
import { GwToggle } from '../../kit/disclosure';
import { GwIcon } from '../../kit/icons';
import { FileDiff, diffLines } from './task.data';

const LINES_PER_BATCH = 500;
let nextId = 0;

/** One file's changes as the kit's `gw-diff`: its lines with their old and new numbers, the text as it is. */
@Component({
  selector: 'div[gwRunDiff]',
  imports: [NgTemplateOutlet, GwIcon, GwToggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-diff gw-diff--wrap' },
  template: `
    <ng-template #heading>
      <span class="gw-diff__filename">{{ file().path }}</span>
      @if (file().protectedPlace) {
        <span class="gw-badge gw-badge--warning gw-badge--sm"
          ><svg lucideIcon="shield-alert" class="gw-icon gw-badge__icon"></svg>Protected</span
        >
      }
      <span class="gw-diff__summary"><span class="gw-fg-success">+{{ file().insertions }}</span>&ngsp;<span class="gw-fg-danger">−{{ file().deletions }}</span></span>
    </ng-template>
    @if (collapsible()) {
      <button class="gw-diff__header diff-toggle" type="button" gwToggle [(expanded)]="expanded" [attr.aria-controls]="uid + '-body'">
        <svg lucideIcon="chevron-down" class="gw-icon gw-icon--sm gw-fg-muted gw-btn__chevron"></svg>
        <ng-container [ngTemplateOutlet]="heading" />
      </button>
    } @else if (showHeader()) {
      <div class="gw-diff__header"><ng-container [ngTemplateOutlet]="heading" /></div>
    }
    <div
      class="gw-diff__body"
      [id]="uid + '-body'"
      [hidden]="!open()"
      tabindex="0"
      role="region"
      [attr.aria-label]="'Changes to ' + name() + (file().protectedPlace ? ', protected' : '')"
    >
      @if (open()) {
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
      }
    </div>
    @if (open() && visibleLines().length < lines().length) {
      <div class="more-lines">
        <span class="gw-text-caption gw-fg-muted">{{ visibleLines().length }} of {{ lines().length }} lines</span>
        <button class="gw-btn gw-btn--sm" type="button" (click)="showMore()">Show more lines</button>
      </div>
    }
  `,
  styles: `
    .gw-diff__line--hunk { color: var(--gw-color-info-fg); }
    .diff-toggle { width: 100%; text-align: start; cursor: pointer; }
    .diff-toggle:hover { background: var(--gw-color-bg-hover); }
    .diff-toggle:focus-visible {
      outline: var(--gw-focus-width) solid var(--gw-color-border-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }
    .diff-toggle[aria-expanded='false'] { border-bottom-color: transparent; }
    .diff-toggle[aria-expanded='true'] > .gw-btn__chevron { transform: rotate(180deg); }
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
  /** The header opens and closes the lines; closed lines aren't drawn (the whole-run diff). */
  readonly collapsible = input(false, { transform: booleanAttribute });
  readonly expanded = model(false);
  protected readonly uid = `run-diff-${++nextId}`;
  protected readonly open = computed(() => !this.collapsible() || this.expanded());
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
