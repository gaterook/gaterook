import { DestroyRef, Directive, ElementRef, afterRenderEffect, inject, input } from '@angular/core';

/** A configured node on the selected endpoint, not an inferred connection. */
export interface OverviewWireNode {
  readonly id: string;
  readonly enabled: boolean;
  readonly pending?: boolean;
}

/** Increment sequence when the user explicitly requests the same example again. */
export interface OverviewWireTrace {
  readonly service: string;
  readonly app: string;
  readonly sequence: number;
}

interface WireState {
  readonly root: HTMLElement | null;
  readonly endpoint: string | null;
  readonly endpointEnabled: boolean;
  readonly services: readonly OverviewWireNode[];
  readonly apps: readonly OverviewWireNode[];
  readonly activeNode: string | null;
  readonly trace: OverviewWireTrace | null;
}

interface DrawnWire {
  readonly key: string;
  readonly node: OverviewWireNode;
  readonly path: SVGPathElement;
  readonly request: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** The kit's slow motion step (`--gw-motion-duration-slow`) when the token can't be read. */
const SLOW_MS = 280;

/**
 * Decorative paths for the canonical setup-map network canvas. The real buttons,
 * radios and status text remain the accessible representation of every connection.
 *
 * Put this directive on an SVG directly inside the map and pass the map element.
 * Mark the service/app wrappers with data-map-service / data-map-app, the gateway
 * band with data-map-hub and endpoint labels with data-map-endpoint. Paths join
 * the selected endpoint's column at the top and bottom of the gateway band.
 * Only configured input nodes that are currently rendered receive paths;
 * filtering a node never leaves a phantom connection.
 *
 * Motion has a meaning and an end, and none plays under reduced motion:
 * - the map enters once per scope: on the first draw and whenever `scope` changes (the page changes it when the person
 *   selects another endpoint and when the map's data comes back). `data-enter` on the map lets the cards rise in,
 *   and every solid wire draws itself (`pathLength="1"`) from the services through the hub to the apps. Any other
 *   redraw (a resize, a font that arrives, a switch, a filter) keeps the wires already drawn, so their entrance never
 *   restarts;
 * - while a path is highlighted, dots (`__network-flow`) run along it the way a request travels, from the AI app to
 *   GateRook and on to the service. They illustrate direction; none of them is a call, and an example request (its
 *   own single marker) shows none.
 */
@Directive({
  selector: 'svg[gwOverviewWires]',
  exportAs: 'gwOverviewWires',
  host: { class: 'gw-setup-map__network-wires', 'aria-hidden': 'true', focusable: 'false' },
})
export class GwOverviewWires {
  private readonly svg: SVGSVGElement = inject(ElementRef<SVGSVGElement>).nativeElement;
  private readonly destroyRef = inject(DestroyRef);
  private readonly win = this.svg.ownerDocument.defaultView;

  readonly mapRoot = input<HTMLElement | null>(null);
  readonly endpoint = input<string | null>(null);
  readonly endpointEnabled = input(true);
  readonly services = input<readonly OverviewWireNode[]>([]);
  readonly apps = input<readonly OverviewWireNode[]>([]);
  readonly activeNode = input<string | null>(null);
  readonly trace = input<OverviewWireTrace | null>(null);
  /** A new value plays the entrance again on the next draw. */
  readonly scope = input<unknown>(null);

