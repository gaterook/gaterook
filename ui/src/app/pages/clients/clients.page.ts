import { Location, NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DOCUMENT, DestroyRef, Injector, afterNextRender, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import { ClientCard, ClientId, ClientLink, ConnectRequest, ManualClientId } from '../../core/api/clients.api';
import { AgentAccount, DevelopmentAgent, DevelopmentApi } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { CoreStore } from '../../core/stores/core.store';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { Announcer } from '../../kit/announcer';
import { GwCopy } from '../../kit/copy';
import { GwToggle } from '../../kit/disclosure';
import { GwDialog } from '../../kit/dialog';
import { GwClientDisclosure } from '../../kit/elements/client-card/client-disclosure';
import { ClientPreviewRequest, GwClientCard } from '../../kit/elements/client-card/client-card';
import { ConfigEntry, INSTALL_URL, browserInstallUrl, reinstallToast, viaText } from '../../kit/elements/client-card/client-view';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { clientStatusLook } from '../../kit/elements/shared/dictionaries';
import { literalParts } from '../../kit/elements/shared/literals';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwCodeBlock } from '../../code/code-block';
import { GwAddAccount } from '../agents/add-account';
import { addChoice, agentName, agentStatus, programName, scanSummary as agentScanSummary } from '../agents/agents.data';
import { GwInstallAgent } from '../agents/install-agent';
import { checkPrompt } from '../overview/overview-view';
import { GwAgentAccounts } from './agent-accounts';
import { ClientsData } from './clients.data';
import {
  agentsWithoutCard,
  anchorBase,
  anchorClient,
  appCaption,
  appStatus,
  bridgeRemovedToast,
  checkSummary,
  connectToast,
  endpointIssue,
  disconnectToast,
  endpointAddedToast,
  errorSentence,
  handTokens,
  leftByHand,
  noClients,
  scanSummary,
  setupLayout,
  stageDescription,
  usesTools,
} from './clients-view';
import { GwInlineConnectCard } from './inline-connect-card';
import { GwManualSetup } from './manual-setup';
import { ManualAppDialog } from './manual-app-dialog';

/** The first render waits this long before it shows placeholders (kit: "when it takes longer than 300 ms"). */
export const SKELETON_DELAY_MS = 300;

/**
 * AI apps (ARCHITECTURE.md §8.4 "clients", kit clients.html): the AI apps of this computer, the accounts GateRook
 * starts them with on tasks and the endpoints they can use when you run them yourself.
 * 1. One compact row per app, closed, in a stable order: its caption says what it has ("2 accounts · 1 endpoint"), a
 *    status is there only when something needs a look. An app's MCP client and its coding agent share one row; an
 *    agent no client stands for (Claude Code, GitHub Copilot CLI) has a row of its own.
 * 2. An open row: how it connects, its accounts (`gwAgentAccounts`), its endpoints, and Add account and Connect
 *    endpoint. An old or missing agent program offers its maker's installer; `?dialog=install&agent=<id>` (Tasks)
 *    opens it.
 * 3. "No AI apps found" when the scan finds none.
 * 4. Anything else? — manual setup: the endpoint URL, the snippets, where tokens come from.
 *
 * Nothing is written blind: Connect shows the exact change in a dialog first, Disconnect its reverse and backup. Live:
 * the cards follow `clients.drift` and the calls (`audit.call`), the accounts `development.agents`. Placeholders only
 * when the first answer is slow; a failed reload with data on screen says the page may be out of date.
 *
 * Outside "in use" (the page's state is Overview's, from the core's facts; kit `?state=setup | first-run`) an app with
 * nothing to open is a quiet row. Setup — a connection, no AI app yet — opens the app Overview's Connect names
 * (`#cl-<app>-t`) as one Connect review on top, its heading focused: what it can use (the connection, its tools, the
 * endpoint), what will change, "Connect <app>"; once connected here, "Check that it works" with the prompt to copy.
 * Manual setup is collapsed. First run keeps the same review flow when an endpoint exists, even without
 * connections. Without an endpoint, Connect stays unavailable with a reason and an Endpoints link.
 */
