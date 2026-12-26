import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressLink, Linked } from './address-link';
import { workspaceIcons } from './icons';
import { TicketsStore, type Binding, type Issue } from './tickets/tickets-store';

const LONG = 'https://dev.example.org/lab?query=' + '%22a%20OR%20b%22'.repeat(500);
const jira = {
  ...{ id: 'j', provider: 'jira', host: 'example.atlassian.net', account: 'demo', scopes: ['PAY'] },
  ...{ checked: '', pending: false },
} as Binding;
const ticket = {
  ...{ id: 'j.1.9', key: 'PAY-9', revision: 'r1', source: 'jira', scope: 'PAY', title: 'Refunds' },
  ...{ status: 'To Do', phase: 'todo', type: 'Task' },
} as Issue;

describe('A link in a ticket', () => {
  const open = vi.fn();
  const copy = vi.fn();
  beforeEach(async () => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    open.mockReset().mockResolvedValue({ value: { opened: true } });
    copy.mockReset().mockResolvedValue(undefined);
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: [ticket], partial: false } }),
      'link.open': open,
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: copy },
    });
    await TestBed.inject(TicketsStore).refresh();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'clipboard');
    delete window.workspace;
    location.hash = '';
  });

  function show(href: string) {
    const fixture = TestBed.createComponent(AddressLink);
    fixture.componentRef.setInput('href', href);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const link = host.querySelector('a')!;
    const point = (type: string, more: PointerEventInit = {}) =>
      host.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', ...more }));
    const wait = (ms: number) => {
      vi.advanceTimersByTime(ms);
      fixture.detectChanges();
    };
    const card = () => host.querySelector<HTMLElement>('.studio-address-card');
    return { fixture, host, link, point, wait, card };
  }

  it('shows its whole address in a card to a mouse that rests, and copies it', async () => {
    const { host, point, wait, card } = show(LONG);
    point('pointerenter');
    wait(100);
    point('pointerleave');
    wait(1000);
    expect(card()).toBeNull();
    // Somebody who selects text passes links as well.
    point('pointerenter', { buttons: 1 });
    wait(1000);
    expect(card()).toBeNull();

    point('pointerenter');
    wait(300);
    expect(card()!.firstElementChild!.textContent).toBe(LONG);
    // The mouse crosses from the link to its card.
    point('pointerleave');
    wait(100);
    point('pointerenter');
    wait(1000);
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Copy link"]')!;
    button.click();
    await vi.waitFor(() => expect(button.hasAttribute('data-copied')).toBe(true));
    expect(copy).toHaveBeenCalledExactlyOnceWith(LONG);
    point('pointerleave');
    wait(200);
    expect(card()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('shows the card to the keyboard and gives the focus back when it closes', () => {
    const { host, link, wait, card } = show(LONG);
    const visible = vi.spyOn(link, 'matches').mockReturnValue(false);
    link.focus();
    wait(0);
    expect(card()).toBeNull();
    link.blur();
    visible.mockReturnValue(true);
    link.focus();
    wait(0);
    expect(card()).not.toBeNull();
    host.querySelector<HTMLButtonElement>('button')!.focus();
    wait(0);
    expect(card()).not.toBeNull();
    card()!.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState: 'closed' }));
    wait(0);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(link);
    link.blur();
    link.focus();
    wait(0);
    expect(card()).not.toBeNull();
    link.blur();
    wait(0);
    expect(card()).toBeNull();
  });

  it('opens in the browser, or here when it leads to a ticket', async () => {
    const outside = show(LONG);
    expect(outside.link.getAttribute('href')).toBe(LONG);
    expect(outside.link.dataset['externalLink']).toBe('');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    outside.link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({ url: LONG });

    // The core can know a ticket that no list has.
    open.mockResolvedValue({ value: { ticket: 'j.1.12' } });
    show('https://example.atlassian.net/browse/PAY-12').link.click();
    await vi.waitFor(() => expect(location.hash).toBe('#task/j.1.12/issue'));

    open.mockClear();
    const here = show('https://example.atlassian.net/browse/PAY-9?focusedCommentId=7').link;
    expect(here.getAttribute('href')).toBe('#task/j.1.9/issue');
    expect(here.dataset['externalLink']).toBeUndefined();
    here.click();
    expect(open).not.toHaveBeenCalled();
  });

  it('says less than its address and leaves nothing out of the page', () => {
    const visible = (link: HTMLElement) => {
      const copied = link.cloneNode(true) as HTMLElement;
      copied.querySelectorAll('.studio-address__cut').forEach((cut) => cut.replaceWith('…'));
      copied.querySelectorAll('[aria-hidden="true"]').forEach((rest) => rest.remove());
      return copied.textContent;
    };
    const { link } = show(LONG);
    expect(visible(link)).toBe('dev.example.org/lab…');
    expect(link.textContent).toBe(LONG);
    expect(visible(show('https://example.atlassian.net/browse/PAY-9').link)).toBe('PAY-9');
    // Another site can have an address that looks the same.
    expect(visible(show('https://evil.example/browse/PAY-9').link)).toBe(
      'evil.example/browse/PAY-9',
    );
  });

  it('stands in a text without formatting, which stays as it was written', () => {
    const fixture = TestBed.createComponent(Linked);
    fixture.componentRef.setInput('text', 'Two  spaces\n  (https://example.org/a), and more.');
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.textContent).toBe('Two  spaces\n  (https://example.org/a), and more.');
    expect(host.querySelector('a')!.getAttribute('href')).toBe('https://example.org/a');
    fixture.componentRef.setInput('text', '<b>no</b> address');
    fixture.detectChanges();
    expect(host.innerHTML).not.toContain('<a');
    expect(host.textContent).toBe('<b>no</b> address');
  });
});
