import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TaskWorkspaceResize } from './task-workspace-resize';

@Component({
  imports: [TaskWorkspaceResize],
  template: `<div class="gw-split--workspace">
    <section class="gw-split__list" style="min-inline-size: 224px"></section>
    <div gwTaskWorkspaceResize="list" class="work-list-resize"></div>
    <section class="gw-split__detail" style="min-inline-size: 320px"></section>
    @if (selected()) {
      <div gwTaskWorkspaceResize="inspector" class="work-inspector-resize"></div>
      <aside class="work-inspector" style="min-inline-size: 256px"></aside>
    }
  </div>`,
})
class Host {
  readonly selected = signal(true);
}

type Side = 'list' | 'inspector';
const listKey = 'gw-task-list-width';
const inspectorKey = 'gw-task-inspector-width';
let width: number;
let observers: Set<() => void>;

// jsdom has no layout engine. Give the directives the rendered rectangles of each viewport mode.
function renderedWidth(element: HTMLElement): number {
  const grid = element.closest<HTMLElement>('.gw-split--workspace');
  if (!grid) return 0;
  if (element === grid) return width;
  const desktop = width >= 960 && !!grid.querySelector('.work-inspector');
  const single = width < 640;
  const details = !desktop && grid.dataset['pane'] === 'details';
  const listPref = parseFloat(grid.style.getPropertyValue('--work-list-width')) || 288;
  const inspectorPref = parseFloat(grid.style.getPropertyValue('--work-inspector-width')) || 360;
  const gutters = desktop ? 24 : 12;
  const list = Math.max(224, Math.min(listPref, width - gutters - 320 - (desktop ? 256 : 0)));
  const rest = width - list - gutters;
  const inspector = desktop ? Math.max(256, Math.min(inspectorPref, rest - 320)) : details ? rest : 0;
  switch (element.className) {
    case 'gw-split__list': return single ? 0 : list;
    case 'work-list-resize': return single ? 0 : 12;
    case 'work-inspector-resize': return desktop ? 12 : 0;
    case 'work-inspector': return inspector;
    case 'gw-split__detail': return details ? 0 : single ? width : rest - inspector;
    default: return 0;
  }
}

beforeEach(() => {
  localStorage.removeItem(listKey);
  localStorage.removeItem(inspectorKey);
  width = 1280;
  observers = new Set();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) {}
    observe() { observers.add(this.callback); }
    disconnect() { observers.delete(this.callback); }
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, renderedWidth(this), 600);
  });
});

