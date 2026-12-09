import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, ElementRef, OnDestroy, afterRenderEffect, computed, inject,
  input, linkedSignal, output, viewChild,
} from '@angular/core';
import type { AgentModelOption } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { latestModels } from './latest-models';

const DEFAULT_MODEL: AgentModelOption = { id: '', label: 'Default' };
const UNRANKED_PREVIEW_SIZE = 3;

@Component({
  selector: 'gw-model-picker',
  imports: [GwIcon, GwMenu, GwMenuTrigger, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './model-picker.html',
  styles: [`
    :host { display: block; min-width: 0; max-width: 100%; }
    .gw-menu-host { width: 100%; anchor-scope: --model-control; }
    .gw-btn { min-width: 0; max-width: 100%; }
    .gw-select { anchor-name: --model-control; width: 100%; display: flex; gap: var(--gw-space-2); align-items: center; }
    .gw-menu { gap: var(--gw-space-1); }
    .gw-select + .gw-menu { width: 100%; }
    .gw-select + .gw-menu[popover] { position-anchor: --model-control; width: anchor-size(width, 320px); }
    .gw-search, .gw-menu__note, .other-models { flex: none; }
    .gw-search__input { border: 0; background: transparent; }
    .gw-search__input:focus-visible { outline: none; background: var(--gw-color-bg-hover); }
    .gw-search:focus-within .gw-search__icon { color: var(--gw-color-border-focus); }
    .model-shortcuts { display: flex; flex-wrap: wrap; align-items: center; gap: var(--gw-space-1); padding-block-start: var(--gw-space-1); }
    .model-list { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
  `],
})
export class GwModelPicker implements OnDestroy {
  readonly controlId = input.required<string>();
  readonly agent = input.required<string>();
  readonly accountId = input.required<string>();
  readonly options = input.required<readonly AgentModelOption[]>();
  readonly value = input.required<string>();
  readonly recentIds = input<readonly string[]>([]);
  readonly loading = input(false);
  readonly compact = input(false);
  readonly defaultLabel = input(DEFAULT_MODEL.label);
  readonly describedBy = input('');
  readonly note = input<string | null>(null);
  readonly picked = output<string>();

  private readonly menus = inject(MenuService);
  private readonly popup = viewChild(GwMenu);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly session = computed(() => this.popup()?.open ? this.accountId() : null);
  protected readonly query = linkedSignal({ source: this.session, computation: () => '' });
  protected readonly expanded = linkedSignal({ source: this.session, computation: () => false });
  protected readonly selectedLabel = computed(() =>
    this.options().find(option => option.id === this.value())?.label || this.value() || this.defaultLabel(),
  );

  protected readonly latest = computed(() => latestModels(this.agent(), this.options()));
  protected readonly shortcuts = computed(() => {
    const latest = this.latest();
    if (latest !== null) return latest;
    const options = new Map(this.options().map(option => [option.id, option]));
    options.set(DEFAULT_MODEL.id, DEFAULT_MODEL);
    return [...new Set(this.recentIds())].map(id => options.get(id))
      .filter((option): option is AgentModelOption => option !== undefined).slice(0, 3);
  });

  protected readonly groups = computed(() => {
    const options = this.options();
    const latest = this.latest();
    if (latest !== null) {
      const ids = new Set(latest.map(model => model.id));
      return { primary: [DEFAULT_MODEL, ...latest], others: options.filter(model => !ids.has(model.id)) };
    }
    const ranked = options.some(option => typeof option.favorite === 'boolean');
    const primary = [DEFAULT_MODEL];
    const others: AgentModelOption[] = [];
    options.forEach((option, index) => {
      const preferred = ranked ? option.favorite : index < UNRANKED_PREVIEW_SIZE;
      if (preferred || option.id === this.value()) primary.push(option);
      else others.push(option);
    });
    return { primary, others };
  });
  protected readonly visible = computed(() => {
    const { primary, others } = this.groups();
    const search = this.query().trim().toLowerCase();
    if (!search) return this.expanded() ? [...primary, ...others] : primary;
    const terms = search.split(/\s+/);
    return [...primary, ...others].filter(option => {
      const text = (option.label + ' ' + option.id).toLowerCase();
      return terms.every(term => text.includes(term));
    });
  });
  protected readonly active = linkedSignal(() => this.query().trim() && this.visible().length
    ? 0 : this.visible().findIndex(option => option.id === this.value()));

  constructor() {
    afterRenderEffect(() => {
      if (!this.popup()?.open) return;
      this.visible();
      this.shortcuts();
      this.note();
      this.loading();
      this.menus.place();
      const active = this.active();
      this.popup()?.element.querySelectorAll<HTMLElement>('[role="option"]')[active]?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  ngOnDestroy(): void {
    this.popup()?.close(false);
  }

  protected choose(id: string): void {
    this.picked.emit(id);
    this.popup()?.close();
  }

  protected toggleOthers(): void {
    this.expanded.update(expanded => !expanded);
    if (this.expanded()) this.active.set(this.groups().primary.length);
    this.field().nativeElement.focus();
  }

  protected searchKey(event: KeyboardEvent): void {
    // The menu's arrow and Home/End handling would move DOM focus away from the editable field.
    if (event.key !== 'Tab') event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.popup()?.close();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const option = this.visible()[this.active()];
      if (option) this.choose(option.id);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const count = this.visible().length;
      if (!count) return;
      const current = this.active();
      this.active.set(event.key === 'ArrowDown' ? (current + 1) % count : (current <= 0 ? count : current) - 1);
    }
  }
}
