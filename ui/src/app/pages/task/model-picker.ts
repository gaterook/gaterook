import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, OnChanges, OnDestroy, SimpleChanges, afterRenderEffect, computed, effect, inject,
  input, linkedSignal, output, viewChild,
} from '@angular/core';
import type { AgentModelOption } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger, MenuPick } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { cursorFastVariant, cursorModelEffort, cursorModelLabel, cursorModelOption } from './cursor-model';
import { latestModels } from './latest-models';
import { EFFORTS, effortLabel } from './task.data';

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
    /* Menu placement needs the final panel dimensions even with reduced motion. */
    .picker, .picker-main, .effort-panel { gap: var(--gw-space-1); transition-property: none; }
    .picker { padding: 0; overflow: visible; border: 0; background: transparent; box-shadow: none; pointer-events: none; }
    .picker-main, .effort-panel {
      position: static; min-width: 0; max-height: inherit; pointer-events: auto; animation: none;
    }
    @media (width > 40rem) {
      .picker.with-effort { display: grid; grid-template-columns: 1fr 1fr; align-items: start; width: min(38rem, calc(100vw - 2 * var(--gw-space-4))); }
      .with-effort.gw-menu--up { align-items: end; }
    }
    .effort-entry[aria-expanded=true] { background: var(--gw-color-bg-hover); }
    .effort-back { display: none; }
    .effort-value { flex: none; color: var(--gw-color-text-secondary); }
    .gw-switch { align-self: stretch; align-items: center; grid-template-columns: minmax(0, 1fr) auto; padding-inline: var(--gw-space-2); }
    .gw-switch__label { grid-column: 1; grid-row: 1; }
    .gw-switch__control { grid-column: 2; }
    @media (max-width: 40rem) {
      .picker.with-effort { display: flex; width: 320px; }
      .with-effort .picker-main { display: none; }
      .effort-back { display: flex; }
    }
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
export class GwModelPicker implements OnChanges, OnDestroy {
  readonly controlId = input.required<string>();
  readonly agent = input.required<string>();
  readonly accountId = input.required<string>();
  readonly options = input.required<readonly AgentModelOption[]>();
  readonly strictCatalog = input(false);
  readonly value = input.required<string>();
  readonly defaultModel = input('');
  readonly contextId = input('');
  readonly recentIds = input<readonly string[]>([]);
  readonly loading = input(false);
  readonly disabled = input(false);
  readonly compact = input(false);
  readonly defaultLabel = input(DEFAULT_MODEL.label);
  readonly describedBy = input('');
  readonly note = input<string | null>(null);
  /** The closed control keeps a chosen model. Loading stays in the open list until a catalog exists. */
  protected readonly buttonLoading = computed(() => this.loading() && !this.value() && this.options().length === 0);
  readonly opened = output<void>();
  readonly picked = output<string>();
  readonly effort = input('');
  /** Omit for the standard task levels. An empty list means the runner has no effort control. */
  readonly effortLevels = input<readonly string[]>();
  readonly ultraMode = input<boolean | null>(null);
  readonly fastMode = input<boolean | null>(null);
  readonly effortPicked = output<string>();
  readonly ultraPicked = output<boolean>();
  readonly fastPicked = output<boolean>();
  private readonly effectiveModel = computed(() => this.value() || this.defaultModel());
  private readonly defaultEffort = computed(() => this.agent() === 'cursor' ? cursorModelEffort(this.effectiveModel()) : null);
  protected readonly canChooseEffort = computed(() =>
    this.effortLevels() === undefined || !!this.effortLevels()?.length || !!this.effort());
  protected readonly efforts = computed(() => [
    { id: '', label: this.defaultEffort() ? `Default (${effortLabel(this.defaultEffort())})` : 'Default' },
    ...(this.effortLevels()?.map(id => ({ id, label: effortLabel(id) })) ?? EFFORTS),
  ]);
  protected readonly effortText = computed(() => {
    const effort = this.effort() || this.defaultEffort();
    return effort ? effortLabel(effort) : this.canChooseEffort() ? 'Default effort' : '';
  });

  private readonly cdr = inject(ChangeDetectorRef);
  private readonly effortButton = viewChild.required<ElementRef<HTMLButtonElement>>('effortButton');
  private readonly effortPanel = viewChild<ElementRef<HTMLElement>>('effortPanel');

