import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { TeamsStore } from '../../core/stores/teams.store';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { CallEvent, RequestMapData } from './request-map.data';
import { MapNode, PERIODS, PeriodKey, chosenKeys, eventRoute, figures, hiddenNote, pictured, routeRows, scoped, summary, weights } from './request-map-view';
import { ROW, ScenePlace, SceneTile, layout } from './scene';

const SVG = 'http://www.w3.org/2000/svg';
/** How long a request's light takes along one fibre, and how long a tile stays marked where one arrived. */
export const PULSE_SECONDS = 0.9;
export const FLASH_MS = 280;
/** Lights in the picture at once: a burst beyond it is counted in the figures, not drawn. */
export const MOST_PULSES = 12;
/** Below the kit's md breakpoint the picture has no room: the routes are a table. */
export const NARROW = '(max-width: 959.98px)';

type Outcome = 'allowed' | 'waiting' | 'refused';

/**
 * Request map (ARCHITECTURE.md §8.6 "Request map"; the kit's Request map page): who sends requests through the
 * gateway on this computer and what they reach, as one picture, the kit's gateway scene. Callers stand in front of
 * the gateway (this computer's AI apps, then teammates who use an endpoint by remote access), services on the wall
 * behind it. A fibre is a way requests can take, thicker the more it was used in the chosen period; a light on it is
 * one real request, drawn as the core reports it, and the only thing that moves. Choosing a caller or a service
 * shows its routes; the same routes are a table.
 *
 * The page changes nothing: its links lead to Activity, Teams, the connection and Approvals.
 */
@Component({
  selector: 'gw-request-map-page',
  imports: [RouterLink, GwIcon, GwClientMark],
  providers: [RequestMapData],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './request-map.page.html',
})
export class RequestMapPage {
  protected readonly data = inject(RequestMapData);
  protected readonly teams = inject(TeamsStore);
  private readonly approvals = inject(ApprovalsStore);
  private readonly win = inject(ElementRef<HTMLElement>).nativeElement.ownerDocument.defaultView as Window | null;

  protected readonly periods = PERIODS;
  protected readonly endpoint = signal<string | null>(null);
  protected readonly view = signal<'map' | 'table'>('map');
  /** Too narrow for the picture: the table stands in for it whatever was chosen. */
  protected readonly narrow = signal(false);
  protected readonly shown = computed<'map' | 'table'>(() => (this.narrow() ? 'table' : this.view()));
  protected readonly chosen = signal<string | null>(null);
  protected readonly paused = signal(false);
  protected readonly reduced = signal(false);
  /** Tiles a request just arrived at. */
  protected readonly flashed = signal<ReadonlySet<string>>(new Set());

  protected readonly model = computed(() => scoped(this.data.model(), this.endpoint()));
  /** The callers that stand in the picture: all of them, or the busiest it has places for. */
  private readonly standing = computed(() => pictured(this.model(), ROW.most));
  protected readonly scene = computed(() => {
    const model = this.model();
    return layout({
      callers: this.standing().map((node) => ({ key: node.key, group: node.kind })),
      services: model.services,
      remotes: model.remotes,
    });
  });
  protected readonly empty = computed(() => this.data.loaded() && !this.data.error() && this.data.model().services.length === 0 && this.data.model().remotes.length === 0);
  protected readonly weights = computed(() => weights(this.model()));
  private readonly keys = computed(() => chosenKeys(this.model(), this.chosen()));
  protected readonly waiting = computed(() => this.approvals.pendingCount());
  protected readonly summary = computed(() => summary(this.model(), this.data.period(), this.waiting()));
  protected readonly rows = computed(() => routeRows(this.model()));
  /** The chosen period as Activity names it, so its link shows the same requests. */
  protected readonly activityRange = computed(() => PERIODS.find((p) => p.key === this.data.period())?.range ?? null);

