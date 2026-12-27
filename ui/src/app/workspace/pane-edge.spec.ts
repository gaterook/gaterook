import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaneEdge } from './pane-edge';

@Component({
  imports: [PaneEdge],
  template: `<div class="studio-desk">
    <nav id="task-list" style="min-inline-size: 256px"></nav>
    <div gwPaneEdge="list"></div>
    <main>
      <div class="studio-chat" style="min-inline-size: 320px"></div>
      @if (panel()) {
        <div gwPaneEdge="details"></div>
        <aside id="details" style="min-inline-size: 256px"></aside>
      }
    </main>
  </div>`,
})
class Window {
  readonly panel = signal(true);
}

describe('An edge beside the conversation', () => {
  let room: number;
  let observed: Set<() => void>;
  beforeEach(() => {
    localStorage.clear();
    room = 1384;
    observed = new Set();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly tell: () => void) {}
        observe() {
          observed.add(this.tell);
        }
        disconnect() {
          observed.delete(this.tell);
        }
      },
    );
  });
  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  function open() {
    const fixture = TestBed.createComponent(Window);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const desk = host.querySelector<HTMLElement>('.studio-desk')!;
    const own = (name: string, usual: number) => parseInt(desk.style.getPropertyValue(name), 10) || usual;
    // The styles keep the least width of each part, and the conversation gets the rest.
    const widths = () => {
      const side = host.querySelector('#details') ? 256 : 0;
      const list = Math.max(256, Math.min(own('--studio-list', 352), room - 320 - side));
      const details = side && Math.max(256, Math.min(own('--studio-details', 296), room - list - 320));
      return { list, details, chat: room - list - details };
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const { list, details, chat } = widths();
      const width = this.id === 'task-list' ? list : this.id === 'details' ? details : this.matches('.studio-chat') ? chat : 0;
      return { width } as DOMRect;
    });
    const settle = () => {
      fixture.detectChanges();
      for (const tell of observed) tell();
      fixture.detectChanges();
    };
    settle();
    const edge = (name: string) => {
      const element = host.querySelector<HTMLElement>(`[data-edge="${name}"]`)!;
      element.setPointerCapture = vi.fn();
      const send = (event: Event) => {
        element.dispatchEvent(event);
        settle();
        return event.defaultPrevented;
      };
      const pointer = (type: string, clientX: number, button = 0) =>
        send(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button }), { pointerId: 1 }));
      return {
        element,
        pointer,
        drag(by: number) {
          pointer('pointerdown', 500);
          pointer('pointermove', 500 + by / 2);
          pointer('pointermove', 500 + by);
          pointer('lostpointercapture', 500 + by);
        },
        key: (key: string, init: object = {}) => send(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })),
        double: () => send(new MouseEvent('dblclick', { bubbles: true })),
        range: () => ['valuemin', 'valuenow', 'valuemax'].map((name) => Number(element.getAttribute('aria-' + name))),
      };
    };
    return { ...{ fixture, desk, widths, settle, edge } };
  }
  const kept = () => [localStorage.getItem('gw-list-width'), localStorage.getItem('gw-details-width')];

  it('follows the pointer as far as the conversation can give, and each side keeps its width', () => {
    const { edge, widths } = open();
    const [list, details] = [edge('list'), edge('details')];
    expect(list.range()).toEqual([256, 352, 768]);
    list.drag(60);
    expect(widths()).toEqual({ list: 412, details: 296, chat: 676 });
    expect(list.element.getAttribute('aria-valuetext')).toBe('412 pixels');
    // The one on the right grows to the left.
    details.drag(-44);
    expect(widths()).toEqual({ list: 412, details: 340, chat: 632 });
    expect(kept()).toEqual(['412', '340']);
    list.drag(5000);
    expect(widths()).toEqual({ list: 724, details: 340, chat: 320 });
    details.drag(5000);
    expect(widths().details).toBe(256);
    list.drag(-5000);
    expect(widths().list).toBe(256);
  });

  it('needs a press of the main button, and a press alone changes nothing', () => {
    const { edge, widths } = open();
    const list = edge('list');
    list.pointer('pointermove', 900);
    list.pointer('pointerdown', 500, 2);
    list.pointer('pointermove', 900);
    list.pointer('pointerdown', 500);
    list.pointer('lostpointercapture', 500);
    expect(widths().list).toBe(352);
    expect(kept()).toEqual([null, null]);
  });

  it('moves with the keyboard, and Enter or a double click bring the usual width back', () => {
    const { edge, widths, desk } = open();
    const [list, details] = [edge('list'), edge('details')];
    for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft']) expect(list.key(key)).toBe(true);
    expect(widths().list).toBe(368);
    details.key('ArrowLeft');
    expect(widths().details).toBe(312);
    list.key('End');
    expect(widths().chat).toBe(320);
    list.key('Home');
    expect(widths().list).toBe(256);
    expect(list.key('Tab')).toBe(false);
    expect(list.key('ArrowRight', { metaKey: true })).toBe(false);
    list.key('Enter');
    details.double();
    expect(widths()).toEqual({ list: 352, details: 296, chat: 736 });
    expect(desk.style.length).toBe(0);
    expect(kept()).toEqual([null, null]);
  });

  it('stays there for another task and after a restart, and a small window only borrows the room', () => {
    localStorage.setItem('gw-list-width', '500');
    localStorage.setItem('gw-details-width', '400');
    const { fixture, edge, widths, settle } = open();
    expect(widths()).toEqual({ list: 500, details: 400, chat: 484 });
    fixture.componentInstance.panel.set(false);
    settle();
    expect(widths().details).toBe(0);
    fixture.componentInstance.panel.set(true);
    settle();
    expect(widths().details).toBe(400);
    room = 900;
    settle();
    expect(edge('list').range()).toEqual([256, 324, 324]);
    expect(kept()).toEqual(['500', '400']);
    room = 1384;
    settle();
    expect(edge('list').range()[1]).toBe(500);
  });
});
