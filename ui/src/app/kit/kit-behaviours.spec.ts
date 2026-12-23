import { Component, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Announcer } from './announcer';
import { COPY_FAILED } from './clipboard';
import { COPIED_MS, GwCopy } from './copy';
import { GwDialog } from './dialog';
import { GwMenu, GwMenuTrigger, MenuPick } from './menu';
import { MenuService } from './menu.service';
import { GwSearchClearButton } from './search';
import { GwSidebarToggle } from './sidebar';
import { GwThemeControl } from './theme';

/**
 * Parity of the kit's behaviours as Angular directives: each test drives the DOM the way a
 * person does (click, keys) and checks the expected accessibility and state attributes.
 */

const key = (el: Element, k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
};

async function render<T>(type: new () => T): Promise<{ fixture: ComponentFixture<T>; el: HTMLElement; host: T }> {
  const fixture = TestBed.createComponent(type);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, host: fixture.componentInstance };
}

const q = <E extends Element = HTMLElement>(root: ParentNode, sel: string) => root.querySelector<E>(sel) as E;

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('shared UI behavior: menus', () => {
  @Component({
    imports: [GwMenu, GwMenuTrigger],
    template: `
      <div class="gw-menu-host">
        <button id="trigger" type="button" aria-haspopup="menu" [gwMenuTrigger]="m"><span data-gw-menu-value>Last 24 hours</span></button>
        <div class="gw-menu" gwMenu #m="gwMenu" id="range" role="menu" hidden (picked)="picks.push($event)">
          <div class="gw-menu__group" role="group">
            <button class="gw-menu__item" type="button" role="menuitemradio" aria-checked="false" data-value="1h"><span class="gw-menu__label">Last hour</span></button>
            <button class="gw-menu__item" type="button" role="menuitemradio" aria-checked="true" data-value="24h"><span class="gw-menu__label">Last 24 hours</span></button>
          </div>
          <button class="gw-menu__item" type="button" role="menuitem" data-value="custom"><span class="gw-menu__label">Custom…</span></button>
        </div>
      </div>
      <p id="outside">outside</p>
    `,
  })
  class Host {
    picks: MenuPick[] = [];
  }

  it('opens on click at the checked item, ↑/↓ wrap, Esc closes and refocuses the trigger', async () => {
    const { el, fixture } = await render(Host);
    const trigger = q(el, '#trigger');
    const panel = q(el, '#range');
    trigger.click();
    fixture.detectChanges();
    expect(panel.hidden).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const items = Array.from(panel.querySelectorAll<HTMLElement>('.gw-menu__item'));
    expect(document.activeElement).toBe(items[1]);
    key(items[1], 'ArrowDown');
    expect(document.activeElement).toBe(items[2]);
    key(items[2], 'ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    key(items[0], 'Escape');
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it('a radio pick checks only itself, names the trigger, reports and closes', async () => {
    const { el, host } = await render(Host);
    q(el, '#trigger').click();
    const items = Array.from(el.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
    items[0].click();
    expect(items.map((i) => i.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(q(el, '[data-gw-menu-value]').textContent).toBe('Last hour');
    expect(host.picks.map((p) => [p.value, p.role])).toEqual([['1h', 'menuitemradio']]);
    expect(q(el, '#range').hidden).toBe(true);
  });

  it('an outside click closes without moving focus', async () => {
    const { el } = await render(Host);
    q(el, '#trigger').click();
    q(el, '#outside').click();
    expect(q(el, '#range').hidden).toBe(true);
  });
});

describe('shared UI behavior: dialogs', () => {
  @Component({
    imports: [GwDialog],
    template: `
      <button id="opener" #opener type="button" (click)="d.open(opener)">Open</button>
      <dialog gwDialog #d="gwDialog" (closed)="closed.push($event)">
        <input id="first" autofocus>
        <button id="delete" type="button" (click)="d.close('delete')">Delete</button>
      </dialog>
    `,
  })
  class Host {
    closed: string[] = [];
    readonly d = viewChild.required<GwDialog>('d');
  }

  it('opens modally with the autofocus field, closes with a value and returns focus to the opener', async () => {
    const { el, host } = await render(Host);
    const opener = q(el, '#opener');
    opener.focus();
    opener.click();
    const dialog = q<HTMLDialogElement>(el, 'dialog');
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.hasAttribute('data-gw-modal')).toBe(true);
    expect(document.activeElement).toBe(q(el, '#first'));
    q(el, '#delete').click();
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(host.closed).toEqual(['delete']);
    expect(document.activeElement).toBe(opener);
  });

  it('a new opening never inherits the last answer', async () => {
    const { el, host } = await render(Host);
    q(el, '#opener').click();
    q(el, '#delete').click();
    host.d().open();
    host.d().close();
    expect(host.closed).toEqual(['delete', '']);
  });

  it('opens a dialog of a toolbar in the shell, away from its button styles, and takes it along when it goes', async () => {
    @Component({
      imports: [GwDialog],
      template: `
        <div class="gw-shell">
          @if (shown()) {
            <div class="toolbar">
              <button id="opener" #opener type="button" (click)="d.open(opener)">Open</button>
              <dialog gwDialog gwDialogInShell #d="gwDialog" (closed)="closed = closed + 1">{{ text() }}</dialog>
            </div>
          }
        </div>
      `,
    })
    class Toolbar {
      readonly shown = signal(true);
      readonly text = signal('one');
      closed = 0;
    }
    const { el, host, fixture } = await render(Toolbar);
    const dialog = q<HTMLDialogElement>(el, 'dialog');
    const opener = q(el, '#opener');
    opener.focus();
    opener.click();
    expect(dialog.open).toBe(true);
    expect(dialog.parentElement).toBe(q(el, '.gw-shell'));
    host.text.set('two');
    fixture.detectChanges();
    expect(dialog.textContent).toBe('two');
    dialog.close();
    expect(host.closed).toBe(1);
    expect(document.activeElement).toBe(opener);
    host.shown.set(false);
    fixture.detectChanges();
    expect(el.querySelector('dialog')).toBeNull();
  });
});

describe('shared UI behavior: copy', () => {
  @Component({
    imports: [GwCopy, GwDialog],
    template: `
      <button id="copy" type="button" gwCopy="gaterook://activity/events/412">Copy link</button>
      <code id="src">sudo chown</code><button id="from" type="button" gwCopyFrom="#src">Copy</button>
      <dialog gwDialog #dlg="gwDialog" id="dlg" aria-label="Token"><code id="token">gwt_live_1</code><button id="in-dialog" type="button" gwCopyFrom="#token">Copy</button></dialog>
    `,
  })
  class Host {
    readonly dlg = viewChild.required<GwDialog>('dlg');
  }

  const clipboardOf = (writeText: (t: string) => Promise<void>) =>
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(document, 'execCommand');
  });

  it('copies the text, shows Copied for a while and announces it', async () => {
    const copied: string[] = [];
    clipboardOf(async (t) => void copied.push(t));
    vi.useFakeTimers();
    const { el } = await render(Host);
    q(el, '#copy').click();
    q(el, '#from').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(copied).toEqual(['gaterook://activity/events/412', 'sudo chown']);
    expect(q(el, '#copy').hasAttribute('data-copied')).toBe(true);
    await vi.advanceTimersByTimeAsync(60);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Copied to clipboard');
    await vi.advanceTimersByTimeAsync(COPIED_MS);
    expect(q(el, '#copy').hasAttribute('data-copied')).toBe(false);
  });

  it('a refused write shows no Copied state and says so', async () => {
    clipboardOf(() => Promise.reject(new DOMException('Document is not focused', 'NotAllowedError')));
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
    vi.useFakeTimers();
    const { el } = await render(Host);
    q(el, '#copy').click();
    await vi.advanceTimersByTimeAsync(60);
    expect(q(el, '#copy').hasAttribute('data-copied')).toBe(false);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(COPY_FAILED);
  });

  it('inside an open modal dialog the fallback copies from the dialog, not from the inert body', async () => {
    // No async clipboard (an old engine or a refused permission): the textarea path must live in the top layer.
    let parent: Element | null = null;
    let selected = '';
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: (cmd: string) => {
        const area = document.activeElement as HTMLTextAreaElement;
        parent = area.parentElement;
        selected = area.value.slice(area.selectionStart, area.selectionEnd);
        return cmd === 'copy';
      },
    });
    vi.useFakeTimers();
    const { el, host } = await render(Host);
    const button = q<HTMLButtonElement>(el, '#in-dialog');
    host.dlg().open(button);
    button.focus();
    button.click();
    await vi.advanceTimersByTimeAsync(60);
    expect(parent).toBe(q(el, '#dlg'));
    expect(selected).toBe('gwt_live_1');
    expect(document.activeElement).toBe(button);
    expect(q(el, '#dlg textarea')).toBeNull();
    expect(button.hasAttribute('data-copied')).toBe(true);
    expect(q(el, '#dlg [role="status"]')?.textContent).toBe('Copied to clipboard');
  });
});

describe('shared UI behavior: announce', () => {
  it('a polite and an assertive message in the same moment are both read', () => {
    vi.useFakeTimers();
    const announcer = TestBed.inject(Announcer);
    announcer.announce('Copied to clipboard');
    vi.advanceTimersByTime(10);
    announcer.announce('sql_execute on dev-db expired, denied automatically', { assertive: true });
    vi.advanceTimersByTime(60);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Copied to clipboard');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('sql_execute on dev-db expired, denied automatically');
    // The same region twice: the later text is the one left in it.
    announcer.announce('Sorted by Name, ascending');
    announcer.announce('Sorted by Name, descending');
    vi.advanceTimersByTime(60);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Sorted by Name, descending');
  });
});

describe('shared UI behavior: small controls', () => {
  @Component({
    imports: [GwSidebarToggle, GwSearchClearButton],
    template: `
      <div class="gw-shell"><button id="side" type="button" gwSidebarToggle>Collapse</button></div>
      <div class="gw-search"><input id="q" class="gw-search__input" value="sql" (input)="typed = $any($event.target).value"><button class="gw-search__clear" type="button">x</button></div>
    `,
  })
  class Host {
    typed = 'sql';
  }

  it('sidebar: collapses the shell and says what the button will do', async () => {
    const { el } = await render(Host);
    q(el, '#side').click();
    expect(q(el, '.gw-shell').hasAttribute('data-collapsed')).toBe(true);
    expect(q(el, '#side').getAttribute('aria-expanded')).toBe('false');
    expect(q(el, '#side').getAttribute('aria-label')).toBe('Expand sidebar');
  });

  it('search clear empties the field, fires input and refocuses', async () => {
    const { el, host } = await render(Host);
    q(el, '.gw-search__clear').click();
    expect(q<HTMLInputElement>(el, '#q').value).toBe('');
    expect(host.typed).toBe('');
    expect(document.activeElement).toBe(q(el, '#q'));
  });
});

describe('shared UI behavior: menus, the rest', () => {
  @Component({
    imports: [GwMenu, GwMenuTrigger],
    template: `
      <div class="gw-menu-host">
        <button id="trigger" type="button" aria-haspopup="menu" [gwMenuTrigger]="m">Columns</button>
        <div class="gw-menu" gwMenu #m="gwMenu" id="cols" role="menu" hidden (picked)="picks.push($event.value)">
          <button class="gw-menu__item" type="button" role="menuitemcheckbox" aria-checked="true" data-value="tool"><span class="gw-menu__label">Tool</span></button>
          <button class="gw-menu__item" type="button" role="menuitemcheckbox" aria-checked="false" data-value="client"><span class="gw-menu__label">Client</span></button>
          <a class="gw-menu__item" id="docs" href="#" data-gw-menu-close>Docs</a>
        </div>
      </div>
      <div class="gw-menu-host">
        <button id="pop" type="button" aria-haspopup="dialog" [gwMenuTrigger]="p">Appearance</button>
        <div class="gw-popover" gwMenu #p="gwMenu" id="popover" role="dialog" hidden><input id="field"></div>
      </div>
      <button id="elsewhere" type="button">Elsewhere</button>
    `,
  })
  class Host {
    picks: string[] = [];
  }

  it('↓ on the trigger opens on the first item, ↑ on the last; nothing opens a popover that way', async () => {
    const { el } = await render(Host);
    const trigger = q(el, '#trigger');
    const items = Array.from(el.querySelectorAll<HTMLElement>('#cols .gw-menu__item'));
    trigger.focus();
    // A checked menuitemcheckbox is where the menu starts.
    key(trigger, 'ArrowDown');
    expect(q(el, '#cols').hidden).toBe(false);
    expect(document.activeElement).toBe(items[0]);
    key(items[0], 'Escape');
    items[0].setAttribute('aria-checked', 'false');
    key(trigger, 'ArrowUp');
    expect(document.activeElement).toBe(items[2]);
    key(items[2], 'Escape');
    const pop = q(el, '#pop');
    expect(key(pop, 'ArrowDown').defaultPrevented).toBe(false);
    expect(q(el, '#popover').hidden).toBe(true);
  });

  it('a menu that grows flips above its trigger, or keeps its side when asked to', async () => {
    const { el } = await render(Host);
    const [trigger, panel] = [q(el, '#trigger'), q(el, '#cols')];
    const menus = TestBed.inject(MenuService);
    let height = 100;
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 500, 100, 28));
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(700);
    vi.spyOn(panel, 'offsetHeight', 'get').mockImplementation(() => height);
    const up = () => panel.classList.contains('gw-menu--up');
    trigger.click();
    expect(up()).toBe(false);
    height = 400;
    menus.place(true);
    expect(up()).toBe(false);
    menus.place();
    expect(up()).toBe(true);
    height = 100;
    menus.place(true);
    expect(up()).toBe(true);
    menus.place();
    expect(up()).toBe(false);
  });

  it('a menuitemcheckbox flips and the menu stays open; data-gw-menu-close closes and refocuses', async () => {
    const { el, host } = await render(Host);
    q(el, '#trigger').click();
    const client = q(el, '[data-value="client"]');
    client.click();
    expect(client.getAttribute('aria-checked')).toBe('true');
    expect(host.picks).toEqual(['client']);
    expect(q(el, '#cols').hidden).toBe(false);
    q(el, '#docs').click();
    expect(q(el, '#cols').hidden).toBe(true);
    expect(document.activeElement).toBe(q(el, '#trigger'));
  });

  it('Tab closes a menu without moving focus back; focus leaving a popover closes it', async () => {
    vi.useFakeTimers();
    const { el } = await render(Host);
    q(el, '#trigger').click();
    const first = q(el, '#cols .gw-menu__item');
    key(first, 'Tab');
    expect(q(el, '#cols').hidden).toBe(true);
    expect(document.activeElement).toBe(first);

    q(el, '#pop').click();
    expect(q(el, '#popover').hidden).toBe(false);
    expect(document.activeElement).toBe(q(el, '#field'));
    q(el, '#elsewhere').focus();
    vi.advanceTimersByTime(1);
    expect(q(el, '#popover').hidden).toBe(true);
  });
});

