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
    vi.advanceTimersByTime(9000);
    toasts.report('Saved 5');
    expect(titles()).toEqual(['Saved 3', 'Saved 4', 'Saved 5']);
    vi.advanceTimersByTime(1000);
    expect(titles()).toEqual(['Saved 5']);
    vi.advanceTimersByTime(9000);
    expect(titles()).toEqual([]);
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
    vi.advanceTimersByTime(3900);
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
});
