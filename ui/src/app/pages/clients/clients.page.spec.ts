import { Location } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { ClientCard, ClientsApi, ClientsView, ConnectPreview, ConnectRequest, ConnectResult, DisconnectResult, ManualAppResult } from '../../core/api/clients.api';
import { CoreApi } from '../../core/api/core.api';
import { AgentAccount, DevelopmentAgent, DevelopmentApi } from '../../core/api/development.api';
import { EndpointSummary, EndpointsApi, TokensApi, ToolGroup, ToolRow } from '../../core/api/endpoints.api';
import { Overview, OverviewApi } from '../../core/api/overview.api';
import { SettingsApi } from '../../core/api/settings.api';
import { OAuthApi, OAuthGrant, TunnelApi, TunnelState } from '../../core/api/tunnel.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { CoreStore } from '../../core/stores/core.store';
import { absoluteTime, clockTime, isoLocal, relativeTime, shortDate } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { DEMO_GRANTS, DEMO_PUBLISH, DEMO_TUNNEL_OFF } from '../../dev/fixtures-clients';
import { Announcer } from '../../kit/announcer';
import { ClipboardWriter } from '../../kit/clipboard';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { browserInstallUrl, vsCodeInstallLink } from '../../kit/elements/client-card/client-view';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { SKELETON_DELAY_MS, ClientsPage } from './clients.page';
import { firstRun as firstRunOverview, setup as setupOverview } from '../overview/overview.fixtures';
import { NOW, bridgeDisconnect, codexDisconnect, connected, foundClients, kitClients, kitEndpoints, kitManual, kitTokens, noneFound, previewFor, setupEndpoints } from './clients.fixtures';

/**
 * The Clients page against fake API services in the kit's world: what it shows, what each
 * control asks the core, where the keyboard goes, and that nothing is written before its exact change is on screen.
 */

// ── The world ─────────────────────────────────────────────────────────────────────────────────────────────────────

class FakeEvents {
  readonly handlers = new Map<string, Set<(data: unknown) => void>>();
  on(type: string, h: (data: unknown) => void): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(h);
    return () => this.handlers.get(type)!.delete(h);
  }
  emit(type: string, data: unknown): void {
    this.handlers.get(type)?.forEach((h) => h(data));
  }
}

const problem = (status: number, body: object) => ApiError.fromHttp(new HttpErrorResponse({ status, error: body }));
const notAvailable = () => ApiError.fromHttp(new HttpErrorResponse({ status: 404, error: { status: 404, error: 'Not Found' } }));
const never = <T>() => new Promise<T>(() => undefined);
/** What Reinstall answers: the same link, its extension built again where Connect writes it. */
const reinstalled = (id: string): ConnectResult => {
  const link = kitClients().clients.flatMap((c) => c.links).find((l) => l.id === id)!;
  return { link, mcpbPath: `/Users/maria/.gaterook/clients/claude-desktop/gaterook-${link.endpoint}.mcpb`, notes: [] };
};

interface World {
  list: () => Promise<ClientsView>;
  preview: (client: string, r: ConnectRequest) => Promise<ConnectPreview>;
  tunnel: () => Promise<TunnelState>;
  grants: () => Promise<OAuthGrant[]>;
  /** `GET /api/overview`: the page's state (a core without it: in use). */
  overview: () => Promise<Overview>;
  endpoints: () => Promise<EndpointSummary[]>;
  tools: (slug: string) => Promise<ToolGroup[]>;
  disconnectPreview: (id: string) => Promise<ConnectPreview>;
  disconnect: (id: string, previewId: string) => Promise<DisconnectResult>;
  /** `GET /api/development/agents`: the coding agents GateRook starts on tasks (none unless a test says so). */
  agents: () => Promise<DevelopmentAgent[]>;
}

let calls: string[];
let world: World;
/** The coding agents' API: what the page asked of it, apart from `calls`. */
let dev: Record<string, ReturnType<typeof vi.fn>>;
let events: FakeEvents;
let announced: string[];
const now = signal(NOW);

const fakeTime: Partial<TimeService> = {
  now,
  minute: now,
  relative: (at) => (at ? relativeTime(at, now()) : ''),
  absolute: (at, withSeconds = true) => (at ? absoluteTime(at, withSeconds) : ''),
  iso: (at) => (at ? isoLocal(at) : ''),
  date: (at, year = false) => (at ? shortDate(at, now(), year) : ''),
  clock: (at, withSeconds = false) => (at ? clockTime(at, withSeconds) : ''),
};

function manualAppResult(): ManualAppResult {
  const client: ClientCard = {
    ...kitClients().clients[2], client: 'manual-local-assistant', name: 'Local assistant', manual: true,
    status: 'pending', statusText: 'Awaiting connection', detected: false,
    configPath: null, configDisplay: null, evidence: [], methods: [],
    links: [{
      ...connected('cursor', { endpoint: 'dev', method: 'token' }).link,
      id: 'manual-local-assistant', client: 'manual-local-assistant', endpoint: 'dev', method: 'manual',
      status: 'pending', statusText: 'Awaiting connection', tokenName: 'app-local-assistant',
      configPath: null, configDisplay: null, entryName: null, grantPrefix: 'gwt_once',
      usedAt: null, lastCallAt: null,
    }],
  };
  return {
    client, setup: kitManual(),
    token: { id: 'tok_manual', name: 'app-local-assistant', prefix: 'gwt_once', token: 'gwt_once_manual_test_secret', expiresAt: '2027-04-24T12:30:00Z' },
  };
}

function configure(): void {
  calls = [];
  announced = [];
  events = new FakeEvents();
  world = {
    list: () => Promise.resolve(kitClients()),
    preview: (client, r) => Promise.resolve(previewFor(client as 'cursor', r)),
    tunnel: () => Promise.reject(notAvailable()),
    grants: () => Promise.reject(notAvailable()),
    overview: () => Promise.reject(notAvailable()),
    endpoints: () => Promise.resolve(kitEndpoints()),
    tools: () => Promise.reject(notAvailable()),
    disconnectPreview: (id) => Promise.resolve(id === 'cl_cx_dev' ? codexDisconnect() : bridgeDisconnect(id === 'cl_cd_dev' ? 'dev' : 'incident-prod')),
    disconnect: (id) => Promise.resolve({ linkId: id, entryRemoved: id === 'cl_cx_dev', rejectedApprovals: 0, notes: [] }),
    agents: () => Promise.resolve([]),
  };
  dev = {
    trackers: vi.fn().mockResolvedValue([]),
    connections: vi.fn().mockResolvedValue([]),
    agents: vi.fn(() => world.agents()),
    scan: vi.fn(() => world.agents()),
    runs: vi.fn().mockResolvedValue([]),
    summary: vi.fn().mockResolvedValue({ attention: 0 }),
    signIn: vi.fn().mockResolvedValue({ jobId: 'job_1' }),
    job: vi.fn().mockResolvedValue({ id: 'job_1', kind: 'sign-in', subject: '', state: 'running', exitCode: null, lines: [], last: 0, startedAt: '', endedAt: null }),
    installPlan: vi.fn().mockResolvedValue({ agent: 'copilot', methodId: 'update', command: 'bash install.sh', source: null, redirects: [], sha256: 'a'.repeat(64), bytes: 10, explanation: 'winget' }),
  };
  const clients: Partial<ClientsApi> = {
    list: () => (calls.push('list'), world.list()),
    scan: () => (calls.push('scan'), world.list()),
    browserSignIn: (client, endpoint) => (calls.push(`browser-sign-in ${client} ${endpoint}`), Promise.resolve({ link: previewFor(client, { endpoint, method: 'oauth' }).link! })),
    connectPreview: (client, r) => (calls.push(`preview ${client} ${r.endpoint} ${r.method}`), world.preview(client, r)),
    connect: (client, id) => (calls.push(`connect ${client} ${id}`), Promise.resolve(connected(client, { endpoint: 'dev', method: 'token', token: { name: 'cursor-laptop', ttlDays: 184 } }))),
    disconnectPreview: (id) => (calls.push(`disconnect-preview ${id}`), world.disconnectPreview(id)),
    disconnect: (id, previewId) => (calls.push(`disconnect ${id} ${previewId}`), world.disconnect(id, previewId)),
    removeClaudeBridge: () => (calls.push('remove-bridge'), Promise.resolve({ revoked: [], removedFiles: [], rejectedApprovals: 0, notes: [] })),
    reinstall: (id) => (calls.push(`reinstall ${id}`), Promise.resolve(reinstalled(id))),
    manual: (slug) => (calls.push(`manual ${slug}`), Promise.resolve(kitManual())),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: SettingsApi, useValue: { get: () => Promise.resolve({ values: { tokenTtlDays: 184 } }) } },
      provideRouter([{ path: '**', children: [] }]),
      provideKitIcons(),
      { provide: ClientsApi, useValue: clients },
      { provide: DevelopmentApi, useValue: dev },
      { provide: EndpointsApi, useValue: { list: () => world.endpoints(), tools: (slug: string) => (calls.push(`tools ${slug}`), world.tools(slug)) } },
      { provide: OverviewApi, useValue: { get: () => world.overview() } },
      { provide: TokensApi, useValue: { list: () => Promise.resolve(kitTokens()) } },
      {
        provide: TunnelApi,
        useValue: {
          get: () => world.tunnel(),
          // What Publish would make public, for the endpoint asked about (the kit's stage-readonly, or setup's dev).
          publishPreview: (slug: string) =>
            Promise.resolve(
              slug === DEMO_PUBLISH.endpoint
                ? DEMO_PUBLISH
                : { ...DEMO_PUBLISH, endpoint: slug, publicPaths: [`/mcp/${slug}`, '/oauth/*', '/.well-known/oauth-*'], connections: [{ name: 'dev-db', env: 'dev' }] },
            ),
          publish: (slug: string) => (calls.push(`publish ${slug}`), Promise.resolve({ ...DEMO_TUNNEL_OFF, state: 'starting' })),
          stop: () => (calls.push('stop'), Promise.resolve(DEMO_TUNNEL_OFF)),
        },
      },
      { provide: OAuthApi, useValue: { grants: () => world.grants(), revoke: (id: string) => (calls.push(`revoke ${id}`), Promise.resolve()) } },
      { provide: CoreApi, useValue: { counters: () => Promise.resolve({ approvals: 0, tunnel: 'off' }) } },
      { provide: EventStream, useValue: events },
      { provide: DesktopBridge, useValue: { available: false, openMcpb: () => Promise.resolve(), openClientConfig: () => Promise.resolve(), openExternal: (url: string) => (calls.push(`open ${url}`), Promise.resolve()) } },
      { provide: CoreStore, useValue: { running: signal(true), instanceChanges: signal(0), address: signal('127.0.0.1:7465') } },
      { provide: TimeService, useValue: fakeTime },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
  const announcer = TestBed.inject(Announcer);
  vi.spyOn(announcer, 'announce').mockImplementation((m: string) => void announced.push(m));
}

