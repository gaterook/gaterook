import { Directive, ElementRef, inject } from '@angular/core';

/**
 * The kit's `.gw-search__clear` button: empties its `.gw-search__input`, fires `input` (so a
 * bound model and filters follow) and puts focus back into the field. Matches the kit's class: no extra markup.
 */
@Directive({ selector: 'button.gw-search__clear', host: { '(click)': 'clear()' } })
export class GwSearchClearButton {
  private readonly el: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;

  clear(): void {
    const input = this.el.closest('.gw-search')?.querySelector<HTMLInputElement>('.gw-search__input');
    if (!input) return;
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
}