  /** Each wall tile and caller with where it stands. */
  protected readonly tiles = computed(() => {
    const model = this.model();
    const scene = this.scene();
    return scene.services.map((place, index) => ({ place, node: model.services[index] }));
  });
  /** The endpoints teammates share with this computer, on the other wall. */
  protected readonly remoteTiles = computed(() => {
    const model = this.model();
    return this.scene().remotes.map((place, index) => ({ place, node: model.remotes[index] }));
  });
  protected readonly callers = computed(() => {
    const standing = this.standing();
    return this.scene().callers.map((place, index) => ({ place, node: standing[index] }));
  });
  /** What the picture has no place for, said under it; the table has everything. */
  protected readonly hidden = computed(() => {
    const scene = this.scene();
    return hiddenNote({ callers: this.model().callers.length - scene.callers.length, services: scene.hidden.services, remotes: scene.hidden.remotes });
  });
  /** The overline under each group of callers: AI apps first, teammates second, or the one group there is. */
  protected readonly captions = computed(() => {
    const captions = this.scene().captions;
    const first = this.standing()[0]?.kind;
    return {
      apps: first === 'app' ? captions.first : null,
      peers: first === 'peer' ? captions.first : captions.second,
    };
  });

  protected readonly chosenNode = computed<MapNode | null>(() => {
    const key = this.chosen();
    const model = this.model();
    return key && key !== 'gate' ? ([...model.callers, ...model.services, ...model.remotes].find((node) => node.key === key) ?? null) : null;
  });
  protected readonly detail = computed(() => {
    const model = this.model();
    const node = this.chosenNode();
    const all = routeRows(model, node?.key ?? null).filter((row) => row.calls > 0);
    return { figures: figures(model, node?.key ?? null), top: all.slice(0, 5) };
  });

  private readonly picture = viewChild<ElementRef<SVGSVGElement>>('picture');
  private pulses = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor() {
    void this.data.start();
    const preference = this.win?.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.reduced.set(preference?.matches ?? false);
    const changed = (): void => this.reduced.set(preference?.matches ?? false);
    preference?.addEventListener?.('change', changed);
    const width = this.win?.matchMedia?.(NARROW);
    this.narrow.set(width?.matches ?? false);
    const resized = (): void => this.narrow.set(width?.matches ?? false);
    width?.addEventListener?.('change', resized);
    inject(DestroyRef).onDestroy(() => {
      preference?.removeEventListener?.('change', changed);
      width?.removeEventListener?.('change', resized);
      for (const timer of this.timers) clearTimeout(timer);
    });
    // One light for one request, as the core reports it.
    this.data.onCall((event) => this.show(event));
    // A choice that left the map (another endpoint, a removed connection) is no choice.
    effect(() => {
      const key = this.chosen();
      if (key && key !== 'gate' && !this.chosenNode()) untracked(() => this.chosen.set(null));
    });
  }

  protected setPeriod(period: PeriodKey): void {
    void this.data.setPeriod(period);
  }

  protected setEndpoint(value: string): void {
    this.endpoint.set(value === 'all' ? null : value);
  }

  protected choose(key: string): void {
    this.chosen.update((current) => (current === key ? null : key));
  }

  protected weight(key: string): number {
    return this.weights().get(key) ?? 0;
  }

  /** `true`, or null so the attribute is left out. */
  protected active(key: string): 'true' | null {
    return this.keys()?.has(key) ? 'true' : null;
  }

  protected muted(key: string): 'true' | null {
    const keys = this.keys();
    return keys && !keys.has(key) ? 'true' : null;
  }

  protected calls(key: string): number {
    return figures(this.model(), key).calls;
  }

  /** "12 requests in the last hour", for a node's accessible name. */
  protected figure(key: string): string {
    const count = this.calls(key);
    const words = PERIODS.find((p) => p.key === this.data.period())?.words ?? 'the period';
    return count ? `${count.toLocaleString('en-US')} ${count === 1 ? 'request' : 'requests'} in ${words}` : `No requests in ${words}`;
  }