beforeEach(() => {
  now.set(NOW);
  configure();
});
afterEach(() => (document.body.innerHTML = ''));

// ── Helpers ───────────────────────────────────────────────────────────────────────────────────────────────────────

let fixture: ComponentFixture<ClientsPage>;

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await fixture.whenStable();
  }
}

async function render(): Promise<HTMLElement> {
  fixture = TestBed.createComponent(ClientsPage);
  document.body.appendChild(fixture.nativeElement);
  await settle();
  return fixture.nativeElement as HTMLElement;
}

const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<E>(sel)];
/** A control by its words (sr-only parts included, as a screen reader reads it). */
const control = (root: ParentNode, words: string) => $$<HTMLElement>('button, a', root).find((b) => text(b) === words || text(b).startsWith(words))!;
/** A client's card by its stable app identity, independent of the compact heading's status text. */
const clientId: Readonly<Record<string, string>> = { 'Claude Desktop': 'claude-desktop', Codex: 'codex', Cursor: 'cursor', Antigravity: 'antigravity', 'VS Code': 'vscode', 'Microsoft Copilot': 'microsoft-copilot' };
const card = (name: string) => $(`article[data-client="${clientId[name]}"]`)!;
const disclosure = (app: ParentNode) => $<HTMLButtonElement>('button.gw-client-card__row[aria-controls]', app)!;
const details = (app: ParentNode) => document.getElementById(disclosure(app).getAttribute('aria-controls')!)!;
const openDialog = () => $<HTMLDialogElement>('dialog[open]');
const toasts = () => TestBed.inject(ToastService).toasts();

async function click(el: HTMLElement): Promise<void> {
  el.click();
  await settle();
}

async function expandCard(name: string): Promise<HTMLElement> {
  const app = card(name);
  const toggle = disclosure(app);
  if (toggle?.getAttribute('aria-expanded') === 'false') await click(toggle);
  return app;
}

/** An app's Connect review: its row opened, then Connect endpoint, which opens the card's dialog. */
async function review(name: string): Promise<HTMLDialogElement> {
  await click(control(await expandCard(name), 'Connect endpoint'));
  return openDialog()!;
}

async function choose(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

// ── Tests ─────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Clients page: manually added apps', () => {
  it('adds a named app to the common list, retains it after scanning, and never keeps the token in its card', async () => {
    const result = manualAppResult();
    let added = false;
    world.list = async () => ({ ...kitClients(), clients: [...kitClients().clients, ...(added ? [result.client] : [])] });
    const addManual = vi.fn(async () => { added = true; return result; });
    Object.assign(TestBed.inject(ClientsApi), { addManual });
    const el = await render();
    await click(control(el, 'Add app manually'));
    const name = $<HTMLInputElement>('#manual-app-name')!;
    name.value = '  Local assistant  ';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    await click(control(openDialog()!, 'Add app'));
    expect(addManual).toHaveBeenCalledExactlyOnceWith({ name: 'Local assistant', endpoint: 'dev', ttlDays: 184 });

    const saved = $('article[data-client="manual-local-assistant"]', el)!;
    expect(saved.closest('ul')?.getAttribute('aria-label')).toBe('AI apps on this computer');
    expect(text($('.gw-status__label', saved))).toBe('Awaiting connection');
    expect(text(saved)).toContain('Added manually');
    expect(text(saved)).toContain('No request yet');
    expect(text(saved)).not.toContain(result.token.token);
    expect(disclosure(saved).getAttribute('aria-expanded')).toBe('true');
    expect(text(openDialog())).toContain(result.token.token);
    await click($<HTMLInputElement>('input[type="checkbox"]', openDialog()!)!);
    await click(control(openDialog()!, 'Done'));
    expect(text(el)).not.toContain(result.token.token);

    await click(control(el, 'Scan again'));
    expect($$('article[data-client="manual-local-assistant"]', el)).toHaveLength(1);
    expect(calls.some((call) => /^(preview|connect|disconnect-preview) manual-/.test(call))).toBe(false);
  });

  it('opens a pending manual app by its anchor when no built-in app is detected and updates on connection events', async () => {
    const result = manualAppResult();
    let current = result.client;
    world.list = async () => ({ ...noneFound(), clients: [...noneFound().clients, current] });
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/clients#cl-manual-local-assistant-t');
    const el = await render();
    const saved = $('article[data-client="manual-local-assistant"]', el)!;
    expect(text(el)).not.toContain('No AI apps found');
    expect(disclosure(saved).getAttribute('aria-expanded')).toBe('true');
    expect(control(saved, 'Open config')).toBeUndefined();
    expect(control(saved, 'Disconnect')).toBeUndefined();
    expect(control(saved, 'View activity').getAttribute('href')).toContain('token:app-local-assistant');
    expect(text($('.gw-status__label', saved))).toBe('Awaiting connection');
    current = { ...current, status: 'connected', statusText: 'Connected', links: current.links.map((link) => ({ ...link, status: 'connected', statusText: 'Connected', usedAt: '2026-10-22T14:29:00+02:00' })) };
    events.emit('clients.drift', {});
    await settle();
    expect($('.gw-status__label', saved)).toBeNull();
    expect(text($('[id$="-caption"]', saved))).toBe('Added manually · 1 endpoint');
    expect(text(saved)).not.toContain('No request yet');
  });

  it('requires removal confirmation, preserves the app on failure, and revokes access through the manual API on retry', async () => {
    const result = manualAppResult();
    let removed = false;
    world.list = async () => ({ ...kitClients(), clients: [...kitClients().clients, ...(removed ? [] : [result.client])] });
    const removeManual = vi.fn(async () => {
      removed = true;
      return { linkId: result.client.client, entryRemoved: false, rejectedApprovals: 0, notes: [] };
    });
    removeManual.mockRejectedValueOnce(problem(503, { title: 'Unavailable', detail: 'The core is restarting. Try again.' }));
    Object.assign(TestBed.inject(ClientsApi), { removeManual });
    const el = await render();
    const saved = $('article[data-client="manual-local-assistant"]', el)!;
    await click(disclosure(saved));
    await click(control(saved, 'Remove app'));
    expect(removeManual).not.toHaveBeenCalled();
    expect(text(openDialog())).toContain('Its token will be revoked');
    expect(document.activeElement).toBe(control(openDialog()!, 'Cancel'));
    await click(control(openDialog()!, 'Cancel'));
    expect(removeManual).not.toHaveBeenCalled();
    await click(control(saved, 'Remove app'));
    await click(control(openDialog()!, 'Remove Local assistant'));
    expect(text(openDialog())).toContain('The core is restarting. Try again.');
    expect($('article[data-client="manual-local-assistant"]', el)).not.toBeNull();
    await click(control(openDialog()!, 'Remove Local assistant'));
    expect(removeManual).toHaveBeenNthCalledWith(2, 'manual-local-assistant');
    expect($('article[data-client="manual-local-assistant"]', el)).toBeNull();
    expect(openDialog()).toBeNull();
    expect(toasts().at(-1)?.title).toBe('Local assistant removed');
    expect(calls.some((call) => call.startsWith('disconnect '))).toBe(false);
  });
});

