import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../workspace/icons';
import { GwToasts, Toasts } from './toast';

describe('Toasts', () => {
  let fixture: ComponentFixture<GwToasts>;
  let toasts: Toasts;
  let region: HTMLElement;
  const titles = () => {
    fixture.detectChanges();
    return Array.from(region.querySelectorAll('.gw-toast__title'), (t) => t.textContent);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    fixture = TestBed.createComponent(GwToasts);
    region = fixture.nativeElement;
    document.body.append(region);
    toasts = TestBed.inject(Toasts);
    fixture.detectChanges();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it('shows the last three changes and takes each one away after a while', () => {
    expect(region.getAttribute('aria-live')).toBe('polite');
    for (const n of [1, 2, 3, 4]) toasts.report('Saved ' + n);
    expect(titles()).toEqual(['Saved 2', 'Saved 3', 'Saved 4']);
    vi.advanceTimersByTime(14_000);
    toasts.report('Saved 5');
    expect(titles()).toEqual(['Saved 3', 'Saved 4', 'Saved 5']);
    vi.advanceTimersByTime(1000);
    expect(titles()).toEqual(['Saved 5']);
    vi.advanceTimersByTime(14_000);
    expect(titles()).toEqual([]);
  });
  it('takes back what it says on a press', () => {
    const run = vi.fn();
    toasts.report('Entry deleted', 'Docker', 'success', { label: 'Undo', run });
    titles();
    region.querySelector<HTMLButtonElement>('.gw-toast__actions button')!.click();
    expect(run).toHaveBeenCalledOnce();
    expect(titles()).toEqual([]);
  });
  it('says what the news is about, and whether they are good', () => {
    toasts.report('Dev test passed', 'Show the refund reason');
    toasts.report('Dev test failed', 'Retry refunds', 'warning');
    titles();
    const shown = Array.from(region.querySelectorAll('.gw-toast'));
    expect(shown.map((t) => t.querySelector('.gw-toast__body')?.textContent)).toEqual([
      'Show the refund reason',
      'Retry refunds',
    ]);
    expect(shown.map((t) => t.className)).toEqual([
      'gw-toast gw-toast--success',
      'gw-toast gw-toast--warning',
    ]);
  });
  it('leads to what the news is about, and leaves with that', () => {
    toasts.report('Created PAY-400', 'Retry failed webhooks', 'success', { href: '#task/b.10004', label: 'Open' });
    toasts.report('Saved');
    titles();
    const links = region.querySelectorAll('a');
    expect(Array.from(links, (a) => [a.textContent, a.getAttribute('href')])).toEqual([['Open', '#task/b.10004']]);
    links[0].addEventListener('click', (e) => e.preventDefault());
    links[0].click();
    expect(titles()).toEqual(['Saved']);
  });
  it('leaves at once when the person dismisses it', () => {
    toasts.report('First');
    toasts.report('Second');
    titles();
    region.querySelector<HTMLButtonElement>('[aria-label="Dismiss notification"]')!.click();
    expect(titles()).toEqual(['Second']);
  });
  it('waits while the pointer or the focus is on it', () => {
    toasts.report('Saved');
    titles();
    const toast = region.querySelector<HTMLElement>('.gw-toast')!;
    vi.advanceTimersByTime(6000);
    toast.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(60_000);
    expect(titles()).toEqual(['Saved']);
    toast.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(8900);
    expect(titles()).toEqual(['Saved']);
    vi.advanceTimersByTime(100);
    expect(titles()).toEqual([]);
  });
  it('comes along into an open dialog and back out of it', () => {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    dialog.dataset['gwModal'] = '';
    document.body.append(dialog);
    toasts.report('Saved');
    fixture.detectChanges();
    TestBed.tick();
    expect(region.parentElement).toBe(dialog);
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
    expect(region.parentElement).toBe(document.body);
    expect(titles()).toEqual(['Saved']);
  });
  it('waits behind a dialog that opens later, and its time goes on', () => {
    const shown = () => {
      titles();
      TestBed.tick();
      fixture.detectChanges();
      return Array.from(region.querySelectorAll('.gw-toast:not([hidden])'), (t) =>
        t.textContent!.trim(),
      );
    };
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    // What a browser does, which jsdom does not.
    const open = () => {
      dialog.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState: 'open' }));
      dialog.setAttribute('open', '');
      dialog.dataset['gwModal'] = '';
      dialog.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    };
    const close = () => {
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
    };
    toasts.report('Before');
    expect(shown()).toEqual(['Before']);
    region.querySelector('.gw-toast')!.dispatchEvent(new MouseEvent('mouseenter'));
    open();
    expect(region.parentElement).toBe(dialog);
    expect(shown()).toEqual([]);
    toasts.report('Inside');
    expect(shown()).toEqual(['Inside']);
    close();
    expect(region.parentElement).toBe(document.body);
    expect(shown()).toEqual(['Before', 'Inside']);
    // Another opening of the same dialog is a new decision.
    open();
    expect(shown()).toEqual([]);
    vi.advanceTimersByTime(15_000);
    close();
    expect(shown()).toEqual([]);
  });
});
