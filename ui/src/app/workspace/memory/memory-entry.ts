import { Component, ElementRef, booleanAttribute, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { MemoryEntry, Run } from '../model';
import { BusyButton, agentName } from '../parts';
import { runPath } from '../run-view';
import { age } from '../work/work';
import { MemoryStore, parts, refusalOf, type MemoryPlace } from './memory-store';

/** One entry of a memory. A press opens it with its whole text and what one can do with it. */
@Component({
  selector: 'li[gwMemoryEntry]',
  imports: [BusyButton, GwIcon],
  template: `<details class="studio-disclosure studio-memo" [id]="'memory-' + entry().id" [open]="open()" (toggle)="turn($event)">
      <summary #summary
        ><span class="gw-wrap-anywhere" [class.gw-text-h3]="!compact()" [class.gw-text-small]="compact()">{{ entry().title }}</span>
        @if (!compact() && entry().text) {
          <span class="studio-memo-text">
            @for (part of begin(); track $index) {
              @if (part.code) { <code class="gw-code">{{ part.text }}</code> } @else {{{ part.text }}}
            }</span
          >
        }
      </summary>
      @if (open()) {
        <div class="gw-stack gw-stack--sm">
          @if (all().length) {
            <p class="studio-copy gw-wrap-anywhere"
              >@for (part of all(); track $index) {@if (part.code) {<code class="gw-code">{{ part.text }}</code>} @else {{{ part.text }}}}</p
            >
          }
          @if (entry().words?.length) {
            <p class="gw-text-caption gw-fg-muted gw-wrap-anywhere">Also found by: {{ entry().words!.join(', ') }}</p>
          }
          <div class="gw-toolbar"
            ><p class="gw-text-caption gw-fg-muted"
              >{{ author() }}@if (entry().source; as source) {
                · @if (origin(); as run) {<a class="gw-link" [href]="'#' + path(run)">{{ source }}</a>} @else {{{ source }}}
              }
              · {{ age(entry().updated) }}</p
            >
            <div class="gw-toolbar__end">
              <button
                type="button"
                class="gw-btn gw-btn--sm gw-btn--ghost gw-btn--icon"
                aria-haspopup="dialog"
                title="Edit entry"
                [attr.aria-label]="'Edit entry: ' + entry().title"
                (click)="edit.emit(entry())"
                ><svg class="gw-icon gw-icon--sm" lucideIcon="pencil"></svg></button
              ><button
                type="button"
                class="gw-btn gw-btn--sm gw-btn--ghost gw-btn--icon"
                title="Delete entry"
                [attr.aria-label]="'Delete entry: ' + entry().title"
                (click)="drop()"
                ><svg class="gw-icon gw-icon--sm" lucideIcon="trash"></svg>
              </button></div
          ></div>
          @if (keepFor(); as project) {
            <div
              ><button
                type="button"
                class="gw-btn gw-btn--sm"
                [title]="'Later tasks in ' + project + ' find it too'"
                [gwBusy]="keeping()"
                (click)="keep(project)"
                >@if (!keeping()) {<svg class="gw-icon gw-icon--sm" lucideIcon="folder-up"></svg>}Keep for {{ project }}</button
              ></div
            >
          }
          @if (error()) {
            <p class="gw-field__error" role="alert">{{ error() }}</p>
          }
        </div>
      }
    </details>`,
})
export class MemoryItem {
  readonly entry = input.required<MemoryEntry>();
  readonly place = input.required<MemoryPlace>();
  /** A link has named this entry. */
  readonly shown = input(false, { transform: booleanAttribute });
  /** In Details there is room for the title alone. */
  readonly compact = input(false, { transform: booleanAttribute });
  /** The project that the entry of a task can go on to. */
  readonly keepFor = input('');
  readonly runs = input<readonly Run[]>([]);
  readonly edit = output<MemoryEntry>();

  private readonly store = inject(MemoryStore);
  private readonly summary = viewChild.required<ElementRef<HTMLElement>>('summary');
  protected readonly open = linkedSignal(() => this.shown());
  protected readonly keeping = signal(false);
  protected readonly error = signal('');
  /** The list has the begin of a long text. The rest comes once somebody opens the entry. */
  private readonly whole = linkedSignal<MemoryEntry, string | undefined>({
    source: this.entry,
    computation: (entry) => (entry.more ? undefined : (entry.text ?? '')),
  });
  protected readonly begin = computed(() => parts(this.entry().text));
  protected readonly all = computed(() => parts(this.whole() ?? this.entry().text));
  protected readonly author = computed(() => (this.entry().by === 'developer' ? 'You' : agentName(this.entry().by)));
  /** The run that it comes from, for as long as there is one. */
  protected readonly origin = computed(() => this.runs().find(({ id }) => id === this.entry().run));
  protected readonly path = runPath;
  protected readonly age = age;

  focus() {
    this.summary().nativeElement.focus({ preventScroll: true });
    this.summary().nativeElement.scrollIntoView?.({ block: 'nearest' });
  }
  protected turn(e: Event) {
    const { open } = e.target as HTMLDetailsElement;
    this.open.set(open);
    if (open && this.whole() === undefined) void this.load();
  }
  private async load() {
    const { id } = this.entry();
    try {
      const { text = '' } = await this.store.read(this.place(), id);
      if (this.entry().id === id) this.whole.set(text);
    } catch (e) {
      this.error.set(refusalOf(e));
    }
  }
  protected async drop() {
    await this.attempt(() => this.store.drop(this.place(), this.entry()));
  }
  protected async keep(project: string) {
    const place = this.place();
    if (this.keeping() || !('run' in place)) return;
    this.keeping.set(true);
    await this.attempt(() => this.store.keep(place.run, this.entry(), project));
    this.keeping.set(false);
  }
  private async attempt(action: () => Promise<void>) {
    this.error.set('');
    try {
      await action();
    } catch (e) {
      this.error.set(refusalOf(e));
    }
  }
}
