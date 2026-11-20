import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, linkedSignal, model, output, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';

export interface AudienceOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

/** A searchable directory picker. Only an option in the supplied directory can become a selection. */
@Component({
  selector: 'gw-share-audience-select',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(focusout)': 'leave($event)' },
  styles: [`
    :host { display: block; min-width: 0; }
    .gw-menu { position: static; width: 100%; min-width: 0; max-height: min(14rem, 35vh); }
  `],
  template: `
    <div class="gw-field">
      <label class="gw-field__label" [for]="id()">{{ label() }}</label>
      <div class="gw-input-group">
        <span class="gw-input-group__affix"><svg [lucideIcon]="icon()" class="gw-icon gw-icon--sm"></svg></span>
        <input #field class="gw-input" [class.gw-input--mono]="icon() === 'waypoints'" type="text" [id]="id()"
          [attr.autofocus]="autofocus() ? '' : null" [attr.aria-invalid]="invalid() || null"
          [attr.aria-describedby]="describedBy() || null" autocomplete="off" spellcheck="false"
          role="combobox" aria-autocomplete="list" [attr.aria-expanded]="expanded()" [attr.aria-controls]="id() + '-options'"
          [attr.aria-activedescendant]="expanded() && active() >= 0 ? id() + '-option-' + active() : null"
          [placeholder]="placeholder()" [value]="display()" (click)="show()" (input)="search(field.value)"
          (keydown)="keydown($event)" (focus)="field.select()">
        <button class="gw-input-group__addon" type="button" tabindex="-1" [attr.aria-label]="'Show ' + label() + ' options'"
          (mousedown)="$event.preventDefault()" (click)="field.focus(); expanded() ? close() : show()">
          <svg lucideIcon="chevron-down" class="gw-icon gw-icon--sm"></svg>
        </button>
      </div>
      <div class="gw-menu" [hidden]="!expanded()" [id]="id() + '-options'" role="listbox"
        [attr.aria-label]="label()" [attr.aria-multiselectable]="multiple() || null">
        @for (option of matches(); track option.value; let i = $index) {
          <button class="gw-menu__item" type="button" role="option" tabindex="-1" [id]="id() + '-option-' + i"
            [attr.data-value]="option.value" [attr.aria-selected]="selected().includes(option.value)"
            [class.gw-menu__item--active]="i === active()" (mousedown)="$event.preventDefault()" (click)="choose(option)">
            <span class="gw-menu__label">{{ option.label }}@if (option.detail) {<span class="gw-menu__hint">{{ option.detail }}</span>}</span>
            <svg lucideIcon="check" class="gw-icon gw-menu__check"></svg>
          </button>
        } @empty { <span class="gw-menu__note">No matches.</span> }
      </div>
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
    </div>
  `,
})
export class ShareAudienceSelect {
  readonly id = input.required<string>();
  readonly label = input.required<string>();
  readonly placeholder = input.required<string>();
  readonly options = input.required<readonly AudienceOption[]>();
  readonly multiple = input(false);
  readonly icon = input('search');
  readonly autofocus = input(false);
  readonly invalid = input(false);
  readonly describedBy = input('');
  readonly selected = model.required<readonly string[]>();
  readonly unresolvedChange = output<boolean>();
  private readonly editing = signal(false);

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);
  protected readonly expanded = signal(false);
  protected readonly query = signal('');
  protected readonly choices = computed(() => this.options().filter(option => this.selected().includes(option.value)));
  protected readonly display = computed(() => !this.multiple() && !this.expanded() && !this.editing() ? this.choices()[0]?.label ?? '' : this.query());
  protected readonly matches = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.options().filter(o => (o.label + ' ' + (o.detail ?? '')).toLowerCase().includes(q));
  });
  protected readonly active = linkedSignal<number>(() => this.matches().length === 1 ? 0 : -1);

  protected show(): void { this.expanded.set(true); }

  protected search(query: string): void {
    this.query.set(query);
    if (!this.multiple()) {
      this.editing.set(true);
      this.unresolvedChange.emit(true);
    }
    this.show();
  }

  protected close(): void {
    this.query.set('');
    if (this.editing()) this.unresolvedChange.emit(false);
    this.editing.set(false);
    this.expanded.set(false);
    this.active.set(-1);
  }

  protected remove(value: string): void {
    this.selected.update(old => old.filter(item => item !== value));
  }

  protected choose(option: AudienceOption): void {
    if (this.multiple()) {
      if (this.selected().includes(option.value)) this.remove(option.value);
      else this.selected.update(old => [...old, option.value]);
      this.query.set('');
    } else {
      this.selected.set([option.value]);
      this.close();
    }
  }

  protected leave(event: FocusEvent): void {
    if (this.host.nativeElement.contains(event.relatedTarget as Node | null)) return;
    if (this.editing()) this.expanded.set(false);
    else this.close();
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === 'Escape' && this.expanded()) {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    } else if (event.key === 'Enter' && this.expanded()) {
      event.preventDefault();
      const option = this.matches()[this.active()];
      if (option) this.choose(option);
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
