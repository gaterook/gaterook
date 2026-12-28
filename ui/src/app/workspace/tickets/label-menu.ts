import { Component, Injector, afterNextRender, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { GwSearchClearButton } from '../../kit/search';
import { AUTOPILOT_LABEL, AssistStore } from '../assist/assist-store';
import type { Option } from './tickets-store';

interface Row extends Option {
  readonly hint?: string;
  /** Nobody has used it yet. */
  readonly fresh?: boolean;
}
/** A site can have hundreds of labels. The search finds the others. */
const MOST = 100;
/** Jira has one word for a label. */
const wordOf = (text: string) => text.trim().replace(/\s+/g, '-').slice(0, 255);

/** Finds labels by their names and marks several of them. A tracker that takes new ones gets what was typed. */
@Component({
  selector: 'gw-label-menu',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwSearchClearButton],
  templateUrl: './label-menu.html',
  host: { class: 'gw-menu-host' },
})
export class LabelMenu {
  readonly options = input.required<readonly Option[]>();
  readonly chosen = input.required<readonly string[]>();
  /** The tracker takes a label that it does not have yet. */
  readonly open = input(false);
  readonly disabled = input(false);
  readonly changed = output<string[]>();

  private readonly assist = inject(AssistStore);
  private readonly injector = inject(Injector);
  private readonly menu = viewChild.required(GwMenu);
  protected readonly query = signal('');
  protected readonly at = signal(0);
  /** The labels that stand first, as they were when the menu opened. A press moves no row. */
  private readonly first = signal<readonly string[]>([]);

  protected readonly text = computed(() => this.chosen().map((id) => this.nameOf(id)).join(', ') || 'None');
  private readonly all = computed<readonly Row[]>(() => {
    const autopilot = this.open() && this.assist.marks();
    const first = [...this.first(), ...(autopilot ? [AUTOPILOT_LABEL] : [])];
    const others = this.options().map(({ id }) => id);
    others.sort((a, b) => this.nameOf(a).localeCompare(this.nameOf(b)));
    return [...new Set([...first, ...others])].map((id) => ({
      id,
      name: this.nameOf(id),
      ...(autopilot && id === AUTOPILOT_LABEL ? { hint: 'For Autopilot' } : {}),
    }));
  });
  private readonly found = computed(() => {
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    return this.all().filter(({ name }) => words.every((word) => name.toLowerCase().includes(word)));
  });
  protected readonly rows = computed<readonly Row[]>(() => {
    const [found, word] = [this.found(), wordOf(this.query())];
    const known = found.some(({ name }) => name.toLowerCase() === word.toLowerCase());
    const fresh = this.open() && word && !known ? [{ id: word, name: word, fresh: true }] : [];
    return [...found.slice(0, MOST), ...fresh];
  });
  protected readonly cursor = computed(() => Math.min(this.at(), this.rows().length - 1));
  protected readonly note = computed(() => {
    if (this.found().length > MOST) return 'Type to find more';
    if (this.rows().length) return '';
    return this.query().trim() ? 'No matching labels' : this.open() ? 'Type the first label' : 'No labels';
  });

  constructor() {
    // Every opening starts with the chosen labels and an empty search.
    effect(() => {
      if (this.menu().open)
        untracked(() => {
          this.first.set(this.chosen());
          this.search('');
        });
    });
  }

  private nameOf(id: string) {
    return this.options().find((option) => option.id === id)?.name ?? id;
  }
  protected search(value: string) {
    this.query.set(value);
    this.at.set(0);
    this.follow();
  }
  protected toggle(id: string) {
    const chosen = this.chosen();
    if (this.disabled()) return;
    if (!this.all().some((row) => row.id === id)) this.first.update((ids) => [id, ...ids]);
    this.changed.emit(chosen.includes(id) ? chosen.filter((other) => other !== id) : [...chosen, id]);
  }
  protected walk(e: KeyboardEvent) {
    const count = this.rows().length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!count) return;
      this.at.set((this.cursor() + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
      this.follow();
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const row = this.rows()[this.cursor()];
      if (!row || e.repeat) return;
      this.toggle(row.id);
      // The next label is typed from the start.
      if (this.query()) this.search('');
    }
  }
  private follow() {
    const show = () => this.menu().element.querySelector('[data-cursor]')?.scrollIntoView?.({ block: 'nearest' });
    afterNextRender(show, { injector: this.injector });
  }
}