describe('Clients page: what it shows', () => {
  it('shows an observed OAuth connection and routes its management to sign-ins without disconnecting a config', async () => {
    const link = { ...connected('cursor', { endpoint: 'dev', method: 'oauth' }).link, id: 'og_cursor', configPath: null, configDisplay: null, entryName: null, lastCallAt: null };
    world.list = () => Promise.resolve(kitClients({ clients: kitClients().clients.map((c) => c.client === 'cursor' ? { ...c, status: 'connected', links: [link] } : c) }));
    await render();
    const cursor = card('Cursor');
    expect($('.gw-status__label', disclosure(cursor))).toBeNull();
    expect(text($('[id$="-caption"]', disclosure(cursor)))).toBe('1 endpoint');
    expect(text($('.gw-card__description', cursor))).toBe('Signed in through the browser');
    expect(text(cursor)).toContain('No call yet');
    expect(control(cursor, 'Disconnect')).toBeUndefined();
    expect(control(cursor, 'Open config')).toBeUndefined();
    const manage = control(cursor, 'Manage sign-in');
    expect(manage.getAttribute('href')).toBe('/endpoints/dev?tab=tokens#ep-oauth-sessions');
    calls = [];
    await click(manage);
    expect(TestBed.inject(Router).url).toBe('/endpoints/dev?tab=tokens#ep-oauth-sessions');
    expect(calls.some((c) => c.startsWith('disconnect-preview'))).toBe(false);
  });

  it('keeps the requested installation card available when no AI app is installed', async () => {
    world.list = () => Promise.resolve(noneFound());
    await TestBed.inject(Router).navigateByUrl('/clients#cl-ag-t');
    const el = await render();
    const card = $('#cl-ag-t', el)!;
    expect(card).not.toBeNull();
    expect(card.querySelector('a[href="https://antigravity.google/"]')).not.toBeNull();
    expect(document.activeElement).toBe($('.gw-card__title', card));
    expect(el.querySelector('#cl-empty-t')).not.toBeNull();
  });

  it('opens the app a link names with the keyboard on it, and asks the core for nothing yet', async () => {
    world.list = () => Promise.resolve(kitClients({ clients: kitClients().clients.map((c) => c.client === 'codex' || c.client === 'cursor'
      ? { ...c, status: 'detected', statusText: 'Not connected', links: [] }
      : c) }));
    await TestBed.inject(Router).navigateByUrl('/clients#cl-cx-t');
    const el = await render();
    const selected = $('#cl-cx-t', el)!;
    expect(selected.hasAttribute('gwClientCard')).toBe(true);
    expect(disclosure(selected).getAttribute('aria-expanded')).toBe('true');
    expect(details(selected).hidden).toBe(false);
    expect(document.activeElement).toBe($('.gw-card__title', selected));
    expect(control(selected, 'Connect endpoint to Codex')).toBeTruthy();
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
  });

  it('starts with one calm row per app and reveals the existing details only when opened', async () => {
    const el = await render();
    expect(text($('h1', el))).toBe('AI apps');
    expect(text($('.gw-page-header__description', el))).toBe('The AI apps on this computer, the accounts they sign in with and the endpoints they can use.');
    // No counters in the header, no How it works: each row says what it has.
    expect(text($('.gw-page-header__meta', el))).toBe('Scanned this computer 1 min ago');
    expect(text($('#cl-scanned', el))).toBe('1 min ago');
    expect($('.gw-how-it-works', el)).toBeNull();
    expect(text($('section[aria-labelledby="cl-local-t"] .gw-section__description', el))).toBe('Open an app for the accounts GateRook starts it with on your tasks, and for the endpoints it can use when you run it yourself.');
    // The trust boundary is said once, under the list.
    expect(text($('section[aria-labelledby="cl-local-t"] > p', el))).toContain('Sign-ins and tokens stay on this computer, readable by your OS account only');

    const articles = $$('section[aria-labelledby="cl-local-t"] article', el);
    expect(articles).toHaveLength(4);
    expect($('section[aria-labelledby="cl-local-t"] ul.gw-grid--2', el)).toBeNull();
    for (const app of articles) {
      const toggle = disclosure(app);
      expect(toggle.tagName).toBe('BUTTON');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(details(app).hidden).toBe(true);
    }
    // A caption says what each app has; a status only where something needs a look.
    expect(articles.map((app) => [text($('[id$="-caption"]', disclosure(app))), text($('.gw-status__label', disclosure(app)))])).toEqual([
      ['2 endpoints, one of them prod', ''],
      ['1 endpoint', ''],
      ['No endpoint', ''],
      ['Not found on this computer', 'Not installed'],
    ]);
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);

    const cursor = await expandCard('Cursor');
    expect(disclosure(cursor).getAttribute('aria-expanded')).toBe('true');
    expect(details(cursor).hidden).toBe(false);
    expect(text(details(cursor))).toContain('None yet');
    expect(control(details(cursor), 'Connect endpoint to Cursor')).toBeTruthy();
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);

    const cd = await expandCard('Claude Desktop');
    expect(text(cd)).toContain('A short-lived token per endpoint, issued on the fly and never written to the config');
    const rows = $$('tbody tr', cd);
    expect(rows.map((r) => text($('a', r)))).toEqual(['dev', 'incident-prod']);
    expect($('.gw-env-marker, [class*="env"]', rows[1])).toBeTruthy();
    expect(control(cd, 'Remove bridge from Claude Desktop')).toBeTruthy();

    const codex = await expandCard('Codex');
    expect(text(codex)).toContain('Codex asks before write tools too: default_tools_approval_mode = "writes"');
    const entryToggle = control(codex, 'Entry in config.toml of Codex');
    const entry = document.getElementById(entryToggle.getAttribute('aria-controls')!)!;
    expect(entry.hidden).toBe(true);
    await click(entryToggle);
    expect(entry.hidden).toBe(false);
    expect(text(entry)).toContain('[mcp_servers.gaterook-dev]');

    const ag = await expandCard('Antigravity');
    expect(text(ag)).toContain('Not found on this computer. Install it, then check again.');
    expect(control(ag, 'Check again for Antigravity')).toBeTruthy();

    expect($('article[aria-labelledby="cl-ai-t"]', el)).toBeNull();
    expect($('section[aria-labelledby="cl-web-t"]', el)).toBeNull();

    expect($('#cl-manual-p', el)!.hidden).toBe(true);
    await click(control($('section[aria-labelledby="cl-manual-t"]', el)!, 'Show manual setup'));
    expect($('#cl-manual-p', el)!.hidden).toBe(false);
    expect($<HTMLInputElement>('#cl-man-url', el)!.value).toBe('http://127.0.0.1:7465/mcp/dev');
    expect($$('[role="tab"]', el).map(text)).toEqual(['MCP Inspector', 'JSON', 'TOML']);
    expect(text($('section[aria-labelledby="cl-manual-t"] .gw-card__footer', el))).toContain('Set up by hand: token inspector-debug gwt_K9xP…, expires in 3 days');
  });

  it('placeholders only when the first answer takes longer than 300 ms', async () => {
    world.list = never;
    vi.useFakeTimers();
    try {
      fixture = TestBed.createComponent(ClientsPage);
      document.body.appendChild(fixture.nativeElement);
      await vi.advanceTimersByTimeAsync(SKELETON_DELAY_MS - 50);
      fixture.detectChanges();
      expect($$('.gw-skeleton')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      fixture.detectChanges();
      expect($$('section[aria-labelledby="cl-local-t"] .gw-skeleton').length).toBeGreaterThan(0);
      expect($('section[aria-labelledby="cl-local-t"]')!.getAttribute('aria-busy')).toBe('true');
      expect(text($('section[aria-labelledby="cl-local-t"] [role="status"]'))).toBe('Loading the clients of this computer');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a first load that fails says so, with Try again and the details', async () => {
    world.list = () => Promise.reject(problem(500, { title: 'Internal error', status: 500, detail: 'The database is busy.' }));
    const el = await render();
    const alert = $('section[aria-labelledby="cl-local-t"] .gw-alert--danger', el)!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(text($('.gw-alert__title', alert))).toBe("The clients of this computer didn't load");
    expect(text($('.gw-alert__body', alert))).toBe('The database is busy.');
    await click(control(alert, 'Details'));
    expect($('#cl-error-details')!.hidden).toBe(false);
    expect(text($('#cl-error-details'))).toContain('GET /api/clients → 500');

    world.list = () => Promise.resolve(kitClients());
    await click(control(alert, 'Try again'));
    expect(card('Cursor')).toBeTruthy();
  });

  it('a reload that fails keeps the cards and says the page may be out of date', async () => {
    await render();
    world.list = () => Promise.reject(problem(503, { title: 'Unavailable', status: 503, detail: 'The core is busy.' }));
    const core = TestBed.inject(CoreStore) as unknown as { instanceChanges: ReturnType<typeof signal<number>> };
    core.instanceChanges.set(1);
    await settle();
    expect(text($('.gw-alert--warning .gw-alert__title'))).toBe('This page may be out of date.');
    expect(card('Codex')).toBeTruthy();
  });

  it('no AI app found: what the scan looks for, Scan again, and Manual setup moves the keyboard there', async () => {
    world.list = () => Promise.resolve(noneFound());
    const el = await render();
    const empty = $('section[aria-labelledby="cl-empty-t"]', el)!;
    expect(text($('.gw-empty__title', empty))).toBe('No AI apps found');
    expect($$('section[aria-labelledby="cl-local-t"] article', el)).toHaveLength(0);

    await click(control(empty, 'Scan again'));
    expect(calls).toContain('scan');
    expect(announced).toEqual(['Scanning this computer for AI apps', 'Scan finished. No AI apps found on this computer.']);

    const link = control(empty, 'Manual setup');
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    await settle();
    expect(document.activeElement?.id).toBe('cl-manual-t');
  });

  it('a core without one-click Connect says so and keeps manual setup', async () => {
    world.list = () => Promise.reject(notAvailable());
    const el = await render();
    expect(text($('section[aria-labelledby="cl-local-t"]', el))).toContain("Connecting apps in one click isn't available in this version of the core yet.");
    expect($('#cl-man-url', el)).toBeTruthy();
  });
});

