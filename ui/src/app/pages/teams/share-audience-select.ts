import { ChangeDetectionStrategy, Component, computed, input, model, signal } from '@angular/core';

export interface AudienceOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

/** A searchable choice of one scope, or several teams or people. Native controls keep their keyboard behavior. */
@Component({
  selector: 'gw-share-audience-select',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: block; }
    summary { display: block; list-style: none; cursor: pointer; }
    summary::-webkit-details-marker { display: none; }
    fieldset { min-inline-size: 0; }
    .gw-menu { position: static; min-width: 0; max-height: min(16rem, 42vh); }
  `],
  template: `
    <fieldset class="gw-field">
      <legend class="gw-field__label">{{ label() }}</legend>
      <details #panel (toggle)="opened(panel, search, trigger)" (keydown.escape)="dismiss($event, panel, trigger)"
        (focusout)="leave($event, panel)">
        <summary class="gw-select" #trigger [id]="id()" [attr.aria-label]="label() + ': ' + summary()">{{ summary() }}</summary>
        <div class="gw-stack gw-stack--sm">
          <input type="search" class="gw-input" [attr.aria-label]="'Search ' + label()" placeholder="Search"
            autocomplete="off" [value]="query()" (input)="query.set(search.value)" (keydown)="searchKey($event, panel, trigger)" #search>
          <div class="gw-menu" [attr.aria-label]="label()">
            @for (option of matches(); track option.value) {
              <label class="gw-menu__item">
                <input [type]="multiple() ? 'checkbox' : 'radio'" [name]="id()"
                  [value]="option.value" [checked]="selected().includes(option.value)" (change)="choose(option.value, panel, trigger)">
                <span class="gw-menu__label">{{ option.label }} @if (option.detail) {<small class="gw-fg-muted">{{ option.detail }}</small>}</span>
              </label>
            } @empty { <p class="gw-field__hint">No matches.</p> }
          </div>
        </div>
      </details>
    </fieldset>
  `,
})
export class ShareAudienceSelect {
  readonly id = input.required<string>();
  readonly label = input.required<string>();
  readonly placeholder = input.required<string>();
  readonly options = input.required<readonly AudienceOption[]>();
  readonly multiple = input(false);
  readonly selected = model.required<readonly string[]>();
  protected readonly query = signal('');
  protected readonly matches = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.options().filter((o) => (o.label + ' ' + (o.detail ?? '')).toLowerCase().includes(q));
  });
  protected readonly summary = computed(() => {
    const labels = this.options().filter((o) => this.selected().includes(o.value)).map((o) => o.label);
    if (!labels.length) return this.placeholder();
    return labels.length <= 2 ? labels.join(', ') : labels.slice(0, 2).join(', ') + ' +' + (labels.length - 2);
  });

  protected opened(panel: HTMLDetailsElement, search: HTMLInputElement, trigger: HTMLElement): void {
    this.query.set('');
    if (panel.open && trigger.ownerDocument.activeElement === trigger) search.focus();
  }

  protected searchKey(event: KeyboardEvent, panel: HTMLDetailsElement, trigger: HTMLElement): void {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      const matches = this.matches();
      if (matches.length === 1) this.choose(matches[0].value, panel, trigger);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      panel.querySelector<HTMLInputElement>('label input')?.focus();
    }
  }

  protected choose(value: string, panel: HTMLDetailsElement, trigger: HTMLElement): void {
    if (this.multiple()) {
      this.selected.update((old) => old.includes(value) ? old.filter((v) => v !== value) : [...old, value]);
    } else {
      this.selected.set([value]);
      panel.open = false;
      trigger.focus();
    }
  }

  protected leave(event: FocusEvent, panel: HTMLDetailsElement): void {
    if (event.relatedTarget instanceof Node && !panel.contains(event.relatedTarget)) panel.open = false;
  }

  protected dismiss(event: Event, panel: HTMLDetailsElement, trigger: HTMLElement): void {
    if (!panel.open) return;
    event.preventDefault();
    event.stopPropagation();
    panel.open = false;
    trigger.focus();
  }
}
