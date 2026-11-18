import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ClientsApi } from '../../core/api/clients.api';
import { EndpointsApi } from '../../core/api/endpoints.api';
import { RequestMapApi, RouteCalls } from '../../core/api/request-map.api';
import { TeamsApi } from '../../core/api/teams.api';
import { EventStream } from '../../core/events/event-stream';
import { ApprovalsStore } from '../../core/stores/approvals.store';
import { TeamsStore } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { CallEvent } from './request-map.data';
import { FLASH_MS, NARROW, PULSE_SECONDS, RequestMapPage } from './request-map.page';

/**
 * The Request map against a fake core: it draws what the core tells, shows a real call as one light and only then,
 * and gives the same routes as a table.
 */

const NOW = Date.parse('2026-10-22T12:30:00Z');

class FakeEvents {
  private readonly handlers = new Map<string, Set<(data: unknown) => void>>();
  on(type: string, handler: (data: unknown) => void): () => void {
    const set = this.handlers.get(type) ?? new Set();
    this.handlers.set(type, set);
    set.add(handler);
    return () => set.delete(handler);
  }
  emit(type: string, data: unknown): void {
    for (const handler of this.handlers.get(type) ?? []) handler(data);
  }
}

const route = (r: Partial<RouteCalls>): RouteCalls => ({ caller: 'app', client: 'claude-desktop', person: null, endpoint: 'dev', connection: 'dev-db', calls: 1, held: 0, refused: 0, failed: 0, lastAt: '2026-10-22T12:00:00Z', ...r });
const call = (c: Partial<CallEvent>): CallEvent => ({ id: 1, callId: 'c1', at: '2026-10-22T12:30:00Z', phase: 'received', decision: 'allowed', tool: 'sql_query', connection: 'dev-db', env: 'dev', client: 'codex', endpoint: 'dev', token: 'codex-laptop', ...c }) as CallEvent;

let events: FakeEvents;
let asked: string[];
let world: { routes: RouteCalls[]; signedIn: boolean; waiting: number; services: boolean; fail: boolean; received: boolean };

function configure(): void {
  events = new FakeEvents();
  asked = [];
  const endpoints: Partial<EndpointsApi> = {
    list: () => (world.fail ? Promise.reject(new Error('no core')) : Promise.resolve([{ slug: 'dev' }, { slug: 'incident-prod' }] as never)),
    get: (slug) => Promise.resolve({
      endpoint: { slug },
      connections: !world.services ? [] : slug === 'dev'
        ? [{ name: 'dev-db', type: 'postgres', typeName: 'PostgreSQL', enabled: true }, { name: 'dev-vm', type: 'ssh', typeName: 'SSH', enabled: true },
            ...(world.received ? [{ name: 'priya-staging', type: 'peer-endpoint', typeName: 'Shared by a teammate', enabled: true }] : [])]
        : [{ name: 'prod-logs', type: 'gcp-logging', typeName: 'GCP logs', enabled: true }],
    } as never),
  };
  const clients: Partial<ClientsApi> = {
    list: () => Promise.resolve({ scannedAt: null, clients: [
      { client: 'claude-desktop', name: 'Claude Desktop', links: [{ endpoint: 'dev', status: 'connected' }] },
      { client: 'codex', name: 'Codex', links: [{ endpoint: 'dev', status: 'connected' }] },
    ] } as never),
  };
  const teams: Partial<TeamsApi> = {
    shares: () => Promise.resolve([{ id: 'sh_1', endpoint: 'dev', mode: 'remote', title: 'Dev databases', state: 'active', grants: [
      { id: 'gr_priya', person: 'Priya Nair', email: 'priya@acme.example', external: false, state: 'live', sessions: 1 },
      { id: 'gr_jonas', person: 'Jonas Weber', email: 'jonas@partner.example', external: true, state: 'live', sessions: 0 },
    ] }] as never),
  };
  (teams as { received: TeamsApi['received'] }).received = () => Promise.resolve((world.received
    ? [{ id: 'gr_in', grant: 'gr_in', title: 'Staging services', host: 'priya@acme.example', hostName: 'Priya Nair', external: false, state: 'added', connection: 'priya-staging', endpoints: ['dev'], connected: true }]
    : []) as never);
  const map: Partial<RequestMapApi> = {
    routes: (from, to) => (asked.push(`${from} ${to}`), Promise.resolve({ from, to, routes: world.routes })),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      provideKitIcons(),
      { provide: EndpointsApi, useValue: endpoints },
      { provide: ClientsApi, useValue: clients },
      { provide: TeamsApi, useValue: teams },
      { provide: RequestMapApi, useValue: map },
      { provide: EventStream, useValue: events },
      { provide: TeamsStore, useValue: { signedIn: signal(world.signedIn) } },
      { provide: ApprovalsStore, useValue: { pendingCount: signal(world.waiting) } },
      { provide: TimeService, useValue: { now: () => NOW } },
    ],
  });
}