describe('Clients page: Connect from an app’s row', () => {
  const radios = (root: ParentNode) => $$<HTMLInputElement>('input[type="radio"]', root);
  const label = (r: HTMLInputElement) => text(document.getElementById(r.getAttribute('aria-labelledby')!));

  it('opens the review in a dialog only when asked; closing it writes nothing', async () => {
    await render();
    const cursor = await expandCard('Cursor');
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);

    const dialog = await review('Cursor');
    expect(cursor.contains(dialog)).toBe(true);
    expect(text($('.gw-dialog__title', dialog))).toBe('Connect Cursor');
    expect(text($('.gw-dialog__description', dialog))).toBe('Adds one server to ~/.cursor/mcp.json. Nothing else in the file changes, and a backup is kept.');
    expect(calls).toContain('preview cursor dev token');
    await click(control(dialog, 'Cancel'));
    expect(openDialog()).toBeNull();
    expect(disclosure(cursor).getAttribute('aria-expanded')).toBe('true');
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
  });

  it('shows the exact change before anything is written; Confirm writes exactly that change', async () => {
    await render();
    const dialog = await review('Cursor');
    expect(calls).toContain('preview cursor dev token');
    expect(text(dialog)).toContain('7 additions, 1 deletion');
    expect(text(dialog)).toContain('~/.cursor/mcp.json.bak-2026-10-22');
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);

    await click(control(dialog, 'Confirm and connect'));
    expect(calls).toContain('connect cursor pv_cursor_dev_token');
    expect(calls.some((c) => c.startsWith('open '))).toBe(false);
    expect(openDialog()).toBeNull();
    expect(toasts().map((t) => [t.title, t.body])).toContainEqual([
      'Cursor connected to dev',
      'One server added to ~/.cursor/mcp.json with token cursor-laptop, which expires in 184 days. Backup: ~/.cursor/mcp.json.bak-2026-10-22.',
    ]);
  });

  it('a prod endpoint: the sign-in follows before the change is asked for; what prod refuses stays, unavailable', async () => {
    await render();
    const dialog = await review('Cursor');
    calls = [];
    await choose($<HTMLSelectElement>('select', dialog)!, 'incident-prod');
    expect(calls).toEqual(['preview cursor incident-prod config-bridge']);
    // The dialog offers only what prod allows: a token in the file and the browser sign-in can't be picked here.
    expect(radios(dialog).map(label).filter((l) => l !== 'Through the bridge')).toEqual([]);
    expect(text(dialog)).not.toContain('Token for Cursor');

    // Back on dev the bridge prod forced goes: the endpoint's first sign-in again (kit: "Token in the file").
    await choose($<HTMLSelectElement>('select', dialog)!, 'dev');
    expect(calls.at(-1)).toBe('preview cursor dev token');
    expect(label(radios(dialog).find((r) => r.checked)!)).toBe('Token in the file');
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);
  });

  it('offers browser sign-in without a config preview, with a subtle copy action', async () => {
    await render();
    const dialog = await review('Cursor');
    calls = [];
    await click(radios(dialog)[1]);
    expect(calls).toEqual([]);
    expect(text($('.gw-dialog__description', dialog))).toBe("Opens Cursor's installation dialog to add the endpoint and sign in.");
    expect(text(dialog)).toContain('The link carries only the endpoint URL');
    expect(text(dialog)).not.toContain('What will change');
    const copy = $<HTMLButtonElement>('button[aria-label="Copy Add to Cursor link"]', dialog)!;
    const write = vi.spyOn(TestBed.inject(ClipboardWriter), 'write').mockResolvedValue(true);
    await click(copy);
    expect(write).toHaveBeenCalledWith('cursor://anysphere.cursor-deeplink/mcp/install?name=gaterook-dev&config=eyJ1cmwiOiJodHRwOi8vMTI3LjAuMC4xOjc0NjUvbWNwL2RldiJ9');
    expect(copy.hasAttribute('data-copied')).toBe(true);
    await click(control(dialog, 'Open in browser'));
    expect(calls).toEqual(['browser-sign-in cursor dev', 'open https://cursor.com/install-mcp?name=gaterook-dev&config=eyJ1cmwiOiJodHRwOi8vMTI3LjAuMC4xOjc0NjUvbWNwL2RldiJ9']);
  });

  it.each(['dev', 'incident-prod'])('connects VS Code to %s through its installation dialog without a config write', async (endpoint) => {
    const card: ClientCard = { ...kitClients().clients[2], client: 'vscode', name: 'VS Code', status: 'detected',
      detected: true, links: [], configPath: null, configDisplay: null,
      methods: [{ id: 'oauth', label: 'Sign in through the browser', prodAllowed: true, reason: null }] };
    world.list = async () => ({ scannedAt: null, clients: [card] });
    await render();
    const dialog = await review('VS Code');
    await choose($<HTMLSelectElement>('select', dialog)!, endpoint);
    const link = vsCodeInstallLink({ slug: endpoint, url: `http://127.0.0.1:7465/mcp/${endpoint}` });
    const prepare = vi.spyOn(TestBed.inject(ClientsApi), 'browserSignIn').mockResolvedValue({ link });
    const connect = vi.spyOn(TestBed.inject(ClientsApi), 'connect');
    expect(calls.some((c) => c.startsWith('preview vscode'))).toBe(false);
    expect(control(document, 'Open config')).toBeUndefined();
    await click(control(dialog, 'Confirm and connect'));
    expect(prepare).toHaveBeenCalledExactlyOnceWith('vscode', endpoint);
    expect(calls).toContain(`open ${browserInstallUrl(link)}`);
    expect(connect).not.toHaveBeenCalled();
    expect(toasts().at(-1)?.title).toBe('Continue in VS Code');
  });

  it('shows the Store Copilot limitation without offering a working Connect action', async () => {
    const warning = 'Microsoft Copilot cannot connect to custom MCP servers. Use GitHub Copilot in VS Code.';
    const card: ClientCard = { ...kitClients().clients[2], client: 'microsoft-copilot', name: 'Microsoft Copilot',
      status: 'detected', detected: true, links: [], configPath: null, configDisplay: null, methods: [], warnings: [warning] };
    world.list = async () => ({ scannedAt: null, clients: [card] });
    await render();
    const copilot = await expandCard('Microsoft Copilot');
    expect(text($('[id$="-caption"]', disclosure(copilot)))).toBe('Integration unavailable');
    expect(text(copilot)).toContain(warning);
    const connect = control(copilot, 'Connect endpoint to Microsoft Copilot');
    expect(connect.getAttribute('aria-disabled')).toBe('true');
    calls = [];
    await click(connect);
    expect(calls).toEqual([]);
    expect(openDialog()).toBeNull();
    expect(control(copilot, 'Open config')).toBeUndefined();
  });

  it('opens the browser after OAuth preparation and never writes client config', async () => {
    await render();
    const dialog = await review('Cursor');
    await click(radios(dialog)[1]);
    calls = [];
    let finish!: (value: { link: string }) => void;
    const prepare = vi.spyOn(TestBed.inject(ClientsApi), 'browserSignIn').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const connect = vi.spyOn(TestBed.inject(ClientsApi), 'connect');
    control(dialog, 'Confirm and connect').click();
    expect(prepare).toHaveBeenCalledExactlyOnceWith('cursor', 'dev');
    expect(calls.some((c) => c.startsWith('open '))).toBe(false);
    finish({ link: previewFor('cursor', { endpoint: 'dev', method: 'oauth' }).link! });
    await settle();
    expect(connect).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.startsWith('open '))).toEqual(['open https://cursor.com/install-mcp?name=gaterook-dev&config=eyJ1cmwiOiJodHRwOi8vMTI3LjAuMC4xOjc0NjUvbWNwL2RldiJ9']);
    expect(toasts().at(-1)?.title).toBe('Continue in Cursor');
  });

  it('does not open the browser when OAuth preparation fails', async () => {
    await render();
    const dialog = await review('Cursor');
    await click(radios(dialog)[1]);
    vi.spyOn(TestBed.inject(ClientsApi), 'browserSignIn').mockRejectedValue(problem(409, { status: 409, detail: 'The endpoint is unavailable.' }));
    await click(control(dialog, 'Confirm and connect'));
    expect(calls.some((c) => c.startsWith('open ') || c.startsWith('connect '))).toBe(false);
    expect(toasts().at(-1)?.title).toBe('Cursor sign-in did not open');
  });

  it('allows retrying browser sign-in after the browser fails to open', async () => {
    await render();
    const signIn = async () => {
      const dialog = await review('Cursor');
      const browser = radios(dialog)[1];
      if (!browser.checked) await click(browser);
      await click(control(dialog, 'Confirm and connect'));
    };
    const open = vi.spyOn(TestBed.inject(DesktopBridge), 'openExternal').mockRejectedValueOnce(new Error('Browser unavailable'));
    await signIn();
    expect(toasts().at(-1)?.title).toBe('Cursor sign-in did not open');
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);
    await signIn();
    expect(open).toHaveBeenCalledTimes(2);
    expect(toasts().at(-1)?.title).toBe('Continue in Cursor');
  });

  it('lets browser sign-in proceed even when the config preview fails', async () => {
    world.preview = () => Promise.reject(problem(422, { status: 422, detail: 'Invalid JSON', reason: 'invalid' }));
    await render();
    const dialog = await review('Cursor');
    await click(radios(dialog)[1]);
    expect($('.gw-alert--danger', dialog)).toBeNull();
    expect(text(dialog)).not.toContain('What will change');
    await click(control(dialog, 'Confirm and connect'));
    expect(calls).toContain('browser-sign-in cursor dev');
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);
  });

  it('a change the core refuses says why and can’t be confirmed: nothing is written blind', async () => {
    world.preview = () => Promise.reject(problem(422, { title: 'Not editable', status: 422, detail: 'The file isn’t valid JSON (line 7, column 5).', reason: 'invalid', line: 7, column: 5 }));
    await render();
    const dialog = await review('Cursor');
    const alert = $('.gw-alert--danger', dialog)!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(text($('.gw-alert__title', alert))).toBe("Can't connect Cursor: ~/.cursor/mcp.json is not valid JSON");
    expect(text($('.gw-alert__body', alert))).toBe('The file is unchanged. Fix line 7 in Cursor or an editor, then connect again.');

    const confirm = control(dialog, 'Confirm and connect');
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    expect(text(document.getElementById(confirm.getAttribute('aria-describedby')!))).toBe('The change can’t be written');
    calls = [];
    await click(confirm);
    expect(calls).toEqual([]);
    expect(openDialog()).toBe(dialog);
  });
});

