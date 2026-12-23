import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy, Component, OnChanges, SimpleChanges, afterRenderEffect, computed, effect, inject, input, linkedSignal, output,
  untracked, viewChild,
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
/** A digit picks one of the first models. */
const DIGITS = 9;
/** More models than this come with a search. */
const PLAIN_LIST = 10;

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
  readonly name: string;
  readonly on: boolean;
  readonly disabled: boolean;
  /** What the mode does, or why the selected model can't have it. */
  readonly hint: string;
}

/**
 * Chooses a model, and the effort it runs with, in one menu. The newest model of each family is at hand, and one click
 * picks it at the level in use. More models holds the rest, with a search over a long catalog. Effort holds the levels of
 * whichever model is selected. A switch keeps the menu open.
 */
@Component({
  selector: 'gw-model-picker',
  imports: [GwIcon, GwMenu, GwMenuTrigger, GwSearchClearButton, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './model-picker.html',
  styleUrl: './model-picker.css',
})
export class GwModelPicker implements OnChanges {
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

  private readonly menus = inject(MenuService);
  private readonly popup = viewChild('menu', { read: GwMenu });
  /** The other models of a long catalog, with their search. */
  private readonly finder = viewChild('finder', { read: GwMenu });

  private readonly session = computed(() => this.popup()?.open ? this.accountId() : null);
  /** Every opening starts with an empty search. */
  protected readonly query = linkedSignal({ source: () => this.finder()?.open, computation: () => '' });
  protected readonly digits = DIGITS;

  /** The closed control keeps a chosen model. Loading stays in the open list until a catalog exists. */
  protected readonly buttonLoading = computed(() => this.loading() && !this.value() && this.options().length === 0);
  private readonly ultraName = computed(() => this.agent() === 'claude-code' ? 'Ultracode' : 'Ultra mode');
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
  /** The level the selected model runs at. Null leaves it to the app. */
  private readonly inUse = computed(() => this.effort() || this.nativeEffort(this.selectedId()));
  /** The rest of the summary: " · High · Fast". It says nothing of a level that the app chooses. */
  protected readonly settings = computed(() => [
    this.inUse() ? effortLabel(this.inUse()) : null,
    this.ultraMode() ? this.ultraName() : null,
    this.fastMode() || this.agent() === 'cursor' && cursorModelFast(this.effectiveModel()) ? 'Fast' : null,
  ].filter(setting => setting !== null).map(setting => ' · ' + setting).join(''));

  private readonly speeds = computed(() => this.agent() === 'cursor' ? cursorSpeeds(this.options()) : NO_SPEEDS);
  /** One entry stands for both speeds of a Cursor model. The Fast mode switch tells them apart. */
  private readonly entries = computed(() => this.options().flatMap(option => {
    const { standard, fast } = this.speeds().get(option.id) ?? {};
    if (!standard || !fast) return [option];
    return option.id === standard.id ? [{ ...standard, favorite: standard.favorite || fast.favorite }] : [];
  }));
  private readonly selectedEntry = computed(() => this.entryOf(this.selectedOption()));

  /** The models at hand and the ones behind More models. The provider's default and the selected model are at hand. */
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
  protected readonly searched = computed(() => this.groups().others.length > PLAIN_LIST);
  /** The other models that answer the search. A long catalog takes its time to render, so it waits for the menu. */
  private readonly found = computed(() => {
    if (!this.session()) return [];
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
  private readonly at = linkedSignal({ source: () => [this.finder()?.open, this.query()], computation: () => 0 });
  /** The row that Enter picks while the focus stays in the search. */
  protected readonly cursor = computed(() => Math.min(this.at(), this.found().length - 1));
  /** A catalog that is read again keeps its rows still. */
  protected readonly status = computed(() => this.loading() ? this.options().length ? null : 'Loading models…' : this.note());

  /** The row of the model in view, which the levels and the switches describe. */
  private readonly shown = computed(() => this.primary().find(row => row.selected) ??
    this.row(this.selectedEntry() ?? { id: this.value(), label: this.value() }));
  /** The levels of the selected model, or none for a model without effort. */
  protected readonly levels = computed(() => {
    const model = this.selectedId();
    const ids = this.levelIds(model);
    const effort = this.effort();
    if (!ids.length && !effort) return [];
    const native = this.nativeEffort(model);
    return [
      { id: '', label: native ? `Default (${effortLabel(native)})` : 'Default' },
      ...ids.map(id => ({ id, label: effortLabel(id) })),
    ].map(level => ({ ...level, selected: level.id === effort }));
  });
  protected readonly levelInUse = computed(() => effortLabel(this.inUse()));

  private readonly fastVariant = computed(() => this.variantOf(this.effectiveModel(), this.effort()));
  /** Null leaves a switch out: no model of this account has the mode. */
  protected readonly fast = computed(() => {
    const offered = this.fastMode() !== null || !!this.fastVariant() || this.options().some(option => option.supportsFast) ||
      [...this.speeds().values()].some(speeds => speeds.standard && speeds.fast);
    if (!offered) return null;
    const about = 'Faster answers, more usage.';
    if (this.agent() !== 'cursor') return this.modeSwitch('Fast mode', about, this.fastMode());
    const id = this.selectedId() || this.defaultModel();
    // A variant that comes at one speed only shows which one it is.
    const on = cursorModelFast(id);
    return { ...this.modeSwitch('Fast mode', about, this.variantOf(id, this.effort()) ? on : null), on };
  });
  protected readonly ultra = computed(() => this.ultraMode() !== null || this.options().some(option => option.supportsUltra)
    ? this.modeSwitch(this.ultraName(), 'For large coding tasks. ' + (this.agent() === 'claude-code'
      ? 'Claude plans the work and shares it among helpers.' : 'Codex may share the work among helpers.'), this.ultraMode()) : null);
  /** A model without levels can still have an ultra mode. */
  protected readonly hasEffort = computed(() => this.levels().length > 0 || this.ultra()?.disabled === false);

  constructor() {
    effect(() => {
      if (this.session()) this.opened.emit();
    });
    afterRenderEffect(() => {
      if (!this.popup()?.open) return;
      // All that decides the size of the panels. A search leaves them as they are.
      this.primary();
      this.groups();
      this.levels();
      this.fast();
      this.ultra();
      this.status();
      untracked(() => this.menus.place());
    });
    afterRenderEffect(() => {
      const finder = this.finder();
      this.query();
      if (finder?.open && this.cursor() >= 0) finder.element.querySelector('[data-cursor]')?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.disabled() || ['contextId', 'accountId'].some(key => changes[key] && !changes[key].firstChange)) {
      this.popup()?.close(false);
    }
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

  /** The page knows whether the selected model has the mode: null means no. Some providers report it for that one only. */
  private modeSwitch(name: string, about: string, value: boolean | null): ModeSwitch {
    const { label } = this.shown();
    const hint = value !== null ? about : this.checkingModes() ? `Checking ${label}…` : `Not available for ${label}.`;
    return { name, on: !!value, disabled: value === null, hint };
  }

  protected pick(model: string): void {
    this.modelPicked.emit(model);
  }

  protected commit(effort: string): void {
    this.effortPicked.emit(effort);
  }

  protected changeFast(enabled: boolean): void {
    const variant = this.fastVariant();
    if (variant) this.modelPicked.emit(variant.target);
    else this.fastPicked.emit(enabled);
  }

  protected changeUltra(enabled: boolean): void {
    this.ultraPicked.emit(enabled);
  }

  /** The search keeps the focus, and with it Home, End and the arrows along its text. */
  protected walk(event: KeyboardEvent): void {
    const found = this.found().length;
    if (event.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    if (!found) return;
    // A key still held from opening the menu picks nothing.
    if (event.key !== 'Enter') this.at.set((this.cursor() + (event.key === 'ArrowDown' ? 1 : found - 1)) % found);
    else if (!event.repeat) this.finder()!.element.querySelector<HTMLElement>('[data-cursor]')?.click();
  }
}