let fixture: ComponentFixture<RequestMapPage>;

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
  }
  fixture.detectChanges();
}

async function render(): Promise<HTMLElement> {
  configure();
  fixture = TestBed.createComponent(RequestMapPage);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await settle();
  return fixture.nativeElement as HTMLElement;
}

const text = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const fibre = (page: HTMLElement, key: string): SVGPathElement | null => page.querySelector(`.gw-scene__picture .gw-scene__fibre[data-node="${key}"]`);
const button = (page: HTMLElement, key: string): HTMLButtonElement => page.querySelector(`[data-rm-node="${key}"]`) as HTMLButtonElement;
const pulses = (page: HTMLElement): SVGElement[] => [...page.querySelectorAll<SVGElement>('.gw-scene__pulses .gw-scene__pulse')];

/** The answers of `matchMedia`, by query. */
function media(matches: (query: string) => boolean): void {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: matches(query), addEventListener() {}, removeEventListener() {} }) });
}

describe('RequestMapPage', () => {
  beforeEach(() => {
    world = {
      signedIn: true, waiting: 1, services: true, fail: false, received: false,
      routes: [
        route({ calls: 40, held: 2 }),
        route({ client: 'codex', calls: 10, refused: 1 }),
        route({ client: 'codex', connection: 'dev-vm', calls: 2 }),
        route({ caller: 'teammate', client: 'teammate', person: 'priya@acme.example', calls: 14 }),
        route({ endpoint: 'incident-prod', connection: 'prod-logs', calls: 6 }),
      ],
    };
  });
  afterEach(() => {
    fixture?.destroy();
    fixture?.nativeElement.remove();
    Reflect.deleteProperty(window, 'matchMedia');
  });

  it('draws this computer\'s services, AI apps and teammates, weighted by what they sent', async () => {
    const page = await render();
    expect([...page.querySelectorAll('.gw-scene__node--tile .gw-scene__name')].map(text)).toEqual(['dev-db', 'prod-logs', 'dev-vm']);
    expect([...page.querySelectorAll('.gw-scene__chip-name')].map(text)).toEqual(['Claude Desktop', 'Codex', 'Priya Nair', 'Jonas Weber']);
    expect(fibre(page, 'service:dev-db')?.dataset['weight']).toBe('3');
    expect(fibre(page, 'service:dev-vm')?.dataset['weight']).toBe('1');
    expect(fibre(page, 'peer:gr_jonas')?.dataset['weight']).toBe('0');
    expect(button(page, 'peer:gr_priya').getAttribute('aria-label')).toBe('Priya Nair, teammate, connected now. 14 requests in the last hour.');
    expect(button(page, 'service:dev-db').getAttribute('aria-label')).toBe('dev-db, PostgreSQL. 64 requests in the last hour.');
    expect(text(page.querySelector('#rm-summary'))).toBe('In the last hour, 2 AI apps and 1 teammate sent 72 requests through this computer to 3 services. 1 request waits for you.');
    expect(text(page.querySelector('#rm-gate-waiting'))).toBe('1 waiting for you');
    expect([...page.querySelectorAll('.gw-scene__caption')].map(text)).toEqual(['Services on this computer', 'Your AI apps', 'Teammates using this computer']);
    // The period asked for is the last hour up to the core's now.
    expect(asked[0]).toBe('2026-10-22T11:30:00.000Z 2026-10-22T12:30:00.000Z');
    expect(page.querySelector('#rm-solo')).toBeNull();
  });

  it('shows the routes of what is chosen and mutes the rest', async () => {
    const page = await render();
    button(page, 'peer:gr_priya').click();
    await settle();
    expect(button(page, 'peer:gr_priya').getAttribute('aria-pressed')).toBe('true');
    expect(fibre(page, 'peer:gr_priya')?.dataset['active']).toBe('true');
    expect(fibre(page, 'service:dev-db')?.dataset['active']).toBe('true');
    expect(fibre(page, 'app:codex')?.dataset['muted']).toBe('true');
    expect(page.querySelector('.gw-scene__tile[data-node="service:dev-vm"]')?.getAttribute('data-muted')).toBe('true');
    expect(text(page.querySelector('#rm-detail-title'))).toBe('Priya Nair');
    expect(text(page.querySelector('#rm-detail-description'))).toBe('priya@acme.example. Uses “Dev databases” (endpoint dev) through this computer. Connected now.');
    expect([...page.querySelectorAll('#rm-detail-table tbody tr')].map(text)).toEqual(['dev-db 14']);
    (page.querySelector('#rm-detail-clear') as HTMLButtonElement).click();
    await settle();
    expect(fibre(page, 'app:codex')?.hasAttribute('data-muted')).toBe(false);
    expect(text(page.querySelector('#rm-detail-title'))).toBe('Everything through this computer');
  });

  it('leads to the same requests in Activity: the chosen caller or service, in the chosen period', async () => {
    world.routes.push(route({ client: null, calls: 3 }), route({ client: 'inspector', endpoint: 'incident-prod', connection: 'prod-logs', calls: 1 }));
    const page = await render();
    const link = (): string => (page.querySelector('#rm-detail a[href^="/activity"]') as HTMLAnchorElement).getAttribute('href') ?? '';
    // Nothing chosen: Activity as it is, in the map's period.
    expect(link()).toBe('/activity?range=1h');
    button(page, 'peer:gr_priya').click();
    await settle();
    expect(decodeURIComponent(link())).toBe('/activity?q=client:teammate token:priya@acme.example&range=1h');
    button(page, 'service:dev-db').click();
    await settle();
    expect(decodeURIComponent(link())).toBe('/activity?q=connection:dev-db&range=1h');
    // Activity's own default period is 24 hours: it is not named.
    (page.querySelector('input[name="rm-period"][value="day"]') as HTMLInputElement).dispatchEvent(new Event('change'));
    await settle();
    button(page, 'app:codex').click();
    await settle();
    expect(decodeURIComponent(link())).toBe('/activity?q=client:codex');
    // Callers whose credential names no client have no filter of their own: the endpoint they used.
    button(page, 'app:other').click();
    await settle();
    expect(text(page.querySelector('#rm-detail-title'))).toBe('Other apps');
    expect(decodeURIComponent(link())).toBe('/activity?q=endpoint:dev');
    // An app that is not set up from AI apps says so.
    expect(text(page.querySelector('#rm-detail-description'))).toBe('Known by its requests through dev; not set up from AI apps.');
    button(page, 'app:codex').click();
    await settle();
    expect(text(page.querySelector('#rm-detail-description'))).toBe('AI app on this computer, connected to dev.');
  });

  it('shows what teammates share with this computer on the other wall, and where its requests go', async () => {
    world.received = true;
    world.routes.push(route({ client: 'claude-desktop', connection: 'priya-staging', calls: 9 }));
    const page = await render();
    // The share's connection is no service of this computer: it stands on the other wall.
    expect([...page.querySelectorAll('.gw-scene__node--tile .gw-scene__name')].map(text)).toEqual(['dev-db', 'prod-logs', 'dev-vm', 'Staging services']);
    expect(text(page.querySelector('#rm-caption-remotes'))).toBe('Shared with you');
    // 9 requests against the busiest node's 64: the lightest used weight.
    expect(fibre(page, 'remote:priya-staging')?.dataset['weight']).toBe('1');
    expect(button(page, 'remote:priya-staging').getAttribute('aria-label')).toBe('Staging services, shared by Priya Nair, connected now. 9 requests in the last hour.');
    button(page, 'remote:priya-staging').click();
    await settle();
    expect(text(page.querySelector('#rm-detail-description'))).toBe('Shared with you by Priya Nair (priya@acme.example). In dev. Your requests run on their computer, and its credentials never come here. Connected now.');
    expect([...page.querySelectorAll('#rm-detail-table tbody tr')].map(text)).toEqual(['Claude Desktop 9']);
    expect(decodeURIComponent((page.querySelector('#rm-detail a[href^="/activity"]') as HTMLAnchorElement).getAttribute('href') ?? '')).toBe('/activity?q=connection:priya-staging&range=1h');
    expect((page.querySelector('#rm-detail a[href^="/teams"]') as HTMLAnchorElement).getAttribute('href')).toBe('/teams#received');
    const rows = [...page.querySelectorAll('#rm-table-rows tr')].map((row) => [...row.children].map(text));
    expect(rows.find((cells) => cells[1].startsWith('Staging services'))).toEqual(['Claude Desktop · AI app', 'Staging services · on Priya Nair’s computer', 'dev', '9', '0', '0', '0']);
    // A request that goes there lights the way to the other wall.
    events.emit('audit.call', call({ client: 'claude-desktop', connection: 'priya-staging' }));
    await settle();
    expect(pulses(page).length).toBe(1);
  });

  it('keeps the busiest callers in the picture and says how many it left to the table', async () => {
    // Six more apps known by their requests: ten callers for seven places.
    for (let i = 1; i <= 6; i++) world.routes.push(route({ client: `agent-${i}`, calls: i === 6 ? 30 : 1 }));
    const page = await render();
    const chips = [...page.querySelectorAll('.gw-scene__chip-name')].map(text);
    expect(chips.length).toBe(7);
    // The teammate who sent 14 requests stands, though seven AI apps come before teammates; one who sent nothing doesn't.
    expect(chips).toContain('Priya Nair');
    expect(chips).not.toContain('Jonas Weber');
    expect(text(page.querySelector('#rm-hidden'))).toBe('Not in the picture: 3 callers with fewer requests. The table lists every route.');
    // The sentence and the table still count everybody.
    expect(text(page.querySelector('#rm-summary'))).toBe('In the last hour, 8 AI apps and 1 teammate sent 107 requests through this computer to 3 services. 1 request waits for you.');
    expect(page.querySelectorAll('#rm-table-rows tr').length).toBe(11);
  });

  it('says nothing about the picture when everything is in it', async () => {
    const page = await render();
    expect(page.querySelector('#rm-hidden')).toBeNull();
  });

  it('shows the routes as a table where the picture has no room', async () => {
    media((query) => query === NARROW);
    const page = await render();
    expect((page.querySelector('#rm-map-section') as HTMLElement).hidden).toBe(true);
    expect(page.querySelector('#rm-table-wrap')?.classList.contains('gw-sr-only')).toBe(false);
    // No choice of view: the picture can't be shown.
    expect((page.querySelector('input[name="rm-view"]')?.closest('.gw-toolbar__end') as HTMLElement).hidden).toBe(true);
    expect(text(page.querySelector('#rm-detail-description'))).toBe('The requests of the period, by route below.');
    expect(page.querySelector('#rm-detail-table')).toBeNull();
    // A request still counts; it draws no light where nothing is drawn.
    events.emit('audit.call', call({}));
    await settle();
    expect(pulses(page).length).toBe(0);
  });

  it('gives the same routes as a table', async () => {
    const page = await render();
    expect(page.querySelector('#rm-table-wrap')?.classList.contains('gw-sr-only')).toBe(true);
    const rows = [...page.querySelectorAll('#rm-table-rows tr')].map((row) => [...row.children].map(text));
    expect(rows[0]).toEqual(['Claude Desktop · AI app', 'dev-db · PostgreSQL', 'dev', '40', '2', '0', '0']);
    expect(rows[1]).toEqual(['Priya Nair · teammate', 'dev-db · PostgreSQL', 'dev', '14', '0', '0', '0']);
    (page.querySelector('input[name="rm-view"][value="table"]') as HTMLInputElement).dispatchEvent(new Event('change'));
    await settle();
    expect(page.querySelector('#rm-table-wrap')?.classList.contains('gw-sr-only')).toBe(false);
    expect((page.querySelector('#rm-map-section') as HTMLElement).hidden).toBe(true);
  });

  it('reads the chosen period again and scopes to one endpoint', async () => {
    const page = await render();
    (page.querySelector('input[name="rm-period"][value="day"]') as HTMLInputElement).dispatchEvent(new Event('change'));
    await settle();
    expect(asked[asked.length - 1]).toBe('2026-10-21T12:30:00.000Z 2026-10-22T12:30:00.000Z');
    const select = page.querySelector('#rm-endpoint') as HTMLSelectElement;
    select.value = 'incident-prod';
    select.dispatchEvent(new Event('change'));
    await settle();
    expect([...page.querySelectorAll('.gw-scene__node--tile .gw-scene__name')].map(text)).toEqual(['prod-logs']);
    expect([...page.querySelectorAll('.gw-scene__chip-name')].map(text)).toEqual(['Claude Desktop']);
  });

  it('shows one light for one real request, and marks the tile where it arrives', async () => {
    const page = await render();
    expect(pulses(page).length).toBe(0);
    events.emit('audit.call', call({}));
    await settle();
    expect(pulses(page).length).toBe(1);
    expect(pulses(page)[0].querySelector('animateMotion')?.getAttribute('path')).toBe(fibre(page, 'app:codex')?.getAttribute('d'));
    // The same call's later rows add nothing.
    events.emit('audit.call', call({ phase: 'completed' }));
    await settle();
    expect(pulses(page).length).toBe(1);
    await new Promise((r) => setTimeout(r, PULSE_SECONDS * 2000 + 400));
    await settle();
    expect(pulses(page).length).toBe(0);
    await new Promise((r) => setTimeout(r, FLASH_MS + 50));
    await settle();
    expect(page.querySelector('.gw-scene__tile[data-flash]')).toBeNull();
  }, 10_000);

  it('stops a held or refused request at the gate, and lets an approved one go on from there', async () => {
    const page = await render();
    events.emit('audit.call', call({ decision: 'pending' }));
    events.emit('audit.call', call({ callId: 'c2', decision: 'denied', client: 'claude-desktop' }));
    await settle();
    expect(pulses(page).map((mark) => mark.dataset['outcome'])).toEqual(['waiting', 'refused']);
    events.emit('audit.call', call({ phase: 'resolved', decision: 'approved' }));
    await settle();
    const onward = pulses(page)[2];
    expect(onward.dataset['outcome']).toBeUndefined();
    expect(onward.querySelector('animateMotion')?.getAttribute('path')).toBe(fibre(page, 'service:dev-db')?.getAttribute('d'));
  });

  it('moves nothing under reduced motion or while paused: an arriving request marks its tile', async () => {
    media((query) => query.includes('reduced-motion'));
    const page = await render();
    expect(page.querySelector('#rm-pause')).toBeNull();
    expect(text(page.querySelector('#rm-motion'))).toBe('Motion is reduced: requests mark where they arrive.');
    events.emit('audit.call', call({}));
    await settle();
    expect(pulses(page).length).toBe(0);
    expect(page.querySelector('.gw-scene__tile[data-node="service:dev-db"]')?.getAttribute('data-flash')).toBe('true');
  });

  it('pauses on request', async () => {
    const page = await render();
    (page.querySelector('#rm-pause') as HTMLButtonElement).click();
    await settle();
    expect(page.querySelector('#rm-pause')?.getAttribute('aria-pressed')).toBe('true');
    events.emit('audit.call', call({}));
    await settle();
    expect(pulses(page).length).toBe(0);
    expect(page.querySelector('.gw-scene__tile[data-flash]')).toBeNull();
  });

  it('shows only this computer without Teams, and says where teammates come from', async () => {
    world.signedIn = false;
    world.routes = world.routes.filter((r) => r.caller === 'app');
    const page = await render();
    expect(text(page.querySelector('#rm-solo .gw-alert__title'))).toBe('Teammates appear here once you share');
    expect([...page.querySelectorAll('.gw-scene__chip-name')].map(text)).toEqual(['Claude Desktop', 'Codex']);
    expect([...page.querySelectorAll('.gw-scene__caption')].map(text)).toEqual(['Services on this computer', 'Your AI apps']);
  });

  it('has an empty state with one action, and an error with Try again', async () => {
    world.services = false;
    world.routes = [];
    let page = await render();
    expect(text(page.querySelector('#rm-empty .gw-empty__title'))).toBe('Nothing to draw yet');
    expect(page.querySelectorAll('#rm-empty .gw-btn--primary').length).toBe(1);
    expect(page.querySelector('#rm-scene')).toBeNull();
    fixture.destroy();
    fixture.nativeElement.remove();
    TestBed.resetTestingModule();

    world.fail = true;
    page = await render();
    expect(text(page.querySelector('#rm-error .gw-alert__title'))).toBe('The map could not be loaded');
    world.fail = false;
    world.services = true;
    (page.querySelector('#rm-error button') as HTMLButtonElement).click();
    await settle();
    expect(page.querySelector('#rm-error')).toBeNull();
    expect(page.querySelector('#rm-scene')).not.toBeNull();
  });
});