  private state: WireState | null = null;
  private frame: number | null = null;
  private pulseTimer: ReturnType<typeof setTimeout> | null = null;
  private observer: ResizeObserver | null = null;
  private observed: readonly Element[] = [];
  private destroyed = false;
  private lastAnimatedTrace: string | null = null;
  /** The entrance plays once the map can be drawn for a new scope. */
  private entering = true;
  private lastScope: unknown = undefined;
  private enterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const resize = () => this.schedule();
    const motionPreference = this.win?.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.win?.addEventListener('resize', resize);
    motionPreference?.addEventListener?.('change', resize);
    if (typeof ResizeObserver !== 'undefined') this.observer = new ResizeObserver(resize);
    void this.svg.ownerDocument.fonts?.ready.then(() => this.schedule());
    afterRenderEffect(() => {
      this.state = {
        root: this.mapRoot(), endpoint: this.endpoint(), endpointEnabled: this.endpointEnabled(),
        services: this.services(), apps: this.apps(), activeNode: this.activeNode(), trace: this.trace(),
      };
      const scope = this.scope();
      if (scope !== this.lastScope) {
        if (this.lastScope !== undefined) this.entering = true;
        this.lastScope = scope;
      }
      if (!this.state.trace) this.lastAnimatedTrace = null;
      this.schedule();
    });
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      if (this.frame !== null) this.win?.cancelAnimationFrame(this.frame);
      if (this.enterTimer !== null) clearTimeout(this.enterTimer);
      this.stopPulse();
      this.observer?.disconnect();
      this.win?.removeEventListener('resize', resize);
      motionPreference?.removeEventListener?.('change', resize);
    });
  }

  private schedule(): void {
    if (this.destroyed || this.frame !== null || !this.win) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = null;
      this.draw();
    });
  }

  private draw(): void {
    this.stopPulse();
    const state = this.state;
    if (!state?.root || !this.win) {
      this.svg.replaceChildren();
      return;
    }
    const root = state.root;
    const hub = root.querySelector<HTMLElement>('[data-map-hub]');
    const endpoints = Array.from(root.querySelectorAll<HTMLElement>('[data-map-endpoint]'));
    const port = endpoints.find((el) => el.getAttribute('data-map-endpoint') === state.endpoint);
    const services = this.elements(root, 'data-map-service');
    const apps = this.elements(root, 'data-map-app');
    this.observe([root, ...(hub ? [hub] : []), ...(port ? [port] : []), ...services.values(), ...apps.values()]);
    const desktop = this.win.matchMedia?.('(min-width: 1280px)').matches ?? this.win.innerWidth >= 1280;
    const origin = root.getBoundingClientRect();
    const endpoint = port?.getBoundingClientRect();
    const gateway = hub?.getBoundingClientRect();
    if (!desktop || !endpoint || !gateway || !origin.width || !origin.height || !endpoint.width || !endpoint.height
      || !gateway.width || !gateway.height) {
      this.svg.replaceChildren();
      return;
    }
    // A new scope draws every wire anew, so each one enters. Otherwise a wire that is already drawn keeps its
    // element: a redraw moves it without restarting its entrance.
    if (this.entering) this.svg.replaceChildren();
    const kept = new Map(Array.from(this.svg.querySelectorAll<SVGPathElement>('path'))
      .map((path) => [path.dataset['node'] ?? '', path]));
    const junctions = new Map(Array.from(this.svg.querySelectorAll<SVGCircleElement>('.gw-setup-map__network-junction'))
      .map((junction) => [junction.dataset['side'] ?? '', junction]));
    // Flow dots belong to the highlight, which is rebuilt below.
    Array.from(this.svg.children).forEach((child) => {
      if (child.tagName.toLowerCase() !== 'path' && !child.classList.contains('gw-setup-map__network-junction')) child.remove();
    });
    const motion = !this.reducedMotion();
    this.svg.setAttribute('viewBox', `0 0 ${origin.width} ${origin.height}`);
    const hubX = (endpoint.left + endpoint.right) / 2 - origin.left;
    const hubTop = gateway.top - origin.top;
    const hubBottom = gateway.bottom - origin.top;
    const wires: DrawnWire[] = [];
    let added = false;
    const add = (node: OverviewWireNode, kind: 'service' | 'app', element: HTMLElement | undefined) => {
      if (!element) return;
      const bounds = element.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const service = kind === 'service';
      const nodeX = (bounds.left + bounds.right) / 2 - origin.left;
      const x1 = service ? nodeX : hubX;
      const y1 = service ? bounds.bottom - origin.top : hubBottom;
      const x2 = service ? hubX : nodeX;
      const y2 = service ? hubTop : bounds.top - origin.top;
      const bend = Math.max(0, y2 - y1) * 0.55;
      const key = `${kind}:${node.id}`;
      let path = kept.get(key);
      const fresh = !path;
      if (!path) {
        path = this.svg.ownerDocument.createElementNS(SVG_NS, 'path');
        path.setAttribute('class', 'gw-setup-map__network-path');
        path.dataset['node'] = key;
      }
      kept.delete(key);
      path.setAttribute('d', `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`);
      const muted = !state.endpointEnabled || !node.enabled;
      path.dataset['muted'] = String(muted);
      path.dataset['pending'] = String(muted || !!node.pending);
      // A solid wire draws itself from its start to its end while the map enters; a dashed one keeps its dashes,
      // and reduced motion shows every wire at once.
      if (path.dataset['pending'] === 'true') path.removeAttribute('pathLength');
      else if (fresh && this.entering && motion) path.setAttribute('pathLength', '1');
      if (fresh) {
        this.svg.append(path);
        added = true;
      }
      wires.push({ key, node, path, request: `M ${x2} ${y2} C ${x2} ${y2 - bend}, ${x1} ${y1 + bend}, ${x1} ${y1}` });
    };
    state.services.forEach((node) => add(node, 'service', services.get(node.id)));
    state.apps.forEach((node) => add(node, 'app', apps.get(node.id)));
    // A wire whose node is no longer drawn leaves with it.
    kept.forEach((path) => path.remove());
    const trace = state.trace;
    const traceService = trace ? wires.find((wire) => wire.key === `service:${trace.service}` && wire.node.enabled && !wire.node.pending) : undefined;
    const traceApp = trace ? wires.find((wire) => wire.key === `app:${trace.app}` && wire.node.enabled && !wire.node.pending) : undefined;
    const validTrace = state.endpointEnabled && traceService && traceApp;
    const selected = wires.find((wire) => wire.key === state.activeNode && wire.node.enabled && !wire.node.pending);
    const selectedApp = selected?.key.startsWith('app:');
    wires.forEach((wire) => {
      const related = selected?.key.startsWith('service:')
        ? wire.key.startsWith('app:') && !wire.node.pending
        : selectedApp && wire.key.startsWith('service:');
      // A request example may animate one route while the selected app still
      // highlights every connection it can access through this endpoint.
      const active = validTrace && !selectedApp ? wire === traceService || wire === traceApp : !!selected && (wire === selected || related);
      wire.path.dataset['active'] = String(state.endpointEnabled && wire.node.enabled && !wire.node.pending && active);
    });
    for (const [kind, side, y] of [['service', 'in', hubTop], ['app', 'out', hubBottom]] as const) {
      let junction = junctions.get(side);
      if (!wires.some((wire) => wire.key.startsWith(`${kind}:`))) {
        junction?.remove();
        continue;
      }
      if (!junction) {
        junction = this.svg.ownerDocument.createElementNS(SVG_NS, 'circle');
        junction.setAttribute('class', 'gw-setup-map__network-junction');
        junction.dataset['side'] = side;
        this.svg.append(junction);
      } else if (added) {
        this.svg.append(junction); // stays above a wire that has just been added
      }
      junction.setAttribute('cx', String(hubX));
      junction.setAttribute('cy', String(y));
      junction.dataset['muted'] = String(!state.endpointEnabled);
    }
    if (this.entering) this.enter(root, motion);
    if (trace) {
      if (validTrace) this.animate(trace, traceApp, traceService, root);
    } else if (motion) {
      this.flow(wires, root);
    }
  }

  /**
   * One entrance per scope. The attribute leaves with the motion, so later redraws are immediate and a wire's own
   * dashes are not affected by pathLength.
   */
  private enter(root: HTMLElement, motion: boolean): void {
    this.entering = false;
    if (this.enterTimer !== null) clearTimeout(this.enterTimer);
    this.enterTimer = null;
    if (!motion) {
      root.removeAttribute('data-enter');
      return;
    }
    root.setAttribute('data-enter', 'true');
    this.enterTimer = setTimeout(() => {
      this.enterTimer = null;
      root.removeAttribute('data-enter');
      this.svg.querySelectorAll('path[pathLength]').forEach((path) => path.removeAttribute('pathLength'));
    }, this.slowMs(root) * 4);
  }

  /**
   * Dots along every highlighted path, the way a request travels: the app's leg first, the service's leg half a turn
   * later, so the dots read as one journey.
   */
  private flow(wires: readonly DrawnWire[], root: HTMLElement): void {
    const slow = this.slowMs(root);
    for (const wire of wires) {
      if (wire.path.dataset['active'] !== 'true' || wire.path.dataset['pending'] === 'true') continue;
      const dot = this.svg.ownerDocument.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('class', 'gw-setup-map__network-flow');
      const motion = this.svg.ownerDocument.createElementNS(SVG_NS, 'animateMotion');
      motion.setAttribute('path', wire.request);
      motion.setAttribute('dur', `${slow * 5}ms`);
      motion.setAttribute('repeatCount', 'indefinite');
      motion.setAttribute('begin', wire.key.startsWith('service:') ? `-${slow * 2.5}ms` : '0s');
      dot.append(motion);
      this.svg.append(dot);
    }
  }

  private reducedMotion(): boolean {
    return this.win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  }

  /** `--gw-motion-duration-slow` in milliseconds, whichever unit the token uses. */
  private slowMs(root: HTMLElement): number {
    const token = this.win?.getComputedStyle(root).getPropertyValue('--gw-motion-duration-slow').trim() ?? '';
    const value = parseFloat(token) * (token.endsWith('ms') || !token.endsWith('s') ? 1 : 1_000);
    return Number.isFinite(value) && value > 0 ? value : SLOW_MS;
  }

  private elements(root: HTMLElement, attribute: string): Map<string, HTMLElement> {
    return new Map(Array.from(root.querySelectorAll<HTMLElement>(`[${attribute}]`))
      .map((element) => [element.getAttribute(attribute) ?? '', element]));
  }

  private observe(elements: readonly Element[]): void {
    if (!this.observer || elements.length === this.observed.length && elements.every((el, i) => el === this.observed[i])) return;
    this.observer.disconnect();
    elements.forEach((el) => this.observer?.observe(el));
    this.observed = elements;
  }

  private animate(trace: OverviewWireTrace, app: DrawnWire, service: DrawnWire, root: HTMLElement): void {
    const key = JSON.stringify(trace);
    if (key === this.lastAnimatedTrace) return;
    this.lastAnimatedTrace = key;
    if (this.reducedMotion()) return;
    const circle = this.svg.ownerDocument.createElementNS(SVG_NS, 'circle');
    const motion = this.svg.ownerDocument.createElementNS(SVG_NS, 'animateMotion');
    // Older renderers retain the static highlighted path if SVG motion is unavailable.
    if (typeof motion.beginElement !== 'function') return;
    const token = this.win?.getComputedStyle(root).getPropertyValue('--gw-motion-duration-slow').trim() ?? '';
    const duration = parseFloat(token) * (token.endsWith('ms') ? 1 : 1_000) * 6;
    if (!Number.isFinite(duration) || duration <= 0) return;
    circle.setAttribute('class', 'gw-setup-map__network-pulse');
    motion.setAttribute('path', `${app.request} ${service.request.replace(/^M /, 'L ')}`);
    motion.setAttribute('dur', `${duration}ms`);
    motion.setAttribute('begin', 'indefinite');
    motion.setAttribute('repeatCount', '1');
    circle.append(motion);
    this.svg.append(circle);
    motion.addEventListener('endEvent', () => circle.remove(), { once: true });
    motion.beginElement();
    this.pulseTimer = setTimeout(() => circle.remove(), duration);
  }

  private stopPulse(): void {
    if (this.pulseTimer !== null) clearTimeout(this.pulseTimer);
    this.pulseTimer = null;
    this.svg.querySelectorAll('.gw-setup-map__network-pulse').forEach((pulse) => pulse.remove());
  }
}
