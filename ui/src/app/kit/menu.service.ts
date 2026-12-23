import { DOCUMENT, Injectable, inject, signal } from '@angular/core';

/** Space between a trigger and its panel, = --gw-space-1 (the kit's CSS gap). */
const MENU_GAP = 4;
/** A mouse rests this long on an item before its submenu shows. */
const REST_SHOW_MS = 120;
/** The submenu stays this long once the mouse rests on another item, so that it can cross to it on a slant. */
const REST_HIDE_MS = 250;

const ITEM_SELECTOR = '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"],.gw-menu__item';
/** An item that opens a submenu: the panel that its `aria-controls` names, in the same host. */
const SUBMENU_SELECTOR = '[data-gw-submenu]:not(:disabled):not([aria-disabled="true"])';
/** The first item of a submenu. It leads back, and shows only while the submenu covers its menu. */
const BACK_SELECTOR = '[data-gw-menu-back]';
const TEXT_SELECTOR = 'input:not([type="checkbox"],[type="radio"],[type="button"]),textarea,select,[contenteditable]';

interface OpenMenu {
  readonly trigger: HTMLElement;
  readonly panel: HTMLElement;
  /** The menu that this submenu belongs to. Its trigger is one of the items there. */
  readonly parent: OpenMenu | null;
  /** A resting mouse shows it, and the focus is still in the menu. */
  peek: boolean;
  /** It opened above its trigger. Its submenus then keep the lower edges in line. */
  up: boolean;
  /** It lies over its menu, for want of room beside it. */
  covers: boolean;
  /** The most it has needed so far. A search that shortens the list moves nothing. */
  height: number;
}

/**
 * The one open menu or popover: at most one at a time, opened by click / Enter / Space or
 * ↑/↓ on its trigger (never on hover or focus), placed in the top layer (Popover API `popover="manual"`) under its
 * trigger from the trigger's rect so a scrolling table or a dialog body never clips it, flipped above
 * (`gw-menu--up` / `gw-popover--up`) when there is more room there, and following scroll and resize. Esc closes and
 * refocuses the trigger, Tab or an outside click closes it. Inside, ↑/↓ wrap, Home / End jump, and a digit takes the
 * item that names it in `aria-keyshortcuts`.
 *
 * A submenu opens beside its item: on the right, else on the left, else over the menu. Click / Enter / Space / → enter
 * it, ← and Esc lead back to the item. It is the only panel that a resting mouse shows too, without moving the focus.
 *
 * Why not CDK Overlay: its pane lives in `<body>`, which is inert under a modal `<dialog>`; the
 * kit keeps the panel inside its host and lifts it with the Popover API instead.
 */
@Injectable({ providedIn: 'root' })
export class MenuService {
  private readonly doc = inject(DOCUMENT);
  /** The innermost panel. A signal so `aria-expanded` bindings follow it; the attribute is also set directly. */
  private readonly openSignal = signal<OpenMenu | null>(null);
  private listening = false;
  /** The item that the mouse came to last, and what happens once it has rested there. */
  private rested: Element | null = null;
  private resting?: ReturnType<typeof setTimeout>;
  /** The person used a key last, so they are where the focus is. */
  private byKey = false;

  private get open(): OpenMenu | null {
    return this.openSignal();
  }

  private set open(value: OpenMenu | null) {
    this.openSignal.set(value);
  }

  /** The innermost open panel. */
  get current(): Pick<OpenMenu, 'trigger' | 'panel'> | null {
    return this.openSignal();
  }

  /** The button of the open menu, also while one of its submenus is open. */
  get trigger(): HTMLElement | null {
    let m = this.open;
    while (m?.parent) m = m.parent;
    return m?.trigger ?? null;
  }

  isOpen(panel: HTMLElement): boolean {
    for (let m = this.openSignal(); m; m = m.parent) if (m.panel === panel) return true;
    return false;
  }