describe('shared UI behavior: submenus', () => {
  @Component({
    imports: [GwDialog, GwMenu, GwMenuTrigger],
    template: `
      <div class="gw-menu-host">
        <button id="trigger" type="button" aria-haspopup="menu" [gwMenuTrigger]="m">Model</button>
        <div class="gw-menu" gwMenu gwMenuBound #m="gwMenu" id="models" role="menu" hidden (picked)="picks.push($event.value)">
          <p id="note">Models</p>
          <button id="one" class="gw-menu__item" type="button" role="menuitemradio" aria-checked="false" aria-keyshortcuts="1" data-value="one">One</button>
          <button id="two" class="gw-menu__item" type="button" role="menuitemradio" aria-checked="true" aria-keyshortcuts="2" data-value="two">Two</button>
          <button id="effort" class="gw-menu__item" type="button" role="menuitem" data-gw-submenu aria-haspopup="menu" aria-expanded="false" aria-controls="levels">Effort</button>
          <button id="more" class="gw-menu__item" type="button" role="menuitem" data-gw-submenu aria-haspopup="dialog" aria-expanded="false" aria-controls="others">More models</button>
          <button id="fast" class="gw-menu__item" type="button" role="menuitemcheckbox" aria-checked="false" data-value="fast">Fast mode</button>
        </div>
        @if (levels()) {
          <div class="gw-menu" gwMenu gwMenuBound id="levels" role="menu" hidden (picked)="picks.push($event.value)">
            <button id="back" class="gw-menu__item" type="button" role="menuitem" data-gw-menu-back hidden>Models</button>
            <button id="low" class="gw-menu__item" type="button" role="menuitemradio" aria-checked="false" data-value="low">Low</button>
            <button id="high" class="gw-menu__item" type="button" role="menuitemradio" aria-checked="true" data-value="high">High</button>
            <button id="ask" #ask class="gw-menu__item" type="button" role="menuitem" data-value="ask" (click)="d.open(ask)">Ask…</button>
          </div>
        }
        <div class="gw-menu" gwMenu gwMenuBound id="others" role="dialog" hidden (picked)="picks.push($event.value)">
          <button id="models-row" class="gw-menu__item" type="button" data-gw-menu-back hidden>Models</button>
          <input id="search" type="search">
          <button id="three" class="gw-menu__item" type="button" role="option" aria-selected="false" data-value="three">Three</button>
        </div>
      </div>
      <dialog gwDialog #d="gwDialog"><button id="answer" type="button" autofocus (click)="d.close()">Answer</button></dialog>
      <button id="outside" type="button">Outside</button>
    `,
  })
  class Host {
    readonly levels = signal(true);
    readonly picks: string[] = [];
  }

  /** The width of the window. The panels of jsdom have no size, so they fit beside each other in any other one than 0. */
  let width = 1320;
  beforeEach(() => {
    width = 1320;
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockImplementation(() => width);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(900);
    // jsdom has no top layer, and takes a panel that waits for it as hidden.
    for (const [name, display] of [['showPopover', 'block'], ['hidePopover', '']]) {
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        value(this: HTMLElement) { this.style.display = display; },
      });
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ['showPopover', 'hidePopover']) Reflect.deleteProperty(HTMLElement.prototype, name);
  });

  async function opened() {
    const page = await render(Host);
    const by = (id: string) => q(page.el, '#' + id);
    const shown = () => ['models', 'levels', 'others'].filter((id) => page.el.querySelector<HTMLElement>('#' + id)?.hidden === false);
    const at = () => document.activeElement?.id;
    const click = (id: string) => {
      by(id).dispatchEvent(new Event('pointerdown', { bubbles: true }));
      by(id).click();
    };
    /** The mouse comes onto an element, and rests there. */
    const rest = (id: string, ms: number, pointerType = 'mouse') => {
      by(id).dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType }));
      vi.advanceTimersByTime(ms);
    };
    click('trigger');
    return { ...page, by, shown, at, click, rest, press: (k: string, init?: KeyboardEventInit) => key(document.activeElement!, k, init) };
  }

  it('a click opens one at its checked item, and the next one or another item closes it', async () => {
    const { by, shown, at, click } = await opened();
    expect([shown(), at()]).toEqual([['models'], 'two']);
    click('effort');
    expect([shown(), at(), by('effort').getAttribute('aria-expanded')]).toEqual([['models', 'levels'], 'high', 'true']);
    expect(by('trigger').getAttribute('aria-expanded')).toBe('true');
    click('effort');
    expect([shown(), at(), by('effort').getAttribute('aria-expanded')]).toEqual([['models'], 'effort', 'false']);
    click('effort');
    click('more');
    expect([shown(), at()]).toEqual([['models', 'others'], 'search']);
    click('note');
    expect(shown()).toEqual(['models']);
    click('more');
    click('outside');
    expect(shown()).toEqual([]);
    // It opens again without the submenu.
    click('trigger');
    expect(shown()).toEqual(['models']);
    click('effort');
    click('trigger');
    expect([shown(), at()]).toEqual([[], 'trigger']);
  });

  it('a pick closes the whole menu. A switch does not, and the marks stay with the template', async () => {
    const { by, host, shown, at, click } = await opened();
    click('fast');
    click('effort');
    expect(shown()).toEqual(['models', 'levels']);
    click('low');
    expect([shown(), at(), host.picks]).toEqual([[], 'trigger', ['fast', 'low']]);
    expect(['fast', 'low', 'high'].map((id) => by(id).getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
  });

  it('Right Arrow enters it. Left Arrow and Esc lead back to its item, and Tab closes everything', async () => {
    const { shown, at, press } = await opened();
    expect(press('ArrowRight').defaultPrevented).toBe(false);
    press('ArrowDown');
    expect(at()).toBe('effort');
    for (const back of ['ArrowLeft', 'Escape']) {
      expect(press('ArrowRight').defaultPrevented).toBe(true);
      expect([shown(), at()]).toEqual([['models', 'levels'], 'high']);
      press('Home');
      expect(at()).toBe('low');
      expect(press(back).defaultPrevented).toBe(true);
      expect([shown(), at()]).toEqual([['models'], 'effort']);
    }
    // The first menu closes with Esc.
    press('ArrowLeft');
    expect(shown()).toEqual(['models']);
    press('ArrowRight');
    press('Tab');
    expect(shown()).toEqual([]);
    expect(at()).toBe('high');
  });

  it('a digit takes the item that names it, in the menu with the focus', async () => {
    const { host, shown, at, click, press } = await opened();
    const others: [string, KeyboardEventInit?][] = [['3'], ['1', { repeat: true }], ['1', { metaKey: true }], ['1', { ctrlKey: true }], ['1', { altKey: true }]];
    for (const [name, init] of others) expect(press(name, init).defaultPrevented).toBe(false);
    click('effort');
    press('1');
    click('more');
    press('1');
    expect([shown(), at(), host.picks]).toEqual([['models', 'others'], 'search', []]);
    press('Escape');
    expect(press('1').defaultPrevented).toBe(true);
    expect([shown(), at(), host.picks]).toEqual([[], 'trigger', ['one']]);
  });

  it('a search keeps its own keys, and Left Arrow only leads back from the start of its text', async () => {
    const { by, shown, at, click, press } = await opened();
    click('more');
    const field = by('search') as HTMLInputElement;
    field.value = 'opus';
    field.setSelectionRange(2, 2);
    for (const name of ['ArrowLeft', 'ArrowRight', 'Home', 'End', ' ', '1']) expect(press(name).defaultPrevented).toBe(false);
    field.setSelectionRange(0, 0);
    expect(press('ArrowLeft', { repeat: true }).defaultPrevented).toBe(false);
    press('ArrowDown', { isComposing: true });
    press('Escape', { isComposing: true });
    // A key that the page has used moves nothing here.
    const used = (e: KeyboardEvent) => e.preventDefault();
    field.addEventListener('keydown', used);
    press('ArrowDown');
    press('Escape');
    field.removeEventListener('keydown', used);
    expect([shown(), at()]).toEqual([['models', 'others'], 'search']);
    press('ArrowLeft');
    expect([shown(), at()]).toEqual([['models'], 'more']);
  });

  it('a mouse that rests on its item shows it without the focus, which the click then moves in', async () => {
    vi.useFakeTimers();
    const { shown, at, click, press, rest } = await opened();
    rest('effort', 500, 'touch');
    rest('effort', 119);
    expect(shown()).toEqual(['models']);
    vi.advanceTimersByTime(1);
    expect([shown(), at()]).toEqual([['models', 'levels'], 'two']);
    click('effort');
    expect([shown(), at()]).toEqual([['models', 'levels'], 'high']);
    click('effort');
    expect([shown(), at()]).toEqual([['models'], 'effort']);

    // The keys belong to the menu with the focus.
    rest('one', 0);
    rest('effort', 120);
    expect(shown()).toEqual(['models', 'levels']);
    press('ArrowUp');
    expect([shown(), at()]).toEqual([['models'], 'two']);
    rest('one', 0);
    rest('effort', 120);
    press('ArrowDown');
    rest('one', 0);
    rest('effort', 120);
    press('ArrowRight');
    expect([shown(), at()]).toEqual([['models', 'levels'], 'high']);
  });

  it('it stays while the mouse crosses to it, and goes once the mouse rests on another item', async () => {
    vi.useFakeTimers();
    const { shown, at, click, press, rest } = await opened();
    rest('effort', 120);
    rest('more', 200);
    rest('low', 500);
    expect(shown()).toEqual(['models', 'levels']);
    rest('more', 249);
    expect(shown()).toEqual(['models', 'levels']);
    vi.advanceTimersByTime(1);
    expect([shown(), at()]).toEqual([['models', 'others'], 'two']);
    rest('one', 250);
    expect(shown()).toEqual(['models']);
    // Nothing is taken from somebody who is in it with the keyboard.
    click('effort');
    press('ArrowUp');
    rest('one', 500);
    expect([shown(), at()]).toEqual([['models', 'levels'], 'low']);
    // The mouse leaves the window, or the menu closes.
    press('Escape');
    rest('more', 0);
    document.documentElement.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
    vi.advanceTimersByTime(500);
    expect(shown()).toEqual(['models']);
    rest('effort', 0);
    press('Escape');
    vi.advanceTimersByTime(500);
    expect(shown()).toEqual([]);
  });

  it('it covers the menu where neither side has room: only for a click, with an item that leads back', async () => {
    vi.useFakeTimers();
    width = 0;
    const { by, shown, at, click, rest } = await opened();
    rest('effort', 500);
    expect(shown()).toEqual(['models']);
    click('effort');
    expect([shown(), at(), by('back').hidden]).toEqual([['models', 'levels'], 'high', false]);
    click('back');
    expect([shown(), at()]).toEqual([['models'], 'effort']);
    width = 1320;
    click('effort');
    expect(by('back').hidden).toBe(true);
  });

  it('it stands beside its item and keeps its place while a search shortens it', async () => {
    const { by, click } = await opened();
    const size = (id: string, box: { width: number; height: number }) => {
      Object.defineProperty(by(id), 'offsetWidth', { configurable: true, get: () => box.width });
      Object.defineProperty(by(id), 'offsetHeight', { configurable: true, get: () => Math.max(box.height, parseFloat(by(id).style.minHeight) || 0) });
      return box;
    };
    const place = () => (['left', 'top', 'minHeight'] as const).map((name) => by('others').style[name]);
    vi.spyOn(by('trigger'), 'getBoundingClientRect').mockReturnValue(new DOMRect(600, 860, 80, 28));
    vi.spyOn(by('models'), 'getBoundingClientRect').mockReturnValue(new DOMRect(600, 556, 240, 300));
    vi.spyOn(by('more'), 'getBoundingClientRect').mockReturnValue(new DOMRect(604, 760, 232, 32));
    size('models', { width: 240, height: 300 });
    const list = size('others', { width: 320, height: 400 });
    const menus = TestBed.inject(MenuService);
    click('more');
    menus.place();
    // The menu opened upward, so the lower edges are in line: 760 + 32 - 400.
    expect([by('models').style.top, ...place()]).toEqual(['556px', '844px', '392px', '400px']);
    list.height = 90;
    menus.place();
    expect(place()).toEqual(['844px', '392px', '400px']);
    // Another size of the window measures it again. Without room on the right it stands on the left.
    width = 1100;
    window.dispatchEvent(new Event('resize'));
    expect(place()).toEqual(['276px', '702px', '90px']);
  });

  it('one that leaves the page gives the focus back to its item, and the menu keeps the keys', async () => {
    const { fixture, host, shown, at, click, press } = await opened();
    click('effort');
    host.levels.set(false);
    fixture.detectChanges();
    expect([shown(), at()]).toEqual([['models'], 'effort']);
    press('ArrowUp');
    expect(at()).toBe('two');
    // A focused item that went leaves the focus nowhere.
    q(document.body, '#two').remove();
    expect(document.activeElement).toBe(document.body);
    press('ArrowDown');
    expect(at()).toBe('one');
    press('Escape');
    expect([shown(), at()]).toEqual([[], 'trigger']);
  });

  it('a dialog that opens from it returns the focus to the button of the menu', async () => {
    const { shown, at, click } = await opened();
    click('effort');
    click('ask');
    expect([shown(), at()]).toEqual([[], 'answer']);
    click('answer');
    expect(at()).toBe('trigger');
  });

  it('a search that loses the focus takes the menu along, but not when only its edge was pressed', async () => {
    vi.useFakeTimers();
    const { by, shown, click } = await opened();
    click('more');
    by('search').blur();
    vi.advanceTimersByTime(0);
    expect(shown()).toEqual(['models', 'others']);
    by('search').focus();
    by('outside').focus();
    vi.advanceTimersByTime(0);
    expect(shown()).toEqual([]);
  });
});

