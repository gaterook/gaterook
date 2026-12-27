import { Component, computed, effect, inject, input, linkedSignal, signal, untracked, viewChildren } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { MemoryEntry, MemoryList, Project, Run } from '../model';
import { WorkSearch } from '../work/work-search';
import { MemoryForm } from './memory-form';
import { MemoryItem } from './memory-entry';
import { MemoryStore, refusalOf } from './memory-store';

/** All that agents and the person know about a project. One search serves both. */
@Component({
  selector: 'div[gwMemoryPage]',
  imports: [GwIcon, MemoryForm, MemoryItem, WorkSearch],
  template: `<header class="gw-page-header">
      <div class="gw-toolbar"
        ><h1 class="gw-page-header__title"
          >Memory @if (list()?.total; as total) {<span class="gw-counter gw-tabular">{{ total }}</span>}</h1
        >
        <div class="gw-toolbar__end"
          ><button type="button" class="gw-btn gw-btn--primary" aria-haspopup="dialog" (click)="writing.set({})"
            ><svg class="gw-icon gw-icon--sm" lucideIcon="plus"></svg>Add entry</button
          ></div
        ></div
      >
      <p class="gw-text-body-read">
        What agents and you know about {{ project().name }}. Every agent that works here gets the entries that fit its task, and can
        search all of them.
      </p>
      <div class="gw-toolbar"
        ><div gwWorkSearch [label]="'Search the memory of ' + project().name" placeholder="Search the memory…" [(query)]="query"></div>
        <label class="gw-switch"
          ><input
            #agents
            class="gw-switch__input"
            type="checkbox"
            role="switch"
            id="memory-agents"
            [checked]="!list()?.closed"
            [disabled]="!list()"
            (change)="letAgents(agents)"
          /><span class="gw-switch__control"></span><span class="gw-switch__label">Agents add entries</span></label
        ></div
      >
    </header>
    @if (error()) {
      <p class="gw-field__error" role="alert">{{ error() }}</p>
    }
    <section id="memory-list" aria-label="Entries">
      @if (list(); as list) {
        @if (list.entries.length) {
          <p class="gw-sr-only" role="status">{{ list.found === 1 ? '1 entry' : list.found + ' entries' }}</p>
          <ul class="gw-card studio-memory" role="list">
            @for (one of list.entries; track one.id) {
              <li gwMemoryEntry [entry]="one" [place]="place()" [shown]="one.id === named()" [runs]="runs()" (edit)="writing.set({ entry: $event })"></li>
            }
          </ul>
          @if (list.found > list.entries.length) {
            <div
              ><button type="button" class="gw-btn gw-btn--ghost gw-btn--sm" (click)="more()">Show {{ next() }} more</button></div
            >
          }
        } @else if (list.total) {
          <div class="gw-empty gw-empty--compact"
            ><p class="gw-empty__title" role="status">No entry has these words</p
            ><button type="button" class="gw-btn gw-btn--sm" (click)="query.set('')">Clear search</button></div
          >
        } @else {
          <div class="gw-empty gw-empty--compact"
            ><p class="gw-empty__title">Nothing remembered yet</p>
            <p
              >Agents note here what helps in later tasks, such as decisions, how to test, and pitfalls. Add what they should know from the
              start.</p
            ></div
          >
        }
      } @else if (failed()) {
        <div class="gw-empty gw-empty--compact"
          ><p class="gw-empty__title" role="alert">The memory did not load</p>
          <p>{{ failed() }}</p
          ><button type="button" class="gw-btn gw-btn--sm" (click)="reread()">Try again</button></div
        >
      }
    </section>
    @if (writing(); as now) {
      <gw-memory-form [place]="place()" [project]="project().name" [entry]="now.entry" (saved)="show($event)" (closed)="writing.set(undefined)" />
    }`,
  host: { class: 'gw-page gw-page--narrow studio-catalog' },
})
export class MemoryPage {
  readonly project = input.required<Project>();
  readonly runs = input<readonly Run[]>([]);
  /** The entry that a link has named. */
  readonly entry = input('');
  /** How many entries the core counts. It changes when an agent adds one. */
  readonly count = input(0);

  private readonly store = inject(MemoryStore);
  private readonly items = viewChildren(MemoryItem);
  private readonly id = computed(() => this.project().id);
  protected readonly place = computed(() => ({ project: this.id() }));
  protected readonly query = linkedSignal({ source: () => this.id() + '/' + this.entry(), computation: () => '' });
  /** The entry that is open at first: the one of the link, or the one that was just written. */
  protected readonly named = linkedSignal(() => this.entry());
  protected readonly list = signal<MemoryList | undefined>(undefined);
  protected readonly failed = signal('');
  protected readonly error = signal('');
  protected readonly writing = signal<{ readonly entry?: MemoryEntry } | undefined>(undefined);
  protected readonly next = computed(() => {
    const { found = 0, entries = [] } = this.list() ?? {};
    return Math.min(100, found - entries.length);
  });
  private asked = 0;
  private wanted = '';

  constructor() {
    effect(() => {
      const [place, query] = [this.place(), this.query()];
      this.store.version();
      this.count();
      untracked(() => void this.load(place, query));
    });
    effect(() => {
      const named = this.named();
      untracked(() => (this.wanted = named));
    });
    // The entry of a link gets the keyboard once it is there.
    effect(() => {
      const item = this.items().find((one) => one.entry().id === this.wanted);
      if (!item) return;
      this.wanted = '';
      untracked(() => item.focus());
    });
  }
  /** Each letter asks the core. Only the last answer counts. */
  private async load(place: { readonly project: string }, query: string, from = 0) {
    const asked = ++this.asked;
    try {
      let list = await this.store.list(place, query, from);
      const { wanted } = this;
      if (wanted && !query && !list.entries.some(({ id }) => id === wanted)) {
        const one = await this.store.read(place, wanted).catch(() => undefined);
        if (one) list = { ...list, entries: [one, ...list.entries] };
        else if (this.wanted === wanted) this.wanted = '';
      }
      if (asked !== this.asked) return;
      this.failed.set('');
      this.list.update((before) => (from && before ? { ...list, entries: [...before.entries, ...list.entries] } : list));
    } catch (e) {
      if (asked === this.asked && !this.list()) this.failed.set(refusalOf(e));
    }
  }
  protected more() {
    void this.load(this.place(), this.query(), this.list()?.entries.length);
  }
  protected reread() {
    void this.load(this.place(), this.query());
  }
  protected show({ id }: MemoryEntry) {
    this.query.set('');
    this.named.set(id);
    this.wanted = id;
  }
  protected async letAgents(control: HTMLInputElement) {
    this.error.set('');
    try {
      await this.store.letAgents(this.id(), control.checked);
    } catch (e) {
      control.checked = !control.checked;
      this.error.set(refusalOf(e));
    }
  }
}