  /** The Activity query that shows the calls of a node; null where Activity has no filter for it. */
  protected activityQuery(node: MapNode | null): string | null {
    if (!node) return null;
    // Activity reads a value with spaces in quotes and has no escape for a quote inside one.
    const value = (text: string): string => (/^\S+$/.test(text) ? text : `"${text.replaceAll('"', '')}"`);
    if (node.kind === 'app') {
      if (node.client && node.client !== 'other') return `client:${value(node.client)}`;
      return node.endpoints.length === 1 ? `endpoint:${value(node.endpoints[0])}` : null;
    }
    if (node.kind === 'peer') return `client:teammate token:${value(node.label ?? node.name)}`;
    return `connection:${value(node.connection ?? node.name)}`;
  }

  protected width(place: SceneTile | ScenePlace): number | null {
    return 'width' in place ? place.width : null;
  }

  /** Draws one call event: the request's way as far as the gateway let it go. */
  private show(event: CallEvent): void {
    const route = eventRoute(this.model(), event);
    if (event.phase === 'received') {
      if (event.decision === 'allowed') void this.pulse(route.from, route.to, 'allowed');
      else if (event.decision === 'pending') void this.pulse(route.from, null, 'waiting');
      else void this.pulse(route.from, null, 'refused');
    } else if (event.phase === 'resolved' && event.decision === 'approved') {
      // A request the person approved goes on from the gate.
      void this.pulse(null, route.to, 'allowed');
    }
  }

  private async pulse(from: string | null, to: string | null, outcome: Outcome): Promise<void> {
    const still = this.paused() || this.reduced() || this.shown() === 'table' || (this.win?.document.hidden ?? false);
    if (still || this.pulses >= MOST_PULSES) {
      // No light: the request still marks where it arrived.
      if (outcome === 'allowed' && to && !this.paused()) this.flash(to);
      return;
    }
    this.pulses++;
    try {
      await this.run(from, outcome);
      if (outcome === 'allowed') {
        await this.run(to, outcome);
        if (to) this.flash(to);
      }
    } finally {
      this.pulses--;
    }
  }

  /** One light along one fibre; resolves when it is gone. */
  private run(key: string | null, outcome: Outcome): Promise<void> {
    const svg = this.picture()?.nativeElement;
    const scene = this.scene();
    const fibre = key ? [...scene.callers, ...scene.services, ...scene.remotes].find((place) => place.key === key)?.fibre : null;
    const layer = svg?.querySelector('.gw-scene__pulses');
    if (!svg || !fibre || !layer) return Promise.resolve();
    return new Promise((resolve) => {
      const doc = svg.ownerDocument;
      const mark = doc.createElementNS(SVG, 'circle');
      mark.setAttribute('class', 'gw-scene__pulse');
      mark.setAttribute('r', '4');
      if (outcome !== 'allowed') mark.setAttribute('data-outcome', outcome);
      const motion = doc.createElementNS(SVG, 'animateMotion') as SVGAnimationElement;
      motion.setAttribute('dur', `${PULSE_SECONDS}s`);
      motion.setAttribute('fill', 'freeze');
      motion.setAttribute('path', fibre);
      motion.setAttribute('begin', 'indefinite');
      mark.append(motion);
      layer.append(mark);
      let done = false;
      const end = (): void => {
        if (done) return;
        done = true;
        mark.remove();
        resolve();
      };
      motion.addEventListener('endEvent', end, { once: true });
      // A timer as well: a tab in the background never ends the animation.
      this.later(end, PULSE_SECONDS * 1000 + 120);
      if (typeof motion.beginElement === 'function') motion.beginElement();
    });
  }

  private flash(key: string): void {
    this.flashed.update((keys) => new Set(keys).add(key));
    this.later(() => this.flashed.update((keys) => {
      const next = new Set(keys);
      next.delete(key);
      return next;
    }), FLASH_MS);
  }

  private later(run: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }
}
