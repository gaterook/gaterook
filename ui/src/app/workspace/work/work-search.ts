import { Component, ElementRef, input, model, viewChild } from '@angular/core';
import { GwIcon } from '../../kit/icons';

/** The search field above a list of work. The slash key of the workspace puts the focus here. */
@Component({
  selector: 'div[gwWorkSearch]',
  imports: [GwIcon],
  template: `<svg class="gw-icon gw-search__icon" lucideIcon="search"></svg
    ><input
      #field
      class="gw-search__input"
      type="search"
      id="query"
      autocomplete="off"
      aria-keyshortcuts="/"
      [placeholder]="placeholder()"
      [attr.aria-label]="label()"
      [value]="query()"
      (input)="query.set(field.value)"
    /><button class="gw-search__clear" type="button" aria-label="Clear search" (click)="clear()">
      <svg class="gw-icon gw-icon--sm" lucideIcon="x"></svg></button
    ><kbd class="gw-search__kbd">/</kbd>`,
  host: { class: 'gw-search' },
})
export class WorkSearch {
  readonly label = input.required<string>();
  readonly placeholder = input.required<string>();
  readonly query = model.required<string>();
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');

  /** Empties the field and leaves the person in it. */
  clear() {
    const { nativeElement } = this.field();
    nativeElement.value = '';
    this.query.set('');
    nativeElement.focus();
  }
}