describe('shared UI behavior: dialog guard and backdrop', () => {
  @Component({
    imports: [GwDialog],
    template: `
      <dialog gwDialog id="guarded" gwDialogStatic [gwDialogGuard]="true">
        <form method="dialog"><input id="stored" type="checkbox" required><button type="submit" autofocus>Done</button></form>
      </dialog>
      <dialog gwDialog #plain="gwDialog" id="plain">Plain</dialog>
      <dialog gwDialog #fixed="gwDialog" id="fixed" gwDialogStatic>Static</dialog>
    `,
  })
  class Host {
    readonly plain = viewChild.required<GwDialog>('plain');
    readonly fixed = viewChild.required<GwDialog>('fixed');
  }

  it('a guarded dialog cancels Esc while its form is invalid, and lets it through once valid', async () => {
    const { el, fixture } = await render(Host);
    const guarded = q<HTMLDialogElement>(el, '#guarded');
    guarded.showModal();
    fixture.detectChanges();
    expect(guarded.hasAttribute('data-gw-static')).toBe(true);
    const esc = new Event('cancel', { cancelable: true });
    guarded.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    q<HTMLInputElement>(el, '#stored').checked = true;
    const again = new Event('cancel', { cancelable: true });
    guarded.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
  });

  it('a backdrop click closes a dialog, but not a static (form) one', async () => {
    const { el, host } = await render(Host);
    const outside = { bubbles: true, clientX: 5, clientY: 5 };
    host.plain().open();
    const plain = q<HTMLDialogElement>(el, '#plain');
    plain.getBoundingClientRect = () => ({ left: 100, right: 400, top: 100, bottom: 300 }) as DOMRect;
    plain.dispatchEvent(new MouseEvent('click', outside));
    expect(plain.hasAttribute('open')).toBe(false);

    host.fixed().open();
    const fixed = q<HTMLDialogElement>(el, '#fixed');
    fixed.getBoundingClientRect = () => ({ left: 100, right: 400, top: 100, bottom: 300 }) as DOMRect;
    fixed.dispatchEvent(new MouseEvent('click', outside));
    expect(fixed.hasAttribute('open')).toBe(true);
  });
});

