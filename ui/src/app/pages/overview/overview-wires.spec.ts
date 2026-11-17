import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { GwOverviewWires, OverviewWireNode, OverviewWireTrace } from './overview-wires';

@Component({
  imports: [GwOverviewWires],
  template: `
    <div #map data-map-root style="--gw-motion-duration-slow: 280ms">
      <svg gwOverviewWires [mapRoot]="map" [endpoint]="endpoint()" [endpointEnabled]="enabled()"
        [services]="services()" [apps]="apps()" [activeNode]="active()" [trace]="trace()" [scope]="scope()"></svg>
      @if (showService()) { <div data-map-service="warehouse"></div> }
      <div data-map-service="docs-mcp"></div>
      <div data-map-service="paused"></div>
      <div data-map-service="unshared"></div>
      <section data-map-hub>
        <label data-map-endpoint="dev"></label>
        <label data-map-endpoint="prod"></label>
      </section>
      <div data-map-app="claude"></div>
      <div data-map-app="codex"></div>
      <div data-map-app="cursor"></div>
      <div data-map-app="unconfigured"></div>
    </div>`,
})
class WireHost {
  readonly endpoint = signal<string | null>('dev');
  readonly enabled = signal(true);
  readonly services = signal<readonly OverviewWireNode[]>([
    { id: 'warehouse', enabled: true }, { id: 'docs-mcp', enabled: true },
    { id: 'paused', enabled: false }, { id: 'absent', enabled: true },
  ]);
  readonly apps = signal<readonly OverviewWireNode[]>([
    { id: 'claude', enabled: true }, { id: 'codex', enabled: true }, { id: 'cursor', enabled: true, pending: true },
  ]);
  readonly active = signal<string | null>(null);
  readonly trace = signal<OverviewWireTrace | null>(null);
  readonly showService = signal(true);
  readonly scope = signal(0);
}

function rect(x: number, y: number, width: number, height: number): DOMRect {
  return { x, y, width, height, top: y, right: x + width, bottom: y + height, left: x, toJSON: () => ({}) };
}

let desktop = true;
let reduced = false;
let hubHeight = 200;
let frame = 0;
let frames: Map<number, FrameRequestCallback>;
let resizeCallback: ResizeObserverCallback;
let disconnect: ReturnType<typeof vi.fn>;
let observe: ReturnType<typeof vi.fn>;

beforeEach(() => {
  desktop = true;
  reduced = false;
  hubHeight = 200;
  frame = 0;
  frames = new Map();
  disconnect = vi.fn();
  observe = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resizeCallback = callback; }
    observe = observe;
    disconnect = disconnect;
    unobserve = vi.fn();
  });
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: query.includes('reduced-motion') ? reduced : desktop })));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frame, callback);
    return frame;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-map-root')) return rect(100, 50, 1_000, 1_000);
    if (this.hasAttribute('data-map-service')) return rect(120, 150, 200, 60);
    if (this.hasAttribute('data-map-hub')) return rect(120, 450, 960, hubHeight);
    if (this.getAttribute('data-map-endpoint') === 'dev') return rect(400, 470, 200, 160);
    if (this.getAttribute('data-map-endpoint') === 'prod') return rect(640, 470, 200, 160);
    if (this.hasAttribute('data-map-app')) return rect(800, 850, 200, 72);
    return rect(0, 0, 0, 0);
  });
});