  /** Whether an element is in the open menu or in one of its submenus. */
  holds(el: EventTarget | null): boolean {
    return !!this.menuOf(el);
  }

  private menuOf(el: EventTarget | null): OpenMenu | null {
    let m = this.open;
    while (m && !(el instanceof Node && m.panel.contains(el))) m = m.parent;
    return m;
  }

  /** Opens a panel. Comboboxes retain DOM focus in their input and use aria-activedescendant. */
  openFor(trigger: HTMLElement, panel: HTMLElement, focusLast = false, retainFocus = false): void {
    this.listen();
    this.close(false);
    const m = this.show(trigger, panel);
    if (!retainFocus) this.enter(m, focusLast);
  }

  /** Opens the submenu of an item. A resting mouse only shows it, and covering the menu takes a click. */
  private openSubmenu(item: HTMLElement, parent: OpenMenu, peek = false): void {
    const panel = this.doc.getElementById(item.getAttribute('aria-controls') ?? '');
    if (!panel) return;
    clearTimeout(this.resting);
    const m = this.show(item, panel, parent);
    m.peek = peek;
    if (!peek) this.enter(m);
    else if (m.covers) this.closeTop();
  }

  private show(trigger: HTMLElement, panel: HTMLElement, parent: OpenMenu | null = null): OpenMenu {
    const m: OpenMenu = { trigger, panel, parent, peek: false, up: false, covers: false, height: 0 };
    panel.hidden = false;
    if (typeof panel.showPopover === 'function') {
      panel.setAttribute('popover', 'manual');
      try {
        panel.showPopover();
      } catch {
        panel.removeAttribute('popover');
      }
    }
    trigger.setAttribute('aria-expanded', 'true');
    this.open = m;
    this.place();
    return m;
  }

  private enter(m: OpenMenu, focusLast = false): void {
    m.peek = false;
    const { panel, trigger } = m;
    const items = MenuService.items(panel).filter((i) => !i.matches(BACK_SELECTOR));
    const selected = items.find(
      (i) => i.getAttribute('aria-selected') === 'true' || i.getAttribute('aria-checked') === 'true',
    );
    // A popover starts at its CHECKED radio (Appearance: the current theme), else its first field.
    const target =
      trigger.getAttribute('aria-haspopup') === 'dialog'
        ? (panel.querySelector<HTMLElement>(
            `input[type="radio"]:checked, input:not([type="radio"]):not([type="hidden"]), select, textarea, button:not(${BACK_SELECTOR}), [tabindex]:not([tabindex="-1"])`,
          ) ?? panel.querySelector<HTMLElement>("input,select,textarea,button,[tabindex]:not([tabindex='-1'])"))
        : (selected ?? (focusLast ? items[items.length - 1] : items[0]));
    target?.focus();
  }

  /** Closes the open menu with its submenus; `returnFocus` puts the keyboard back on its trigger. */
  close(returnFocus: boolean): void {
    const { trigger } = this;
    while (this.open) this.closeTop();
    if (returnFocus) trigger?.focus();
  }

  /** Closes the innermost panel, which leads from a submenu back to its item. */
  private closeTop(returnFocus = false): void {
    const m = this.open;
    if (!m) return;
    this.open = m.parent;
    if (m.panel.hasAttribute('popover')) {
      try {
        m.panel.hidePopover();
      } catch {
        // already hidden
      }
      m.panel.removeAttribute('popover');
    }
    const { style } = m.panel;
    style.top = style.left = style.minWidth = style.minHeight = style.maxHeight = '';
    m.panel.classList.remove('gw-menu--up', 'gw-popover--up');
    m.panel.hidden = true;
    m.trigger.setAttribute('aria-expanded', 'false');
    if (!m.parent) this.stopResting();
    if (returnFocus) m.trigger.focus();
  }

  toggle(trigger: HTMLElement, panel: HTMLElement): void {
    if (this.trigger === trigger) this.close(true);
    else this.openFor(trigger, panel);
  }