@Component({
  selector: 'gw-clients-page',
  imports: [
    NgTemplateOutlet,
    RouterLink,
    GwIcon,
    GwToggle,
    GwCopy,
    GwClientMark,
    GwCodeBlock,
    GwClientCard,
    GwInlineConnectCard,
    GwManualSetup,
    GwDialog,
    GwClientDisclosure,
    ManualAppDialog,
    GwAgentAccounts,
    GwAddAccount,
    GwInstallAgent,
  ],
  providers: [ClientsData],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './clients.page.html',
})
export class ClientsPage {
  protected readonly data = inject(ClientsData);
  protected readonly core = inject(CoreStore);
  protected readonly time = inject(TimeService);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly announcer = inject(Announcer);
  private readonly doc = inject(DOCUMENT);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly dev = inject(DevelopmentStore);
  private readonly devApi = inject(DevelopmentApi);
  private readonly add = viewChild.required(GwAddAccount);
  private readonly install = viewChild.required(GwInstallAgent);
  private readonly fragment = toSignal(this.route.fragment, { initialValue: this.route.snapshot.fragment });
  private readonly queryParams = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  protected readonly clientAnchor = (id: ClientId) => `${anchorBase(id)}-t`;

  /** Placeholders only when the first answer is slow. */
  protected readonly slow = signal(false);
  protected readonly loading = computed(() => !this.data.loaded() && !this.agents().length && !this.agentsError());
  protected readonly retryingClients = signal(false);
  protected readonly retryingAgents = signal(false);
  protected readonly clientScanError = signal<unknown>(null);
  private readonly agentScanError = signal<unknown>(null);
  protected readonly scanningAgents = signal(false);
  protected readonly scanning = computed(() => this.data.scanning() ?? (this.scanningAgents() ? 'page' : null));
  /** Open config and opening the bridge extension need the desktop app. */
  protected readonly desktopApp = this.desktop.available;
  /** The client whose Connect is writing. */
  protected readonly connecting = signal<ClientId | null>(null);
  /** The link whose extension Reinstall is building. */
  protected readonly reinstalling = signal<string | null>(null);
  protected readonly removingManual = signal<ClientCard | null>(null);
  protected readonly removeBusy = signal(false);
  protected readonly removeError = signal<string | null>(null);
  private readonly removeDialog = viewChild.required<GwDialog>('removeManualDialog');