describe('Clients page: the accounts of coding agents', () => {
  const account = (id: string, name: string, more: Partial<AgentAccount> = {}): AgentAccount => ({
    id, name, folder: null, usual: false, isDefault: false, signedInAs: null, signedInAsVerified: false, plan: null,
    limitedUntil: null, createdAt: '2026-10-22T12:00:00Z', version: 3, verified: true, ...more,
  });
  const agent = (id: string, name: string, more: Partial<DevelopmentAgent> = {}) => ({
    id, name, programs: [id], program: `/usr/local/bin/${id}`, protocol: 'acp', accountEnv: null, loginCommand: `${id} login`,
    interactiveLogin: false, maxAccounts: 0, state: 'ready', version: '1.0.0', minimum: null, methods: ['install', 'update'], accounts: [], ...more,
  }) as DevelopmentAgent;
  /** Claude Code and Copilot CLI have no client card; Codex and Antigravity share a row with theirs. */
  const agents = (): DevelopmentAgent[] => [
    agent('claude-code', 'Claude Code', { programs: ['claude'], accounts: [
      account('ac_cc_1', 'Work', { usual: true, isDefault: true, signIn: 'signedIn', signedInAs: 'alex@acme.example', signedInAsVerified: true }),
      account('ac_cc_2', 'Personal', { signIn: 'signedIn', signedInAs: 'alex.morgan@mail.example', signedInAsVerified: true }),
    ] }),
    agent('codex', 'Codex', { accounts: [account('ac_cx_1', 'Usual', { usual: true, isDefault: true, signIn: 'notSignedIn' })] }),
    agent('copilot', 'GitHub Copilot', { state: 'tooOld', version: '1.0.71', minimum: '1.0.88' }),
    agent('antigravity', 'Antigravity', { programs: ['agy'], program: null, state: 'missing', version: null }),
  ];
  const head = (app: ParentNode) => $('.gw-client-card__row', app)!;
  const apps = () => $$('section[aria-labelledby="cl-local-t"] article');
  const dialog = (id: string) => $<HTMLDialogElement>(`#${id}`)!;

  beforeEach(() => (world.agents = () => Promise.resolve(agents())));

  it('shows available apps while setup status is pending, then recovers its first-run layout after a retry', async () => {
    let fail!: (error: unknown) => void;
    world.overview = () => new Promise((_, reject) => { fail = reject; });
    world.list = () => Promise.resolve(foundClients());
    const el = await render();
    const local = $('section[aria-labelledby="cl-local-t"]', el)!;
    expect(card('Cursor')).toBeTruthy();
    expect($('#cl-cc-t', local)).toBeTruthy();
    expect(local.hasAttribute('aria-busy')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, SKELETON_DELAY_MS));
    await settle();
    expect(text(local)).toContain('Loading setup status');

    fail(problem(500, { title: 'Unavailable', detail: 'Setup status is unavailable.' }));
    await settle();
    expect(card('Cursor')).toBeTruthy();
    expect(text(local)).toContain("Setup status couldn't be loaded");
    world.overview = () => Promise.resolve(firstRunOverview());
    await click(control(local, 'Retry setup status'));
    expect($('#cl-rows', local)).toBeTruthy();
    expect(text(local)).not.toContain('Retry setup status');
  });

  it('keeps the client scan visible through a delayed and failed agent read and shows the empty state only after recovery', async () => {
    let fail!: (error: unknown) => void;
    world.list = () => Promise.resolve(noneFound());
    world.agents = () => new Promise((_, reject) => { fail = reject; });
    const el = await render();
    const local = $('section[aria-labelledby="cl-local-t"]', el)!;
    await new Promise((resolve) => setTimeout(resolve, SKELETON_DELAY_MS));
    await settle();
    expect(card('Cursor')).toBeTruthy();
    expect(text(local)).toContain('Loading coding agents and accounts');
    expect($('#cl-empty-t')).toBeNull();

    fail(problem(500, { title: 'Unavailable', detail: 'The agents could not be read.' }));
    await settle();
    expect($('#cl-empty-t')).toBeNull();
    expect(text(local)).toContain("Coding agents and accounts couldn't be loaded");
    world.agents = () => Promise.resolve([]);
    await click(control(local, 'Retry coding agents'));
    expect(text($('#cl-empty-t'))).toBe('No AI apps found');
    expect(calls.filter((call) => call === 'list')).toHaveLength(1);
  });

  it('keeps agent accounts available while clients load or fail, and can retry them while setup is still loading', async () => {
    let fail!: (error: unknown) => void;
    world.list = () => new Promise((_, reject) => { fail = reject; });
    world.overview = never;
    const el = await render();
    const local = $('section[aria-labelledby="cl-local-t"]', el)!;
    expect(local.hasAttribute('aria-busy')).toBe(false);
    await click(disclosure($('#cl-cc-t', local)!));
    expect(text($('caption', local))).toBe('Accounts of Claude Code');

    fail(problem(500, { title: 'Unavailable', detail: 'The clients could not be read.' }));
    await settle();
    expect(text(local)).toContain('The clients could not be read.');
    expect(disclosure($('#cl-cc-t', local)!).getAttribute('aria-expanded')).toBe('true');
    world.list = () => Promise.resolve(kitClients());
    await click(control(local, 'Try again'));
    expect(card('Cursor')).toBeTruthy();
    expect($$('[data-client="codex"]', local)).toHaveLength(1);
    expect(text(local)).not.toContain('The clients could not be read.');
  });

  it('retains accounts and marks them out of date if a subsequent agent read fails', async () => {
    const el = await render();
    world.agents = () => Promise.reject(problem(500, { title: 'Unavailable', detail: 'Try again later.' }));
    events.emit('development.agents', {});
    await settle();
    expect(text(el)).toContain('Coding agents and accounts may be out of date');
    expect(text(disclosure($('#cl-cc-t')!))).toContain('2 accounts');
  });

  it('gives every app one row: its accounts and its endpoints together, agents without a client too', async () => {
    await render();
    // Ready agents with no client lead, the clients keep the core's order, what needs an install ends the list.
    expect(apps().map((app) => [app.dataset['client'], text($('.gw-text-caption', head(app))), text($('.gw-status__label', head(app)))])).toEqual([
      ['claude-code', '2 accounts', ''],
      ['claude-desktop', '2 endpoints, one of them prod', ''],
      ['codex', '1 account · 1 endpoint', 'Sign-in needed'],
      ['cursor', 'No endpoint', ''],
      ['antigravity', 'Not found on this computer', 'Not installed'],
      ['copilot', 'copilot 1.0.71 · GateRook needs 1.0.88 or later', 'Update needed'],
    ]);
    expect(apps().map((app) => app.id)).toEqual(['cl-cc-t', 'cl-cd-t', 'cl-cx-t', 'cl-cu-t', 'cl-ag-t', 'cl-cp-t']);

    // Codex: the accounts GateRook starts it with, above the endpoint it reaches when you run it yourself.
    const codex = await expandCard('Codex');
    expect(text($('caption', codex))).toBe('Accounts of Codex');
    expect(control(codex, 'Disconnect Codex')).toBeTruthy();
    await click(control(codex, 'Sign in to Codex account Usual'));
    expect(dev['signIn']).toHaveBeenCalledWith('ac_cx_1');
    expect(dialog('ag-add').open).toBe(true);
    dialog('ag-add').close();
    await click(control(codex, 'Add account of Codex'));
    expect(dialog('ag-add').querySelector<HTMLInputElement>('input[value="codex"]')!.checked).toBe(true);
    dialog('ag-add').close();

    // Claude Code has no MCP client here: its row holds its accounts only.
    const claude = $('#cl-cc-t')!;
    await click(disclosure(claude));
    expect($$('tbody tr th', claude).map(text)).toEqual(['Work Default', 'Personal']);
    expect(control(claude, 'View activity of Claude Code').getAttribute('href')).toBe('/activity?q=client:claude-code');
    expect(control(claude, 'Connect endpoint')).toBeUndefined();
    await click(control(claude, 'Add account of Claude Code'));
    expect(dialog('ag-add').querySelector<HTMLInputElement>('input[value="claude-code"]')!.checked).toBe(true);
    dialog('ag-add').close();

    // An old program: its maker's installer, after the exact command is shown.
    await click(control($('#cl-cp-t')!, 'Update GitHub Copilot CLI'));
    expect(dev['installPlan']).toHaveBeenCalledWith('copilot', 'update');
    expect(dialog('ag-install').open).toBe(true);
    // Nothing here touched an app's config: no Connect or Disconnect was asked for.
    expect(calls.filter((c) => /^(preview|connect|disconnect) /.test(c))).toEqual([]);
  });

  it('opens an agent’s row from a link of Tasks, and the installer an address asks for', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/clients?dialog=install&agent=antigravity#cl-cc-t');
    await render();
    expect(disclosure($('#cl-cc-t')!).getAttribute('aria-expanded')).toBe('true');
    expect(dev['installPlan']).toHaveBeenCalledWith('antigravity', 'install');
    expect(dialog('ag-install').open).toBe(true);
    // The address is cleared, so a reload doesn't open the installer again.
    expect(router.url).toBe('/clients#cl-cc-t');
  });

  it('Scan again looks for the apps and for the agents’ programs', async () => {
    const el = await render();
    world.list = () => Promise.resolve(noneFound());
    world.agents = () => Promise.resolve(agents().map((a) => (a.id === 'copilot' ? { ...a, state: 'ready', version: '1.0.90' } as DevelopmentAgent : a)));
    await click(control(el, 'Scan again'));
    expect(calls).toContain('scan');
    expect(dev['scan']).toHaveBeenCalledTimes(1);
    expect(announced.at(-1)).toContain('Claude Code, Codex and GitHub Copilot CLI found.');
    expect(announced.at(-1)).not.toContain('No AI apps found');
    expect(apps().map((app) => app.dataset['client']).slice(0, 2)).toEqual(['claude-code', 'copilot']);
  });

  it('keeps the client scan after an agent scan failure and retries detection before declaring the computer empty', async () => {
    world.agents = () => Promise.resolve([]);
    const el = await render();
    world.list = () => Promise.resolve(noneFound());
    dev['scan'].mockRejectedValueOnce(problem(500, { title: 'Scan failed', detail: 'Could not scan for coding agents.' }));
    await click(control(el, 'Scan again'));
    expect(text(disclosure(card('Cursor')))).toContain('Not found on this computer');
    expect(text(el)).toContain('Coding agents and accounts may be out of date');
    expect($('#cl-empty-t')).toBeNull();
    await click(control(el, 'Retry coding agents'));
    expect(dev['scan']).toHaveBeenCalledTimes(2);
    expect(dev['agents']).toHaveBeenCalledTimes(1);
    expect(text($('#cl-empty-t'))).toBe('No AI apps found');
  });

  it('keeps newly detected agents after a client scan failure and retries only the client scan', async () => {
    world.agents = () => Promise.resolve([]);
    world.list = () => Promise.resolve(noneFound());
    const el = await render();
    world.agents = () => Promise.resolve(agents());
    world.list = () => Promise.reject(problem(500, { title: 'Scan failed', detail: 'App detection is unavailable.' }));
    await click(control(el, 'Scan again'));
    expect(text(disclosure($('#cl-cc-t')!))).toContain('2 accounts');
    expect($('#cl-empty-t')).toBeNull();
    expect(text(el)).toContain("The app scan didn't finish");
    world.list = () => Promise.resolve(kitClients());
    await click(control($('#cl-local-t')!.closest('section')!, 'Try again'));
    expect(calls.filter((call) => call === 'scan')).toHaveLength(2);
    expect(dev['scan']).toHaveBeenCalledTimes(1);
    expect(text(el)).not.toContain("The app scan didn't finish");
  });
});

describe('Clients page: Disconnect and Remove bridge', () => {
  it('Codex: the confirm says what goes and from where, Cancel has the keyboard, Disconnect takes it back', async () => {
    await render();
    const codex = await expandCard('Codex');
    const opener = control(codex, 'Disconnect Codex');
    await click(opener);
    expect(calls).toContain('disconnect-preview cl_cx_dev');
    const dialog = openDialog()!;
    expect(text($('.gw-dialog__title', dialog))).toBe('Disconnect Codex?');
    expect(text(dialog)).toContain("The helper's grant codex-laptop");
    expect(text(dialog)).toContain('~/.codex/config.toml.bak-2026-10-22');
    expect(text(document.activeElement)).toBe('Cancel');

    await click(control(dialog, 'Disconnect Codex'));
    expect(calls).toContain('disconnect cl_cx_dev pv_codex_out');
    expect(openDialog()).toBeNull();
    expect(toasts().map((t) => t.title)).toContain('Codex disconnected');
  });

  it('a Codex file the core can’t change: the confirm says so, Disconnect still ends the access, and the warning stays', async () => {
    const byHand = { file: '~/.codex/config.toml', entry: 'gaterook-dev', reason: "The file isn't valid TOML (line 3, column 7). GateRook changes nothing." };
    world.disconnectPreview = () => Promise.resolve({ ...codexDisconnect(), files: [], byHand });
    world.disconnect = (id) => Promise.resolve({ linkId: id, entryRemoved: false, rejectedApprovals: 0, notes: [], byHand });
    await render();
    const codex = await expandCard('Codex');
    await click(control(codex, 'Disconnect Codex'));
    const dialog = openDialog()!;
    expect(text(dialog)).toContain("GateRook can't change ~/.codex/config.toml");
    expect(text(dialog)).toContain('Disconnect still revokes the access; remove [mcp_servers.gaterook-dev] from ~/.codex/config.toml by hand.');
    expect(text(dialog)).not.toContain('.bak-');
    expect(text(dialog)).not.toContain('Removes');
    expect(text(dialog)).toContain("The helper's grant codex-laptop");

    await click(control(dialog, 'Disconnect Codex'));
    expect(calls).toContain('disconnect cl_cx_dev pv_codex_out');
    const toast = toasts().at(-1)!;
    expect(toast.tone).toBe('warning');
    expect(toast.timeout).toBe(0);
    expect(toast.title).toBe('Codex disconnected');
    expect(toast.body).toContain('Remove [mcp_servers.gaterook-dev] from it by hand.');
  });

  it('Claude Desktop from one endpoint keeps the other; Remove bridge takes every endpoint', async () => {
    await render();
    const cd = await expandCard('Claude Desktop');
    await click(control(cd, 'Disconnect Claude Desktop from dev'));
    const dialog = openDialog()!;
    expect(text($('.gw-dialog__title', dialog))).toBe('Disconnect Claude Desktop from dev?');
    expect(text(dialog)).toContain('The bridge stays installed for incident-prod.');
    await click(control(dialog, 'Disconnect from dev'));
    expect(calls).toContain('disconnect cl_cd_dev pv_cd_dev_out');
    expect(toasts().at(-1)?.body).toBe('incident-prod still works through the bridge.');

    await click(control(card('Claude Desktop'), 'Remove bridge from Claude Desktop'));
    const remove = openDialog()!;
    expect(text(document.activeElement)).toBe('Cancel');
    expect(text(remove)).toContain('incident-prod');
    await click(control(remove, 'Remove bridge from Claude Desktop'));
    expect(calls).toContain('remove-bridge');
    expect(toasts().at(-1)?.title).toBe('Bridge removed from Claude Desktop');
  });

  it('Check again is busy while it looks and says what it found', async () => {
    await render();
    const check = control(await expandCard('Antigravity'), 'Check again for Antigravity');
    await click(check);
    expect(calls).toContain('scan');
    expect(announced).toEqual(['Looking for Antigravity', 'Antigravity is still not installed.']);
  });
});