  /** A panel that leaves the page, for example with a change in the background. The focus it had goes to its trigger. */
  drop(panel: HTMLElement): void {
    const { activeElement, body } = this.doc;
    const lost = !activeElement || activeElement === body || panel.contains(activeElement);
    while (this.isOpen(panel)) this.closeTop(lost);
  }

  /** A click that is outside the open panels and their trigger closes them (without moving focus). */
  closeIfOutside(target: EventTarget | null): void {
    if (!this.open || !(target instanceof Node)) return;
    if (!this.holds(target) && !this.trigger?.contains(target)) this.close(false);
  }

  /** A click in a panel opens, enters or leaves a submenu. False means that the click is for the item itself. */
  press(panel: HTMLElement, target: Element): boolean {
    const menu = this.menuOf(panel);
    if (!menu) return false;
    menu.peek = false;
    if (this.open !== menu) {
      while (this.open?.parent !== menu) this.closeTop();
      const { open: submenu } = this;
      const own = submenu.trigger.contains(target);
      // The mouse showed it on the way to this click, which moves the focus in. The next one closes it.
      if (own && submenu.peek) this.enter(submenu);
      else this.closeTop(own);
      if (own) return true;
    }
    const item = target.closest<HTMLElement>(SUBMENU_SELECTOR);
    if (item) this.openSubmenu(item, menu);
    else if (menu.parent && target.closest(BACK_SELECTOR)) this.closeTop(true);
    else return false;
    return true;
  }

