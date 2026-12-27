import { Component, computed, effect, inject, input, signal, untracked, viewChildren } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { MemoryEntry, Run } from '../model';
import { MemoryForm } from './memory-form';
import { MemoryItem } from './memory-entry';
import { MemoryStore } from './memory-store';

/** What was written down in the task of a run. Its other runs begin with it. There is nothing here until somebody writes. */
@Component({
  selector: 'section[gwMemoryNotes]',
  imports: [GwIcon, MemoryForm, MemoryItem],
  template: `@if (entries().length) {
      <div class="gw-toolbar"
        ><h2 class="gw-text-h3" id="memory-title">Memory <span class="gw-counter">{{ entries().length }}</span></h2>
        <div class="gw-toolbar__end"
          ><button
            type="button"
            class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm"
            title="Add an entry for this task"
            aria-label="Add an entry for this task"
            aria-haspopup="dialog"
            (click)="writing.set({})"
            ><svg class="gw-icon gw-icon--sm" lucideIcon="plus"></svg></button></div
      ></div>
      <ul class="studio-memory" role="list">
        @for (one of entries(); track one.id) {
          <li gwMemoryEntry compact [entry]="one" [place]="place()" [shown]="one.id === named()" [keepFor]="project()" [runs]="runs()" (edit)="writing.set({ entry: $event })"></li>
        }
      </ul>
    }
    @if (writing(); as now) {
      <gw-memory-form [place]="place()" [entry]="now.entry" (saved)="show($event)" (closed)="writing.set(undefined)" />
    }`,
  host: { class: 'gw-section', '[hidden]': '!entries().length', 'aria-labelledby': 'memory-title' },
})
export class MemoryNotes {
  readonly run = input.required<Run>();
  /** Goes up when an agent writes in the task. */
  readonly noted = input(0);
  /** The project of the run, where an entry can go on to. */
  readonly project = input('');
  readonly runs = input<readonly Run[]>([]);

  private readonly store = inject(MemoryStore);
  /** The runs of one task share its memory, so going from one to the other keeps what is here. */
  private readonly task = computed(() => {
    const { ticket, linked, id } = this.run();
    return ticket || linked || id;
  });
  protected readonly place = computed(() => ({ run: this.run().id }), { equal: (a, b) => a.run === b.run });
  protected readonly entries = signal<readonly MemoryEntry[]>([]);
  protected readonly named = signal('');
  protected readonly writing = signal<{ readonly entry?: MemoryEntry } | undefined>(undefined);
  /** The entry that the person has just written. It gets the keyboard once it is there. */
  private readonly wanted = signal('');
  private readonly items = viewChildren(MemoryItem);
  private asked = 0;

  constructor() {
    effect(() => {
      const item = this.wanted() && this.items().find((one) => one.entry().id === this.wanted());
      if (!item) return;
      untracked(() => {
        this.wanted.set('');
        item.focus();
      });
    });
    effect(() => {
      this.task();
      untracked(() => this.entries.set([]));
    });
    effect(() => {
      const place = this.place();
      this.store.version();
      this.noted();
      untracked(() => void this.load(place));
    });
  }
  private async load(place: { readonly run: string }) {
    const asked = ++this.asked;
    // Details has more to show. A memory that does not load is no reason for a warning here.
    const list = await this.store.list(place).catch(() => undefined);
    if (list && asked === this.asked) this.entries.set(list.entries);
  }
  protected show({ id }: MemoryEntry) {
    this.named.set(id);
    this.wanted.set(id);
  }
}
