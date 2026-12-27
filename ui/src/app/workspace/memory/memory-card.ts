import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import type { MemoryList, Project } from '../model';
import { MemoryStore, memoryPath } from './memory-store';

/** The third part of the card of a project: how much its agents know, and what is new. */
@Component({
  selector: 'section[gwMemoryCard]',
  imports: [GwIcon],
  template: `<div class="gw-toolbar"
      ><h2 class="gw-card__title">Memory @if (list()?.total; as total) {<span class="gw-counter">{{ total }}</span>}</h2>
      <div class="gw-toolbar__end"
        ><a class="gw-btn gw-btn--sm gw-btn--ghost" [href]="path()" [attr.aria-label]="'Open the memory of ' + project().name"
          ><svg class="gw-icon gw-icon--sm" lucideIcon="brain"></svg>Open</a
        ></div
      ></div
    >
    @if (list()?.entries?.length) {
      <ul class="gw-stack gw-stack--sm">
        @for (one of newest(); track one.id) {
          <li class="studio-meta"
            ><a class="gw-link gw-text-small gw-truncate" [href]="path(one.id)" [title]="one.title">{{ one.title }}</a></li
          >
        }
      </ul>
    } @else if (list()) {
      <p class="gw-text-small gw-fg-muted">Agents note here what helps in later tasks.</p>
    }`,
  host: { class: 'gw-card__body' },
})
export class MemoryCard {
  readonly project = input.required<Project>();
  readonly count = input(0);
  private readonly store = inject(MemoryStore);
  private readonly id = computed(() => this.project().id);
  protected readonly list = signal<MemoryList | undefined>(undefined);
  protected readonly newest = computed(() => this.list()?.entries.slice(0, 2) ?? []);

  constructor() {
    effect(() => {
      const project = this.id();
      this.store.version();
      this.count();
      untracked(() => void this.load(project));
    });
  }
  protected path(entry = '') {
    return memoryPath(this.id(), entry);
  }
  private async load(project: string) {
    const list = await this.store.list({ project }).catch(() => undefined);
    if (project === this.id()) this.list.set(list);
  }
}
