import { Directive, ElementRef, OnDestroy, booleanAttribute, inject, input, output } from '@angular/core';
import { MenuService } from './menu.service';

/** What a pick in a menu or listbox was: the item element and its value (`data-value`, else its label). */
export interface MenuPick {
  readonly item: HTMLElement;
  readonly value: string;
  readonly role: string | null;
}

/**
 * The panel of a `gw-menu-host`: `<div class="gw-menu" gwMenu #m="gwMenu" id="m-dev" role="menu" hidden>` (or a
 * `gw-popover` with `role="dialog"`). For selections inside it, an `option` / `menuitemradio` becomes the
 * only selected one of its group and its label goes into the trigger's `[data-gw-menu-value]`, a
 * `menuitemcheckbox` flips, a `menuitem` or `[data-gw-menu-close]` closes and refocuses the trigger.
 *
 * A submenu is another panel of the same host. The item that opens it is a `<button class="gw-menu__item"
 * role="menuitem" data-gw-submenu aria-haspopup="menu" aria-expanded="false" aria-controls="…">` with a chevron at its
 * end. The first item of the submenu leads back: `data-gw-menu-back` and `hidden`.
 */
@Directive({
  selector: '[gwMenu]',
  exportAs: 'gwMenu',
  host: { '(click)': 'onClick($event)' },
})
export class GwMenu implements OnDestroy {
  private readonly menus = inject(MenuService);
  readonly element: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;

  /** The template binds which items are selected. A pick is then only reported, and a refused one leaves no mark. */
  readonly gwMenuBound = input(false, { transform: booleanAttribute });
  /** Fires for every pick (option, menuitemradio, menuitemcheckbox, menuitem) before the menu closes. */
  readonly picked = output<MenuPick>();

  get open(): boolean {
    return this.menus.isOpen(this.element);
  }

  close(returnFocus = true): void {
    if (this.open) this.menus.close(returnFocus);
  }

  /** A panel that leaves the page would stay the open one, and take the keys and the focus with it. */
  ngOnDestroy(): void {
    this.menus.drop(this.element);
  }

  protected onClick(e: MouseEvent): void {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || !this.open || this.menus.press(this.element, target)) return;
    if (target.closest('[aria-disabled="true"]')) {
      e.preventDefault();
      return;
    }
    if (target.closest('[data-gw-menu-close]')) {
      this.menus.close(true);
      return;
    }
    const check = target.closest<HTMLElement>('[role="menuitemcheckbox"]');
    if (check && this.element.contains(check)) {
      if (!this.gwMenuBound()) check.setAttribute('aria-checked', String(check.getAttribute('aria-checked') !== 'true'));
      this.picked.emit({ item: check, value: valueOf(check), role: 'menuitemcheckbox' });
      return;
    }
    const item = target.closest<HTMLElement>('[role="option"], [role="menuitemradio"]');
    if (item && this.element.contains(item)) {
      if (!this.gwMenuBound()) {
        const group = item.closest('[role="listbox"],[role="group"],.gw-menu') ?? this.element;
        const attr = item.getAttribute('role') === 'option' ? 'aria-selected' : 'aria-checked';
        group.querySelectorAll(`[${attr}]`).forEach((i) => i.setAttribute(attr, 'false'));
        item.setAttribute(attr, 'true');
        const slot = this.menus.current?.trigger.querySelector('[data-gw-menu-value]');
        if (slot) setText(slot, labelOf(item));
      }
      this.picked.emit({ item, value: valueOf(item), role: item.getAttribute('role') });
      this.menus.close(true);
      return;
    }
    const plain = target.closest<HTMLElement>('[role="menuitem"]');
    if (plain && this.element.contains(plain)) {
      this.picked.emit({ item: plain, value: valueOf(plain), role: 'menuitem' });
      this.menus.close(true);
    }
  }
}

/**
 * The trigger, a direct child of `.gw-menu-host`: `<button [gwMenuTrigger]="m" aria-haspopup="menu" aria-controls="…"
 * aria-expanded="false">`. Click / Enter / Space toggle; ↑/↓ open on the last / first item (not for popovers).
 */
@Directive({
  selector: '[gwMenuTrigger]',
  host: {
    '[attr.aria-expanded]': 'expanded()',
    '[attr.aria-controls]': 'gwMenuTrigger().element.id || null',
    '(click)': 'onClick($event)',
    '(keydown)': 'onKeydown($event)',
  },
})
export class GwMenuTrigger implements OnDestroy {
  private readonly menus = inject(MenuService);
  private readonly element: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;

  readonly gwMenuTrigger = input.required<GwMenu>();

  protected expanded(): string {
    return String(this.menus.isOpen(this.gwMenuTrigger().element));
  }

  protected onClick(e: MouseEvent): void {
    e.preventDefault();
    this.menus.toggle(this.element, this.gwMenuTrigger().element);
  }

  /** A trigger that leaves the page takes its open panel along: nothing else would close it. */
  ngOnDestroy(): void {
    if (this.menus.trigger === this.element) this.menus.close(false);
  }

  protected onKeydown(e: KeyboardEvent): void {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && this.element.getAttribute('aria-haspopup') !== 'dialog') {
      e.preventDefault();
      this.menus.openFor(this.element, this.gwMenuTrigger().element, e.key === 'ArrowUp');
    }
  }
}

function labelOf(item: HTMLElement): string {
  return (item.querySelector('.gw-menu__label') ?? item).textContent?.trim() ?? '';
}

function valueOf(item: HTMLElement): string {
  return item.getAttribute('data-value') ?? labelOf(item);
}

/** Sets a text slot without replacing the Text node Angular may be bound to. */
export function setText(el: Element, text: string): void {
  if (el.childNodes.length === 1 && el.firstChild?.nodeType === Node.TEXT_NODE) el.firstChild.nodeValue = text;
  else el.textContent = text;
}