describe('shared UI behavior: theme and contrast radios', () => {
  @Component({
    imports: [GwThemeControl],
    template: `
      <form id="a" method="dialog"><input type="radio" name="gw-theme" value="system"><input type="radio" name="gw-theme" value="dark"><input type="radio" name="gw-contrast" value="more"></form>
      <form id="b" method="dialog"><input type="radio" name="gw-theme" value="system"><input type="radio" name="gw-theme" value="dark"></form>
    `,
  })
  class Host {}

  afterEach(() => delete window.gwTheme);

  it('radios start from theme-boot, a pick sets it, every control on the page follows', async () => {
    let state: { theme: string; contrast: string } = { theme: 'system', contrast: 'system' };
    const sets: object[] = [];
    window.gwTheme = {
      get: () => ({ theme: state.theme, contrast: state.contrast, resolved: { theme: 'light', contrast: 'normal' } }) as never,
      set: (next) => {
        sets.push(next);
        state = { ...state, ...next };
        window.dispatchEvent(new Event('gw-theme-change'));
      },
    };
    const { el, fixture } = await render(Host);
    const radios = (form: string) => Array.from(el.querySelectorAll<HTMLInputElement>(`#${form} input[name="gw-theme"]`));
    expect(radios('a').map((r) => r.checked)).toEqual([true, false]);
    radios('a')[1].checked = true;
    radios('a')[1].dispatchEvent(new Event('change', { bubbles: true }));
    fixture.detectChanges();
    expect(sets).toEqual([{ theme: 'dark' }]);
    expect(radios('b').map((r) => r.checked)).toEqual([false, true]);
    const more = q<HTMLInputElement>(el, 'input[name="gw-contrast"]');
    more.checked = true;
    more.dispatchEvent(new Event('change', { bubbles: true }));
    expect(sets.at(-1)).toEqual({ contrast: 'more' });
  });
});
