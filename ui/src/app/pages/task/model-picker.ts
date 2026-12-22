import {
  ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, OnChanges, OnDestroy, SimpleChanges, afterNextRender, afterRenderEffect,
  computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild,
} from '@angular/core';
import type { AgentModelOption } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import {
  CursorLabelDetail, CursorSpeeds, cursorFastVariant, cursorModelEffort, cursorModelFast, cursorModelLabel, cursorModelOption, cursorSpeeds,
  savedEffort, savedEffortKey,
} from './cursor-model';
import { latestModels } from './latest-models';
import { TASK_LEVELS, effortLabel } from './task.data';

const DEFAULT_MODEL: AgentModelOption = { id: '', label: 'Default' };
const UNRANKED_PREVIEW_SIZE = 3;
const NO_SPEEDS: ReadonlyMap<string, CursorSpeeds> = new Map();
/** The pointer rests this long on a model before its levels show. */
const OPEN_DELAY_MS = 120;
/** The levels stay this long once the pointer leaves, so it can cross the edge between the panels. */
const CLOSE_DELAY_MS = 150;

/** A model and its effort. They are always picked together. An empty string is the provider's default. */
export interface ModelPick {
  readonly model: string;
  readonly effort: string;
}

/** A level the person chose for a model, under the key all its variants share. */
export interface EffortChoice {
  readonly key: string;
  readonly effort: string;
}

interface ModelRow {
  /** The listed option. It stays the same when the other speed of its model is selected. */
  readonly key: string;
  /** What a pick selects. */
  readonly model: string;
  readonly label: string;
  readonly title: string | null;
  /** The model in a sentence. */
  readonly name: string;
  readonly effort: string;
  readonly hint: string;
  /** Has levels to choose from. Any other model is picked at once. */
  readonly opens: boolean;
  readonly selected: boolean;
}

/** A switch follows the model whose levels are in view. */
interface ModeSwitch {
  readonly on: boolean;
  readonly unavailable: string | null;
}

/**
 * Chooses a model and its effort in one block. Each model shows the effort it runs with. Resting on it, or entering it,
 * opens its levels beside the list. Browsing changes nothing: a level commits both, and is the only choice to remember
 * for the model.
 */