  /** Keyboard inside the open panel: ↑/↓ wrap, Home / End; Esc closes; Tab leaves (menus, not popovers). */
  onKeydown(e: KeyboardEvent): void {
    const top = this.open;
    // The panel's own control has used the key, or an input method still composes with it.
    if (!top || e.defaultPrevented || e.isComposing) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    // A focused item can go with a change in the background. The keys stay with the menu.
    const menu = this.menuOf(target) ?? (target === this.doc.body ? top : null);
    const typing = !!target?.matches(TEXT_SELECTOR);
    const plain = !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey;
    const shortcut =
      menu && plain && !typing && /^\d$/.test(e.key)
        ? MenuService.items(menu.panel).find((i) => i.getAttribute('aria-keyshortcuts') === e.key)
        : undefined;
    if (menu && menu !== top) {
      // The mouse shows a submenu, but the keys belong to the menu that has the focus.
      if (!shortcut && !/^(Arrow\w+|Home|End|Escape|Tab)$/.test(e.key)) return;
      if (e.key === 'ArrowRight' && top.trigger === target) {
        e.preventDefault();
        this.enter(top);
        return;
      }
      while (this.open !== menu) this.closeTop();
    }
    if (shortcut) {
      e.preventDefault();
      shortcut.click();
      return;
    }
    const m = this.open!;
    if (e.key === 'ArrowRight' && menu && target?.matches(SUBMENU_SELECTOR)) {
      e.preventDefault();
      this.openSubmenu(target, m);
      return;
    }
    // In a search field, Left Arrow first crosses the text.
    const leaves =
      e.key === 'ArrowLeft' && m.parent && !(typing && (e.repeat || (target as HTMLInputElement).selectionEnd));
    if (e.key === 'Escape' || leaves) {
      e.preventDefault();
      this.closeTop(true);
      return;
    }
    if (e.key === 'Tab' && m.trigger.getAttribute('aria-haspopup') !== 'dialog') {
      this.close(false);
      return;
    }
    if (!menu || (typing && (e.key === 'Home' || e.key === 'End'))) return;
    const items = MenuService.items(m.panel);
    const i = items.indexOf(this.doc.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    if (e.key === 'ArrowDown') next = items[(i + 1) % items.length];
    if (e.key === 'ArrowUp') next = items[(i > 0 ? i : items.length) - 1];
    if (e.key === 'Home') next = items[0];
    if (e.key === 'End') next = items[items.length - 1];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  }

  /** Items in DOM order: natively disabled and hidden ones are skipped, aria-disabled ones stay (their reason reads). */
  static items(panel: HTMLElement): HTMLElement[] {
    return Array.from(panel.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).filter(
      (el) => !(el as HTMLButtonElement).disabled && isRendered(el),
    );
  }

  /**
   * Places the open panels again: the menu under (or above) its trigger, a submenu beside its item, all inside the
   * viewport and scrolled as they were. `keepSide` spares a menu that grows a jump.
   */
  place(keepSide = false): void {
    this.placeAbove(null, keepSide);
  }

  private placeAbove(menu: OpenMenu | null, keepSide = false): void {
    const levels: OpenMenu[] = [];
    for (let m = this.open; m && m !== menu; m = m.parent) levels.unshift(m);
    for (const m of levels) {
      const scrolled = [m.panel, ...m.panel.querySelectorAll('[role="listbox"]')].map((el) => [el, el.scrollTop] as const);
      if (m.parent) this.placeSubmenu(m, m.parent);
      else this.placeMenu(m, keepSide);
      for (const [el, top] of scrolled) if (top) el.scrollTop = top;
    }
  }

  private placeMenu(m: OpenMenu, keepSide: boolean): void {
    const { panel, trigger } = m;
    const upClass = panel.classList.contains('gw-popover') ? 'gw-popover--up' : 'gw-menu--up';
    const r = trigger.getBoundingClientRect();
    const vw = this.doc.documentElement.clientWidth;
    const vh = this.doc.documentElement.clientHeight;
    const wasUp = panel.classList.contains(upClass);
    panel.classList.remove(upClass);
    panel.style.maxHeight = '';
    let h = panel.offsetHeight;
    const w = panel.offsetWidth;
    const below = vh - r.bottom - 2 * MENU_GAP;
    const above = r.top - 2 * MENU_GAP;
    m.up = keepSide ? wasUp : h > below && above > below;
    panel.classList.toggle(upClass, m.up);
    if (!panel.hasAttribute('popover')) return; // absolute fallback: the --up class flips it
    const room = m.up ? above : below;
    if (h > room) {
      panel.style.maxHeight = `${Math.max(room, 0)}px`;
      h = panel.offsetHeight;
    }
    const rtl = getComputedStyle(panel).direction === 'rtl';
    const atEnd = panel.classList.contains('gw-menu--right') || panel.classList.contains('gw-popover--right');
    let left = atEnd !== rtl ? r.right - w : r.left;
    left = Math.max(MENU_GAP, Math.min(left, vw - w - MENU_GAP));
    panel.style.left = `${left}px`;
    panel.style.top = `${m.up ? r.top - MENU_GAP - h : r.bottom + MENU_GAP}px`;
  }

  /** Beside its item with the upper edges in line, or the lower ones when the menu opened upward. */
  private placeSubmenu(m: OpenMenu, parent: OpenMenu): void {
    const { panel, trigger } = m;
    const menu = parent.panel;
    const vw = this.doc.documentElement.clientWidth;
    const vh = this.doc.documentElement.clientHeight;
    const back = panel.querySelector<HTMLElement>(BACK_SELECTOR);
    m.up = parent.up;
    panel.style.minWidth = panel.style.minHeight = panel.style.maxHeight = '';
    if (back) back.hidden = true;
    const w = panel.offsetWidth;
    // The menu may still be sliding in: its own style says where it comes to rest.
    const left = parseFloat(menu.style.left) || 0;
    let top = parseFloat(menu.style.top) || 0;
    const right = left + menu.offsetWidth;
    let x = right + w + 2 * MENU_GAP <= vw ? right + MENU_GAP : left - w - MENU_GAP;
    let h = menu.offsetHeight;
    m.covers = !panel.hasAttribute('popover') || x < MENU_GAP;
    if (m.covers) {
      if (back) back.hidden = false;
      panel.style.minWidth = `${menu.offsetWidth}px`;
      m.height = Math.max(m.height, h);
      x = left;
    } else {
      const item = trigger.getBoundingClientRect();
      top += item.top - menu.getBoundingClientRect().top;
      h = item.height;
    }
    if (!panel.hasAttribute('popover')) return; // absolute fallback: in the menu's own place
    const room = vh - 2 * MENU_GAP;
    m.height = Math.max(m.height, panel.offsetHeight);
    panel.style.minHeight = `${Math.min(m.height, room)}px`;
    if (panel.offsetHeight > room) panel.style.maxHeight = `${room}px`;
    const y = m.up ? top + h - panel.offsetHeight : top;
    panel.style.left = `${Math.max(MENU_GAP, Math.min(x, vw - panel.offsetWidth - MENU_GAP))}px`;
    panel.style.top = `${Math.max(MENU_GAP, Math.min(y, vh - panel.offsetHeight - MENU_GAP))}px`;
  }

  /**
   * A mouse that rests on an item shows its submenu, and one that rests on another item puts it away. Nothing is taken
   * from somebody who is in the submenu with the keyboard.
   */
  private onPointerMove(e: PointerEvent): void {
    if (!this.open || e.pointerType !== 'mouse') return;
    const item = e.target instanceof Element ? e.target.closest<HTMLElement>('.gw-menu__item') : null;
    if (item === this.rested) return;
    this.stopResting();
    this.rested = item;
    const menu = this.menuOf(item);
    if (!item || !menu) return;
    let shown: OpenMenu | null = this.open;
    while (shown && shown !== menu && shown.parent !== menu) shown = shown.parent;
    const shows = item.matches(SUBMENU_SELECTOR);
    if (shown === menu ? !shows : shown?.trigger === item) return;
    this.resting = setTimeout(
      () => {
        const at = this.menuOf(this.doc.activeElement);
        if (this.menuOf(item) !== menu || (this.byKey && at && at !== menu)) return;
        while (this.open !== menu) this.closeTop(at !== menu);
        if (shows) this.openSubmenu(item, menu, true);
      },
      shown === menu ? REST_SHOW_MS : REST_HIDE_MS,
    );
  }

  private readonly stopResting = (): void => {
    clearTimeout(this.resting);
    this.rested = null;
  };

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    const win = this.doc.defaultView;
    // A panel's own scroll moves only the submenus beside its items.
    const follow = (e?: Event): void => this.placeAbove(this.menuOf(e?.target ?? null));
    win?.addEventListener('scroll', follow, true);
    win?.addEventListener('resize', () => {
      for (let m = this.open; m; m = m.parent) m.height = 0;
      follow();
    });
    // Before the click reaches its target, which can put away the panel it stands in.
    this.doc.addEventListener('click', (e) => this.closeIfOutside(e.target), true);
    this.doc.addEventListener('keydown', (e) => this.onKeydown(e));
    this.doc.addEventListener('keydown', () => (this.byKey = true), true);
    this.doc.addEventListener('pointerdown', () => (this.byKey = false), true);
    // Outside the templates: a mouse that only moves must not check the page for changes.
    this.doc.addEventListener('pointermove', (e) => this.onPointerMove(e));
    this.doc.documentElement.addEventListener('pointerleave', this.stopResting);
    this.doc.addEventListener('focusout', () => {
      if (this.open?.trigger.getAttribute('aria-haspopup') !== 'dialog') return;
      setTimeout(() => {
        const now = this.open;
        const at = this.doc.activeElement;
        // A press on the edge of a submenu leaves the focus nowhere, and its menu is still there.
        if (now && !this.holds(at) && at !== now.trigger && !(now.parent && at === this.doc.body)) this.close(false);
      }, 0);
    });
  }
}

function isRendered(el: HTMLElement): boolean {
  // jsdom has no layout (offsetParent is always null): treat [hidden] ancestry as the visibility test there.
  if (el.offsetParent !== null) return true;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return !el.closest('[hidden]');
  return getComputedStyle(el).position === 'fixed';
}
