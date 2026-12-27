import { Component, ElementRef, afterNextRender, inject, input, output, signal, viewChild } from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { codeOf } from '../client';
import type { MemoryEntry } from '../model';
import { BusyButton } from '../parts';
import { MemoryStore, refusalOf, type MemoryPlace } from './memory-store';

/** The core takes no longer ones. */
const LONGEST = { title: 120, text: 4000 };

/** The window in which the person writes an entry or changes one. From then on no agent changes it. */
@Component({
  selector: 'gw-memory-form',
  imports: [BusyButton, GwDialog, GwIcon],
  template: `<dialog
    class="gw-dialog gw-dialog--md"
    gwDialog
    gwDialogStatic
    gwDialogInShell
    [attr.aria-label]="heading"
    (closed)="closed.emit()"
  >
    <header class="gw-dialog__header">
      <h2 class="gw-dialog__title">{{ entry() ? 'Edit entry' : 'Add entry' }}</h2>
      <p class="gw-dialog__description">{{
        project() ? 'Every agent that works in ' + project() + ' can read it.' : 'The other runs of this task can read it.'
      }}</p>
      <button type="button" class="gw-btn gw-btn--ghost gw-btn--icon gw-dialog__close" aria-label="Close" (click)="dialog().close()"
        ><svg class="gw-icon" lucideIcon="x"></svg></button>
    </header>
    <div class="gw-dialog__body">
      <form class="studio-form" id="memory-form" novalidate (submit)="save($event)">
        <div class="gw-field"
          ><label class="gw-field__label" for="memory-title">Title</label
          ><input
            #title
            class="gw-input"
            id="memory-title"
            autocomplete="off"
            autofocus
            aria-describedby="memory-title-hint"
            [maxLength]="longest.title"
            [value]="entry()?.title ?? ''"
            [attr.aria-invalid]="wrong() === 'title' ? 'true' : null"
          />
          <p class="gw-field__hint" id="memory-title-hint">Say the fact itself. Agents read the titles first.</p></div
        >
        <div class="gw-field"
          ><label class="gw-field__label" for="memory-text">Text</label
          ><textarea
            #text
            class="gw-textarea"
            id="memory-text"
            rows="6"
            [maxLength]="longest.text"
            [value]="entry()?.text ?? ''"
            [readOnly]="loading()"
            [attr.aria-invalid]="wrong() === 'text' ? 'true' : null"
          ></textarea></div
        >
        <div class="gw-field"
          ><label class="gw-field__label" for="memory-words">Other words to find it by</label
          ><input
            #words
            class="gw-input"
            id="memory-words"
            autocomplete="off"
            aria-describedby="memory-words-hint"
            [value]="(entry()?.words ?? []).join(', ')"
          />
          <p class="gw-field__hint" id="memory-words-hint">Optional. Separate them with commas.</p></div
        >
        @if (error()) {
          <p class="gw-field__error" role="alert">{{ error() }}</p>
        }
      </form>
    </div>
    <footer class="gw-dialog__footer"
      ><button type="button" class="gw-btn" (click)="dialog().close()">Cancel</button
      ><button type="submit" form="memory-form" class="gw-btn gw-btn--primary" [gwBusy]="saving()">{{
        entry() ? 'Save changes' : 'Add entry'
      }}</button></footer
    >
  </dialog>`,
})
export class MemoryForm {
  readonly place = input.required<MemoryPlace>();
  /** The name of the project, for its memory. */
  readonly project = input('');
  readonly entry = input<MemoryEntry>();
  readonly saved = output<MemoryEntry>();
  readonly closed = output<void>();

  private readonly store = inject(MemoryStore);
  protected readonly dialog = viewChild.required(GwDialog);
  private readonly title = viewChild.required<ElementRef<HTMLInputElement>>('title');
  private readonly text = viewChild.required<ElementRef<HTMLTextAreaElement>>('text');
  private readonly words = viewChild.required<ElementRef<HTMLInputElement>>('words');
  protected readonly longest = LONGEST;
  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  protected readonly wrong = signal<'' | 'title' | 'text'>('');
  protected readonly error = signal('');
  /** The entry with its whole text, which a list can cut. */
  private seen?: MemoryEntry;

  constructor() {
    afterNextRender(() => {
      this.dialog().open();
      void this.load();
    });
  }
  protected get heading() {
    return this.entry() ? 'Edit entry' : 'Add entry';
  }
  private async load() {
    this.seen = this.entry();
    if (!this.seen?.more) return;
    this.loading.set(true);
    try {
      this.seen = await this.store.read(this.place(), this.seen.id);
      this.text().nativeElement.value = this.seen.text ?? '';
    } catch (e) {
      // Saving the part that the list has would lose the rest.
      this.seen = undefined;
      this.error.set(refusalOf(e));
    }
    this.loading.set(false);
  }
  protected async save(e: Event) {
    e.preventDefault();
    if (this.saving() || this.loading() || (this.entry() && !this.seen)) return;
    const [title, text, words] = [this.title(), this.text(), this.words()].map(({ nativeElement }) => nativeElement.value.trim());
    this.error.set('');
    this.wrong.set('');
    if (!title) return this.refuse('Enter a title.', 'title');
    this.saving.set(true);
    const { id, revision } = this.seen ?? {};
    try {
      const draft = { title, text, words: words.split(',').map((word) => word.trim()).filter(Boolean) };
      const saved = await this.store.save(this.place(), id ? { ...draft, id, revision } : draft);
      this.saved.emit(saved);
      this.dialog().close();
    } catch (e) {
      this.refuse(refusalOf(e), codeOf(e) === 'SECRET' && text ? 'text' : 'title');
    }
    this.saving.set(false);
  }
  private refuse(why: string, field: 'title' | 'text') {
    this.error.set(why);
    this.wrong.set(field);
    this[field]().nativeElement.focus();
  }
}