  protected readonly cards = this.data.cards;
  /** An explicit Overview Connect action keeps its exact endpoint, even when the app already has other links. */
  protected readonly requestedClient = computed(() => this.queryParams().get('connect'));
  protected readonly reviewLinkState = computed(() => ({ fromAiAppsList: !this.fragment() && !this.requestedClient() }));
  protected readonly requestedEndpoint = computed(() => this.data.endpointList().find((endpoint) => endpoint.slug === this.queryParams().get('endpoint')) ?? null);
  protected readonly requestedSetupError = computed<{ message: string; chooseEndpoint?: boolean } | null>(() => {
    const client = this.requestedClient();
    if (!client) return null;
    const endpoints = this.data.endpoints();
    if (endpoints.error || endpoints.unavailable) return { message: 'Endpoints could not be loaded. Try again before connecting this app.' };
    if (!this.data.loaded() || endpoints.value === null) return { message: 'Loading the requested connection…' };
    const endpoint = this.requestedEndpoint();
    if (!endpoint) return { message: 'The requested endpoint is unavailable.', chooseEndpoint: true };
    if (endpoint.blockedReason) return { message: endpoint.blockedReason };
    if (endpoint.status === 'disabled') return { message: `Turn on ${endpoint.slug} before connecting an AI app.` };
    const card = this.cards().find((card) => card.client === client);
    if (!card) return { message: 'This AI app is unavailable. Scan this computer again.' };
    if (card.status === 'not-installed') return { message: `Install ${card.name}, then scan this computer again.` };
    if (!card.methods.length) return { message: card.warnings[0] ?? 'Automatic setup is unavailable for this app.' };
    if (card.links.some((link) => link.endpoint === endpoint.slug && link.status !== 'revoked')) return { message: `${card.name} is already connected to ${endpoint.slug}.` };
    return null;
  });
  protected readonly requestedSetup = computed(() => this.requestedClient() && !this.requestedSetupError() ? this.cards().find((card) => card.client === this.requestedClient()) ?? null : null);
  protected readonly requestedEndpoints = computed(() => this.requestedEndpoint() ? [this.requestedEndpoint()!] : []);
  protected readonly listedCards = computed(() => this.cards().filter((card) => card !== this.requestedSetup()));
  protected readonly selectedCard = computed(() => this.cards().find((c) => this.clientAnchor(c.client) === this.fragment()) ?? null);
  protected readonly expandedApps = signal<ReadonlySet<string>>(new Set());
  /** The coding agents of this computer; an app's accounts sit in its row. */
  protected readonly agents = computed(() => this.dev.agents() ?? []);
  protected readonly agentsRead = computed(() => this.dev.agents() !== null);
  protected readonly agentsError = computed(() => this.agentScanError() ?? this.dev.agentsError());
  /** Agents no client card stands for: the ready ones lead the list, the others end it. */
  protected readonly readyAgents = computed(() => agentsWithoutCard(this.cards(), this.agents()).filter((a) => a.state === 'ready'));
  protected readonly otherAgents = computed(() => agentsWithoutCard(this.cards(), this.agents()).filter((a) => a.state !== 'ready'));
  /** No app at all: no client found, and no agent's program either. */
  protected readonly none = computed(() =>
    !!this.data.clients().value && !this.clientScanError() && noClients(this.cards()) && this.agentsRead() && !this.agentsError() &&
    this.agents().every((a) => a.state === 'missing'),
  );
  /** A link from an endpoint keeps that endpoint first in each Connect review. */
  protected readonly endpoints = computed(() => {
    const endpoints = this.data.endpointList();
    const requested = this.queryParams().get('endpoint');
    const selected = endpoints.find((endpoint) => endpoint.slug === requested);
    return selected ? [selected, ...endpoints.filter((endpoint) => endpoint !== selected)] : endpoints;
  });
  protected readonly manualEndpoints = computed(() => {
    const state = this.data.endpoints();
    return state.value === null ? state : { ...state, value: this.endpoints() };
  });
  protected readonly connectUnavailable = computed(() => endpointIssue(this.data.endpoints())?.message ?? null);
  protected readonly canConnect = computed(() => this.connectUnavailable() === null);
  protected readonly hand = computed(() => handTokens(this.data.tokens(), this.cards()));
  protected readonly scannedAt = computed(() => this.data.clients().value?.scannedAt ?? null);

  // ── First run and setup ───────────────────────────────────────────────────────────────────────────────────────

  /** The page's state, as on Overview; in use until the core said otherwise. */
  protected readonly stage = computed(() => this.data.stage() ?? 'in-use');
  protected readonly stageKnown = computed(() => this.data.stage() !== null);
  /** The header's description outside "in use". */
  protected readonly description = computed(() => {
    const st = this.stage();
    return st === 'in-use' ? null : stageDescription(st, this.cards(), this.data.first(), this.connectUnavailable());
  });
  protected readonly setup = computed(() => {
    const selected = this.selectedCard();
    const review = !this.requestedClient() && this.stage() !== 'in-use' && this.canConnect() && selected?.methods.length ? selected.client : null;
    return setupLayout(this.listedCards(), review);
  });
  /** Setup: apps connected here in this session: their cards say "Check that it works". */
  protected readonly fresh = signal<ReadonlySet<string>>(new Set());
  /** Setup: the first connection's endpoint. */
  protected readonly firstEndpoint = computed(() => {
    const slug = this.data.first()?.endpoint;
    return slug ? (this.endpoints().find((e) => e.slug === slug) ?? null) : null;
  });
  /** The first connection's tools on its endpoint, as the review's Tools row says them. */
  private readonly firstRows = computed(() => {
    const name = this.data.first()?.name;
    const groups = this.data.firstTools();
    return name && groups ? groups.filter((g) => g.connection === name).flatMap((g) => g.tools) : null;
  });
  protected readonly usesLine = computed(() => {
    const rows = this.firstRows();
    return rows ? usesTools(rows) : null;
  });
  /** "sql_execute" in "if it tries sql_execute, the request waits for you in Approvals". */
  protected readonly approvalTool = computed(() => this.firstRows()?.find((r) => r.mode === 'APPROVAL')?.name ?? null);
  /** The prompt "Check that it works" offers ("Show me the tables in dev-db"). */
  protected readonly prompt = computed(() => {
    const f = this.data.first();
    return f ? checkPrompt(f.type, f.name) : 'List the connections available through GateRook';
  });
  /** Manual setup remains available behind its disclosure. */
  protected readonly showManualSetup = computed(() => this.stage() !== 'first-run' || this.canConnect());
  protected readonly manualOpen = signal(false);
  protected readonly anchorBase = anchorBase;
  protected readonly literalParts = literalParts;
  protected readonly statusLook = clientStatusLook;
  protected readonly viaOf = viaText;
  protected readonly installUrl = (c: ClientCard) => INSTALL_URL[c.client];
  protected readonly agentName = agentName;
  protected readonly programName = programName;
  protected readonly caption = appCaption;

