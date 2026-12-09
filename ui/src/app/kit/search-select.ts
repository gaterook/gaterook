import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, linkedSignal, model, output, signal, viewChild } from '@angular/core';
import { GwIcon } from './icons';

export interface SearchOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

/** A searchable picker for single or multiple values from a supplied list. */
@Component({
  selector: 'gw-search-select',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(focusout)': 'leave($event)' },
  styles: [`
    :host { display: block; min-width: 0; }
    .gw-input-group--picker { align-items: center; min-height: var(--gw-size-control-lg); height: auto;
      padding-inline-start: var(--gw-space-3); gap: var(--gw-space-2); }
    .gw-input-group--compact { min-height: var(--gw-size-control-md); }
    .gw-input-group--compact .gw-input-group__values { padding-block: 0; }
    .gw-input-group--picker > .gw-icon, .gw-input-group__addon { color: var(--gw-color-text-muted); }
    .gw-input-group__addon { align-self: stretch; border: 0; padding-inline: var(--gw-space-2); }
    .gw-input-group--picker:has(input:focus-visible) { outline: var(--gw-focus-width) solid var(--gw-color-border-focus); }
    .gw-input-group__values { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center;
      gap: var(--gw-space-1); padding-block: var(--gw-space-1); }
    .gw-input-group__values .gw-input { flex: 1 1 8rem; min-width: 0; height: var(--gw-size-control-sm);
      padding: 0; border: 0; outline: none; box-shadow: none; background: transparent; }
    .gw-input-group__values .gw-tag-list { max-width: 100%; gap: var(--gw-space-1); }
    .gw-menu--picker { position: static; width: 100%; min-width: 0; max-height: min(45dvh, var(--gw-layout-dialog-sm)); }
    .gw-menu--picker:popover-open { position: fixed; inset: auto; margin: 0; }
    .gw-menu--embedded { width: var(--gw-picker-results-width, 100%); justify-self: end;
      max-height: min(35dvh, 14rem); box-shadow: none; }
    .gw-menu__item { flex: none; min-height: var(--gw-size-control-lg); padding-block: var(--gw-space-2); gap: var(--gw-space-3); }
    .gw-menu--embedded .gw-menu__item { min-height: var(--gw-size-control-md); padding-block: var(--gw-space-1); }
    .gw-menu__label { display: grid; gap: var(--gw-space-0-5); }
    .gw-menu__item--active { background: var(--gw-color-bg-hover); box-shadow: inset var(--gw-focus-width) 0 0 var(--gw-color-brand-fg); }
  `],
  template: `
    <div class="gw-field">
      <label class="gw-field__label" [class.gw-sr-only]="compact()" [for]="id()">{{ label() }}</label>
      <div #control class="gw-input-group gw-input-group--picker" [class.gw-input-group--compact]="compact()">
        <svg [lucideIcon]="icon()" class="gw-icon gw-icon--sm"></svg>
        <div class="gw-input-group__values">
      @if (multiple() && choices().length) {
        <ul class="gw-tag-list" [attr.aria-label]="'Selected ' + label()">
          @for (option of choices(); track option.value) {
            <li class="gw-tag"><span class="gw-tag__label">{{ option.label }}</span>
              <button type="button" class="gw-tag__remove" [attr.aria-label]="'Remove ' + option.label"
                (click)="remove(option.value); field.focus()"><svg lucideIcon="x" class="gw-icon"></svg></button>
            </li>
          }
        </ul>
      }
        <input #field class="gw-input" [class.gw-input--mono]="icon() === 'waypoints'" type="text" [id]="id()"
          [attr.autofocus]="autofocus() ? '' : null" [attr.aria-invalid]="invalid() || null"
          [attr.aria-describedby]="describedBy() || null" autocomplete="off" spellcheck="false"
          role="combobox" aria-autocomplete="list" [attr.aria-expanded]="expanded()" [attr.aria-controls]="id() + '-options'"
          [attr.aria-activedescendant]="expanded() && active() >= 0 ? id() + '-option-' + active() : null"
          [placeholder]="placeholder()" [value]="display()" (click)="show()" (input)="search(field.value)"
          (keydown)="keydown($event)" (focus)="field.select()">
        </div>
        <button class="gw-input-group__addon" type="button" tabindex="-1" [attr.aria-label]="'Show ' + label() + ' options'"
          (mousedown)="$event.preventDefault()" (click)="field.focus(); expanded() ? close() : show()">
          <svg lucideIcon="chevron-down" class="gw-icon gw-icon--sm"></svg>
        </button>
      </div>
      <div #panel class="gw-menu gw-menu--picker" [class.gw-menu--embedded]="embedded()" [attr.popover]="embedded() ? null : 'manual'"
        [hidden]="!expanded()" [id]="id() + '-options'" role="listbox"
        [attr.aria-label]="label()" [attr.aria-multiselectable]="multiple() || null">
        @if (loadingMessage()) { <span class="gw-menu__note">{{ loadingMessage() }}</span> }
        @for (option of matches(); track option.value; let i = $index) {
          <button class="gw-menu__item" type="button" role="option" tabindex="-1" [id]="id() + '-option-' + i"
            [attr.data-value]="option.value" [attr.aria-selected]="selected().includes(option.value)"
            [class.gw-menu__item--active]="i === active()" (mousedown)="$event.preventDefault()" (click)="choose(option)">
            <span class="gw-menu__label">{{ option.label }}@if (option.detail) {<span class="gw-menu__hint">{{ option.detail }}</span>}</span>
            <svg lucideIcon="check" class="gw-icon gw-menu__check"></svg>
          </button>
        } @empty { @if (!loadingMessage()) { <span class="gw-menu__note">No matches.</span> } }
      </div>

    </div>
  `,
})
export class GwSearchSelect {
  readonly id = input.required<string>();
  readonly label = input.required<string>();
  readonly placeholder = input.required<string>();
  readonly options = input.required<readonly SearchOption[]>();
  readonly multiple = input(false);
  /** A shorter control for rows with a shared visible column label. */
  readonly compact = input(false);
  /** Show the list below the field inside an existing popup. */
  readonly embedded = input(false);
  readonly loadingMessage = input('');
  readonly requireSearchSelection = input(false);
  readonly icon = input('search');
  readonly autofocus = input(false);
  readonly invalid = input(false);
  readonly describedBy = input('');
  readonly selected = model.required<readonly string[]>();
  /** Whether the field narrows `options` by what is typed; off when they come from a search of their own. */
  readonly filtered = input(true);
  readonly opened = output<void>();
  /** What is typed, for a list that a search of its own narrows (see `filtered`). */
  readonly searched = output<string>();
  readonly unresolvedChange = output<boolean>();
  private readonly editing = signal(false);

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);
  protected readonly expanded = signal(false);
  protected readonly query = signal('');
  protected readonly choices = computed(() => this.options().filter(option => this.selected().includes(option.value)));
  protected readonly display = computed(() => !this.multiple() && !this.expanded() && !this.editing() ? this.choices()[0]?.label ?? '' : this.query());
  protected readonly matches = computed(() => {
    const q = this.query().trim().toLowerCase();
    if (!this.filtered()) return this.options();
    return this.options().filter(o => (o.label + ' ' + (o.detail ?? '')).toLowerCase().includes(q));
  });
  protected readonly active = linkedSignal<number>(() => this.matches().length === 1 ? 0 : -1);

  private readonly control = viewChild.required<ElementRef<HTMLElement>>('control');
  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');

  protected show(): void {
    if (this.expanded()) return;
    this.opened.emit();
    const panel = this.panel().nativeElement;
    if (!this.embedded() && typeof panel.showPopover === 'function') {
      this.place(panel);
      panel.showPopover();
    }
    this.expanded.set(true);
  }

  private place(panel: HTMLElement): void {
    const rect = this.control().nativeElement.getBoundingClientRect();
    const viewport = document.documentElement;
    const below = viewport.clientHeight - rect.bottom - 8;
    const above = rect.top - 8;
    const upward = below < Math.min(224, above);
    panel.style.width = rect.width + 'px';
    panel.style.left = rect.left + 'px';
    panel.style.top = upward ? 'auto' : rect.bottom + 4 + 'px';
    panel.style.bottom = upward ? viewport.clientHeight - rect.top + 4 + 'px' : 'auto';
    panel.style.maxHeight = Math.max(0, Math.min(viewport.clientHeight * .45, upward ? above : below)) + 'px';
  }

  protected search(query: string): void {
    this.query.set(query);
    if (!this.multiple() || this.requireSearchSelection()) {
      const unresolved = !this.multiple() || query.trim().length > 0;
      this.editing.set(unresolved);
      this.unresolvedChange.emit(unresolved);
    }
    this.show();
    // After `opened`, so a search of the typed text follows the one of the list as it opened.
    this.searched.emit(query);
  }

  protected close(): void {
    this.query.set('');
    if (this.editing()) this.unresolvedChange.emit(false);
    this.editing.set(false);
    this.hideOptions();
    this.active.set(-1);
  }

  protected remove(value: string): void {
    this.selected.update(old => old.filter(item => item !== value));
  }

  protected choose(option: SearchOption): void {
    if (this.multiple()) {
      if (this.selected().includes(option.value)) this.remove(option.value);
      else this.selected.update(old => [...old, option.value]);
      this.query.set('');
      if (this.editing()) {
        this.editing.set(false);
        this.unresolvedChange.emit(false);
      }
    } else {
      this.selected.set([option.value]);
      this.close();
    }
  }

  protected leave(event: FocusEvent): void {
    if (this.host.nativeElement.contains(event.relatedTarget as Node | null)) return;
    if (this.editing()) this.hideOptions();
    else this.close();
  }

  private hideOptions(): void {
    if (!this.embedded()) this.panel().nativeElement.hidePopover?.();
    this.expanded.set(false);
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === 'Escape' && (this.expanded() || this.editing())) {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    } else if (event.key === 'Enter' && (this.expanded() || this.embedded())) {
      event.preventDefault();
      if (this.expanded()) {
        const option = this.matches()[this.active()];
        if (option) this.choose(option);
      } else this.show();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.show();
      const count = this.matches().length;
      if (!count) return;
      const current = this.active();
      const next = event.key === 'ArrowDown' ? (current + 1) % count : (current <= 0 ? count : current) - 1;
      this.active.set(next);
      this.host.nativeElement.querySelectorAll<HTMLElement>('[role="option"]')[next]?.scrollIntoView?.({ block: 'nearest' });
    }
  }
}
