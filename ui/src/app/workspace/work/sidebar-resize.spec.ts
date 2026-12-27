import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarResize } from './sidebar-resize';

@Component({
  imports: [SidebarResize],
  template: `<div class="gw-shell"><div class="gw-sidebar" id="gw-sidebar"><div gwSidebarResize></div></div></div>`,
})
class Frame {}

describe('The edge of the sidebar', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
  });
  function show() {
    const fixture = TestBed.createComponent(Frame);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    fixture.detectChanges();
    const edge = host.querySelector<HTMLElement>('[role="separator"]')!;
    edge.setPointerCapture = vi.fn();
    vi.spyOn(host.querySelector('.gw-sidebar')!, 'getBoundingClientRect').mockReturnValue({ left: 10 } as DOMRect);
    const send = (type: string, init: object = {}) => {
      const event = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }), { pointerId: 1 });
      edge.dispatchEvent(event);
      fixture.detectChanges();
    };
    const press = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      edge.dispatchEvent(event);
      fixture.detectChanges();
      return event.defaultPrevented;
    };
    const width = () => [
      edge.getAttribute('aria-valuenow'),
      host.querySelector<HTMLElement>('.gw-shell')!.style.getPropertyValue('--studio-sidebar'),
    ];
    return { send, press, width };
  }

  it('follows the pointer between its bounds, and a double click brings the first width back', () => {
    const { send, width } = show();
    // Without a press nothing moves, and the styles of the kit say the first width.
    send('pointermove', { clientX: 360 });
    expect(width()).toEqual(['288', '']);
    send('pointerdown', { button: 0 });
    send('pointermove', { clientX: 360 });
    expect(width()).toEqual(['350', '350px']);
    send('pointermove', { clientX: 900 });
    expect(width()[0]).toBe('400');
    send('pointermove', { clientX: 20 });
    expect(width()[0]).toBe('240');
    send('lostpointercapture');
    send('pointermove', { clientX: 360 });
    expect(width()[0]).toBe('240');
    send('dblclick');
    expect(width()).toEqual(['288', '288px']);
  });

  it('moves with the keyboard and stays there after a restart', () => {
    const first = show();
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft']) expect(first.press(key)).toBe(true);
    expect(first.width()[0]).toBe('304');
    expect(first.press('Tab')).toBe(false);
    first.press('End');
    TestBed.resetTestingModule();
    const next = show();
    expect(next.width()).toEqual(['400', '400px']);
    next.press('Enter');
    expect(next.width()[0]).toBe('288');
    next.press('Home');
    expect(next.width()[0]).toBe('240');
  });
});