  constructor() {
    void this.dev.load();
    void this.dev.loadRuns();
    // `?dialog=install&agent=<id>` (Tasks' Install and Update) opens that agent's installer once, then clears itself.
    let deepLinked = false;
    effect(() => {
      const query = this.queryParams();
      const agents = this.dev.agents();
      if (query.get('dialog') !== 'install') {
        deepLinked = false;
        return;
      }
      if (!agents || deepLinked) return;
      deepLinked = true;
      untracked(() => {
        void this.router.navigate([], { queryParams: { dialog: null, agent: null }, queryParamsHandling: 'merge', preserveFragment: true, replaceUrl: true });
        const agent = agents.find((a) => a.id === query.get('agent'));
        const action = agent ? agentStatus(agent).action : null;
        if (agent && action) afterNextRender(() => this.install().open(agent, action.method), { injector: this.injector });
      });
    });
    this.data.selectManualEndpoint(this.route.snapshot.queryParamMap.get('endpoint'));
    effect(() => {
      const endpoint = this.queryParams().get('endpoint');
      untracked(() => this.data.selectManualEndpoint(endpoint));
    });
    void this.data.start();
    const timer = setTimeout(() => this.slow.set(true), SKELETON_DELAY_MS);
    inject(DestroyRef).onDestroy(() => clearTimeout(timer));
    // The core came back (it was away, or another instance answers): everything may be stale.
    // Arriving with an app's anchor (Overview's tiles and guide: `#cl-cu-t`): its review, row or card, once loaded.
    const reviewClient = computed(() => this.requestedSetup()?.client ?? this.setup().review?.client ?? null);
    let previousReview: ClientId | null = null;
    effect(() => {
      const f = this.fragment();
      const previous = previousReview;
      previousReview = reviewClient();
      this.canConnect();
      // An agent's own row is there once the agents are read (not on every later change of them).
      this.agentsRead();
      if (this.requestedClient()) {
        if (previousReview) this.focus(`${anchorBase(previousReview)}-requested-t`);
        return;
      }
      if (!this.data.loaded() || !this.stageKnown()) return;
      if (f) untracked(() => this.arrive(f));
      else if (previous) this.focus(`${anchorBase(previous)}-connect`, previous, 'button.gw-client-card__row');
    });
    let wasRunning = this.core.running();
    let instance = this.core.instanceChanges();
    effect(() => {
      const running = this.core.running();
      const changes = this.core.instanceChanges();
      untracked(() => {
        if (running && (!wasRunning || changes !== instance)) void this.data.refresh();
        wasRunning = running;
        instance = changes;
      });
    });
  }

  // ── Accounts ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** The coding agent an app's card shares its row with (the same id on both sides: Codex, Cursor, Antigravity). */
  protected agentOf(client: string): DevelopmentAgent | null {
    return this.agents().find((a) => a.id === client) ?? null;
  }

  /** A closed row's status: only what needs a look. */
  protected attention(card: ClientCard | null, agent: DevelopmentAgent | null): { readonly tone: string; readonly text: string } | null {
    return appStatus(card, agent, this.time.minute());
  }

  /** Outside "in use" an app is a quiet row unless its agent gives it something to open. */
  protected opens(card: ClientCard): boolean {
    const agent = this.agentOf(card.client);
    return !!agent && agent.state !== 'missing';
  }

  protected canAdd(agent: DevelopmentAgent): boolean {
    return addChoice(agent).enabled;
  }

  protected agentAction(agent: DevelopmentAgent) {
    return agentStatus(agent).action;
  }