afterEach(() => {
  TestBed.resetTestingModule();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function settle(fixture: ComponentFixture<WireHost>): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach((callback) => callback(0));
}

async function render() {
  const fixture = TestBed.createComponent(WireHost);
  document.body.append(fixture.nativeElement);
  await settle(fixture);
  const svg = fixture.nativeElement.querySelector('svg') as SVGSVGElement;
  const path = (key: string) => Array.from(svg.querySelectorAll('path')).find((el) => el.dataset['node'] === key)!;
  return { fixture, host: fixture.componentInstance, svg, path };
}

describe('Overview network wires', () => {
  it('joins visible configured nodes vertically at the selected endpoint column and gateway edges', async () => {
    const { fixture, host, svg, path } = await render();
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('viewBox')).toBe('0 0 1000 1000');
    expect(Array.from(svg.querySelectorAll('path')).map((el) => el.dataset['node'])).toEqual([
      'service:warehouse', 'service:docs-mcp', 'service:paused', 'app:claude', 'app:codex', 'app:cursor',
    ]);
    expect(path('service:warehouse').getAttribute('d')).toBe('M 120 160 C 120 292, 400 268, 400 400');
    expect(path('app:claude').getAttribute('d')).toBe('M 400 600 C 400 710, 800 690, 800 800');
    expect(Array.from(svg.querySelectorAll('.gw-setup-map__network-junction')).map((junction) => [
      junction.getAttribute('cx'), junction.getAttribute('cy'), junction.getAttribute('data-side'),
    ])).toEqual([['400', '400', 'in'], ['400', '600', 'out']]);
    expect(path('service:paused').dataset['muted']).toBe('true');
    expect(path('service:paused').dataset['pending']).toBe('true');
    expect(path('app:cursor').dataset['pending']).toBe('true');
    host.endpoint.set('prod');
    await settle(fixture);
    expect(path('service:warehouse').getAttribute('d')).toBe('M 120 160 C 120 292, 640 268, 640 400');
    expect(path('app:claude').getAttribute('d')).toBe('M 640 600 C 640 710, 800 690, 800 800');
    expect(svg.querySelector('.gw-setup-map__network-junction')?.getAttribute('cx')).toBe('640');
  });

  it('highlights an enabled service and connected app, without implying pending or paused access', async () => {
    const { fixture, host, svg, path } = await render();
    host.active.set('service:warehouse');
    await settle(fixture);
    expect(Array.from(svg.querySelectorAll('[data-active="true"]')).map((el) => el.getAttribute('data-node')))
      .toEqual(['service:warehouse', 'app:claude', 'app:codex']);
    host.active.set('app:claude');
    await settle(fixture);
    expect(Array.from(svg.querySelectorAll('[data-active="true"]')).map((el) => el.getAttribute('data-node')))
      .toEqual(['service:warehouse', 'service:docs-mcp', 'app:claude']);
    expect(path('service:paused').dataset['active']).toBe('false');
    host.enabled.set(false);
    await settle(fixture);
    expect(svg.querySelector('[data-active="true"]')).toBeNull();
    expect(svg.querySelectorAll('path[data-muted="true"]')).toHaveLength(6);
    expect(svg.querySelectorAll('.gw-setup-map__network-junction[data-muted="true"]')).toHaveLength(2);
  });

  it('highlights every accessible native and MCP service when an app also has a single-route example', async () => {
    const { fixture, host, svg } = await render();
    host.active.set('app:claude');
    host.trace.set({ service: 'warehouse', app: 'claude', sequence: 1 });
    await settle(fixture);
    expect(Array.from(svg.querySelectorAll('[data-active="true"]')).map((el) => el.getAttribute('data-node')))
      .toEqual(['service:warehouse', 'service:docs-mcp', 'app:claude']);
    host.trace.set(null);
    host.active.set('app:cursor');
    await settle(fixture);
    expect(svg.querySelector('[data-active="true"]')).toBeNull();
  });

  it('moves the outgoing junction when the gateway band resizes and clears paths without an endpoint', async () => {
    const { fixture, host, svg, path } = await render();
    expect(observe).toHaveBeenCalledWith(fixture.nativeElement.querySelector('[data-map-hub]'));
    hubHeight = 250;
    resizeCallback([], {} as ResizeObserver);
    await settle(fixture);
    expect(path('app:claude').getAttribute('d')).toBe('M 400 650 C 400 732.5, 800 717.5, 800 800');
    expect(svg.querySelector('[data-side="out"]')?.getAttribute('cy')).toBe('650');
    host.endpoint.set(null);
    await settle(fixture);
    expect(svg.childElementCount).toBe(0);
  });

  it('removes filtered paths and clears decorative geometry below the desktop breakpoint', async () => {
    const { fixture, host, svg } = await render();
    host.showService.set(false);
    host.services.set([...host.services()]);
    await settle(fixture);
    expect(svg.querySelector('[data-node="service:warehouse"]')).toBeNull();
    desktop = false;
    window.dispatchEvent(new Event('resize'));
    await settle(fixture);
    expect(svg.childElementCount).toBe(0);
    desktop = true;
    resizeCallback([], {} as ResizeObserver);
    await settle(fixture);
    expect(svg.querySelectorAll('path')).toHaveLength(5);
  });

  it('keeps the requested route static for reduced motion and refuses a paused trace', async () => {
    const { fixture, host, svg } = await render();
    reduced = true;
    host.trace.set({ service: 'warehouse', app: 'claude', sequence: 1 });
    await settle(fixture);
    expect(svg.querySelectorAll('[data-active="true"]')).toHaveLength(2);
    expect(svg.querySelector('animateMotion')).toBeNull();
    host.trace.set({ service: 'paused', app: 'claude', sequence: 2 });
    await settle(fixture);
    expect(svg.querySelector('[data-active="true"]')).toBeNull();
  });

  it('plays a requested example once and only replays after another explicit sequence', async () => {
    const begin = vi.fn();
    Object.defineProperty(SVGElement.prototype, 'beginElement', { value: begin, configurable: true });
    try {
      const { fixture, host, svg } = await render();
      host.trace.set({ service: 'warehouse', app: 'claude', sequence: 1 });
      await settle(fixture);
      const motion = svg.querySelector('animateMotion')!;
      expect(motion.getAttribute('repeatCount')).toBe('1');
      expect(motion.getAttribute('dur')).toBe('1680ms');
      expect(motion.getAttribute('path')).toBe('M 800 800 C 800 690, 400 710, 400 600 L 400 400 C 400 268, 120 292, 120 160');
      expect(begin).toHaveBeenCalledOnce();
      motion.dispatchEvent(new Event('endEvent'));
      expect(svg.querySelector('.gw-setup-map__network-pulse')).toBeNull();
      host.active.set('app:claude');
      await settle(fixture);
      expect(begin).toHaveBeenCalledOnce();
      host.trace.set({ service: 'warehouse', app: 'claude', sequence: 2 });
      await settle(fixture);
      expect(begin).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(SVGElement.prototype, 'beginElement');
    }
  });

  it('enters once per scope, and any other redraw keeps the wires that are drawn', async () => {
    const { fixture, host, svg, path } = await render();
    const root = fixture.nativeElement.querySelector('[data-map-root]') as HTMLElement;
    expect(root.getAttribute('data-enter')).toBe('true');
    const solid = path('service:warehouse');
    expect(solid.getAttribute('pathLength')).toBe('1');
    // A dashed wire keeps its dashes: it never draws itself in.
    expect(path('service:paused').hasAttribute('pathLength')).toBe(false);
    expect(path('app:cursor').hasAttribute('pathLength')).toBe(false);
    // A resize, a highlight or another endpoint without a new scope moves the drawn wires without restarting them.
    hubHeight = 250;
    resizeCallback([], {} as ResizeObserver);
    host.active.set('service:warehouse');
    host.endpoint.set('prod');
    await settle(fixture);
    expect(path('service:warehouse')).toBe(solid);
    expect(solid.getAttribute('d')).toBe('M 120 160 C 120 292, 640 268, 640 400');
    expect(solid.getAttribute('pathLength')).toBe('1');
    // A wire that turns pending drops the attribute at once.
    host.services.set(host.services().map((node) => node.id === 'warehouse' ? { ...node, enabled: false } : node));
    await settle(fixture);
    expect(path('service:warehouse')).toBe(solid);
    expect(solid.dataset['pending']).toBe('true');
    expect(solid.hasAttribute('pathLength')).toBe(false);
    // A new scope draws every wire anew, so each one enters again.
    const docs = path('service:docs-mcp');
    host.scope.set(1);
    await settle(fixture);
    expect(path('service:docs-mcp')).not.toBe(docs);
    expect(path('service:docs-mcp').getAttribute('pathLength')).toBe('1');
    expect(path('service:warehouse').hasAttribute('pathLength')).toBe(false);
    expect(root.getAttribute('data-enter')).toBe('true');
    expect(svg.querySelectorAll('.gw-setup-map__network-junction')).toHaveLength(2);
  });

  it('ends the entrance with its motion, so later wires and dashes are left alone', async () => {
    const { fixture, host, svg } = await render();
    const root = fixture.nativeElement.querySelector('[data-map-root]') as HTMLElement;
    root.style.setProperty('--gw-motion-duration-slow', '5ms');
    host.scope.set(1);
    await settle(fixture);
    expect(root.getAttribute('data-enter')).toBe('true');
    expect(svg.querySelector('path[pathLength]')).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(root.hasAttribute('data-enter')).toBe(false);
    expect(svg.querySelector('path[pathLength]')).toBeNull();
  });

  it('shows the map at once under reduced motion', async () => {
    reduced = true;
    const { fixture, svg } = await render();
    const root = fixture.nativeElement.querySelector('[data-map-root]') as HTMLElement;
    expect(root.hasAttribute('data-enter')).toBe(false);
    expect(svg.querySelectorAll('path')).toHaveLength(6);
    expect(svg.querySelector('path[pathLength]')).toBeNull();
  });

  it('runs dots along a highlighted path in request direction, and nothing at rest', async () => {
    const { fixture, host, svg } = await render();
    const flow = () => Array.from(svg.querySelectorAll('.gw-setup-map__network-flow'));
    expect(flow()).toHaveLength(0);
    host.active.set('service:warehouse');
    await settle(fixture);
    expect(Array.from(svg.querySelectorAll('path[data-active="true"]')).map((el) => el.getAttribute('data-node')))
      .toEqual(['service:warehouse', 'app:claude', 'app:codex']);
    const motions = flow().map((dot) => dot.querySelector('animateMotion')!);
    expect(motions.map((motion) => motion.getAttribute('path'))).toEqual([
      'M 400 400 C 400 268, 120 292, 120 160',
      'M 800 800 C 800 690, 400 710, 400 600',
      'M 800 800 C 800 690, 400 710, 400 600',
    ]);
    // The app's leg first, the service's leg half a turn later: one journey from the app to the service.
    expect(motions.map((motion) => [motion.getAttribute('dur'), motion.getAttribute('repeatCount'), motion.getAttribute('begin')]))
      .toEqual([['1400ms', 'indefinite', '-700ms'], ['1400ms', 'indefinite', '0s'], ['1400ms', 'indefinite', '0s']]);
    // An example request shows its own single marker.
    host.trace.set({ service: 'warehouse', app: 'claude', sequence: 1 });
    await settle(fixture);
    expect(flow()).toHaveLength(0);
    host.trace.set(null);
    await settle(fixture);
    expect(flow()).toHaveLength(3);
    host.active.set(null);
    await settle(fixture);
    expect(flow()).toHaveLength(0);
    reduced = true;
    host.active.set('service:warehouse');
    await settle(fixture);
    expect(svg.querySelectorAll('path[data-active="true"]')).toHaveLength(3);
    expect(flow()).toHaveLength(0);
  });

  it('disconnects observers and cancels a queued frame when the page is destroyed', async () => {
    const { fixture } = await render();
    expect(observe).toHaveBeenCalled();
    window.dispatchEvent(new Event('resize'));
    expect(frames.size).toBe(1);
    fixture.destroy();
    expect(disconnect).toHaveBeenCalled();
    expect(frames.size).toBe(0);
    window.dispatchEvent(new Event('resize'));
    expect(frames.size).toBe(0);
  });
});
