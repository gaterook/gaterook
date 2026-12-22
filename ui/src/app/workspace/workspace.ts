import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { afterRenderEffect, ChangeDetectorRef, Component, DestroyRef, ElementRef, inject, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { AgentModelOption } from '../core/api/development.api';
import { GwSidebarToggle } from '../kit/sidebar';
import { GwMenu, GwMenuTrigger } from '../kit/menu';
import { MenuService } from '../kit/menu.service';
import { GwIcon } from '../kit/icons';
import { ThemeService, GwThemeControl } from '../kit/theme';
import { cursorModelLabel, cursorModelOption, savedEffort } from '../pages/task/cursor-model';
import { type EffortChoice, GwModelPicker } from '../pages/task/model-picker';
import { NewTicket, Tasks, Ticket, TicketSettings, TicketsStore, type Issue } from './tickets/tickets';
import { AccessBanner, WorkspaceBrowser, BrowserSettings } from './browser/browser';
import { request } from './client';
import { GraiConsole } from './grai-console';
import { WorkspaceUpgrade } from './upgrade';
import {
  blank,
  createIntent,
  guides,
  navigation,
  nextMatch,
  relevant,
  settings,
  steps,
  type Agent,
  type Attachment,
  type Branches,
  type Draft,
  type Project,
  type Review,
  type Selection,
  type Run,
  type Snapshot,
  type Status,
  type Thread,
} from './model';

const NO_EFFORTS: readonly string[] = [];
const NO_MODELS: readonly AgentModelOption[] = [];
const MODEL_TTL_MS = 60 * 60_000;
const MODEL_REFRESH_AFTER_MS = MODEL_TTL_MS - 5 * 60_000;

function modelAge(app: Agent) {
  const now = Date.now();
  const age = now - (app.modelsCheckedAt ?? now);
  return age >= 0 ? age : Infinity;
}

function withCatalogTime(app: Agent) {
  return { ...app, modelsCheckedAt: app.modelsCheckedAt ?? Date.now() };
}

const appCatalog = ['claude-desktop', 'codex', 'antigravity', 'cursor', 'copilot'];
const appOrder = (a: Agent, b: Agent) => appCatalog.indexOf(a.id) - appCatalog.indexOf(b.id);

interface AppOperation {
  action: 'connect' | 'switch' | 'disconnect' | 'install' | 'locate' | 'refresh';
  readonly signIn: boolean;
  cancelling: boolean;
}

interface Pull {
  scope: string;
  account: string;
  draft: boolean;
  url: string;
  head: string;
  headSHA: string;
  base: string;
  baseSHA: string;
  title: string;
  body: string;
}
@Component({
  selector: 'gw-root',
  templateUrl: './workspace.html',
  imports: [
    AccessBanner,
    GwMenu,
    GwMenuTrigger,
    GwModelPicker,
    GraiConsole,
    WorkspaceBrowser,
    WorkspaceUpgrade,
    BrowserSettings,
    FormsModule,
    DatePipe,
    NgTemplateOutlet,
    GwSidebarToggle,
    GwIcon,
    GwThemeControl,
    Tasks,
    Ticket,
    NewTicket,
    TicketSettings,
  ],
  host: {
    '[class.workspace-desktop]': 'desktopTitlebar',
    '(window:hashchange)': 'route()',
    '(window:keydown)': 'key($event)',
    '(window:focus)': 'resumeDiscovery()',
    '(window:online)': 'resumeDiscovery()',
  },
})
export class Workspace {
  readonly desktopTitlebar = window.workspaceTitlebar === true;
  readonly theme = inject(ThemeService);
  readonly tickets = inject(TicketsStore);
  readonly change = inject(ChangeDetectorRef);
  readonly sheet = viewChild.required<ElementRef<HTMLDialogElement>>('sheet');
  readonly nav = navigation;
  readonly settings = settings;
  readonly guides = guides;
  readonly steps = steps;
  readonly filters = ['All', 'Needs you', 'Running', 'In review'];
  readonly envs = ['Dev', 'Production'] as const;
  state?: Snapshot;
  returnTo = '';
  page = '';
  id = '';
  path = '';
  filter = 'All';
  search = '';
  error = '';
  busy = false;
  scanFailed = false;
  connecting = false;
  hub: Status = { state: 'checking', count: 0, message: 'Checking the local GRAI CLI…' };
  apps: Agent[] = [];
  // A startup catalog can populate the composer but never establishes a verified app or account.
  private readonly startupModels = new Map<string, Agent>();
  private openedPreview = '';
  private restoredPicker = '';
  private readonly catalogs = new WeakMap<Agent, AgentModelOption[]>();
  private readonly refreshingModels = new WeakSet<Agent>();
  private readonly prefetchedModels = new WeakSet<Agent>();
  draft = blank();
  draftID = 'launch';
  files: Attachment[] = [];
  choosing = false;
  history: string[] = [];
  panel = false;
  browser = false;
  editor = false;
  thread?: Thread;
  answers: Record<string, string> = {};
  review?: Review;
  env: 'Dev' | 'Production' = 'Dev';
  checked: string[] = [];
  commitTitle = '';
  dialog = '';
  query = '';
  index = 0;
  editing?: Project;
  names: Record<string, string> = {};
  selections: Selection[] = [];
  editingRows: Selection[] = [];
  reviewFolder = '';
  queueID = '';
  queueText = '';
  private branchEpoch = 0;
  private failedWrites = new Set<string>();
  private dirtyDrafts = new Map<string, number>();
  private drafts = new Map<string, Draft>();
  private attachments = new Map<string, Attachment[]>();
  private writes = Promise.resolve();
  private timer?: number;
  private reading = false;
  private again = false;
  private checkingHub = false;
  constructor() {
    // Keep an open picker on screen as more providers arrive.
    const menus = inject(MenuService);
    afterRenderEffect((onCleanup) => {
      const panel = menus.current?.panel;
      if (panel?.id !== 'studio-agent' || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => { if (menus.current?.panel === panel) menus.place(); });
      observer.observe(panel);
      onCleanup(() => observer.disconnect());
    });
    void this.boot();
    const refresh = window.setInterval(() => {
      if (!document.hidden && this.state?.runs.some((r) => this.active(r))) void this.poll();
    }, 1400);
    const status = window.setInterval(() => {
      if (!document.hidden && this.state) void this.probe('background');
    }, 10000);
    inject(DestroyRef).onDestroy(() => {
      window.clearInterval(refresh);
      window.clearInterval(status);
      window.clearTimeout(this.timer);
    });
  }
  private async boot() {
    await this.attempt(async () => {
      await this.reload(true);
      for (const id of appCatalog) void this.discoverApp(id);
      void this.probe('initial');
      void this.tickets.refresh();
      if (!location.hash) {
        const legacy =
          location.pathname === '/tasks/trackers'
            ? 'settings'
            : location.pathname.startsWith('/tasks')
              ? 'tasks'
              : '';
        history.replaceState(null, '', '#' + (legacy || (this.state?.started ? 'home' : 'welcome')));
      }
      this.route();
      if (new URLSearchParams(location.search).get('dialog') === 'new-issue') this.editor = true;
    });
  }
  async attempt(fn: () => Promise<void>) {
    this.error = '';
    try {
      await fn();
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Unavailable. Try again.';
    } finally {
      this.change.markForCheck();
    }
  }
  async reload(includeModels = false) {
    this.state = await request<Snapshot>('workspace.snapshot', includeModels ? { includeModels: true } : {});
    if (includeModels && this.state.cachedModels) {
      const { cachedModels, ...workspace } = this.state;
      this.state = workspace;
      for (const row of cachedModels) {
        if (!appCatalog.includes(row.id) || !row.models?.length || !Number.isSafeInteger(row.modelsCheckedAt) ||
            modelAge(row) >= MODEL_TTL_MS) continue;
        const { id, name, models, modelLabels, modelEfforts, efforts, modelsCheckedAt } = row;
        this.startupModels.set(id, {
          id, name, models, modelLabels, modelEfforts, efforts, modelsCheckedAt,
          installed: false, ready: false, canSignIn: false,
        });
      }
    }
    for (const id of this.startupModels.keys()) {
      if (!this.state.connected[id]) this.startupModels.delete(id);
    }
    this.change.markForCheck();
  }
  private scanAgain = false;
  private discovery?: Promise<void>;
  private readonly checkingApps = new Map<string, symbol>();
  get scanning() {
    return this.checkingApps.size > 0 || !!this.discovery;
  }
  private async discoverApp(id: string) {
    const check = Symbol(id);
    this.checkingApps.set(id, check);
    try {
      const row = (await request<Agent[]>('agent.list', { id })).find((a) => a.id === id);
      if (row && this.checkingApps.get(id) === check) {
        if (row.connected && this.state) this.state.connected[id] = true;
        this.apps = [...this.apps.filter((a) => a.id !== id), withCatalogTime(row)].sort(appOrder);
      }
    } catch (error) {
      if (this.checkingApps.get(id) === check && !(error instanceof Error && 'code' in error && error.code === 'STALE')) {
        this.scanFailed = true;
      }
    } finally {
      if (this.checkingApps.get(id) === check) {
        this.checkingApps.delete(id);
        const preview = this.startupModels.get(id);
        this.startupModels.delete(id);
        if (this.openedPreview === id) {
          this.openedPreview = '';
          const live = this.app;
          if (preview && live?.id === id && live.models?.length && live.modelsCheckedAt === preview.modelsCheckedAt &&
              modelAge(preview) < MODEL_TTL_MS) {
            // Preserve the open search only when discovery verified the same catalog.
            this.restoredPicker = this.modelAccount(live);
            void this.refreshModels();
          }
        }
      }
      this.prefetchModels();
      this.change.markForCheck();
    }
  }
  scan() {
    if (this.discovery) {
      this.scanAgain = true;
      return this.discovery;
    }
    return (this.discovery = this.scanApps());
  }
  modelAccount(app: Agent) {
    return [app.id, app.local ? 'local' : app.extra ? 'extra' : 'managed', app.account || ''].join('/');
  }
  pickerAccount(app: Agent) {
    const account = this.modelAccount(app);
    return this.startupModels.get(app.id) === app || this.restoredPicker === account ? app.id + '/startup' : account;
  }
  openModels(app: Agent) {
    if (this.startupModels.get(app.id) === app) this.openedPreview = app.id;
    else if (this.app === app) void this.refreshModels();
  }
  private checkingAccount(app: Agent) {
    return !!this.discovery || this.checkingApps.has(app.id) || this.appActions.has(app.id);
  }
  modelsLoading(app: Agent) {
    return this.checkingAccount(app) || this.refreshingModels.has(app);
  }
  private prefetchModels() {
    const app = this.app;
    if (this.run || !app?.connected || this.modelsLoading(app) || this.prefetchedModels.has(app)) return;
    if (app.models?.length && modelAge(app) < MODEL_TTL_MS) return;
    this.prefetchedModels.add(app);
    void this.refreshModels();
  }
  async refreshModels() {
    const app = this.app;
    if (!app || this.modelsLoading(app)) return;
    if (app.models?.length && modelAge(app) < MODEL_REFRESH_AFTER_MS) return;
    this.refreshingModels.add(app);
    this.change.markForCheck();
    // A scan or profile switch can invalidate a response even for the same account label.
    const current = () => !this.checkingAccount(app) && this.apps.includes(app) && this.linked(app);
    try {
      const next = withCatalogTime(await request<Agent>('agent.models', { id: app.id }));
      if (!current()) return;
      if (this.modelAccount(next) !== this.modelAccount(app) || (next.local && next.extra) ||
          !this.linked(next) || (app.connected && !next.connected) || next.canSignIn || next.runnerIssue) {
        this.invalidateModels(app);
      } else if (next.models?.length && modelAge(next) < MODEL_TTL_MS &&
          (!app.models?.length || modelAge(next) <= modelAge(app))) {
        // Keep the verified discovery row and its alternate account, replacing only the model catalog.
        const { models, modelLabels, modelEfforts, efforts, modelsCheckedAt } = next;
        this.apps = this.apps.map(a => a === app ? { ...app, models, modelLabels, modelEfforts, efforts, modelsCheckedAt } : a);
      }
    } catch (error) {
      // A temporary failure leaves the old catalog usable only until its original expiry.
      if (current() && error instanceof Error && 'code' in error && ['DENIED', 'AUTH_REQUIRED', 'STALE'].includes(String(error.code))) {
        this.invalidateModels(app);
      }
    } finally {
      this.refreshingModels.delete(app);
      this.change.markForCheck();
    }
  }
  private invalidateModels(app: Agent) {
    if (this.app === app) this.error = 'Check the account and reconnect the app in Settings.';
    this.apps = this.apps.map(a => a === app
      ? { ...a, reconnect: true, models: [], modelLabels: {}, efforts: [], modelEfforts: {} }
      : a);
  }
  private async scanApps() {
    this.checkingApps.clear();
    this.startupModels.clear();
    this.openedPreview = '';
    do {
      this.scanAgain = false;
      this.scanFailed = false;
      const previous = this.apps;
      try {
        const rows = await request<Agent[]>('agent.list');
        // A connection can finish before an older scan. Keep its verified row.
        if (this.apps === previous) {
          this.apps = rows.map(withCatalogTime).sort(appOrder);
          for (const row of rows) {
            if (row.connected && this.state) this.state.connected[row.id] = true;
            if (row.ready && !this.appActions.has(row.id)) this.appErrors.delete(row.id);
          }
        }
      } catch (error) {
        this.scanFailed = !(error instanceof Error && 'code' in error && error.code === 'STALE');
      }
    } while (this.scanAgain);
    this.discovery = undefined;
    this.prefetchModels();
    this.change.markForCheck();
  }
  resumeDiscovery() {
    if (this.state && !document.hidden) void this.probe('resume');
  }
  async probe(reason: 'initial' | 'resume' | 'background' | 'retry' = 'retry') {
    if (this.checkingHub) return;
    this.checkingHub = true;
    this.connecting = reason === 'initial' || reason === 'retry';
    try {
      this.hub = await request<Status>(
        reason === 'retry' || reason === 'resume' ? 'services.refresh' : 'services.status',
      );
    } catch {
      this.hub = {
        state: 'offline',
        count: 0,
        message: 'GRAI is offline. Check the local installation and retry.',
      };
    }
    this.checkingHub = false;
    this.connecting = false;
    this.change.markForCheck();
  }
  indexFolder = '';
  indexMatches: string[] = [];
  indexResults = false;
  private searchGeneration = 0;
  get graiLabel() {
    if (this.connecting || this.hub.state === 'checking') return 'Checking GRAI…';
    if (this.hub.state === 'ready') return 'GRAI';
    return this.hub.state === 'authorization' ? 'GRAI access' : 'GRAI offline';
  }
  get folders() {
    return Object.keys(this.state?.folders ?? {});
  }
  openIndex(id: string) {
    this.indexFolder = id;
    this.indexMatches = [];
    this.indexResults = false;
    this.searchGeneration++;
    this.open('Repository indexing');
  }
  toggleIndex(enable: boolean) {
    const id = this.indexFolder;
    this.searchGeneration++;
    this.indexMatches = [];
    this.indexResults = false;
    void this.attempt(async () => {
      await request('repository.index', { id, enabled: enable });
      await this.reload();
    });
  }
  async findNames() {
    const id = this.indexFolder;
    const seq = ++this.searchGeneration;
    this.indexMatches = [];
    this.indexResults = false;
    if (!this.query.trim() || !this.state?.indexed?.[id]) return;
    await this.attempt(async () => {
      const names = await request<string[]>('repository.search', { id, query: this.query });
      if (seq === this.searchGeneration && this.state?.indexed?.[id]) {
        this.indexResults = true;
        this.indexMatches = names;
      }
    });
  }
  afterTransfer() {
    this.resumeDiscovery();
    void this.attempt(() => this.reload());
  }
  readonly appActions = new Map<string, AppOperation>();
  readonly appErrors = new Map<string, string>();
  private selection = 0;
  private pickerTarget = '';
  get pickerNotice() {
    const target = this.pickerTarget;
    if (!this.appActions.has(target) && !this.appErrors.has(target)) return;
    return this.apps.find((a) => a.id === target && a.installed && !this.linked(a));
  }
  get detected() {
    return this.apps.filter((a) => a.installed && !this.linked(a));
  }
  canConnect(a: Agent) {
    return a.installed && !a.runnerIssue && (a.id === 'codex' || (a.desktop && a.runner)) &&
      (a.canSignIn || (a.ready && (a.id === 'codex' || !!a.account)));
  }
  accountLabel(a: Agent) {
    return a.account ? a.name + ' · ' + a.account : a.name;
  }
  alternate(app: Agent) {
    const other = app.alternate;
    if (!other || other.alternate || other.id !== app.id || other.name !== app.name ||
        other.runner !== app.runner || (other.local && other.extra) || (!!other.local === !!app.local && !!other.extra === !!app.extra) || !this.canConnect(other)) return;
    if (other.ready ? !other.account || other.canSignIn : other.local || other.account || !other.canSignIn) return;
    return other;
  }
  switchLabel(other: Agent) {
    return other.ready ? 'Switch to ' + other.account : 'Sign in with another account';
  }
  connectFromPicker(a: Agent) {
    if (this.run || !this.canConnect(a) || this.linked(a) || this.appActions.has(a.id)) return;
    this.pickerTarget = a.id;
    return this.manageApp(a, 'connect');
  }
  private applyConnected(app: Agent, target: Agent, result: Agent | boolean) {
    if (!this.apps.includes(app) || !result || typeof result !== 'object' ||
        result.id !== app.id || result.name !== app.name || result.runner !== app.runner ||
        result.canSignIn || result.runnerIssue || !result.account || !this.linked(result) ||
        !!target.local !== !!result.local || !!target.extra !== !!result.extra || (target.ready && result.account !== target.account)) return false;
    this.checkingApps.delete(app.id);
    this.apps = this.apps.map((row) => row === app ? withCatalogTime(result) : row);
    return true;
  }
  async manageApp(
    app: Agent,
    action: 'connect' | 'switch' | 'disconnect' | 'install' | 'locate' | 'cancel',
  ) {
    const id = app.id;
    const pending = this.appActions.get(id);
    if (action === 'cancel') {
      if (!pending || (pending.action !== 'connect' && pending.action !== 'switch') || pending.cancelling) return;
      pending.cancelling = true;
      this.appErrors.delete(id);
      this.change.markForCheck();
      try {
        const stopped = await request<boolean>('agent.cancel', { id });
        if (this.appActions.get(id) !== pending) return;
        this.appActions.delete(id);
        this.appErrors.delete(id);
        if (!stopped) {
          await this.reload();
          await this.scan();
        }
      } catch {
        if (this.appActions.get(id) === pending) {
          pending.cancelling = false;
          this.appErrors.set(id, 'Could not cancel sign-in. Try again.');
        }
      } finally {
        this.change.markForCheck();
      }
      return;
    }
    if (pending) return;
    const target = action === 'switch' ? this.alternate(app) : app;
    if (!target) return;
    if (action === 'switch') {
      if (this.path !== 'settings/apps' || !this.apps.includes(app)) return;
      if (this.pickerTarget === id) this.pickerTarget = '';
    }
    const connecting = action === 'connect' || action === 'switch';
    // A late browser callback must not replace a newer choice or a different draft.
    const choice = connecting ? ++this.selection : this.selection;
    const draft = this.draft;
    const previousApp = this.app?.id;
    // Scanning can change canSignIn while the original request is still in progress.
    const operation: AppOperation = { action, signIn: connecting && target.canSignIn, cancelling: false };
    this.appActions.set(id, operation);
    this.appErrors.delete(id);
    this.change.markForCheck();
    try {
      const result = await request<Agent | boolean>('agent.' + action, { id });
      if (this.appActions.get(id) !== operation) return;
      operation.action = 'refresh';
      this.appErrors.delete(id);
      this.change.markForCheck();
      await this.reload();
      if (!connecting || !this.applyConnected(app, target, result)) {
        await this.scan();
      } else if (operation.signIn && typeof result === 'object' && result.connected && !result.alternate) {
        // The first workspace sign-in can make a second account available.
        void this.discoverApp(id);
      }
      if (choice === this.selection && this.draft === draft && !operation.cancelling) {
        if (action === 'connect') this.chooseApp(id, previousApp);
        // An account switch in Settings must not move an existing draft to another app.
        if (action === 'switch' && !draft.agent && previousApp && this.app?.id !== previousApp) {
          this.chooseApp(previousApp, previousApp);
        }
      }
    } catch (error) {
      if (!operation.cancelling && this.appActions.get(id) === operation) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        let message = error instanceof Error ? error.message : 'Try again.';
        if (connecting && operation.action !== 'refresh' && code === 'STALE') {
          operation.action = 'refresh';
          this.change.markForCheck();
          if (this.discovery) await this.scan();
          else await this.discoverApp(id);
          const current = this.apps.find((row) => row.id === id);
          if (action === 'switch') {
            message = 'The account changed. Review the available accounts in AI apps and choose again.';
          } else if (current?.ready && this.canConnect(current) && !this.linked(current)) {
            message = `Review the current account, then choose ${this.actionLabel(current)}.`;
          }
        } else if (operation.action !== 'refresh' && operation.signIn) {
          const retry = action === 'switch' ? this.switchLabel(target) : 'Sign in';
          if (code === 'EXPIRED') message = `Browser sign-in timed out. Choose ${retry} to try again.`;
          if (code === 'AUTH_REQUIRED') message = `Browser sign-in did not finish. Choose ${retry} to try again.`;
          if (code === 'ACCOUNT_UNVERIFIED') message = 'Sign-in finished, but the account could not be verified. Choose Scan again in AI apps.';
          if (code === 'DENIED') message = `Sign-in was blocked. Return to GateRook and choose ${retry} again.`;
        }
        this.appErrors.set(id, message);
      }
    } finally {
      if (this.appActions.get(id) === operation) this.appActions.delete(id);
      this.prefetchModels();
      this.change.markForCheck();
    }
  }
  connectingApp(id: string) {
    const pending = this.appActions.get(id);
    return (pending?.action === 'connect' || pending?.action === 'switch') &&
      !pending.cancelling && !this.appErrors.has(id);
  }
  appStatus(a: Agent) {
    const pending = this.appActions.get(a.id);
    if (pending?.action === 'connect' || pending?.action === 'switch') {
      if (pending.cancelling) return 'Cancelling…';
      if (pending.signIn) return 'Signing in…';
      return pending.action === 'switch' ? 'Switching…' : 'Connecting…';
    }
    if (pending?.action === 'refresh') return 'Refreshing…';
    if (!a.installed) return 'Not found';
    if (a.runnerIssue === 'missing') return 'CLI not found';
    if (a.runnerIssue) return 'Check CLI';
    if (this.linked(a)) return 'Connected';
    if (a.canSignIn) return 'Sign in';
    if (this.state?.connected[a.id] || a.reconnect) return 'Check account';
    if (!a.ready && a.runner) return a.desktop || a.id === 'codex' ? 'Check account' : 'Check app';
    return 'Detected';
  }
  primaryAction(a: Agent) {
    if (this.state?.connected[a.id] && !a.reconnect) return 'disconnect';
    return a.installed && (a.ready || a.canSignIn) ? 'connect' : 'locate';
  }
  actionLabel(a: Agent) {
    switch (this.primaryAction(a)) {
      case 'disconnect':
        return 'Disconnect';
      case 'locate':
        return 'Locate…';
      case 'connect':
        return this.connectLabel(a);
    }
  }
  connectLabel(a: Agent) {
    if (a.canSignIn) return 'Sign in';
    return a.reconnect ? 'Reconnect' : a.local ? 'Use account' : 'Connect';
  }
  appLabel(id: string) {
    const a = this.apps.find((app) => app.id === id);
    return a?.runner && a.id !== 'codex' ? a.name + ' · ' + a.runner : a?.name || id;
  }
  chooseApp(id: string, previousApp = this.app?.id) {
    if (this.run || !this.available.some((a) => a.id === id)) return;
    this.selection++;
    this.pickerTarget = '';
    if (this.draft.agent === id) return;
    this.draft.agent = id;
    this.prefetchModels();
    if (previousApp !== id) {
      this.draft.model = '';
      this.draft.effort = '';
    }
    this.edited();
  }
  modelOptions(app: Agent) {
    if (modelAge(app) >= MODEL_TTL_MS) return NO_MODELS;
    let options = this.catalogs.get(app);
    if (!options) {
      const labels = app.modelLabels;
      options = [...new Set(app.models)].map(id => ({
        id, label: labels && Object.hasOwn(labels, id) ? labels[id] : id,
      }));
      this.catalogs.set(app, options);
    }
    return options;
  }
  private offeredModel(app: Agent, model: string) {
    // A saved Cursor variant can reappear with its parameters in a different order.
    if (app.id !== 'cursor' || !model || app.models?.includes(model)) return model;
    return cursorModelOption(model, this.modelOptions(app))?.id ?? model;
  }
  runModelLabel(run: Run) {
    if (!run.model) return 'Default model';
    const app = this.apps.find(a => a.id === run.agent);
    const id = app ? this.offeredModel(app, run.model) : run.model;
    const label = app && this.modelOptions(app).find(option => option.id === id)?.label;
    return run.agent === 'cursor' ? cursorModelLabel(id, label) : label || id;
  }
  chooseModel(app: Agent, model: string, effort: string) {
    if (this.run || app !== this.pickerApp || this.busy) return;
    if (model && modelAge(app) >= MODEL_TTL_MS) return;
    const id = this.offeredModel(app, model);
    if (id && !app.models?.includes(id)) return;
    // Pin even the implicit first app so a later sign-in cannot move the selection to another runner.
    this.selection++;
    this.pickerTarget = '';
    this.draft.agent = app.id;
    this.draft.model = id;
    this.draft.effort = this.efforts.includes(effort) ? effort : '';
    this.edited();
  }
  /** The levels of every model without a list of its own. */
  commonEfforts(app: Agent) {
    return modelAge(app) < MODEL_TTL_MS ? app.efforts ?? NO_EFFORTS : NO_EFFORTS;
  }
  get efforts() {
    const a = this.pickerApp;
    if (!a || modelAge(a) >= MODEL_TTL_MS) return NO_EFFORTS;
    const id = this.offeredModel(a, this.draft.model);
    if (a.modelEfforts && Object.hasOwn(a.modelEfforts, id)) {
      return a.modelEfforts[id] ?? NO_EFFORTS;
    }
    return this.commonEfforts(a);
  }
  /** A new chat starts at the level last chosen for its model. A run keeps its own. */
  get effort() {
    const a = this.pickerApp;
    if (this.draft.effort || !a || this.run) return this.draft.effort;
    return savedEffort(this.state?.savedEfforts?.[a.id], a.id, this.draft.model, this.efforts);
  }
  saveEffort(app: Agent, { key, effort }: EffortChoice) {
    void this.attempt(async () => {
      const state = this.state;
      if (!state) return;
      // Show the choice at once. The core's copy follows, or puts back what it kept.
      const { [key]: _previous, ...others } = state.savedEfforts?.[app.id] ?? {};
      const levels = effort ? { ...others, [key]: effort } : others;
      this.state = { ...state, savedEfforts: { ...state.savedEfforts, [app.id]: levels } };
      try {
        await request('agent.effort', { id: app.id, model: key, effort });
      } finally {
        await this.reload();
      }
    });
  }
  total(agent: string) {
    return this.list.filter((r) => r.agent === agent).reduce((sum, r) => sum + r.tokens, 0);
  }
  get found() {
    return this.apps.filter((a) => a.installed).length;
  }
  linked(a: Agent) {
    return !!(
      this.state?.connected[a.id] &&
      a.installed &&
      a.ready &&
      !a.reconnect &&
      (a.id === 'codex' || (a.desktop && a.runner && a.account))
    );
  }
  get available() {
    return this.apps.filter((a) => this.linked(a));
  }
  get app() {
    if (this.run?.accountMismatch) return;
    const id = this.run?.agent || this.draft.agent;
    if (id) return this.available.find((a) => a.id === id);
    const first = this.available[0];
    // Keep the default independent of the order in which runners respond.
    if (first && this.checkingApps.size) {
      for (const other of appCatalog) {
        if (other === first.id) break;
        if (this.checkingApps.has(other) && this.state?.connected[other]) return;
      }
    }
    return first;
  }
  get pickerApp() {
    const verified = this.app;
    if (verified || this.run) return verified;
    const pending = (id: string) => this.checkingApps.has(id) && this.state?.connected[id];
    const id = this.draft.agent || appCatalog.find(pending);
    const preview = id && pending(id) ? this.startupModels.get(id) : undefined;
    return preview && modelAge(preview) < MODEL_TTL_MS ? preview : undefined;
  }
  get project() {
    return this.state?.projects.find((p) => p.id === this.id);
  }
  get selected() {
    return this.state?.projects.find((p) => p.id === this.draft.project);
  }
  get run() {
    return this.page === 'chat' ? this.state?.runs.find((r) => r.id === this.id) : undefined;
  }
  get issue() {
    return this.tickets.issues().find((i) => i.id === this.draft.ticket);
  }
  get list() {
    return [...(this.state?.runs ?? [])].sort((a, b) => b.updated.localeCompare(a.updated));
  }
  get waiting() {
    return this.list.filter(
      (r) => r.status === 'Needs you' && (!r.ticket || this.tickets.issues().some((i) => i.id === r.ticket)),
    );
  }
  get attention() {
    return new Set(this.waiting.map((r) => r.ticket).filter(Boolean)).size;
  }
  get recent() {
    const chats = this.list.filter((r) => !r.ticket);
    const ids = [...new Set([...this.history, ...chats.map((r) => r.id)])];
    return ids
      .flatMap((id) => {
        if (id.startsWith('task/')) {
          const ticket = id.slice(5);
          const issue = this.tickets.issues().find((i) => i.id === ticket);
          return issue
            ? [
                {
                  id: this.list.find((r) => r.ticket === ticket)?.id || id,
                  ticket,
                  title: issue.title,
                  href: '#task/' + encodeURIComponent(ticket),
                },
              ]
            : [];
        }
        const r = chats.find((c) => c.id === id);
        return r ? [{ id, ticket: '', title: r.title, href: '#chat/' + id }] : [];
      })
      .slice(0, 6);
  }
  get visible() {
    return this.list
      .filter(
        (r) =>
          (this.page !== 'project' || r.project === this.id) &&
          (this.page !== 'chats' || !r.ticket) &&
          (this.filter === 'All' || r.status === this.filter) &&
          this.matches(r.title, this.search),
      )
      .slice(0, this.page === 'home' ? 5 : undefined);
  }
  get ticketRuns() {
    return this.list.filter(
      (r) => r.ticket === (this.run?.ticket || this.id) || r.linked === (this.run?.ticket || this.id),
    );
  }
  get scopes() {
    return this.tickets.bindings().flatMap((b) => b.scopes.map((scope) => b.provider + ':' + scope));
  }
  get suggestions() {
    return this.tickets
      .issues()
      .filter(
        (i) =>
          this.project &&
          !this.state?.assignments[i.id] &&
          relevant(i, this.project) &&
          this.matches(i.key + ' ' + i.title, this.search),
      );
  }
  get assigned() {
    return this.tickets
      .issues()
      .filter(
        (i) => this.state?.assignments[i.id] === this.id && this.matches(i.key + ' ' + i.title, this.search),
      );
  }
  active(r: Run) {
    return ['Needs you', 'Running'].includes(r.status);
  }
  matches(str: string, query: string) {
    return str.toLowerCase().includes(query.trim().toLowerCase());
  }
  go(path: string) {
    this.close();
    location.hash = path;
  }
  ticket(id: string) {
    this.editor = false;
    this.go('task/' + encodeURIComponent(id));
  }
  route() {
    if (!this.state) return;
    this.close();
    this.editor = false;
    this.browser = false;
    this.panel = false;
    this.choosing = false;
    this.search = '';
    this.filter = 'All';
    this.reviewFolder = '';
    this.commitTitle = '';
    this.review = undefined;
    this.thread = undefined;
    this.answers = {};
    if (['chat', 'new', 'home'].includes(this.page)) this.returnTo = '#' + this.path;
    this.path = location.hash.slice(1) || 'home';
    const [page, id] = this.path.split('/');
    this.page = page;
    try {
      this.id = decodeURIComponent(id || '');
    } catch {
      this.id = '';
    }
    if (!this.state.started && page !== 'welcome') {
      this.state.started = true;
      void this.attempt(async () => {
        await request('workspace.welcome');
      });
    }
    this.useDraft(this.run?.id ?? 'launch');
    if (page === 'task' || this.run) {
      const ticket = this.run?.ticket || (page === 'task' ? this.id : '');
      const entry = ticket ? 'task/' + ticket : this.id;
      this.history = [entry, ...this.history.filter((id) => id !== entry)].slice(0, 6);
    }
    if (this.run) void this.poll();
    document.title = this.title() + ' · GateRook';
    if (page === 'new') this.focus();
    document.querySelector('main')?.scrollTo?.(0, 0);
  }
  useDraft(id: string) {
    this.draftID = id;
    this.draft = this.drafts.get(id) ?? this.state?.drafts[id] ?? blank();
    if (this.run) {
      Object.assign(this.draft, {
        agent: this.run.agent,
        project: this.run.project,
        mode: this.run.mode,
        model: this.run.model,
        effort: this.run.effort,
      });
    }
    this.drafts.set(id, this.draft);
    this.files = this.attachments.get(id) ?? [];
    this.attachments.set(id, this.files);
    this.branchEpoch++;
    this.selections = [];
    if (this.selected && !this.run) void this.loadBranches();
  }
  edited() {
    const id = this.draftID;
    const d = this.draft;
    if (!d.text.trim()) this.choosing = false;
    const version = (this.dirtyDrafts.get(id) ?? 0) + 1;
    this.dirtyDrafts.set(id, version);
    this.writes = this.writes
      .then(async () => {
        if (this.dirtyDrafts.get(id) !== version) return;
        d.revision = await request<number>('draft.save', { id, draft: { ...d } });
        this.failedWrites.delete(id);
      })
      .catch((e) => {
        this.failedWrites.add(id);
        this.error = e.message;
        this.change.markForCheck();
      });
  }
  focus() {
    window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('#prompt')?.focus());
  }
  append(str: string) {
    this.draft.text += (this.draft.text ? '\n' : '') + str;
    this.edited();
    this.focus();
  }
  async poll() {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    const id = this.run?.id;
    try {
      await this.reload();
      if (id && id === this.run?.id && this.thread?.run.revision !== this.run?.revision) {
        const t = await request<Thread>('run.items', { id });
        if (id === this.run?.id) {
          this.thread = t;
          this.change.markForCheck();
          if (t.run.status === 'In review' && t.run.branch) await this.getDiff();
        }
      }
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.reading = false;
      this.change.markForCheck();
      if (this.again) {
        this.again = false;
        void this.poll();
      }
    }
  }
  title() {
    if (this.page === 'grai') return 'GRAI';
    return (
      this.run?.title ||
      this.project?.name ||
      this.settings.find((a) => a[0] === this.path)?.[1] ||
      this.nav.find((a) => a[0] === this.page)?.[1] ||
      (this.page === 'task'
        ? this.tickets.issues().find((i) => i.id === this.id)?.key || 'Issue'
        : this.page === 'welcome'
          ? 'Welcome'
          : 'Usage & limits')
    );
  }
  open(name: string) {
    this.dialog = name;
    this.query = '';
    this.index = 0;
    this.change.detectChanges();
    const el = this.sheet().nativeElement;
    if (!el.open) el.showModal();
    el.querySelector<HTMLElement>('[autofocus],input,textarea')?.focus();
  }
  close() {
    this.sheet()?.nativeElement.close();
    this.dialog = '';
    this.editing = undefined;
  }
  get results() {
    const rows = [
      ...navigation,
      ['settings/general', 'Settings', 'settings-2'],
      ['settings', 'Ticket systems', 'blocks', 'Jira · GitHub'],
      ['settings/apps', 'AI apps', 'bot', 'Connect · Disconnect'],
      ['settings/browser', 'Browser', 'globe', 'Import cookies · Computer access'],
      ['grai', 'GRAI', 'database', 'Connections · Permissions'],
      ['usage', 'Usage & limits', 'chart-no-axes-column', 'Tokens · Costs · Quotas'],
      ...(!this.tickets.bindings().length ? [['welcome', 'Workspace setup', 'list-checks']] : []),
      ...(this.state?.projects.map((p) => [
        'project/' + p.id,
        p.name,
        'folder',
        p.folders.length + (p.folders.length > 1 ? ' repos' : ' repo'),
      ]) ?? []),
      ...this.tickets
        .issues()
        .map((i) => ['task/' + encodeURIComponent(i.id), i.key + '  ' + i.title, 'square-check', i.scope]),
      ...this.list.map((r) => [
        'chat/' + r.id,
        r.title,
        r.ticket ? 'square-check' : 'message-square',
        r.repository,
      ]),
    ];
    if (this.query.trim())
      rows.push(
        ['add', 'New project', 'folder-plus'],
        ['create', 'New ticket', 'square-pen'],
        ['settings/grai', 'GRAI settings', 'database', 'Status · Repository indexing'],
      );
    return rows.filter((r) => this.matches(r.join(' '), this.query));
  }
  choose(path: string) {
    this.close();
    if (path === 'add') this.edit();
    else if (path === 'create') this.editor = true;
    else this.go(path);
  }
  paletteKey(e: KeyboardEvent) {
    if (['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      this.index = nextMatch(e.key, this.index, this.results.length);
      setTimeout(() => document.getElementById('result-' + this.index)?.scrollIntoView({ block: 'nearest' }));
    }
    if (e.key === 'Enter' && this.results[this.index]) {
      e.preventDefault();
      this.choose(this.results[this.index][0]);
    }
  }
  key(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing || e.repeat || document.querySelector('dialog[open]')) return;
    const tab = (e.target as Element)?.closest<HTMLElement>('[role=tab]');
    if (tab && ['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
      const tabs = Array.from(tab.closest('[role=tablist]')!.querySelectorAll<HTMLElement>('[role=tab]'));
      const item = tabs[nextMatch(e.key === 'ArrowLeft' ? 'ArrowUp' : e.key, tabs.indexOf(tab), tabs.length)];
      e.preventDefault();
      item.focus();
      item.click();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.open('Search workspace');
    }
    if (mod && e.altKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      this.go('new');
    }
    if (
      this.choosing &&
      ['ArrowRight', 'ArrowLeft'].includes(e.key) &&
      (e.target as HTMLElement)?.closest('.studio-choice')
    ) {
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.studio-choice button'));
      e.preventDefault();
      buttons[
        nextMatch(
          e.key === 'ArrowLeft' ? 'ArrowUp' : e.key,
          buttons.indexOf(e.target as HTMLButtonElement),
          buttons.length,
        )
      ]?.focus();
    }
    if (e.key === 'Escape' && this.choosing) {
      this.choosing = false;
      this.focus();
    }
    if (e.key === '/' && !(e.target as Element)?.closest('input,textarea,select,[contenteditable]')) {
      const search = document.querySelector<HTMLInputElement>('main input[type=search]');
      if (search) {
        e.preventDefault();
        search.focus();
      }
    }
  }
  edit(project?: Project) {
    this.editing = project
      ? structuredClone(project)
      : {
          id: '',
          name: '',
          folders: [],
          keyword: '',
          memory: '',
          revision: 0,
          sources: this.scopes.filter((s) => s.startsWith('github:')),
        };
    this.names = { ...this.state?.folders };
    this.open(project ? 'Edit project' : 'New project');
  }
  get quickAdd() {
    return Object.keys(this.names).filter((id) => !this.editing?.folders.includes(id));
  }
  drop(e: DragEvent) {
    e.preventDefault();
    if (!e.isTrusted || !e.dataTransfer) return;
    const files = Array.from(e.dataTransfer.files).slice(0, 16);
    void this.attempt(async () => {
      const p = this.editing;
      for (const file of files) {
        if (!p || p !== this.editing) return;
        const f = await request<{ id: string; name: string }>('repository.drop', { file });
        if (this.editing === p) this.addKnown(p, f.id, f.name);
      }
    });
  }
  addFolder() {
    void this.attempt(async () => {
      const p = this.editing;
      if (!p) return;
      const f = await request<{ id: string; name: string }>('repository.pick');
      if (this.editing !== p) return;
      this.addKnown(p, f.id, f.name);
    });
  }
  addKnown(p: Project, id: string, name: string) {
    const f = { id, name };
    if (p.folders.includes(f.id)) throw Error('This repository is already included.');
    p.folders.push(f.id);
    this.names[f.id] = f.name;
    if (!p.name.trim()) {
      p.name = f.name;
      for (let n = 2; this.state?.projects.some((q) => q.name.toLowerCase() === p.name.toLowerCase()); n++)
        p.name = f.name + ' ' + n;
    }
  }
  toggle(list: string[], id: string) {
    const i = list.indexOf(id);
    if (i < 0) list.push(id);
    else list.splice(i, 1);
  }
  saveProject() {
    void this.attempt(async () => {
      const p = await request<Project>('project.save', this.editing);
      await this.reload();
      this.go('project/' + p.id);
    });
  }
  selectProject() {
    this.edited();
    void this.loadBranches();
  }
  async loadBranches() {
    const epoch = ++this.branchEpoch;
    this.selections = [];
    const project = this.selected;
    if (!project || this.run) return;
    await this.attempt(async () => {
      const rows = await Promise.all(
        project.folders.map(async (id) => {
          const repo = await request<Branches>('repository.branches', { id });
          return {
            id,
            name: this.state?.folders[id] ?? '',
            repo,
            base: repo.branch,
            direct: false,
            included: true,
          };
        }),
      );
      if (this.branchEpoch === epoch && this.selected?.id === project.id) this.selections = rows;
    });
  }
  get selectedRows() {
    return this.selections.filter((row) => row.included);
  }
  get directNames() {
    return this.editingRows
      .filter((row) => row.direct && row.included)
      .map((row) => row.name)
      .join(', ');
  }
  get commonBase() {
    const base = this.editingRows[0]?.base;
    return base &&
      this.editingRows.every((row) => row.repo.branches.includes(base) && !row.direct) &&
      this.editingRows.some((row) => row.base !== base)
      ? base
      : '';
  }
  configure() {
    this.editingRows = structuredClone(this.selections);
    this.open('Repositories & branches');
  }
  resetRows() {
    this.editingRows = this.selections.map((row) => ({
      ...row,
      included: true,
      direct: false,
      base: row.repo.branch,
    }));
  }
  applyRows() {
    this.selections = this.editingRows;
    this.close();
  }
  useBranch(base: string) {
    for (const row of this.editingRows) row.base = base;
  }
  isolate(row: Selection, direct: boolean) {
    row.direct = direct;
    if (direct) row.base = row.repo.branch;
  }
  get currentCheckout() {
    return this.run?.checkouts?.find((c) => c.id === this.reviewFolder) ?? this.run?.checkouts?.[0];
  }
  queue(action: string, queuedID: string, text = '') {
    const run = this.run;
    if (!run || this.busy) return;
    this.busy = true;
    void this.attempt(async () => {
      await request('run.send', { id: run.id, revision: run.revision, action, queuedID, text });
      this.close();
      await this.poll();
    }).finally(() => {
      this.busy = false;
      this.change.markForCheck();
    });
  }
  newHere() {
    if (
      this.drafts.get('launch')?.text.trim() &&
      this.draft.project !== this.id &&
      this.dialog !== 'Change project'
    ) {
      this.open('Change project');
      return;
    }
    this.draft.project = this.id;
    this.selectProject();
    this.go('new');
  }
  assign(i: Issue, project: string) {
    void this.attempt(async () => {
      await request('issue.workProject.set', { ticket: i.id, project });
      await this.reload();
    });
  }
  selectIssue(i: Issue) {
    this.close();
    this.choosing = false;
    if (this.run) {
      const { id, revision } = this.run;
      void this.attempt(async () => {
        await request('chat.link', { id, revision, ticket: i.id });
        await this.poll();
      });
      return;
    }
    this.draft.ticket = i.id;
    const matches = this.state?.projects.filter((p) => relevant(i, p)) ?? [];
    this.draft.project =
      this.state?.assignments[i.id] || this.draft.project || (matches.length === 1 ? matches[0].id : '?');
    this.selectProject();
    this.focus();
  }
  startIssue(i: Issue) {
    this.useDraft('launch');
    this.selectIssue(i);
    this.go('new');
  }
  created(id: string) {
    this.editor = false;
    if (this.run || this.choosing) {
      void this.attempt(async () => {
        const i = await this.tickets.load(id);
        this.selectIssue(i);
        await this.tickets.refresh();
      });
    } else this.ticket(id);
  }
  get choices() {
    return this.tickets.issues().filter((i) => this.matches([i.key, i.title, i.scope].join(' '), this.query));
  }
  paste(e: ClipboardEvent) {
    if (this.run) return;
    const value = e.clipboardData?.getData('text/plain').trim() ?? '';
    const matches = this.tickets
      .issues()
      .filter(
        (i) =>
          value === i.key ||
          value === 'https://github.com/' + i.scope + '/issues/' + i.key.split('#').at(-1) ||
          this.tickets
            .bindings()
            .some((b) => b.provider === 'jira' && value === 'https://' + b.host + '/browse/' + i.key),
      );
    if (matches.length === 1) {
      e.preventDefault();
      this.selectIssue(matches[0]);
    }
  }
  attach() {
    const files = this.files;
    void this.attempt(async () => {
      const batch = await request<Attachment[]>('context.pick');
      const merged = [...new Map([...files, ...batch].map((f) => [f.id, f])).values()];
      if (merged.length > 10) throw Error('Select up to ten files.');
      files.splice(0, files.length, ...merged);
    });
  }
  enter(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!e.repeat) void this.send();
    }
  }
  async send() {
    if (this.busy) return;
    const d = this.draft;
    const id = this.draftID;
    const r = this.run;
    if (!this.app) return;
    if (d.project === '?') {
      document.querySelector<HTMLElement>('#project')?.focus();
      return;
    }
    if (!d.ticket && !d.text.trim()) {
      this.focus();
      return;
    }
    if (r?.status === 'Needs you') {
      document.querySelector<HTMLElement>('#questions input,#questions select')?.focus();
      return;
    }
    if (r?.status === 'Running' && this.files.length) {
      this.error = 'Wait for this turn to finish before sending files.';
      return;
    }
    if (!(r?.ticket || r?.linked || d.ticket || this.choosing) && createIntent(d.text)) {
      this.choosing = true;
      this.editor = true;
      return;
    }
    if (!r && !d.ticket && !this.choosing && this.tickets.bindings().length) {
      this.choosing = true;
      if (createIntent(d.text)) this.editor = true;
      else setTimeout(() => document.getElementById('continue')?.focus());
      return;
    }
    if (!r && d.project && (!this.selectedRows.length || !this.selected)) {
      this.error = 'Check the repository and selected branch.';
      return;
    }
    if (!r && (d.model || d.effort) && modelAge(this.app) >= MODEL_TTL_MS) {
      this.error = 'The model list expired. Open the model picker to refresh your selection.';
      return;
    }
    const model = r ? r.model : this.offeredModel(this.app, d.model);
    if (!r && ((model && !this.app.models?.includes(model)) || (d.effort && !this.efforts.includes(d.effort)))) {
      this.error = 'This app no longer offers the selected model or effort. Review your selection.';
      return;
    }
    const app = this.app.id;
    this.busy = true;
    const command = {
      id: r?.id || '',
      revision: r?.revision || 0,
      draftID: id,
      agent: app,
      mode: d.mode,
      model,
      effort: r ? d.effort : this.effort,
      project: d.project,
      projectRevision: this.selected?.revision ?? 0,
      ticket: d.ticket,
      text: d.text,
      files: this.files.map((f) => f.id),
      ...(r ? { queue: r.status === 'Running' } : {}),
      checkouts: r
        ? []
        : this.selectedRows.map(({ id, base, direct, repo }) => ({
            id,
            base,
            direct,
            head: repo.heads[base],
          })),
    };
    await this.attempt(async () => {
      await this.writes;
      if (this.failedWrites.has(id)) throw Error('Draft not saved. Review your changes before sending.');
      const run = await request<Run>(r ? 'run.send' : 'run.start', { ...command, draftRevision: d.revision });
      this.drafts.delete(id);
      this.attachments.delete(id);
      this.choosing = false;
      await this.reload();
      if (id === this.draftID) {
        if (r) {
          this.useDraft(id);
          await this.poll();
        } else {
          this.drafts.set('launch', {
            ...blank(),
            project: d.project,
            agent: app,
            mode: d.mode,
            model,
            effort: d.effort,
          });
          this.go('chat/' + run.id);
        }
      }
    });
    this.busy = false;
    this.change.markForCheck();
  }
  command(method: string) {
    const r = this.thread?.run;
    if (!r) return;
    void this.attempt(async () => {
      await request(method, { id: r.id, revision: r.revision, answers: this.answers });
      this.answers = {};
      await this.poll();
    });
  }
  async getDiff(folder = this.reviewFolder) {
    const id = this.run?.id;
    if (!id) return;
    this.reviewFolder = folder;
    this.review = undefined;
    this.commitTitle = '';
    await this.attempt(async () => {
      const data = await request<Review>('review.diff', { id, folder });
      if (this.run?.id === id && folder === this.reviewFolder) this.review = data;
    });
  }
  openChecklist(env: 'Dev' | 'Production') {
    this.env = env;
    this.checked = [...(this.review?.saved[env]?.steps ?? [])];
    this.open(env === 'Dev' ? 'Test on Dev' : 'Verify on Production');
  }
  saveCheck() {
    const { env, checked, review } = this;
    if (!review) return;
    void this.attempt(async () => {
      const data = await request<Review>('checklist.save', {
        id: this.id,
        folder: this.reviewFolder,
        environment: env,
        steps: checked,
        verified: checked.length === 3,
        revision: review.saved[env]?.revision ?? 0,
        digest: review.diff.digest,
      });
      if (this.review === review) {
        this.review = data;
        this.close();
      }
    });
  }
  guide() {
    this.close();
    this.append(
      'Draft a ' +
        this.env +
        ' verification guide for ' +
        this.title() +
        ' at ' +
        this.review?.head +
        '. Include prerequisites, steps and expected outcomes. ' +
        this.guides[this.env][0] +
        ' Do not deploy or change data.',
    );
  }
  pull?: { preview: string; pull: Pull };
  pullTitle = '';
  pullBody = '';
  pullDraft = true;
  async publish() {
    if (this.busy || !this.review) return;
    this.busy = true;
    const base = { id: this.id, folder: this.reviewFolder, digest: this.review.diff.digest };
    await this.attempt(async () => {
      if (!this.pull) {
        this.pull = await request('pull.preview', {
          ...base,
          title: this.pullTitle,
          body: this.pullBody,
          draft: this.pullDraft,
        });
      } else {
        this.pull = {
          preview: '',
          pull: await request<Pull>('pull.create', { ...base, preview: this.pull.preview }),
        };
      }
    });
    this.busy = false;
    this.change.markForCheck();
  }
  action() {
    if (!this.run || !this.review) return;
    const method = this.review.dirty ? 'review.commit' : 'review.execute';
    void this.attempt(async () => {
      await request(method, {
        id: this.id,
        folder: this.reviewFolder,
        digest: this.review?.diff.digest,
        target: this.currentCheckout?.base || this.run?.base,
        title: this.commitTitle,
      });
      this.close();
      await this.reload();
      await this.getDiff();
    });
  }
}
