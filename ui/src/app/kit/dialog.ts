import { DOCUMENT, Directive, ElementRef, Injector, OnDestroy, afterNextRender, booleanAttribute, inject, input, output, signal } from '@angular/core';
import { MenuService } from './menu.service';

/** A click beside a dialog: the event target is the <dialog> itself, outside its box. */
export function besideDialog(e: MouseEvent, dialog: HTMLDialogElement): boolean {
  if (e.target !== dialog || !dialog.open) return false;
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

/**
 * `<dialog class="gw-dialog" gwDialog #d="gwDialog">` and `<dialog class="gw-drawer" gwDialog>`: `open()` calls
 * `showModal()` (focus trap, Esc, inert page, top layer); the initial focus is the markup's `autofocus` (first field,
 * or Cancel in a confirmation). On close, focus returns to the opener, or to the menu's trigger when the opener was a
 * menu item. A backdrop click closes it unless it is `gwDialogStatic` (forms) or guarded.
 *
 * `gwDialogGuard`: Esc and the backdrop can't close it while its form is invalid.
 */
@Directive({
  selector: 'dialog[gwDialog]',
  exportAs: 'gwDialog',
  host: {
    '[attr.data-gw-static]': 'gwDialogStatic() || gwDialogGuard() ? "" : null',
    '(close)': 'onClose()',
    '(cancel)': 'onCancel($event)',
    '(click)': 'onClick($event)',
  },
})
export class GwDialog implements OnDestroy {
  readonly element: HTMLDialogElement = inject(ElementRef<HTMLDialogElement>).nativeElement;
  private readonly doc = inject(DOCUMENT);
  private readonly menus = inject(MenuService);
  private readonly injector = inject(Injector);
  /** Where focus goes back to on close. */
  returnTo: HTMLElement | null = null;

  readonly gwDialogStatic = input(false, { transform: booleanAttribute });
  readonly gwDialogGuard = input(false, { transform: booleanAttribute });
  /**
   * For a dialog written inside a toolbar or a pane that styles its own buttons: it opens as a child of the
   * shell, where those styles do not reach it.
   */
  readonly gwDialogInShell = input(false, { transform: booleanAttribute });
  /** The close value (`returnValue`): `''` for Cancel and Esc. */
  readonly closed = output<string>();
  readonly opened = output<void>();

  readonly isOpen = signal(false);

  ngOnDestroy(): void {
    // Angular removes only what is still inside the component.
    if (this.gwDialogInShell()) this.element.remove();
  }

  /** Opens the dialog modally; `opener` is where focus returns (default: the focused element). */
  open(opener?: HTMLElement | null): void {
    if (this.element.open || typeof this.element.showModal !== 'function') return;
    const from = opener ?? (this.doc.activeElement instanceof HTMLElement ? this.doc.activeElement : null);
    this.returnTo = this.returnTarget(from);
    this.menus.close(false);
    // A dialog keeps its last returnValue across openings, and Esc closes without one: start from "" (Cancel), so
    // an earlier "allow" or "delete" never answers this opening.
    this.element.returnValue = '';
    if (this.gwDialogInShell()) this.element.closest('.gw-shell')?.append(this.element);
    this.element.showModal();
    this.element.setAttribute('data-gw-modal', '');
    this.isOpen.set(true);
    this.opened.emit();
  }

  /**
   * Opens once the content the caller just changed has rendered (a dialog about "this row": set the row, then open),
   * so the markup's `autofocus` inside that content gets the initial focus.
   */
  openAfterRender(opener?: HTMLElement | null): void {
    const from = opener ?? (this.doc.activeElement instanceof HTMLElement ? this.doc.activeElement : null);
    afterNextRender(() => this.open(from), { injector: this.injector });
  }

  close(value = ''): void {
    if (this.element.open) this.element.close(value);
  }

  protected onClose(): void {
    this.element.removeAttribute('data-gw-modal');
    this.isOpen.set(false);
    const back = this.returnTo;
    this.returnTo = null;
    const now = this.doc.activeElement;
    if (back && back.isConnected && (!now || now === this.doc.body || this.element.contains(now))) back.focus();
    this.closed.emit(this.element.returnValue);
  }

  protected onCancel(e: Event): void {
    if (!this.gwDialogGuard()) return;
    const form = this.element.querySelector('form');
    if (form && !form.checkValidity()) {
      e.preventDefault();
      form.reportValidity();
    }
  }

  protected onClick(e: MouseEvent): void {
    if (!this.gwDialogStatic() && !this.gwDialogGuard() && besideDialog(e, this.element)) this.close('');
  }

  /** The opener, or the trigger of the open menu the opener sat in (that item is hidden once the menu closes). */
  private returnTarget(opener: HTMLElement | null): HTMLElement | null {
    const m = this.menus.current;
    if (opener && m && m.panel.contains(opener)) return m.trigger;
    return opener;
  }
}