  private readonly menus = inject(MenuService);
  private readonly popup = viewChild(GwMenu);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly session = computed(() => this.popup()?.open ? this.accountId() : null);
  protected readonly query = linkedSignal({ source: this.session, computation: () => '' });
  protected readonly effortOpen = linkedSignal({ source: this.session, computation: () => false });
  protected readonly expanded = linkedSignal({ source: this.session, computation: () => false });
  protected readonly fastVariant = computed(() => this.agent() === 'cursor'
    ? cursorFastVariant(this.effectiveModel(), this.options(), this.effort()) : null);
  protected modelLabel(option: AgentModelOption, includeVariant = false): string {
    return this.agent() === 'cursor' && option.id ? cursorModelLabel(option.id, option.label, includeVariant) : option.label;
  }
  private readonly selectedOption = computed(() => {
    const id = this.value();
    if (!id) return DEFAULT_MODEL;
    if (this.agent() === 'cursor') {
      // A running conversation keeps its selected model when the account starts offering different variants.
      return cursorModelOption(id, this.options()) ?? (this.strictCatalog() ? undefined : { id, label: id });
    }
    return this.options().find(option => option.id === id);
  });
  protected readonly selectedId = computed(() => this.selectedOption()?.id ?? this.value());
  protected readonly selectedLabel = computed(() => {
    if (this.value()) return this.modelLabel(this.selectedOption() ?? { id: this.value(), label: this.value() });
    const id = this.defaultModel();
    if (this.agent() !== 'cursor' || !id) return this.defaultLabel();
    return this.modelLabel(cursorModelOption(id, this.options()) ?? { id, label: id });
  });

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
      const selected = this.selectedOption();
      const primary = [DEFAULT_MODEL, ...latest];
      if (selected?.id && !ids.has(selected.id)) primary.push(selected);
      return { primary, others: options.filter(model => !ids.has(model.id) && model !== selected) };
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
      const text = (this.modelLabel(option, true) + ' ' + option.id).toLowerCase();
      return terms.every(term => text.includes(term));
    });
  });
  protected readonly active = linkedSignal(() => this.query().trim() && this.visible().length
    ? 0 : this.visible().findIndex(option => option.id === this.selectedId()));

  constructor() {
    effect(() => {
      if (this.session()) this.opened.emit();
    });
    afterRenderEffect(() => {
      if (!this.popup()?.open) return;
      this.visible();
      this.shortcuts();
      this.effortOpen();
      this.ultraMode();
      this.fastMode();
      this.fastVariant();
      this.note();
      this.loading();
      this.menus.place();
      const active = this.active();
      this.popup()?.element.querySelectorAll<HTMLElement>('[role="option"]')[active]?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!this.canChooseEffort()) this.effortOpen.set(false);
    if (this.disabled() || ['contextId', 'accountId'].some(key => changes[key] && !changes[key].firstChange)) {
      this.effortOpen.set(false);
      this.popup()?.close(false);
    }
  }

  ngOnDestroy(): void {
    this.popup()?.close(false);
  }

  protected changeFast(enabled: boolean): void {
    const variant = this.fastVariant();
    if (variant) this.picked.emit(variant.target);
    else this.fastPicked.emit(enabled);
  }

  protected select(pick: MenuPick): void {
    if (this.effortPanel()?.nativeElement.contains(pick.item)) this.effortPicked.emit(pick.value);
    else this.picked.emit(pick.value);
  }

  protected showEffort(open: boolean): void {
    this.effortOpen.set(open);
    this.cdr.detectChanges();
    if (open) this.effortPanel()?.nativeElement.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    else this.effortButton().nativeElement.focus();
  }

  protected panelKey(event: KeyboardEvent): void {
    const panel = event.currentTarget as HTMLElement;
    if (panel === this.effortPanel()?.nativeElement && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
      event.preventDefault();
      event.stopPropagation();
      this.showEffort(false);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>(
      '[role="option"], [role="switch"], button[aria-expanded], .model-shortcuts button',
    ));
    const index = items.indexOf(event.target as HTMLElement);
    let next = event.key === 'Home' ? 0 : items.length - 1;
    if (event.key === 'ArrowDown') next = (index + 1) % items.length;
    if (event.key === 'ArrowUp') next = (index + items.length - 1) % items.length;
    event.preventDefault();
    event.stopPropagation();
    items[next]?.focus();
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
