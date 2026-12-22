import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, OnChanges, OnDestroy, SimpleChanges, afterNextRender, afterRenderEffect,
  computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild,
} from '@angular/core';
import type { AgentModelOption } from './task.data';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { GwSearchClearButton } from '../../kit/search';
import {
  CursorLabelDetail, CursorSpeeds, cursorFastVariant, cursorModelEffort, cursorModelFast, cursorModelLabel, cursorModelOption, cursorSpeeds,
} from './cursor-model';
import { latestModels } from './latest-models';
import { TASK_LEVELS, effortLabel } from './task.data';

/** Stands for the provider's own choice while nobody says which model that is. */
const DEFAULT_MODEL: AgentModelOption = { id: '', label: 'Default model' };
const UNRANKED_PREVIEW_SIZE = 3;
const NO_SPEEDS: ReadonlyMap<string, CursorSpeeds> = new Map();
const CURSOR_DETAILS: readonly CursorLabelDetail[] = ['name', 'settings', 'variant'];
/** What the menu itself acts on. Every other shortcut of the application works from the search field. */
const MENU_KEYS: readonly string[] = ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'];
/** The mouse rests this long on Other models before they show. */
const OPEN_DELAY_MS = 120;
/** They stay this long once it rests on another control of the menu, so it can cross to them on a slant. */
const CLOSE_DELAY_MS = 250;
/** The room that the kit leaves around a panel. */
const GAP = 4;

interface ModelRow {
  /** The listed option. It stays the same when the other speed of its model is selected. */
  readonly key: string;
  /** What a pick selects. */
  readonly model: string;
  readonly label: string;
  readonly title: string | null;
  readonly selected: boolean;
}

/** A switch belongs to the selected model. */
interface ModeSwitch {
  readonly on: boolean;
  readonly disabled: boolean;
  /** The model it is for, or why that model can't have it. */
  readonly title: string;
}

/**
 * Chooses a model, and the effort it runs with, in one menu. The newest model of each family is at hand, and one click
 * picks it at the level in use. Other models holds the rest and a search over them in a panel beside the menu. One
 * block of levels stands for whichever model is selected.
 */
@Component({
  selector: 'gw-model-picker',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwSearchClearButton, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './model-picker.html',
  styleUrl: './model-picker.css',
})
export class GwModelPicker implements OnChanges, OnDestroy {
  readonly controlId = input.required<string>();
  readonly agent = input.required<string>();
  readonly accountId = input.required<string>();
  readonly options = input.required<readonly AgentModelOption[]>();
  readonly strictCatalog = input(false);
  readonly value = input.required<string>();
  /** The model an empty value stands for, when the provider says it. */
  readonly defaultModel = input('');
  readonly contextId = input('');
  readonly loading = input(false);
  readonly disabled = input(false);
  readonly describedBy = input('');
  readonly note = input<string | null>(null);
  /** What to know before opening the menu. */
  readonly hint = input('');
  readonly effort = input('');
  /** The levels of a model without its own. An empty list means the runner has no effort control. */
  readonly effortLevels = input(TASK_LEVELS);
  readonly modelEfforts = input<Readonly<Record<string, readonly string[] | null>>>();
  readonly ultraMode = input<boolean | null>(null);
  readonly fastMode = input<boolean | null>(null);
  /** The provider is still being asked which modes the selected model has. */
  readonly checkingModes = input(false);
  readonly opened = output<void>();
  readonly modelPicked = output<string>();
  /** A level for the selected model. Nothing else a person does here is a choice of level. */
  readonly effortPicked = output<string>();
  readonly ultraPicked = output<boolean>();
  readonly fastPicked = output<boolean>();

  private readonly cdr = inject(ChangeDetectorRef);
  private readonly menus = inject(MenuService);
  private readonly popup = viewChild(GwMenu);
  private readonly main = viewChild.required<ElementRef<HTMLElement>>('main');
  /** Holds the focus for the models at hand. The search field does for the other ones. */
  private readonly own = viewChild.required<ElementRef<HTMLElement>>('own');
  private readonly more = viewChild<ElementRef<HTMLElement>>('more');
  /** The panel of the other models. */
  private readonly side = viewChild<ElementRef<HTMLElement>>('side');
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');