@Component({
  selector: 'gw-model-picker',
  imports: [GwIcon, GwMenu, GwMenuTrigger],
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
  readonly defaultModel = input('');
  readonly contextId = input('');
  readonly recentIds = input<readonly string[]>([]);
  readonly loading = input(false);
  readonly disabled = input(false);
  readonly describedBy = input('');
  readonly note = input<string | null>(null);
  readonly effort = input('');
  /** The levels of a model without its own. An empty list means the runner has no effort control. */
  readonly effortLevels = input(TASK_LEVELS);
  readonly modelEfforts = input<Readonly<Record<string, readonly string[] | null>>>();
  /** The level last chosen for each model of this account. */
  readonly savedEfforts = input<Readonly<Record<string, string>>>();
  readonly ultraMode = input<boolean | null>(null);
  readonly fastMode = input<boolean | null>(null);
  /** The provider is still being asked which modes the selected model has. */
  readonly checkingModes = input(false);
  readonly opened = output<void>();
  readonly picked = output<ModelPick>();
  /** Comes before the pick. Nothing else a person does here is a choice of level. */
  readonly effortSaved = output<EffortChoice>();
  readonly ultraPicked = output<boolean>();
  readonly fastPicked = output<boolean>();

  private readonly cdr = inject(ChangeDetectorRef);
  private readonly menus = inject(MenuService);
  private readonly popup = viewChild(GwMenu);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');
  private readonly models = viewChild.required<ElementRef<HTMLElement>>('models');
  private readonly effortPanel = viewChild<ElementRef<HTMLElement>>('effortPanel');
  private readonly backButton = viewChild<ElementRef<HTMLElement>>('backButton');

  private readonly session = computed(() => this.popup()?.open ? this.accountId() : null);
  protected readonly query = linkedSignal({ source: this.session, computation: () => '' });
  protected readonly expanded = linkedSignal({ source: this.session, computation: () => false });
  /** The model whose levels are open. */
  private readonly preview = linkedSignal({ source: this.session, computation: (): string | null => null });
  /** Another model's levels are about to replace the open ones. */
  protected readonly changing = signal(false);
  /** The active row shows a focus ring for the keyboard only, as a focused menu item does. */
  protected readonly keys = signal(false);
  private timer?: ReturnType<typeof setTimeout>;
  /** The model under the pointer, or the open one while the pointer is on its levels. */
  private resting?: string;
  /** Counts requests to bring the active row into view. A resting pointer makes none, so the list stays put under it. */
  private readonly reveal = signal(0);

  /** The closed control keeps a chosen model. Loading stays in the open list until a catalog exists. */
  protected readonly buttonLoading = computed(() => this.loading() && !this.value() && this.options().length === 0);
  protected readonly ultraName = computed(() => this.agent() === 'claude-code' ? 'Ultracode' : 'Ultra mode');
  private readonly effectiveModel = computed(() => this.value() || this.defaultModel());

  private readonly selectedOption = computed(() => {
    const id = this.value();
    if (!id) return DEFAULT_MODEL;
    const option = this.agent() === 'cursor' ? cursorModelOption(id, this.options()) : this.options().find(entry => entry.id === id);
    // A running conversation keeps its model and that model's levels when the account no longer lists it.
    return option ?? (this.strictCatalog() ? undefined : { id, label: id });
  });
  private readonly selectedId = computed(() => this.selectedOption()?.id ?? this.value());
  protected readonly selectedLabel = computed(() => {
    if (this.value()) return this.modelLabel(this.selectedOption() ?? { id: this.value(), label: this.value() });
    const id = this.defaultModel();
    if (this.agent() !== 'cursor' || !id) return 'Default model';
    return this.modelLabel(cursorModelOption(id, this.options()) ?? { id, label: id });
  });
  /** The rest of the summary: " · High · Fast". */
  protected readonly settings = computed(() => {
    const model = this.effectiveModel();
    const effort = this.effort() || this.nativeEffort(this.value());
    return [
      effort ? effortLabel(effort) : this.levelIds(this.selectedId()).length ? 'Default effort' : null,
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
  private readonly selectedEntry = computed(() => {
    const option = this.selectedOption();
    const { standard, fast } = this.speeds().get(option?.id ?? '') ?? {};
    const id = standard && fast ? standard.id : option?.id;
    return this.entries().find(entry => entry.id === id) ?? option;
  });

  private readonly latest = computed(() => latestModels(this.agent(), this.entries()));
  protected readonly groups = computed(() => {
    const entries = this.entries();
    const latest = this.latest();
    const selected = this.selectedEntry();
    if (latest !== null) {
      const ids = new Set(latest.map(model => model.id));
      const primary = [DEFAULT_MODEL, ...latest];
      if (selected?.id && !ids.has(selected.id)) primary.push(selected);
      return { primary, others: entries.filter(model => !ids.has(model.id) && model !== selected) };
    }
    const ranked = entries.some(entry => typeof entry.favorite === 'boolean');
    const primary = [DEFAULT_MODEL];
    const others: AgentModelOption[] = [];
    entries.forEach((entry, index) => {
      const preferred = ranked ? entry.favorite : index < UNRANKED_PREVIEW_SIZE;
      if (preferred || entry === selected) primary.push(entry);
      else others.push(entry);
    });
    if (selected?.id && !entries.includes(selected)) primary.push(selected);
    return { primary, others };
  });
  private readonly visible = computed(() => {
    const { primary, others } = this.groups();
    const terms = this.query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return this.expanded() ? [...primary, ...others] : primary;
    const matches = (option: AgentModelOption) => {
      const text = (this.modelLabel(option, 'variant') + ' ' + option.id).toLowerCase();
      return terms.every(term => text.includes(term));
    };
    const all = [...primary, ...others];
    // A search that only the fast speed answers offers that speed itself.
    const fast = this.options().filter(option => {
      const speeds = this.speeds().get(option.id);
      return speeds?.standard && speeds.fast?.id === option.id && !matches(speeds.standard);
    });
    return [...all, ...fast].filter(matches);
  });
  /** Labels that several Cursor variants share without their effort. These have to name it. */
  private readonly ambiguous = computed(() => {
    const labels = this.agent() === 'cursor' ? this.entries().map(entry => this.modelLabel(entry, 'settings')) : [];
    return new Set(labels.filter((label, index) => labels.indexOf(label) !== index));
  });
  protected readonly rows = computed(() => this.visible().map(option => this.row(option)));
  protected readonly active = linkedSignal(() => this.query().trim() && this.visible().length
    ? 0 : this.visible().findIndex(option => option.id === this.selectedEntry()?.id));
  protected readonly recent = computed(() => {
    if (this.latest() !== null || this.query().trim()) return [];
    const options = new Map([DEFAULT_MODEL, ...this.options()].map(option => [option.id, option]));
    return [...new Set(this.recentIds())].flatMap(id => options.get(id) ?? []).slice(0, 3).map(option => this.row(option));
  });

  /** Both panels are laid out whenever a model has levels: the list never moves as they come and go. */
  protected readonly hasEffort = computed(() => !!this.effort() || this.effortLevels().length > 0 ||
    this.options().some(option => this.levelIds(option.id).length > 0));
  protected readonly openRow = computed(() => this.rows().find(row => row.opens && row.key === this.preview()));
  /** The model the levels and the switches describe: the one being browsed, else the selected one. */
  protected readonly shown = computed(() => this.openRow() ?? this.rows().find(row => row.selected) ??
    this.row(this.selectedEntry() ?? { id: this.value(), label: this.value() }));
  protected readonly levels = computed(() => {
    const { model } = this.shown();
    const native = this.nativeEffort(model);
    return [
      { id: '', label: native ? `Default (${effortLabel(native)})` : 'Default' },
      ...this.levelIds(model).map(id => ({ id, label: effortLabel(id) })),
    ];
  });

  private readonly fastVariant = computed(() => this.variantOf(this.effectiveModel(), this.effort()));
  /** Null leaves a switch out: no model of this account has the mode. */
  protected readonly fast = computed(() => {
    const offered = this.fastMode() !== null || !!this.fastVariant() || this.options().some(option => option.supportsFast) ||
      [...this.speeds().values()].some(speeds => speeds.standard && speeds.fast);
    if (!offered) return null;
    const { model, effort, name } = this.shown();
    if (this.agent() !== 'cursor') return this.modeSwitch('Fast mode', this.fastMode(), 'supportsFast');
    const id = model || this.defaultModel();
    return { on: cursorModelFast(id), unavailable: this.variantOf(id, effort) ? null : `Unavailable for ${name}` };
  });
  protected readonly ultra = computed(() => this.ultraMode() !== null || this.options().some(option => option.supportsUltra)
    ? this.modeSwitch(this.ultraName(), this.ultraMode(), 'supportsUltra') : null);

  constructor() {
    effect(() => {
      const session = this.session();
      this.rest();
      if (!session) return;
      this.showActive();
      this.opened.emit();
    });
    afterNextRender(() => {
      // Listen outside the template: a pointer that only moves must not check the page for changes.
      const panel = this.popup()!.element;
      panel.addEventListener('pointermove', event => this.follow(event));
      panel.addEventListener('pointerleave', event => this.follow(event));
    });
    afterRenderEffect(() => {
      if (!this.popup()?.open) return;
      // All that decides the size of the panels.
      this.rows();
      this.recent();
      this.levels();
      this.fast();
      this.ultra();
      this.note();
      this.loading();
      const models = this.models().nativeElement;
      const top = models.scrollTop;
      this.menus.place();
      models.scrollTop = top;
    });
    afterRenderEffect(() => {
      if (this.reveal()) this.models().nativeElement.children[untracked(this.active)]?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.disabled() || ['contextId', 'accountId'].some(key => changes[key] && !changes[key].firstChange)) {
      this.popup()?.close(false);
    }
  }

  ngOnDestroy(): void {
    clearTimeout(this.timer);
    this.popup()?.close(false);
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
    const model = selected ? selectedId : option.id;
    const levels = this.levelIds(model);
    const effort = selected ? this.effort() : savedEffort(this.savedEfforts(), this.agent(), model, levels);
    const variant = this.modelLabel(option, 'variant');
    const short = this.modelLabel(option, 'settings');
    const label = this.ambiguous().has(short) ? variant : short;
    return {
      key: option.id, model, label, effort, selected,
      title: variant === label ? null : variant,
      name: option.id ? label : 'Default model',
      hint: effortLabel(effort || this.nativeEffort(model)),
      opens: levels.length > 0 || !!effort,
    };
  }

  private modeSwitch(name: string, value: boolean | null, supported: 'supportsFast' | 'supportsUltra'): ModeSwitch {
    const { model, selected, name: chosen } = this.shown();
    const offered = this.options().find(option => option.id === (model || this.defaultModel()))?.[supported];
    // Another model takes the setting along when it is picked. Some providers report support for the selected one only.
    if (selected ? value !== null : offered) return { on: !!value, unavailable: null };
    const unavailable = selected && this.checkingModes() ? `Checking ${chosen} for ${name}…`
      : selected || offered === false ? `Unavailable for ${chosen}` : `Choose ${chosen} to check for ${name}`;
    return { on: false, unavailable };
  }

  /** Touch and compact screens show one panel at a time, with Back between them. */
  private onePanel(): boolean {
    return !!this.backButton()?.nativeElement.offsetParent;
  }

  /** Opens the levels of the model the mouse rests on, and keeps them while it crosses over to them. */
  private follow(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return;
    this.keys.set(false);
    const target = event.type === 'pointermove' && event.target instanceof Element ? event.target : null;
    const open = this.openRow();
    const value = target?.closest<HTMLElement>('[role="option"]')?.dataset['value'];
    const row = this.effortPanel()?.nativeElement.contains(target) ? open : this.rows().find(({ model }) => model === value);
    const next = row?.opens ? row : undefined;
    if (next?.key === this.resting) return;
    this.rest(next?.key);
    if (next?.key === open?.key || this.onePanel()) return;
    // Fade the levels of the previous model while the pointer settles.
    this.changing.set(!!next && !!open);
    this.timer = setTimeout(() => {
      // The list takes the focus back from levels that are about to change or hide.
      if (this.effortPanel()?.nativeElement.querySelector(':focus')) this.field().nativeElement.focus();
      if (next) this.open(next);
      else this.collapse();
    }, next ? OPEN_DELAY_MS : CLOSE_DELAY_MS);
  }

  private rest(key?: string): void {
    clearTimeout(this.timer);
    this.changing.set(false);
    this.resting = key;
  }

  private showActive(): void {
    this.reveal.update(requests => requests + 1);
  }

  private open(row: ModelRow): void {
    this.rest(this.resting);
    this.preview.set(row.key);
    this.active.set(this.rows().findIndex(({ key }) => key === row.key));
  }

  protected collapse(): void {
    this.rest();
    this.preview.set(null);
  }

  /** Fast mode describes the selected model again before a quick press on it becomes a click. */
  protected settle(): void {
    this.collapse();
    this.cdr.detectChanges();
  }

  /** The menu closes once the focus leaves it. A press moves the focus only to the field or to a switch. */
  protected hold(event: MouseEvent): void {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  }

  protected enter(row: ModelRow): void {
    if (!row.opens) {
      this.pick(row);
      return;
    }
    this.open(row);
    // The levels take the focus once they are visible.
    this.cdr.detectChanges();
    const options = this.effortPanel()!.nativeElement;
    (options.querySelector<HTMLElement>('[aria-selected="true"]') ?? options.querySelector<HTMLElement>('[role="option"]'))?.focus();
  }

  protected back(): void {
    this.settle();
    this.showActive();
    this.field().nativeElement.focus();
  }

  protected pick(row: ModelRow, effort = row.effort): void {
    this.picked.emit({ model: row.model, effort });
    this.popup()?.close();
  }

  protected commit(effort: string): void {
    const row = this.shown();
    this.effortSaved.emit({ key: savedEffortKey(this.agent(), row.model), effort });
    this.pick(row, effort);
  }

  protected changeFast(enabled: boolean): void {
    const variant = this.fastVariant();
    if (variant) this.picked.emit({ model: variant.target, effort: this.effort() });
    else this.fastPicked.emit(enabled);
  }

  /** The switch stands with one model's levels, so it selects that model as a level does. */
  protected changeUltra(enabled: boolean): void {
    const { selected, model, effort } = this.shown();
    if (!selected) this.picked.emit({ model, effort });
    this.ultraPicked.emit(enabled);
  }

  protected toggleOthers(): void {
    this.collapse();
    this.expanded.update(expanded => !expanded);
    if (this.expanded()) this.active.set(this.groups().primary.length);
    this.showActive();
    this.field().nativeElement.focus();
  }

  protected search(query: string): void {
    this.collapse();
    this.query.set(query);
    this.showActive();
  }

  protected listKey(event: KeyboardEvent): void {
    this.keys.set(true);
    const field = this.field().nativeElement;
    const typing = event.target === field;
    // The menu's arrow and Home/End handling would move DOM focus away from the editable field.
    if (typing && event.key !== 'Tab') event.stopPropagation();
    if (event.isComposing) return;
    const row = this.rows()[this.active()];
    const modified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    const caret = typing && !modified && field.selectionStart === field.selectionEnd ? field.selectionStart : null;
    switch (event.key) {
      case 'Escape':
        if (this.openRow()) this.collapse();
        else this.popup()?.close();
        break;
      case 'Enter':
        if (!typing && !flip(event.target)) return;
        if (typing && row) this.enter(row);
        break;
      case 'ArrowRight':
        if (caret !== field.value.length || !row?.opens) return;
        this.enter(row);
        break;
      case 'ArrowLeft':
        if (caret !== 0 || !this.openRow()) return;
        this.collapse();
        break;
      case 'Home':
      case 'End':
        if (typing && field.value) return;
        this.move(event);
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        this.move(event);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  /** The rows and the controls below them are one group. The field keeps the focus for the rows. */
  private move(event: KeyboardEvent): void {
    const rows = this.rows().length;
    const field = this.field().nativeElement;
    const controls = Array.from(this.list().nativeElement.querySelectorAll<HTMLElement>('.other-models, [role="switch"]:enabled'));
    const control = controls.indexOf(event.target as HTMLElement);
    const next = step(event.key, event.target === field ? this.active() : control < 0 ? -1 : rows + control, rows + controls.length);
    this.collapse();
    this.active.set(next < rows ? next : -1);
    this.showActive();
    (controls[next - rows] ?? field).focus();
  }

  protected levelKey(event: KeyboardEvent): void {
    this.keys.set(true);
    const panel = event.currentTarget as HTMLElement;
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      this.back();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const items = Array.from(panel.querySelectorAll<HTMLElement>(
        (this.onePanel() ? '.effort-back, ' : '') + '[role="option"], [role="switch"]:enabled',
      ));
      items[step(event.key, items.indexOf(event.target as HTMLElement), items.length)]?.focus();
    } else if (event.key !== 'Enter' || !flip(event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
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