describe('Clients page: an extension with an older bridge', () => {
  /** incident-prod's extension still runs the bridge an older GateRook built it with. */
  const olderProd = (): ClientsView =>
    kitClients({
      clients: kitClients().clients.map((c) =>
        c.client === 'claude-desktop' ? { ...c, links: c.links.map((l) => (l.endpoint === 'incident-prod' ? { ...l, bridgeVersion: '0.4.3', bridgeUpdate: '0.5.0' } : l)) } : c,
      ),
    });

  it('a current extension says nothing about its bridge', async () => {
    await render();
    const cd = await expandCard('Claude Desktop');
    expect(text(cd).toLowerCase()).not.toContain('runs bridge');
    expect(control(cd, 'Reinstall extension')).toBeUndefined();
  });

  it('names the older extension and reinstalls it for the same access, then opens it in Claude Desktop', async () => {
    world.list = () => Promise.resolve(olderProd());
    Object.assign(TestBed.inject(DesktopBridge), { available: true });
    const open = vi.spyOn(TestBed.inject(DesktopBridge), 'openMcpb');
    await render();
    const cd = await expandCard('Claude Desktop');
    expect(text(cd)).toContain('The incident-prod extension runs bridge 0.4.3');
    expect(text(cd)).toContain('GateRook 0.5.0 has a newer one.');
    expect(text(cd)).toContain('It keeps its access and your Allow.');
    expect(text(cd)).not.toContain('The dev extension runs');
    await click(control(cd, 'Reinstall extension for incident-prod'));
    expect(calls).toContain('reinstall cl_cd_prod');
    expect(open).toHaveBeenCalledWith('cl_cd_prod');
    // The same access: no preview, no Connect, so no new grant.
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);
    expect(calls.slice(calls.indexOf('reinstall cl_cd_prod')), 'the cards are read again').toContain('list');
    expect(toasts().at(-1)).toMatchObject({ tone: 'info', title: 'Update incident-prod in Claude Desktop' });
  });

  it('without the desktop app it names the file to open; a refusal says why and opens nothing', async () => {
    world.list = () => Promise.resolve(olderProd());
    const open = vi.spyOn(TestBed.inject(DesktopBridge), 'openMcpb');
    await render();
    const cd = await expandCard('Claude Desktop');
    await click(control(cd, 'Reinstall extension for incident-prod'));
    expect(toasts().at(-1)?.body).toBe('Open /Users/maria/.gaterook/clients/claude-desktop/gaterook-incident-prod.mcpb in Claude Desktop to update it. It keeps its access.');

    vi.spyOn(TestBed.inject(ClientsApi), 'reinstall').mockRejectedValueOnce(
      problem(409, { title: 'Access is not active', detail: 'The access of this extension was revoked or changed outside GateRook: connect Claude Desktop again.' }),
    );
    await click(control(card('Claude Desktop'), 'Reinstall extension for incident-prod'));
    expect(toasts().at(-1)).toMatchObject({ tone: 'danger', title: "The incident-prod extension wasn't reinstalled", body: 'The access of this extension was revoked or changed outside GateRook: connect Claude Desktop again.' });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('Clients page: local access', () => {
  it('keeps remote access hidden even when the core has a tunnel and grants', async () => {
    world.tunnel = () => Promise.resolve({ ...DEMO_TUNNEL_OFF, state: 'on' });
    world.grants = () => Promise.resolve(DEMO_GRANTS);
    await TestBed.inject(Router).navigateByUrl('/clients#cl-ai-t');
    const el = await render();
    expect($('article[aria-labelledby="cl-ai-t"]', el)).toBeNull();
    expect($('section[aria-labelledby="cl-web-t"]', el)).toBeNull();
    expect(control(el, 'Publish for claude.ai')).toBeUndefined();
    expect(calls.some((c) => c.startsWith('publish '))).toBe(false);
  });
});

describe('Clients page: live', () => {
  it('updates a collapsed app status without opening its details or moving its row', async () => {
    await render();
    const codex = card('Codex');
    const order = $$('section[aria-labelledby="cl-local-t"] article').map((app) => app.dataset['client']);
    world.list = () => Promise.resolve(kitClients({ clients: kitClients().clients.map((client) => client.client === 'codex'
      ? { ...client, status: 'error', statusText: 'The entry changed outside GateRook.' }
      : client) }));

    events.emit('clients.drift', { client: 'codex' });
    await settle();

    expect(card('Codex')).toBe(codex);
    expect(text($('.gw-status__label', disclosure(codex)))).toBe('Error');
    expect(disclosure(codex).getAttribute('aria-expanded')).toBe('false');
    expect(details(codex).hidden).toBe(true);
    expect($$('section[aria-labelledby="cl-local-t"] article').map((app) => app.dataset['client'])).toEqual(order);
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);
  });

  it('clients.drift reads the cards again', async () => {
    await render();
    calls = [];
    world.list = () => Promise.resolve(kitClients({ clients: kitClients().clients.filter((c) => c.client !== 'codex') }));
    events.emit('clients.drift', { client: 'codex' });
    await settle();
    expect(calls[0]).toBe('list');
    expect(card('Codex')).toBeNull();
    expect($$('section[aria-labelledby="cl-local-t"] article').map((app) => app.dataset['client'])).toEqual(['claude-desktop', 'cursor', 'antigravity']);
  });
});

describe('Clients page: first run and setup (kit ?state=first-run | setup)', () => {
  const toolRow = (name: string, mode: ToolRow['mode']): ToolRow => ({
    toolKey: name,
    name,
    annotations: { readOnlyHint: mode === 'READ_ONLY', destructiveHint: mode !== 'READ_ONLY', idempotentHint: false, openWorldHint: false },
    declaredBy: null,
    mode,
    storedMode: mode,
    readOnlyAllowed: mode === 'READ_ONLY',
    reason: null,
    readOnlyConfirmed: false,
    definitionHash: null,
    overrides: null,
    version: 1,
  });
  const never: TunnelState = { ...DEMO_TUNNEL_OFF, endpoint: null, since: null, history: [] };
  const rows = (el: ParentNode) => $$('#cl-rows > li', el);
  const kv = (root: ParentNode) => $$('.gw-kv__row', root).map((r) => [text($('dt', r)), text($('dd', r))]);

  function firstRun(): void {
    world.overview = () => Promise.resolve(firstRunOverview());
    world.list = () => Promise.resolve(foundClients());
    world.endpoints = () => Promise.resolve([]);
    world.tunnel = () => Promise.resolve(never);
    world.grants = () => Promise.resolve([]);
  }

  function setup(): void {
    world.overview = () => Promise.resolve(setupOverview());
    world.list = () => Promise.resolve(foundClients());
    world.endpoints = () => Promise.resolve(setupEndpoints());
    world.tools = () =>
      Promise.resolve([
        { group: 'core', connection: null, env: null, tools: [toolRow('list_connections', 'OFF')] },
        { group: 'dev-db', connection: 'dev-db', env: 'dev', tools: [toolRow('sql_list_schemas', 'READ_ONLY'), toolRow('sql_query', 'READ_ONLY'), toolRow('sql_execute', 'APPROVAL')] },
      ]);
    world.tunnel = () => Promise.resolve(never);
    world.grants = () => Promise.resolve([]);
  }

  /** The page as Overview's links open it: `/clients#cl-cx-t`. */
  async function arrive(fragment: string): Promise<HTMLElement> {
    await TestBed.inject(Router).navigateByUrl(`/clients#${fragment}`);
    return render();
  }

  it('first run: the apps found are quiet rows whose Connect waits for an endpoint, and says why', async () => {
    firstRun();
    const el = await render();
    expect(text($('.gw-page-header__description', el))).toBe(
      'Claude Desktop, Codex and Cursor are already on this computer. Create an endpoint first, then connect your AI app. Connect shows the exact change before anything is written.',
    );
    expect($$('.gw-page-header__meta .gw-status__label', el)).toHaveLength(0);
    expect($$('.gw-btn--primary', el).filter((b) => !b.closest('dialog')).map((b) => [text(b), b.getAttribute('href')])).toEqual([['Open endpoints', '/endpoints']]);
    expect($('.gw-how-it-works', el)).toBeNull();
    expect($('#cl-manual-t', el)).toBeNull();
    expect(text($('section[aria-labelledby="cl-local-t"] .gw-section__description', el))).toBe('These apps reach the gateway at 127.0.0.1:7465 directly, once you connect them.');

    expect($('#cl-rows', el)!.getAttribute('aria-label')).toBe('AI apps on this computer');
    expect(rows(el).map((r) => [text($('h3', r)), text($('.gw-client-card__via', r)), text($('.gw-status__label', r))])).toEqual([
      ['Claude Desktop', 'Found on this computer · Bridge extension (.mcpb)', 'Detected, not connected'],
      ['Codex', 'Found on this computer · ~/.codex/config.toml', 'Detected, not connected'],
      ['Cursor', 'Found on this computer · ~/.cursor/mcp.json', 'Detected, not connected'],
      ['Antigravity', 'Not found on this computer · ~/.gemini/config/mcp_config.json', 'Not installed'],
    ]);
    const connect = control($('#cl-cx-row', el)!, 'Connect Codex');
    expect([connect.tagName, connect.getAttribute('aria-disabled'), connect.getAttribute('aria-describedby')]).toEqual(['BUTTON', 'true', 'cl-first-why']);
    expect(text($('#cl-first-why', el))).toBe('Create an endpoint first, then connect your AI app. Open endpoints');
    await click(connect);
    expect(calls.filter((c) => c.startsWith('preview'))).toEqual([]);
    const ag = $('#cl-ag-row', el)!;
    expect(control(ag, 'How to install Antigravity (opens in your browser)').getAttribute('href')).toBe('https://antigravity.google/');
    expect(control(ag, 'Check again for Antigravity')).toBeTruthy();

    expect($('article[aria-labelledby="cl-ai-t"]', el)).toBeNull();
  });

  it('offers the endpoint prerequisite without a manual link when no apps or endpoints are present', async () => {
    firstRun();
    world.list = async () => noneFound();
    const el = await render();
    expect($('#cl-empty-t', el)).not.toBeNull();
    expect($('.gw-page-header__actions .gw-btn--primary', el)?.getAttribute('href')).toBe('/endpoints');
    expect($('a[href$="#cl-manual-t"]', el)).toBeNull();
    expect($('#cl-manual-t', el)).toBeNull();
  });

  it('first run: Overview’s How to install (#cl-ag-t) puts the keyboard on that app’s row', async () => {
    firstRun();
    await arrive('cl-ag-t');
    await settle();
    expect(document.activeElement?.id).toBe('cl-ag-row-t');
  });

  it('first run: an empty endpoint enables Connect and waits for confirmation before writing', async () => {
    firstRun();
    world.endpoints = async () => setupEndpoints().map((endpoint) => ({ ...endpoint, connections: { total: 0, byEnv: {} }, tools: { read: 0, approval: 0, off: 0 } }));
    const el = await render();
    expect($('#cl-first-why', el)).toBeNull();
    expect(text($('.gw-page-header__description', el))).toContain('Connect your AI app to an endpoint to import connections with AI');
    for (const app of ['Claude Desktop', 'Codex', 'Cursor']) {
      expect(control(el, `Connect ${app}`).getAttribute('aria-disabled')).toBeNull();
    }
    expect($('#cl-manual-t', el)).not.toBeNull();
    await click(control($('#cl-cx-row', el)!, 'Connect Codex'));
    const review = $('article[aria-labelledby="cl-cx-s-t"]', el)!;
    expect(review).not.toBeNull();
    expect(text(review)).not.toContain('dev-db');
    expect(calls).toContain('preview codex dev helper');
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
    await click(control(review, 'Connect Codex'));
    expect(calls).toContain('connect codex pv_codex_dev_helper');
  });

  it('first run: an Overview link waits for endpoints, then opens the empty endpoint review', async () => {
    firstRun();
    let finish!: (endpoints: EndpointSummary[]) => void;
    world.endpoints = () => new Promise((resolve) => { finish = resolve; });
    const el = await arrive('cl-cx-t');
    expect(control(el, 'Connect Codex').getAttribute('aria-disabled')).toBe('true');
    expect(text($('#cl-first-why', el))).toContain('Loading endpoints');
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);
    finish(setupEndpoints().map((endpoint) => ({ ...endpoint, connections: { total: 0, byEnv: {} } })));
    await settle();
    expect($('article[aria-labelledby="cl-cx-s-t"]', el)).not.toBeNull();
    expect(calls).toContain('preview codex dev helper');
    expect(document.activeElement?.id).toBe('cl-cx-s-t');
  });

  it('first run: a failed endpoint load explains why Connect is unavailable', async () => {
    firstRun();
    world.endpoints = () => Promise.reject(problem(503, { status: 503, detail: 'Try again later.' }));
    const el = await arrive('cl-cx-t');
    expect(control(el, 'Connect Codex').getAttribute('aria-disabled')).toBe('true');
    expect(text($('#cl-first-why', el))).toContain("Endpoints couldn't be loaded");
    expect(control(el, 'Open endpoints').getAttribute('href')).toBe('/endpoints');
    expect(calls.some((call) => call.startsWith('preview '))).toBe(false);
  });

  it('setup: Overview’s Connect (#cl-cx-t) opens Codex’s review on top, heading focused, with what it can use', async () => {
    setup();
    const el = await arrive('cl-cx-t');
    await settle();
    expect(text($('.gw-page-header__description', el))).toBe(
      'Connect the AI app you use, and it can start reading dev-db. You see the exact change before anything is written, and Disconnect takes it back.',
    );
    expect(text($('section[aria-labelledby="cl-local-t"] .gw-section__description', el))).toBe(
      'These apps reach the gateway at 127.0.0.1:7465 directly. The one you connect gets the tools of endpoint dev and nothing else.',
    );
    const review = $('article[aria-labelledby="cl-cx-s-t"]', el)!;
    expect(document.activeElement?.id).toBe('cl-cx-s-t');
    expect(text($('.gw-client-card__flow > p', review))).toBe(
      "Found on this computer. Connect adds one server to Codex's config, with a backup first. Nothing is written until you click Connect Codex.",
    );
    expect(text($('.gw-client-card__step h4', review))).toBe('What Codex can use');
    expect(kv($('.gw-client-card__step', review)!)).toEqual([
      ['Connection', 'dev-db environment dev · PostgreSQL 16'],
      ['Tools', 'sql_list_schemas and sql_query run at once (read only). sql_execute waits for your approval.'],
      ['Endpoint', 'dev · http://127.0.0.1:7465/mcp/dev'],
    ]);
    expect(text($('.gw-client-card__step .gw-text-caption', review))).toBe('dev-db is on endpoint dev, your only endpoint. Anything you add to dev later reaches Codex too.');
    // One endpoint: no select. What will change comes from the core before anything is written; Connect is alone.
    expect($('select', review)).toBeNull();
    expect(calls).toContain('preview codex dev helper');
    expect(calls).toContain('tools dev');
    expect($$('.gw-card__footer .gw-btn', review).map(text)).toEqual(['Back to apps', 'Connect Codex']);
    // The other apps stay quiet rows, under their own label.
    expect(text($('#cl-other-t', el))).toBe('Other apps on this computer');
    expect($('#cl-rows', el)!.getAttribute('aria-labelledby')).toBe('cl-other-t');
    expect(rows(el).map((r) => text($('h3', r)))).toEqual(['Claude Desktop', 'Cursor', 'Antigravity']);
  });

  it('setup: Cursor browser sign-in opens from the initial review without a config write', async () => {
    setup();
    const el = await arrive('cl-cu-t');
    await settle();
    const review = $('article[aria-labelledby="cl-cu-s-t"]', el)!;
    expect(document.activeElement?.id).toBe('cl-cu-s-t');
    await click($<HTMLInputElement>('input[value="oauth"]', review)!);
    expect(text(review)).not.toContain('What will change');
    await click(control(review, 'Connect Cursor'));
    expect(calls).toContain('browser-sign-in cursor dev');
    expect(calls.some((call) => call.startsWith('connect ') || call === 'preview cursor dev oauth')).toBe(false);
    expect(toasts().at(-1)?.title).toBe('Continue in Cursor');
  });

  it('setup: Connect writes the change; the card stays on top with “Check that it works” and the prompt to copy', async () => {
    setup();
    const el = await arrive('cl-cx-t');
    await settle();
    const codexLinked = foundClients();
    world.list = () =>
      Promise.resolve({
        ...codexLinked,
        clients: codexLinked.clients.map((c) => (c.client === 'codex' ? { ...kitClients().clients.find((k) => k.client === 'codex')!, status: 'needs-restart', statusText: 'Needs restart' } : c)),
      });
    await click(control($('article[aria-labelledby="cl-cx-s-t"]', el)!, 'Connect Codex'));
    await settle();
    expect(calls).toContain('connect codex pv_codex_dev_helper');
    expect($('article[aria-labelledby="cl-cx-s-t"]', el)).toBeNull();
    const codex = card('Codex');
    expect(document.activeElement).toBe($('.gw-card__title', codex));
    const check = $('section[aria-labelledby="cl-cx-check-t"]', el)!;
    expect(text($('h4', check))).toBe('Check that it works');
    expect(text($('label', check))).toBe('After the restart, open a new chat in Codex and ask');
    expect($<HTMLInputElement>('#cl-cx-ask', check)!.value).toBe('Show me the tables in dev-db');
    expect(text($('.gw-text-caption', check))).toBe(
      'Look for its first request in Activity. Reads run at once; if it tries sql_execute, the request waits for you in Approvals.',
    );
    expect(control(check, 'Activity').getAttribute('href')).toBe('/activity');
    expect(rows(el).map((r) => text($('h3', r)))).toEqual(['Claude Desktop', 'Cursor', 'Antigravity']);
  });

  it('setup: a row’s Connect opens that app’s review, one at a time; manual setup waits behind its toggle', async () => {
    setup();
    const el = await arrive('cl-cx-t');
    await settle();
    await click(control($('#cl-cu-row', el)!, 'Connect Cursor'));
    await settle();
    expect($('article[aria-labelledby="cl-cx-s-t"]', el)).toBeNull();
    expect($('article[aria-labelledby="cl-cu-s-t"]', el)).not.toBeNull();
    expect(document.activeElement?.id).toBe('cl-cu-s-t');
    expect(rows(el).map((r) => text($('h3', r)))).toEqual(['Claude Desktop', 'Codex', 'Antigravity']);

    const toggle = control($('section[aria-labelledby="cl-manual-t"]', el)!, 'Show manual setup');
    const manual = $('#cl-manual-p', el)!;
    expect([toggle.getAttribute('aria-expanded'), manual.hidden]).toEqual(['false', true]);
    await click(toggle);
    expect([toggle.getAttribute('aria-expanded'), manual.hidden]).toEqual(['true', false]);
  });

  it('setup keeps browser publishing hidden', async () => {
    setup();
    const el = await render();
    expect($('article[aria-labelledby="cl-ai-t"]', el)).toBeNull();
    expect(control(el, 'Publish for claude.ai')).toBeUndefined();
  });

  it('closes the inline review on browser Back, restores the row and reopens it on Forward', async () => {
    setup();
    const router = TestBed.inject(Router);
    router.setUpLocationChangeListener();
    await router.navigateByUrl('/clients');
    const el = await render();
    await click(control($('#cl-cu-row', el)!, 'Connect Cursor'));
    expect(document.activeElement?.id).toBe('cl-cu-s-t');

    TestBed.inject(Location).back();
    await settle();
    expect(router.url).toBe('/clients');
    expect($('#cl-cu-s-t', el)).toBeNull();
    expect(document.activeElement).toBe(control($('#cl-cu-row', el)!, 'Connect Cursor'));
    expect(control($('#cl-cu-row', el)!, 'Connect Cursor').tabIndex).toBe(0);

    TestBed.inject(Location).forward();
    await settle();
    expect(document.activeElement?.id).toBe('cl-cu-s-t');
    await click(control($('article[aria-labelledby="cl-cu-s-t"]', el)!, 'Back to apps'));
    expect(document.activeElement).toBe(control($('#cl-cu-row', el)!, 'Connect Cursor'));
    TestBed.inject(Location).forward();
    await settle();
    expect(document.activeElement?.id).toBe('cl-cu-s-t');
  });

  it('returns from a deep-linked inline review with Escape without writing a connection', async () => {
    setup();
    const el = await arrive('cl-cu-t');
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(TestBed.inject(Router).url).toBe('/clients');
    expect(document.activeElement).toBe(control($('#cl-cu-row', el)!, 'Connect Cursor'));
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
  });

  it('in use: an app’s anchor puts the keyboard on its card', async () => {
    world.tunnel = () => Promise.resolve(DEMO_TUNNEL_OFF);
    await arrive('cl-cd-t');
    await settle();
    expect(document.activeElement).toBe($('.gw-card__title', card('Claude Desktop')));
    expect(disclosure(card('Claude Desktop')).getAttribute('aria-expanded')).toBe('true');
    expect(details(card('Claude Desktop')).hidden).toBe(false);
    expect(disclosure(card('Cursor')).getAttribute('aria-expanded')).toBe('false');
  });
});


describe('Overview Connect links', () => {
  it('opens a real review for the exact requested endpoint when the app already has another connection', async () => {
    await TestBed.inject(Router).navigateByUrl('/clients?connect=codex&endpoint=incident-prod#cl-cx-t');
    const el = await render();
    const review = el.querySelector('[data-requested-client="codex"]');
    expect(review).not.toBeNull();
    expect(text(review)).toContain('incident-prod');
    expect(calls.some((call) => call.startsWith('preview codex incident-prod '))).toBe(true);
    expect(calls.some((call) => call.startsWith('preview codex dev '))).toBe(false);
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
    expect(document.activeElement?.id).toBe('cl-cx-requested-t');
  });

  it.each(['missing', 'paused', 'blocked'])('does not silently substitute another endpoint when the requested endpoint is %s', async (state) => {
    if (state !== 'missing') world.endpoints = async () => kitEndpoints().map((endpoint) => endpoint.slug === 'incident-prod' ? {
      ...endpoint, status: state === 'paused' ? 'disabled' : endpoint.status, blockedReason: state === 'blocked' ? 'Review endpoint configuration.' : null,
    } : endpoint);
    await TestBed.inject(Router).navigateByUrl(`/clients?connect=codex&endpoint=${state === 'missing' ? 'removed' : 'incident-prod'}#cl-cx-t`);
    const el = await render();
    expect(el.querySelector('[data-requested-client]')).toBeNull();
    expect(text(el)).toContain(state === 'missing' ? 'requested endpoint is unavailable' : state === 'paused' ? 'Turn on incident-prod' : 'Review endpoint configuration.');
    if (state === 'missing') expect(control(el, 'Choose an endpoint on the connection map').getAttribute('href')).toBe('/connections/map');
    expect(calls.some((call) => /^(preview|connect) codex /.test(call))).toBe(false);
  });

  it('lets a direct connection-map visitor return to the app disclosure', async () => {
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/clients?connect=codex&endpoint=incident-prod#cl-cx-t');
    const el = await render();
    await click(control($('[data-requested-client="codex"]', el)!, 'Back to apps'));
    expect(router.url).toBe('/clients');
    expect($('[data-requested-client]', el)).toBeNull();
    expect(document.activeElement).toBe(disclosure(card('Codex')));
    expect(disclosure(card('Codex')).tabIndex).toBe(0);
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
  });

  it('reports an existing connection without creating another one', async () => {
    await TestBed.inject(Router).navigateByUrl('/clients?connect=codex&endpoint=dev#cl-cx-t');
    const el = await render();
    expect(text(el)).toContain('Codex is already connected to dev.');
    expect(calls.some((call) => /^(preview|connect) codex /.test(call))).toBe(false);
  });

  it('lets an app reconnect through the normal review when its previous link was revoked', async () => {
    world.list = async () => ({ ...kitClients(), clients: kitClients().clients.map((client) => client.client === 'codex' ? {
      ...client, links: client.links.map((link) => ({ ...link, status: 'revoked' as const })),
    } : client) });
    await TestBed.inject(Router).navigateByUrl('/clients?connect=codex&endpoint=dev#cl-cx-t');
    const el = await render();
    expect(el.querySelector('[data-requested-client="codex"]')).not.toBeNull();
    expect(calls.some((call) => call.startsWith('preview codex dev '))).toBe(true);
    expect(calls.some((call) => call.startsWith('connect '))).toBe(false);
  });
});

describe('Microsoft Store client setup', () => {
  function storeEdition(): void {
    Object.assign(TestBed.inject(DesktopBridge), { available: true, windowsStore: true });
  }

  it('offers client cards and scanning while keeping manual setup as a collapsed fallback', async () => {
    storeEdition();
    const el = await render();
    expect(card('Claude Desktop')).not.toBeNull();
    expect(card('Codex')).not.toBeNull();
    expect(card('Cursor')).not.toBeNull();
    expect(el.querySelector<HTMLElement>('#cl-manual-p')?.hidden).toBe(true);
    expect(control(el, 'Scan again')).toBeDefined();
    expect(calls.some((c) => /^(connect |disconnect |remove-bridge)/.test(c))).toBe(false);
  });

  it('preserves the endpoint from an endpoint detail link for manual fallback', async () => {
    storeEdition();
    vi.spyOn(TestBed.inject(ClientsApi), 'manual').mockImplementation(async (slug) => ({ ...kitManual(), endpoint: slug, url: `http://127.0.0.1:7465/mcp/${slug}` }));
    await TestBed.inject(Router).navigateByUrl('/clients?endpoint=incident-prod#cl-manual-t');
    const el = await render();
    expect(el.querySelector<HTMLInputElement>('#cl-man-url')?.value).toBe('http://127.0.0.1:7465/mcp/incident-prod');
    expect(control(el, 'Create a token').getAttribute('href')).toBe('/endpoints/incident-prod?tab=tokens');
    expect(document.activeElement?.id).toBe('cl-manual-t');
  });

  it('preselects the linked endpoint in Connect and surfaces a core refusal without writing', async () => {
    storeEdition();
    world.preview = () => Promise.reject(problem(403, { title: 'Setup unavailable', status: 403, detail: 'Use a configuration path outside AppData.' }));
    await TestBed.inject(Router).navigateByUrl('/clients?endpoint=incident-prod#cl-cu-t');
    await render();
    expect(disclosure(card('Cursor')).getAttribute('aria-expanded')).toBe('true');
    const cursor = await review('Cursor');
    expect(calls).toContain('preview cursor incident-prod config-bridge');
    expect(text(cursor)).toContain('Use a configuration path outside AppData.');
    expect(control(cursor, 'Confirm and connect').getAttribute('aria-disabled')).toBe('true');
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);
  });

  it('disables automatic setup and shows the core explanation when no safe method is offered', async () => {
    storeEdition();
    world.list = async () => ({ ...foundClients(), clients: foundClients().clients.map((client) => client.client === 'codex'
      ? { ...client, methods: [], warnings: ['Move CODEX_HOME outside AppData to connect this client.'] }
      : client) });
    await render();
    const codex = await expandCard('Codex');
    const connect = control(codex, 'Connect endpoint to Codex');
    expect(connect.getAttribute('aria-disabled')).toBe('true');
    expect(text(codex)).toContain('Move CODEX_HOME outside AppData');
    await click(connect);
    expect(openDialog()).toBeNull();
    expect(calls.some((call) => /^(preview|connect) codex/.test(call))).toBe(false);
  });

  it.each([false, true])('opens the Claude bundle and keeps installation pending when opening fails: %s', async (openFails) => {
    storeEdition();
    const pending = connected('claude-desktop', { endpoint: 'dev', method: 'mcpb' });
    const result = { ...pending, link: { ...pending.link, status: 'needs-restart' as const, statusText: 'Install the extension in Claude Desktop' } };
    let saved = false;
    world.list = async () => ({ ...foundClients(), clients: foundClients().clients.map((client) => client.client === 'claude-desktop'
      ? { ...client, methods: client.methods.filter((method) => method.id === 'mcpb'), links: saved ? [result.link] : [], status: saved ? 'needs-restart' as const : client.status }
      : client) });
    vi.spyOn(TestBed.inject(ClientsApi), 'connect').mockImplementation(async () => { saved = true; return result; });
    const open = vi.spyOn(TestBed.inject(DesktopBridge), 'openMcpb');
    if (openFails) open.mockRejectedValueOnce(new Error('Claude Desktop has no file association.'));
    await render();
    const claude = await review('Claude Desktop');
    expect(calls).toContain('preview claude-desktop dev mcpb');
    expect(text(card('Claude Desktop'))).not.toContain('Bridge entry in claude_desktop_config.json');
    await click(control(claude, 'Confirm and connect'));
    expect(open).toHaveBeenCalledWith(result.link.id);
    expect(toasts().at(-1)?.title).toBe(openFails ? 'The extension could not be opened' : 'Finish connecting Claude Desktop');
    expect(text(card('Claude Desktop'))).toContain('Install the extension in Claude Desktop');
    expect(toasts().some((toast) => toast.title === 'Claude Desktop connected to dev')).toBe(false);
  });

  it('keeps first-run client choices unavailable until an endpoint exists', async () => {
    storeEdition();
    world.overview = () => Promise.resolve(firstRunOverview());
    world.list = () => Promise.resolve(foundClients());
    world.endpoints = () => Promise.resolve([]);
    const el = await render();
    const connect = control(el, 'Connect Claude Desktop');
    expect(connect.getAttribute('aria-disabled')).toBe('true');
    expect(control(el, 'Open endpoints').getAttribute('href')).toBe('/endpoints');
    expect(el.querySelector('#cl-manual-p')).toBeNull();
    expect(calls.some((c) => c.startsWith('connect '))).toBe(false);
  });
});