  private readonly session = computed(() => this.popup()?.open ? this.accountId() : null);
  protected readonly query = linkedSignal({ source: this.session, computation: () => '' });
  /** The other models show. */
  protected readonly expanded = linkedSignal({ source: this.session, computation: () => false });
  /** The focus is among them. A resting mouse shows them without it. */
  protected readonly entered = linkedSignal({ source: this.session, computation: () => false });
  /** The active row shows a focus ring for the keyboard only, as a focused menu item does. */
  protected readonly keys = signal(false);
  private timer?: ReturnType<typeof setTimeout>;
  /** Counts requests to bring the active row into view. */
  private readonly reveal = signal(0);

  /** The closed control keeps a chosen model. Loading stays in the open list until a catalog exists. */
  protected readonly buttonLoading = computed(() => this.loading() && !this.value() && this.options().length === 0);
  protected readonly ultraName = computed(() => this.agent() === 'claude-code' ? 'Ultracode' : 'Ultra mode');
  private readonly effectiveModel = computed(() => this.value() || this.defaultModel());
  private readonly defaultOption = computed(() => this.offered(this.defaultModel()));

  private readonly selectedOption = computed(() => {
    const id = this.value();
    if (!id) return this.defaultOption() ?? DEFAULT_MODEL;
    // A running conversation keeps its model and that model's levels when the account no longer lists it.
    return this.offered(id) ?? (this.strictCatalog() ? undefined : { id, label: id });
  });
  private readonly selectedId = computed(() => this.selectedOption()?.id ?? this.value());
  protected readonly selectedLabel = computed(() => this.modelLabel(this.selectedOption() ?? { id: this.value(), label: this.value() }));
  /** The rest of the summary: " · High · Fast". */
  protected readonly settings = computed(() => {
    const model = this.effectiveModel();
    const selected = this.selectedId();
    const effort = this.effort() || this.nativeEffort(selected);
    return [
      effort || selected && this.levelIds(selected).length ? effortLabel(effort) : null,
      this.ultraMode() ? this.ultraName() : null,
      this.fastMode() || this.agent() === 'cursor' && cursorModelFast(model) ? 'Fast' : null,
    ].filter(setting => setting !== null).map(setting => ' · ' + setting).join('');
  });

  private readonly speeds = computed(() => this.agent() === 'cursor' ? cursorSpeeds(this.options()) : NO_SPEEDS);
  /** One entry stands for both speeds of a Cursor model. The Fast mode switch tells them apart. */
  private readonly entries = computed(() => this.options().flatMap(option => {
    const { standard, fast } = this.speeds().get(option.id) ?? {};
    if (!standard || !fast) return [option];
    return option.id === standard.id ? [{ ...standard, favorite: standard.favorite || fast.favorite }] : [];
  }));
  private readonly selectedEntry = computed(() => this.entryOf(this.selectedOption()));

  /** The models at hand and the ones behind Other models. The provider's default and the selected model are at hand. */
  protected readonly groups = computed(() => {
    const entries = this.entries();
    const selected = this.selectedEntry();
    const own = this.entryOf(this.defaultOption()) ?? DEFAULT_MODEL;
    const latest = latestModels(this.agent(), entries);
    const ranked = entries.some(entry => typeof entry.favorite === 'boolean');
    const first = latest ?? entries.filter((entry, index) => ranked ? entry.favorite : index < UNRANKED_PREVIEW_SIZE);
    const ids = new Set(first.map(model => model.id));
    const primary = ids.has(own.id) ? [...first] : [own, ...first];
    if (selected && !primary.includes(selected)) primary.push(selected);
    return { primary, others: entries.filter(model => !primary.includes(model)) };
  });
  /** The other models that answer the search. */
  private readonly found = computed(() => {
    if (!this.expanded()) return [];
    const { others } = this.groups();
    const terms = this.query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return others;
    const matches = (option: AgentModelOption) => {
      const text = (this.modelLabel(option, 'variant') + ' ' + option.id).toLowerCase();
      return terms.every(term => text.includes(term));
    };
    // A search that only the fast speed answers offers that speed itself.
    const fast = this.options().filter(option => {
      const speeds = this.speeds().get(option.id);
      return speeds?.standard && speeds.fast?.id === option.id && option.id !== this.selectedId() && !matches(speeds.standard);
    });
    return [...others, ...fast].filter(matches);
  });
  /** The shortest name that tells a Cursor variant from the others: its model, its settings, or its effort too. */
  private readonly names = computed(() => {
    const names = new Map<string, string>();
    if (this.agent() !== 'cursor') return names;
    let same = this.entries();
    for (const detail of CURSOR_DETAILS) {
      const labels = same.map(entry => this.modelLabel(entry, detail));
      same.forEach((entry, index) => names.set(entry.id, labels[index]));
      same = same.filter((_, index) => labels.indexOf(labels[index]) !== labels.lastIndexOf(labels[index]));
    }
    return names;
  });
  protected readonly primary = computed(() => this.groups().primary.map(option => this.row(option)));
  protected readonly others = computed(() => this.found().map(option => this.row(option)));
  protected readonly rows = computed(() => [...this.primary(), ...this.others()]);
  /** Where the arrow keys are among the rows: at the selected model, or at the first of the other ones once inside. */
  protected readonly active = linkedSignal(() => {
    // Each opening starts afresh.
    this.session();
    const { primary } = this.groups();
    if (this.entered()) return this.found().length ? primary.length : -1;
    return primary.findIndex(option => option.id === this.selectedEntry()?.id);
  });
  /** A catalog that is read again keeps its rows still. */
  protected readonly status = computed(() => this.loading() ? this.options().length ? null : 'Loading models…' : this.note());