  protected openAdd(agentId: string | null, opener: EventTarget | null): void {
    this.add().open(agentId, opener as HTMLElement | null);
  }

  protected openInstall(agent: DevelopmentAgent, method: 'install' | 'update', opener: EventTarget | null): void {
    this.install().open(agent, method, opener as HTMLElement | null);
  }

  protected signInAgain(agent: DevelopmentAgent, e: { readonly account: AgentAccount; readonly opener: HTMLElement | null }): void {
    this.add().signInAgain(e.account, agent, e.opener);
  }

  /** Codex's entry as it is in its file, when the page read it. */
  protected entryOf(card: ClientCard): ConfigEntry | null {
    const link = card.links.find((l) => l.method === 'helper');
    return link ? (this.data.entries().get(link.id) ?? null) : null;
  }

  /**
   * An in-page link ("Manual setup" in the empty state): the router doesn't scroll to anchors in this app (the
   * window never scrolls as a whole), so the view and the keyboard move here, as a native anchor would move them.
   */
  protected jump(e: MouseEvent, id: string): void {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (id === 'cl-manual-t') this.manualOpen.set(true);
    queueMicrotask(() => {
      const target = this.doc.getElementById(id);
      if (!target) return;
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.scrollIntoView?.({ block: 'start' });
      target.focus({ preventScroll: true });
    });
  }

  /**
   * Where an app's anchor leads (kit page script): in setup a detected app's Connect review opens on top and its
   * heading takes the focus, never the primary; an app without entries outside "in use" is its row; else its card.
   */
  private arrive(fragment: string): void {
    if (fragment === 'cl-manual-t') {
      this.manualOpen.set(true);
      this.focus('cl-manual-t');
      return;
    }
    const client = anchorClient(fragment);
    if (!client) return;
    if (client === 'claude-ai') return;
    const card = this.cards().find((c) => c.client === client);
    if (!card) {
      // An agent's own row (Tasks' link to its accounts).
      if (!this.agentOf(client)) return;
      this.expandApp(client, true);
      this.focus(`${anchorBase(client)}-heading`);
      return;
    }
    const base = anchorBase(client);
    const st = this.stage();
    if (this.setup().review?.client === client) {
      this.focus(`${base}-s-t`);
      return;
    }
    this.expandApp(client, true);
    if (this.none()) {
      // With no detected apps, a selected missing app keeps its installation card above the empty state.
      this.focus(null, client);
    } else if (st !== 'in-use' && !card.links.length) {
      this.focus(`${base}-row-t`);
    } else {
      this.focus(null, client);
    }
  }

  /** Keep disclosure state independent of connection updates and card replacements. */
  protected expandApp(client: string, expanded: boolean): void {
    this.expandedApps.update((current) => {
      const next = new Set(current);
      if (expanded) next.add(client);
      else next.delete(client);
      return next;
    });
  }

  protected manualSaved(card: ClientCard): void {
    this.expandApp(card.client, true);
  }

  protected manualUrl(card: ClientCard): string | null {
    return this.endpoints().find((e) => e.slug === card.links[0]?.endpoint)?.url ?? null;
  }

  protected askRemoveManual(card: ClientCard, opener: HTMLElement): void {
    this.removingManual.set(card);
    this.removeError.set(null);
    this.removeDialog().openAfterRender(opener);
  }

  protected async removeManual(): Promise<void> {
    const card = this.removingManual();
    if (!card || this.removeBusy()) return;
    this.removeBusy.set(true);
    this.removeError.set(null);
    try {
      await this.data.removeManual(card.client as ManualClientId);
      this.removeDialog().close('removed');
      this.toasts.show({ tone: 'success', title: `${card.name} removed`, body: 'Its token is revoked. Remove the MCP entry from your app when convenient.' });
      this.focus('cl-local-t');
    } catch (e) {
      this.removeError.set(errorSentence(e));
    } finally {
      this.removeBusy.set(false);
    }
  }