afterEach(() => {
  localStorage.removeItem(listKey);
  localStorage.removeItem(inspectorKey);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render() {
  const fixture = TestBed.createComponent(Host);
  fixture.detectChanges();
  await fixture.whenStable();
  const grid: HTMLElement = fixture.nativeElement.querySelector('.gw-split--workspace');
  const handle = (side: Side) => {
    const el = grid.querySelector<HTMLElement>('.work-' + side + '-resize')!;
    const capture = vi.fn();
    Object.assign(el, { setPointerCapture: capture, hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
    return {
      el, capture,
      value: () => grid.style.getPropertyValue('--work-' + side + '-width'),
      pointer: (type: string, clientX: number, pointerId = 1) =>
        el.dispatchEvent(new PointerEvent(type, { clientX, pointerId, isPrimary: true, bubbles: true, cancelable: true })),
      key: (key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    };
  };
  const layout = () => {
    for (const resize of [...observers]) resize();
    fixture.detectChanges();
  };
  layout();
  return { fixture, grid, list: handle('list'), inspector: handle('inspector'), layout };
}

it('captures a right drag, reserves both gutters and a readable chat, and restores its preference on remount', async () => {
  const { fixture, grid, inspector, list, layout } = await render();
  inspector.pointer('pointerdown', 900);
  expect(inspector.capture).toHaveBeenCalledWith(1);
  expect(grid.getAttribute('data-inspector-resizing')).toBe('inspector');
  inspector.pointer('pointermove', 400, 2);
  expect(inspector.value()).toBe('');
  inspector.pointer('pointermove', 400);
  expect(inspector.value()).toBe('648px');
  expect(localStorage.getItem(inspectorKey)).toBeNull();
  inspector.pointer('pointerup', 400);
  expect(grid.hasAttribute('data-inspector-resizing')).toBe(false);
  expect(localStorage.getItem(inspectorKey)).toBe('648');
  expect(list.value()).toBe('');
  width = 1080;
  layout();
  expect(inspector.el.getAttribute('aria-valuemax')).toBe('448');
  expect(inspector.el.getAttribute('aria-valuenow')).toBe('448');
  expect(localStorage.getItem(inspectorKey)).toBe('648');
  fixture.destroy();
  width = 1400;
  expect((await render()).inspector.value()).toBe('648px');
});

it('drags the left handle to the right, ignores a second capture and restores saved widths on cancellation', async () => {
  localStorage.setItem(listKey, '300');
  localStorage.setItem(inspectorKey, '440');
  const { grid, list, inspector } = await render();
  list.pointer('pointerdown', 300);
  expect(grid.getAttribute('data-inspector-resizing')).toBe('list');
  inspector.pointer('pointerdown', 800, 2);
  expect(inspector.capture).not.toHaveBeenCalled();
  list.pointer('pointermove', 800);
  expect(list.value()).toBe('496px');
  expect(inspector.value()).toBe('440px');
  list.pointer('pointercancel', 800);
  expect(list.value()).toBe('300px');
  expect(localStorage.getItem(listKey)).toBe('300');
  expect(grid.hasAttribute('data-inspector-resizing')).toBe(false);
  list.pointer('pointerdown', 300);
  list.pointer('pointerup', 380);
  expect(localStorage.getItem(listKey)).toBe('380');
  expect(localStorage.getItem(inspectorKey)).toBe('440');
});

it('moves each separator in the physical arrow direction and resets only the selected preference', async () => {
  const { list, inspector, fixture } = await render();
  list.key('ArrowLeft');
  expect(list.value()).toBe('256px');
  list.key('ArrowRight');
  expect(list.value()).toBe('288px');
  inspector.key('ArrowLeft');
  expect(inspector.value()).toBe('392px');
  inspector.key('ArrowRight');
  expect(inspector.value()).toBe('360px');
  list.key('End');
  expect(list.value()).toBe('576px');
  list.key('Home');
  expect(list.value()).toBe('224px');
  inspector.key('End');
  expect(inspector.value()).toBe('712px');
  inspector.key('Home');
  expect(inspector.value()).toBe('256px');
  fixture.detectChanges();
  expect(list.el.getAttribute('aria-valuetext')).toBe('224 pixels');
  expect(inspector.el.getAttribute('aria-valuetext')).toBe('256 pixels');
  list.key('Enter');
  expect(list.value()).toBe('');
  expect(inspector.value()).toBe('256px');
  list.key('ArrowRight');
  inspector.el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  expect(inspector.value()).toBe('');
  expect(list.value()).toBe('320px');
  list.el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  expect(list.value()).toBe('');
});

it('clamps both saved widths as the window narrows and restores them when it widens', async () => {
  localStorage.setItem(listKey, '560');
  localStorage.setItem(inspectorKey, '440');
  const { list, inspector, layout } = await render();
  width = 960;
  layout();
  expect(list.el.getAttribute('aria-valuenow')).toBe('360');
  expect(inspector.el.getAttribute('aria-valuenow')).toBe('256');
  width = 640;
  layout();
  expect(list.el.getAttribute('aria-valuenow')).toBe('308');
  expect(inspector.el.hasAttribute('aria-valuenow')).toBe(false);
  width = 639;
  layout();
  list.key('Home');
  inspector.key('End');
  expect(list.el.hasAttribute('aria-valuenow')).toBe(false);
  expect(localStorage.getItem(listKey)).toBe('560');
  expect(localStorage.getItem(inspectorKey)).toBe('440');
  width = 1500;
  layout();
  expect(list.el.getAttribute('aria-valuenow')).toBe('560');
  expect(inspector.el.getAttribute('aria-valuenow')).toBe('440');
});

it('lets the left handle resize next to the chat or Details in the two-pane layout', async () => {
  width = 764;
  const { grid, list, inspector, layout } = await render();
  expect(list.el.getAttribute('aria-valuemax')).toBe('432');
  list.key('End');
  expect(grid.querySelector('.gw-split__detail')!.getBoundingClientRect().width).toBe(320);
  grid.dataset['pane'] = 'details';
  grid.querySelector<HTMLElement>('.work-inspector')!.style.minInlineSize = '320px';
  layout();
  expect(list.el.getAttribute('aria-valuemax')).toBe('432');
  expect(grid.querySelector('.work-inspector')!.getBoundingClientRect().width).toBe(320);
  list.key('Home');
  expect(list.value()).toBe('224px');
  inspector.key('ArrowLeft');
  expect(inspector.value()).toBe('');
});

it('updates the available width when the inspector is removed or the first task opens', async () => {
  const { fixture, list } = await render();
  fixture.componentInstance.selected.set(false);
  fixture.detectChanges();
  await fixture.whenStable();
  list.key('End');
  expect(list.value()).toBe('948px');
  fixture.componentInstance.selected.set(true);
  fixture.detectChanges();
  await fixture.whenStable();
  list.key('End');
  expect(list.value()).toBe('680px');
});