  /** The row of the model in view, which the levels and the switches describe. */
  private readonly shown = computed(() => this.rows().find(row => row.selected) ??
    this.row(this.selectedEntry() ?? { id: this.value(), label: this.value() }));
  /** The levels of the selected model, or none for a model without effort. */
  protected readonly levels = computed(() => {
    const model = this.selectedId();
    const ids = this.levelIds(model);
    const effort = this.effort();
    if (!ids.length && !effort) return [];
    const native = this.nativeEffort(model);
    const levels = [
      { id: '', label: native ? `Default (${effortLabel(native)})` : 'Default' },
      ...ids.map(id => ({ id, label: effortLabel(id) })),
    ];
    // Tab leads to the level in use, or to the first one while none is.
    const tab = Math.max(0, levels.findIndex(level => level.id === effort));
    return levels.map((level, index) => ({ ...level, selected: level.id === effort, tab: index === tab }));
  });

  private readonly fastVariant = computed(() => this.variantOf(this.effectiveModel(), this.effort()));
  /** Null leaves a switch out: no model of this account has the mode. */
  protected readonly fast = computed(() => {
    const offered = this.fastMode() !== null || !!this.fastVariant() || this.options().some(option => option.supportsFast) ||
      [...this.speeds().values()].some(speeds => speeds.standard && speeds.fast);
    if (!offered) return null;
    if (this.agent() !== 'cursor') return this.modeSwitch('Fast mode', this.fastMode());
    const { label } = this.shown();
    const id = this.selectedId() || this.defaultModel();
    const disabled = !this.variantOf(id, this.effort());
    return { on: cursorModelFast(id), disabled, title: disabled ? `Unavailable for ${label}` : label };
  });
  protected readonly ultra = computed(() => this.ultraMode() !== null || this.options().some(option => option.supportsUltra)
    ? this.modeSwitch(this.ultraName(), this.ultraMode()) : null);