  protected closeReview(): void {
    if ((this.location.getState() as { fromAiAppsList?: boolean } | null)?.fromAiAppsList) {
      this.location.back();
      return;
    }
    void this.router.navigate(['/clients'], {
      queryParams: this.requestedClient() ? { connect: null, endpoint: null } : {},
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Moves the view and the keyboard to a heading (by id, or a client card's title) once it is rendered. */
  private focus(id: string | null, client?: string, control?: string): void {
    afterNextRender(
      () => {
        const app = client ? this.doc.getElementById(`${anchorBase(client)}-t`) : null;
        const target = (id && this.doc.getElementById(id)) || (control && app?.querySelector<HTMLElement>(control)) || app?.querySelector<HTMLElement>('.gw-card__title');
        if (!target) return;
        if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1;
        (target.closest('article, li') ?? target).scrollIntoView?.({ block: 'nearest' });
        target.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }

  protected retry(): void {
    void this.data.refresh();
  }

  protected async retryClients(): Promise<void> {
    if (this.retryingClients() || this.data.scanning()) return;
    this.retryingClients.set(true);
    try {
      if (this.clientScanError()) await this.scanClients('page');
      else await this.data.reloadClients();
    } finally {
      this.retryingClients.set(false);
    }
  }

  protected async retryAgents(): Promise<void> {
    if (this.retryingAgents() || this.scanningAgents()) return;
    this.retryingAgents.set(true);
    try {
      if (this.agentScanError()) await this.scanAgents();
      else await this.dev.refreshAgents();
    } finally {
      this.retryingAgents.set(false);
    }
  }

  protected errorText(e: unknown): string {
    return isApiError(e) ? e.detail : "The core didn't answer. Try again.";
  }

  protected errorDetails(e: unknown): string {
    const request = this.clientScanError() ? 'POST /api/clients/scan' : 'GET /api/clients';
    if (isApiError(e)) return `${request} → ${e.status || 'no answer'}\n${e.title}: ${e.detail}`;
    return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }

  // ── Scan ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Scan again (header, empty state) or Check again (a card): busy on the pressed button, the result announced. */
  protected async scan(origin: 'page' | ClientCard): Promise<void> {
    if (this.scanning() || this.retryingAgents() || this.retryingClients()) return;
    const before = this.cards();
    const agentsBefore = this.dev.agents();
    this.announcer.announce(origin === 'page' ? 'Scanning this computer for AI apps' : `Looking for ${origin.name}`);
    if (origin === 'page') {
      const [view, agents] = await Promise.all([this.scanClients('page'), this.scanAgents()]);
      if (view && agents) this.announcer.announce([scanSummary(before, view.clients, agents), agentScanSummary(agents, agentsBefore)].join(' ').trim());
    } else {
      const view = await this.scanClients(origin.client);
      if (view) this.announcer.announce(checkSummary(view.clients, origin.client, origin.name));
    }
  }

  private async scanClients(origin: 'page' | ClientId) {
    try {
      const view = await this.data.scan(origin);
      this.clientScanError.set(null);
      return view;
    } catch (e) {
      this.clientScanError.set(e);
      return null;
    }
  }

  private async scanAgents(): Promise<DevelopmentAgent[] | null> {
    this.scanningAgents.set(true);
    try {
      const agents = await this.devApi.scan();
      this.dev.setAgents(agents);
      this.agentScanError.set(null);
      return agents;
    } catch (e) {
      this.agentScanError.set(e);
      return null;
    } finally {
      this.scanningAgents.set(false);
    }
  }

  // ── Connect ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected onPreview(card: ClientCard, request: ConnectRequest): void {
    void this.data.preview(card, request);
  }

  protected onPreviewRequest(r: ClientPreviewRequest): void {
    const card = this.cards().find((c) => c.client === r.client);
    if (card) void this.data.preview(card, r.request);
  }

  protected async onConnect(card: ClientCard, previewId: string | null, request: ConnectRequest | null): Promise<void> {
    if (this.connecting()) return;
    this.connecting.set(card.client);
    try {
      if (['cursor', 'vscode'].includes(card.client) && request?.method === 'oauth') {
        try {
          const result = await this.data.browserSignIn(card.client, request.endpoint);
          const url = browserInstallUrl(result.link);
          if (!url) throw new Error('The core returned an invalid MCP installation link.');
          await this.desktop.openExternal(url);
          this.toasts.show({ tone: 'info', title: `Continue in ${card.name}`, body: `Add ${request.endpoint} in ${card.name}, then finish signing in through the browser.` });
        } catch (e) {
          this.toasts.show({ tone: 'danger', title: `${card.name} sign-in did not open`, body: errorSentence(e) });
        }
        return;
      }
      if (!previewId) return;
      const done = await this.data.connect(card, previewId);
      if (!done) return; // the card says what failed
      if (this.stage() === 'setup') {
        // The review gives way to the app's card, which stays on top with "Check that it works" (kit).
        this.fresh.update((s) => new Set(s).add(card.client));
      }
      this.focus(null, card.client);
      const opened = done.result.link.method === 'mcpb' && this.desktopApp;
      if (opened) {
        try {
          await this.desktop.openMcpb(done.result.link.id);
        } catch (e) {
          this.toasts.show({ tone: 'danger', title: 'The extension could not be opened', body: `${errorSentence(e)} Open ${done.result.mcpbPath ?? 'the generated extension'} in Claude Desktop to install it.` });
          return;
        }
      }
      this.toasts.show({ tone: done.result.link.method === 'mcpb' ? 'info' : 'success', ...connectToast(card, request, done.preview, done.result, opened) });
    } finally {
      this.connecting.set(null);
    }
  }

  protected async onAddEndpoint(card: ClientCard, endpoint: string): Promise<void> {
    try {
      const result = await this.data.addEndpoint(card, endpoint);
      const opened = this.desktopApp;
      if (opened) {
        try {
          await this.desktop.openMcpb(result.link.id);
        } catch (e) {
          this.toasts.show({ tone: 'danger', title: 'The extension could not be opened', body: `${errorSentence(e)} Open ${result.mcpbPath ?? 'the generated extension'} in Claude Desktop to install it.` });
          return;
        }
      }
      this.toasts.show({ tone: 'info', ...endpointAddedToast(card, endpoint, result, opened) });
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: `${endpoint} wasn't added to ${card.name}`, body: errorSentence(e) });
    }
  }

  // ── Disconnect ────────────────────────────────────────────────────────────────────────────────────────────────

  protected onDisconnectStart(link: ClientLink): void {
    this.data.prepareDisconnect(link).catch((e) => {
      this.toasts.show({ tone: 'danger', title: `Can't disconnect from ${link.endpoint} now`, body: errorSentence(e) });
    });
  }

  protected async onDisconnect(card: ClientCard, link: ClientLink, previewId: string): Promise<void> {
    try {
      const result = await this.data.disconnect(link, previewId);
      // An entry left in the file is the person's to remove: the warning stays until it is closed.
      this.toasts.show(leftByHand(result) ? { tone: 'warning', timeout: 0, ...disconnectToast(card, link, result) } : { tone: 'success', ...disconnectToast(card, link, result) });
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: `${card.name} wasn't disconnected`, body: errorSentence(e) });
    }
  }

  protected async onRemoveBridge(card: ClientCard): Promise<void> {
    try {
      const result = await this.data.removeBridge();
      this.toasts.show(leftByHand(result) ? { tone: 'warning', timeout: 0, ...bridgeRemovedToast(card, result) } : { tone: 'success', ...bridgeRemovedToast(card, result) });
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: `The bridge wasn't removed from ${card.name}`, body: errorSentence(e) });
    }
  }

  // ── Reinstall ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** An extension with an older bridge: the core builds it again for the same access, Claude Desktop installs it. */
  protected async onReinstall(card: ClientCard, link: ClientLink): Promise<void> {
    if (this.reinstalling()) return;
    this.reinstalling.set(link.id);
    try {
      const result = await this.data.reinstall(link);
      const opened = this.desktopApp;
      if (opened) {
        try {
          await this.desktop.openMcpb(result.link.id);
        } catch (e) {
          this.toasts.show({ tone: 'danger', title: 'The extension could not be opened', body: `${errorSentence(e)} Open ${result.mcpbPath ?? 'the rebuilt extension'} in Claude Desktop to update it.` });
          return;
        }
      }
      this.toasts.show({ tone: 'info', ...reinstallToast(card, result, opened) });
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: `The ${link.endpoint} extension wasn't reinstalled`, body: errorSentence(e) });
    } finally {
      this.reinstalling.set(null);
    }
  }

  protected async onOpenConfig(client: ClientId): Promise<void> {
    if (!this.desktopApp) return;
    await this.desktop.openClientConfig(client);
  }


}