  constructor() {
    effect(() => {
      const session = this.session();
      clearTimeout(this.timer);
      if (!session) return;
      this.showActive();
      this.opened.emit();
    });
    afterNextRender(() => {
      // Listen outside the template: a pointer that only moves must not check the page for changes.
      const menu = this.popup()!.element;
      menu.addEventListener('pointerover', event => this.follow(event));
      menu.addEventListener('pointermove', event => { if (event.pointerType === 'mouse') this.keys.set(false); });
      menu.addEventListener('pointerleave', () => clearTimeout(this.timer));
      window.addEventListener('resize', this.fit);
    });
    afterRenderEffect(() => {
      if (!this.popup()?.open) return;
      // All that decides the size of the menu.
      this.primary();
      this.levels();
      this.fast();
      this.ultra();
      this.status();
      const scrollers = [this.main().nativeElement, this.own().nativeElement];
      const tops = scrollers.map(scroller => scroller.scrollTop);
      this.menus.place();
      scrollers.forEach((scroller, index) => scroller.scrollTop = tops[index]);
      if (untracked(this.expanded)) this.dock();
    });
    afterRenderEffect(() => {
      if (!this.reveal()) return;
      const row = `#${this.controlId()}-option-${untracked(this.active)}`;
      this.popup()?.element.querySelector(row)?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.disabled() || ['contextId', 'accountId'].some(key => changes[key] && !changes[key].firstChange)) {
      this.popup()?.close(false);
    }
  }

  ngOnDestroy(): void {
    clearTimeout(this.timer);
    window.removeEventListener('resize', this.fit);
    this.popup()?.close(false);
  }

  private offered(id: string): AgentModelOption | undefined {
    return this.agent() === 'cursor' ? cursorModelOption(id, this.options()) : this.options().find(option => option.id === id);
  }

  /** The entry that stands for an option in the list. */
  private entryOf(option: AgentModelOption | undefined): AgentModelOption | undefined {
    const { standard, fast } = this.speeds().get(option?.id ?? '') ?? {};
    const id = standard && fast ? standard.id : option?.id;
    return this.entries().find(entry => entry.id === id) ?? option;
  }

  private modelLabel(option: AgentModelOption, detail?: CursorLabelDetail): string {
    return this.agent() === 'cursor' && option.id ? cursorModelLabel(option.id, option.label, detail) : option.label;
  }

  private levelIds(model: string): readonly string[] {
    const own = this.modelEfforts();
    return own && Object.hasOwn(own, model) ? own[model] ?? [] : this.effortLevels();
  }

  /** The level a Cursor variant comes with, which is what its default means. */
  private nativeEffort(model: string): string | null {
    return this.agent() === 'cursor' ? cursorModelEffort(model || this.defaultModel()) : null;
  }

  private variantOf(model: string, effort: string) {
    return this.agent() === 'cursor' ? cursorFastVariant(model, this.options(), effort) : null;
  }

  private row(option: AgentModelOption): ModelRow {
    const { standard, fast } = this.speeds().get(option.id) ?? {};
    const selectedId = this.selectedId();
    const selected = option.id === selectedId || option.id === standard?.id && fast?.id === selectedId;
    const variant = this.modelLabel(option, 'variant');
    // The fast speed that a search finds on its own has no entry in the list.
    const label = this.names().get(option.id) ?? variant;
    return { key: option.id, model: selected ? selectedId : option.id, label, selected, title: variant === label ? null : variant };
  }

  private modeSwitch(name: string, value: boolean | null): ModeSwitch {
    const { label } = this.shown();
    // The page knows whether the selected model has the mode. Some providers report it for that one only.
    if (value !== null) return { on: value, disabled: false, title: label };
    const title = this.checkingModes() ? `Checking ${label} for ${name}…` : `Unavailable for ${label}`;
    return { on: false, disabled: true, title };
  }

  /** A mouse that rests on Other models shows them and leaves the focus where it is. They go once it rests on another control. */
  private follow(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return;
    const zone = (target: EventTarget | null) => target instanceof Element
      ? target.closest('.studio-model-others') ?? target.closest('.gw-menu__item, .gw-switch') : null;
    const control = zone(event.target);
    if (!control || control === zone(event.relatedTarget)) return;
    clearTimeout(this.timer);
    const side = this.side()?.nativeElement;
    const show = control === side || control === this.more()?.nativeElement;
    // Nothing is taken from somebody who uses them.
    if (!this.more() || show === this.expanded() || side?.contains(document.activeElement)) return;
    this.timer = setTimeout(() => {
      this.showOthers(show);
      // Covering the menu takes a click.
      if (show && this.popup()!.element.dataset['side'] === 'over') this.showOthers(false);
    }, show ? OPEN_DELAY_MS : CLOSE_DELAY_MS);
  }

  private showOthers(open: boolean): void {
    clearTimeout(this.timer);
    // Every time they show, their search is empty.
    this.query.set('');
    this.expanded.set(open);
    if (!open) this.entered.set(false);
    this.cdr.detectChanges();
    if (open) this.dock();
  }

  /** By a click or a key: the focus goes along. */
  protected enterOthers(open: boolean): void {
    this.showOthers(open);
    if (!open) {
      this.more()?.nativeElement.focus();
      return;
    }
    this.entered.set(true);
    this.cdr.detectChanges();
    this.field()!.nativeElement.focus({ preventScroll: true });
    this.showActive();
  }

  protected toggleOthers(): void {
    this.enterOthers(!this.side()!.nativeElement.contains(document.activeElement));
  }

  /** The other models stand beside their row: on the right, else on the left. Without room for either they cover the menu. */
  private dock(): void {
    const menu = this.popup()!.element;
    const side = this.side()?.nativeElement;
    const more = this.more()?.nativeElement;
    if (!side || !more) return;
    const box = menu.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    // Covering the menu widens them, so they are measured beside it.
    menu.dataset['side'] = 'right';
    const room = side.offsetWidth + 2 * GAP;
    const where = box.right + room <= clientWidth ? 'right' : box.left >= room ? 'left' : 'over';
    menu.dataset['side'] = where;
    const top = Math.max(GAP, Math.min(more.getBoundingClientRect().top - GAP, clientHeight - GAP - side.offsetHeight));
    side.style.top = where === 'over' ? '' : `${top - box.top}px`;
  }

  private readonly fit = () => {
    if (!this.popup()?.open || !this.expanded()) return;
    this.menus.place();
    this.dock();
  };

  private showActive(): void {
    this.reveal.update(requests => requests + 1);
  }

  /** The focus came by Tab to the models at hand. The arrow keys go on from there. */
  protected arrive(): void {
    if (this.active() < 0 || this.active() >= this.primary().length) this.active.set(this.primary().length ? 0 : -1);
  }

  /** The menu closes once the focus leaves it. A press moves the focus only to the search field or to a switch. */
  protected hold(event: MouseEvent): void {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  }

  protected pick(row: ModelRow): void {
    this.modelPicked.emit(row.model);
    this.popup()?.close();
  }

  protected commit(effort: string): void {
    this.effortPicked.emit(effort);
    this.popup()?.close();
  }

  protected changeFast(enabled: boolean): void {
    const variant = this.fastVariant();
    if (variant) this.modelPicked.emit(variant.target);
    else this.fastPicked.emit(enabled);
  }

  protected changeUltra(enabled: boolean): void {
    this.ultraPicked.emit(enabled);
  }

  protected search(query: string): void {
    this.query.set(query);
    this.showActive();
  }

  protected listKey(event: KeyboardEvent): void {
    this.keys.set(true);
    const field = this.field()?.nativeElement;
    const target = event.target as HTMLElement;
    const typing = target === field;
    const inside = !!this.side()?.nativeElement.contains(target);
    const level = !!target.closest('.studio-model-levels');
    const row = typing || target === this.own().nativeElement ? this.rows()[this.active()] : undefined;
    // The menu would move the focus out of the field, or close while an input method is still composing.
    if (typing && MENU_KEYS.includes(event.key)) event.stopPropagation();
    if (event.isComposing) return;
    const modified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    // The caret comes first while it still has text to cross. A held arrow stops at its start.
    const atStart = !typing || !modified && !event.repeat && field!.selectionStart === 0 && field!.selectionEnd === 0;
    switch (event.key) {
      case 'Escape':
        if (inside) this.enterOthers(false);
        else this.popup()?.close();
        break;
      case ' ':
      case 'Enter':
        if (typing ? event.key === ' ' : !row && (event.key === ' ' || !flip(target))) return;
        // A key still held from opening the menu chooses nothing.
        if (row && !event.repeat) this.pick(row);
        break;
      case 'ArrowLeft':
        if (inside && atStart) this.enterOthers(false);
        else if (level) this.cross(target, -1);
        else return;
        break;
      case 'ArrowRight':
        if (target === this.more()?.nativeElement) this.enterOthers(true);
        else if (level) this.cross(target, 1);
        else return;
        break;
      case 'Home':
      case 'End':
        if (typing && field!.value) return;
        this.move(event, inside);
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        this.move(event, inside);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  /** The models, Other models, the levels and the switches are one group, in the order they show. The other models are another. */
  private move(event: KeyboardEvent, inside: boolean): void {
    const models = this.primary().length;
    if (inside) {
      // The search field stands for the models it finds.
      const found = this.others().length;
      if (!found) return;
      this.active.set(models + step(event.key, this.active() - models, found));
      this.field()!.nativeElement.focus();
      this.showActive();
      return;
    }
    if (this.expanded()) this.showOthers(false);
    const items = Array.from(this.main().nativeElement.querySelectorAll<HTMLElement>(
      '[role="option"], [data-other-models], [role="switch"]:enabled',
    ));
    const at = items.indexOf(event.target as HTMLElement);
    const next = step(event.key, at < 0 ? this.active() : at, items.length);
    if (next >= models) {
      items[next].focus();
      return;
    }
    this.active.set(next);
    this.own().nativeElement.focus();
    this.showActive();
  }

  /** The levels stand in two columns, each read from top to bottom. */
  private cross(level: HTMLElement, by: number): void {
    const levels = Array.from(level.parentElement!.children) as HTMLElement[];
    levels[levels.indexOf(level) + by * Math.ceil(levels.length / 2)]?.focus();
  }
}

/** Where a key leads in a group of `count` stops. The ends meet. */
function step(key: string, from: number, count: number): number {
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return key === 'ArrowDown' ? (from + 1) % count : (from > 0 ? from : count) - 1;
}

/** Enter flips a switch, as Space does. Left to the browser, it would submit the form around the picker. */
function flip(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return false;
  target.click();
  return true;
}
