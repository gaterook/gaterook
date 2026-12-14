import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { isApiError } from '../../core/api/api-error';
import {
  DevelopmentApi,
  ProjectFolderRef,
  ProjectRule,
  TrackerConnection,
  TrackerScope,
  trackerHost,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwClientMark, clientName } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwReveal } from '../../kit/reveal';
import { GwSearchSelect, SearchOption } from '../../kit/search-select';
import { GwTabs } from '../../kit/tabs';
import { ToastService } from '../../kit/toast.service';
import { GwIssueFilter } from './issue-filter';
import { GwRunSettings } from './run-settings';
import { GwTrackerConnect, KIT_QUESTIONS } from './tracker-connect';
import {
  KIT_KINDS,
  KitKind,
  KitKindInfo,
  NO_ANSWER,
  followSignIn,
  isKitKind,
  kitKind,
  kitKindInfo,
  listOf,
  openOutside,
  problem,
} from './trackers.data';

const FILE_MANAGERS: Readonly<Record<string, string>> = {
  darwin: ' in Finder',
  win32: ' in File Explorer',
};

/** A connection's token in the kit's words: its name in a row, in Replace token, and where it is deleted. */
const TOKENS: Readonly<
  Record<KitKind, { readonly access: string; readonly label: string; readonly where: string }>
> = {
  'jira-cloud': { access: 'API token', label: 'New API token', where: 'in your Atlassian account' },
  'jira-dc': {
    access: 'Personal access token',
    label: 'New personal access token',
    where: 'in Jira',
  },
  github: {
    access: 'Fine-grained token',
    label: 'New fine-grained personal access token',
    where: 'on GitHub',
  },
  ghes: {
    access: 'Personal access token',
    label: 'New personal access token',
    where: 'on your GitHub Enterprise Server',
  },
};

interface Row {
  readonly c: TrackerConnection;
  readonly host: string;
  readonly kind: KitKindInfo;
  readonly jira: boolean;
  /** Made by signing in in the browser, not with a token. */
  readonly oauth: boolean;
  /** Who the sign-in is with: Atlassian or GitHub. */
  readonly provider: string;
  readonly access: string;
  /** A Jira Cloud site connected with an API token, which can sign in with Atlassian in its place. */
  readonly canSignIn: boolean;
}

interface FolderDraft {
  readonly key: number;
  readonly ref: ProjectFolderRef;
  readonly display: string;
  readonly name: string;
  readonly baseBranch: string | null;
  readonly options: readonly SearchOption[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly searching: boolean;
  readonly needsPicker: boolean;
}

type ScopesState =
  | { readonly items: readonly TrackerScope[] }
  | { readonly error: { readonly title: string; readonly detail: string } };

/**
 * Trackers (kit trackers.html): the ticket trackers Tasks lists tickets from.
 *
 * - Connections: one row per connection with its kind, as whom GateRook gets in (signed in, or whose token) and how
 *   it is kept, its state, Sign in again (a sign-in: the browser again) or Replace token (the kind's token again; the
 *   core checks it before it replaces the stored one) and Disconnect (a danger confirmation, Cancel in focus). Before
 *   any connection, the four kinds, each opening Connect a tracker on it.
 * - Settings: a tab per connection with the tickets Tasks lists and its projects or repositories (from the scopes
 *   endpoint), each with its base branch and default agent, edited in a dialog.
 * - `?connect=<kind>` opens Connect a tracker on that kind, `&method=token` with its token form open.
 *
 * A project's folder is picked in the desktop's dialog only; the core gets its grant, never a typed path.
 */
@Component({
  selector: 'gw-trackers-page',
  imports: [
    RouterLink,
    GwIcon,
    GwDialog,
    GwDialogClose,
    GwReveal,
    GwSearchSelect,
    GwTabs,
    GwClientMark,
    GwTrackerConnect,
    GwRunSettings,
    GwIssueFilter,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './trackers.page.html',
  styleUrl: './trackers.page.css',
})
export class TrackersPage {
  protected readonly store = inject(DevelopmentStore);
  protected readonly time = inject(TimeService);
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly desktop = inject(DesktopBridge);
  private readonly events = inject(EventStream);
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  /** The Sign in again flows under way, by connection: followed for their end, and opened again on a second click. */
  private readonly following = new Map<
    string,
    { readonly flowId: string; readonly stop: () => void }
  >();

  /** `?connect=jira-cloud|jira-dc|github|ghes`: Connect a tracker opens on that kind. */
  readonly connect = input<string | undefined>();
  /** `&method=token`: with that kind's token form open. */
  readonly method = input<string | undefined>();
  /**
   * `?connection=<id>&edit=<key>`: that connection's project or repository opens in its settings once its list is in,
   * as a task's retrospective asks when the project has as many rules for agents as it keeps.
   */
  readonly connection = input<string | undefined>();
  readonly edit = input<string | undefined>();
  /** The `?edit=` link opened its dialog: it opens once, not again when the list reloads. */
  private editLinkOpened = false;

  private readonly connectDialog = viewChild.required(GwTrackerConnect);
  private readonly replaceDialog = viewChild.required<GwDialog>('replaceDlg');
  private readonly disconnectDialog = viewChild.required<GwDialog>('disconnectDlg');
  private readonly editDialog = viewChild.required<GwDialog>('editDlg');

  protected readonly kinds = KIT_KINDS;

  protected readonly rows = computed<readonly Row[]>(() => {
    const atlassian = !!this.store.kinds()?.find((k) => k.kind === 'jira')?.connectForm.signIn
      ?.available;
    return (this.store.connections() ?? []).map((c) => {
      const kind = kitKindInfo(kitKind(c));
      const oauth = c.auth === 'oauth';
      const provider = kind.kind === 'jira' ? 'Atlassian' : 'GitHub';
      const access = oauth ? `Signed in with ${provider}` : TOKENS[kind.id].access;
      const as = oauth ? 'as' : 'of';
      return {
        c,
        host: trackerHost(c.baseUrl),
        kind,
        jira: kind.kind === 'jira',
        oauth,
        provider,
        access: c.accountName ? `${access} ${as} ${c.accountName}` : access,
        canSignIn: !oauth && kind.kind === 'jira' && c.deployment === 'cloud' && atlassian,
      };
    });
  });
  protected readonly names = computed(() => this.rows().map((r) => r.c.name));
  protected readonly hosts = computed(() => this.rows().map((r) => r.host));
  protected readonly firstRun = computed(() => this.store.connections()?.length === 0);
  /** Nothing to show and why: the list never loaded. */
  protected readonly loadError = computed(() =>
    this.store.connections() === null && this.store.trackersError()
      ? problem(this.store.trackersError(), 'The ticket systems didn’t load')
      : null,
  );
  protected readonly retrying = signal(false);
  /** The connection whose Sign in again is starting. */
  protected readonly starting = signal<string | null>(null);

  // ── Settings tabs ────────────────────────────────────────────────────────────────────────────────────────────

  private readonly selectedId = signal<string | null>(null);
  protected readonly current = computed(
    () => this.rows().find((r) => r.c.id === this.selectedId()) ?? this.rows().at(0) ?? null,
  );
  protected readonly scopes = signal<Readonly<Record<string, ScopesState>>>({});
  private readonly requested = new Set<string>();

  // ── Replace token ────────────────────────────────────────────────────────────────────────────────────────────

  protected readonly replacing = signal<Row | null>(null);
  protected readonly newToken = signal('');
  protected readonly replaceBusy = signal(false);
  protected readonly replaceError = signal<{
    readonly title: string;
    readonly detail: string;
  } | null>(null);
  /** The provider's token page inside the hint, as in the connect form; null: the hint is one sentence. */
  protected readonly replaceLink = computed(() => {
    const r = this.replacing();
    const link = r ? KIT_QUESTIONS[r.kind.id].find((q) => q.secret)?.link : null;
    return link ? { text: link.text, url: link.url } : null;
  });
  protected readonly replaceHint = computed(() => {
    const r = this.replacing();
    if (!r) return '';
    switch (r.kind.id) {
      case 'github': {
        const state = this.scopes()[r.c.id];
        const repos = state && 'items' in state ? state.items.map((s) => s.key) : [];
        return ` for ${repos.length ? listOf(repos) : 'the repositories Tasks should list'}, then delete the old one there.`;
      }
      case 'jira-cloud':
        return ', then delete the old one there.';
      case 'jira-dc':
        return 'Create it in Jira under your profile, Personal access tokens, then delete the old one there.';
      case 'ghes':
        return 'Create it on your GitHub Enterprise Server under Settings, Developer settings, with Issues and Pull requests read and write, then delete the old one there.';
    }
  });
  protected readonly tokenWords = TOKENS;

  // ── Disconnect ───────────────────────────────────────────────────────────────────────────────────────────────

  protected readonly disconnecting = signal<Row | null>(null);
  protected readonly disconnectBusy = signal(false);

  // ── Edit a project or repository ─────────────────────────────────────────────────────────────────────────────

  protected readonly editing = signal<{ readonly row: Row; readonly scope: TrackerScope } | null>(
    null,
  );
  protected readonly editFolders = signal<readonly FolderDraft[]>([]);
  protected readonly remoteBranch = signal('');
  private nextFolderKey = 0;
  protected readonly pickingFolder = signal(false);
  /** `<agent id> <account id>`, or '' for None. */
  protected readonly editAgent = signal('');
  /** The rules for agents the save keeps: Remove takes one out, and Cancel leaves them as they were. */
  protected readonly editRules = signal<readonly ProjectRule[]>([]);
  /** The delivery workflows as edited; an empty one makes a task ask for it again before its next request. */
  protected readonly editStage = signal('');
  protected readonly editProd = signal('');
  private readonly saveButton = viewChild<ElementRef<HTMLButtonElement>>('saveScope');
  protected readonly folderPicker = this.desktop.projectFolderPickerAvailable;
  /** Where the person picks the folder, in the addon's name. */
  protected readonly fileManager = FILE_MANAGERS[this.desktop.platform] ?? '';
  protected readonly editBusy = signal(false);
  protected readonly editError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly cannotSave = computed(
    () =>
      this.editBusy() ||
      this.pickingFolder() ||
      this.editFolders().some(
        (folder) =>
          folder.loading ||
          folder.searching ||
          (folder.error ? 'folderToken' in folder.ref : !folder.baseBranch),
      ),
  );

  /** Every account of every agent: "Codex · Work". */
  protected readonly agentChoices = computed(() =>
    (this.store.agents() ?? []).flatMap((a) =>
      a.accounts.map((acc) => ({
        value: `${a.id} ${acc.id}`,
        label: `${this.agentName(a.id)} · ${acc.name}`,
      })),
    ),
  );

  constructor() {
    inject(DestroyRef).onDestroy(() => this.following.forEach((f) => f.stop()));
    void this.store.load();
    effect(() => {
      const row = this.current();
      if (row && !untracked(() => this.requested.has(row.c.id))) void this.loadScopes(row.c.id);
    });
    afterNextRender(() => {
      const kind = this.connect();
      if (isKitKind(kind)) this.connectDialog().open(kind, null, this.method() ?? null);
    });
    effect(() => {
      const id = this.connection();
      const key = this.edit();
      if (!id || !key || this.editLinkOpened) return;
      const row = this.rows().find((r) => r.c.id === id);
      if (!row) return;
      untracked(() => this.selectedId.set(id));
      const scope = this.scopeItems(id)?.find((s) => s.key === key);
      if (!scope) return;
      this.editLinkOpened = true;
      // Once its row is on the page, from the row's own Edit button: focus goes back there when the dialog closes.
      afterNextRender(
        () => {
          const name = `Edit ${row.jira ? 'project' : 'repository'} ${key}`;
          const edit = Array.from(
            this.host.nativeElement.querySelectorAll<HTMLButtonElement>(
              'button[aria-haspopup="dialog"]',
            ),
          ).find((b) => b.textContent?.replace(/\s+/g, ' ').trim() === name);
          this.openEdit(row, scope, edit ?? null);
        },
        { injector: this.injector },
      );
    });
  }

  protected errorText(e: unknown): string {
    return problem(e, '').detail;
  }

  protected async retry(): Promise<void> {
    this.retrying.set(true);
    try {
      await this.store.refreshTrackers();
    } finally {
      this.retrying.set(false);
    }
  }

  // ── Connect ──────────────────────────────────────────────────────────────────────────────────────────────────

  protected openConnect(kind: KitKind | null, opener: EventTarget | null): void {
    this.connectDialog().open(kind, opener as HTMLElement | null);
  }

  protected onConnected(made: {
    readonly connection: TrackerConnection;
    readonly kind: KitKind;
    readonly accountName?: string | null;
  }): void {
    const c = made.connection;
    if (c.auth === 'oauth') {
      const provider = made.kind === 'github' ? 'GitHub' : 'Atlassian';
      const name = made.accountName || c.accountName;
      const who = name ? ` as ${name}` : '';
      this.toasts.show({
        tone: 'success',
        title: `${trackerHost(c.baseUrl)} connected`,
        body: `Signed in with ${provider}${who}. Tasks lists its tickets in a minute.`,
      });
    } else {
      this.toasts.show({
        tone: 'success',
        title: `${kitKindInfo(made.kind).name} connected`,
        body: 'Tasks lists its tickets in a minute.',
      });
    }
    this.selectedId.set(made.connection.id);
    void this.store.refreshTrackers();
  }

  /** A link's `?edit=` has done its work once its dialog closes: going back doesn't open it again. */
  protected onEditClosed(): void {
    this.editing.set(null);
    this.editFolders.set([]);
    if (this.edit() || this.connection()) {
      void this.router.navigate([], {
        queryParams: { connection: null, edit: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  /** A link's `?connect=` has done its work: going back doesn't open the dialog again. */
  protected onConnectClosed(): void {
    if (this.connect() || this.method()) {
      void this.router.navigate([], {
        queryParams: { connect: null, method: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  // ── Settings ─────────────────────────────────────────────────────────────────────────────────────────────────

  protected onTab(tabId: string): void {
    const row = this.rows().find((r) => `tr-tab-${r.c.name}` === tabId);
    if (row) this.selectedId.set(row.c.id);
  }

  protected async loadScopes(id: string): Promise<void> {
    this.requested.add(id);
    this.scopes.update(({ [id]: _, ...rest }) => rest);
    try {
      const items = await this.api.scopes(id);
      this.scopes.update((s) => ({ ...s, [id]: { items } }));
    } catch (e) {
      const jira = this.rows().find((r) => r.c.id === id)?.jira ?? true;
      const error = problem(e, jira ? 'The projects didn’t load' : 'The repositories didn’t load');
      this.scopes.update((s) => ({ ...s, [id]: { error } }));
    }
  }

  protected scopeItems(id: string): readonly TrackerScope[] | null {
    const state = this.scopes()[id];
    return state && 'items' in state ? state.items : null;
  }

  protected scopeError(id: string): { readonly title: string; readonly detail: string } | null {
    const state = this.scopes()[id];
    return state && 'error' in state ? state.error : null;
  }

  /** The kit's name of an agent ("GitHub Copilot CLI"), else the core's. */
  protected agentName(id: string): string {
    const known = clientName(id);
    return known !== id ? known : (this.store.agents()?.find((a) => a.id === id)?.name ?? id);
  }

  protected defaultAgent(scope: TrackerScope): string | null {
    if (!scope.defaultAgent) return null;
    const account = this.store
      .agents()
      ?.find((a) => a.id === scope.defaultAgent)
      ?.accounts.find((acc) => acc.id === scope.defaultAccountId);
    const name = this.agentName(scope.defaultAgent);
    return account ? `${name} · ${account.name}` : name;
  }

  // ── Replace token ────────────────────────────────────────────────────────────────────────────────────────────

  protected openReplace(row: Row, opener: EventTarget | null): void {
    this.replacing.set(row);
    // The GitHub hint names the repositories the new token needs.
    if (row.kind.id === 'github' && !this.requested.has(row.c.id)) void this.loadScopes(row.c.id);
    this.newToken.set('');
    this.replaceError.set(null);
    this.replaceDialog().openAfterRender(opener as HTMLElement | null);
  }

  protected typeToken(value: string): void {
    this.newToken.set(value);
    this.replaceError.set(null);
  }

  protected async replace(e: Event): Promise<void> {
    e.preventDefault();
    const row = this.replacing();
    const token = this.newToken();
    if (!row || !token.trim() || this.replaceBusy()) return;
    this.replaceBusy.set(true);
    try {
      await this.api.replaceToken(row.c.id, token);
      this.replaceDialog().close('replaced');
      this.toasts.show({
        tone: 'success',
        title: `Token of ${row.host} replaced`,
        body: 'The old one is deleted from this computer.',
      });
      void this.store.refreshTrackers();
    } catch (err) {
      this.replaceError.set(problem(err, 'The token wasn’t replaced'));
    } finally {
      this.replaceBusy.set(false);
      this.newToken.set('');
    }
  }

  // ── Sign in again ────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The tracker's sign-in again, for the same account and site; until it finishes, the connection keeps working. A
   * Jira Cloud site connected with an API token signs in the same way, and the sign-in takes the token's place: the
   * connection and its tasks stay, and it renews itself from then on. The desktop opens its page from the flow id. A
   * failure says what the core says; success shows in the row, read again on the core's event.
   */
  protected async signInAgain(row: Row): Promise<void> {
    const failed = row.oauth
      ? `${row.host} wasn’t signed in again`
      : `${row.host} didn’t move to signing in`;
    const id = row.c.id;
    const under = this.following.get(id);
    if (under) {
      await this.openSignIn(under.flowId, failed);
      return;
    }
    if (this.starting() === id) return;
    this.starting.set(id);
    try {
      const flow = await this.api.signInAgain(id);
      const stop = followSignIn(this.api, this.events, flow.flowId, (next) => {
        if (next.state === 'waiting' || next.state === 'choose-site') return;
        stop();
        this.following.delete(id);
        if (next.state === 'failed') {
          this.toasts.show({ tone: 'danger', title: failed, body: next.error ?? NO_ANSWER });
        }
        void this.store.refreshTrackers();
      });
      this.following.set(id, { flowId: flow.flowId, stop });
      if (!(await this.openSignIn(flow.flowId, failed))) {
        // Nothing opened: the core forgets the sign-in, and the connection stays as it was.
        stop();
        this.following.delete(id);
        void this.api.cancelSignIn(flow.flowId).catch(() => undefined);
        return;
      }
      const who = row.c.login ?? row.c.accountName;
      // The provider signs in with the account the browser is signed in to, which may be another one.
      const as = who ? ` Sign in as ${who}, switching accounts if it shows another.` : '';
      this.toasts.show(
        row.oauth
          ? {
              title: 'Sign in again',
              body: `${row.provider}'s sign-in opens in your browser.${as} Until you finish, the connection keeps working.`,
            }
          : {
              title: `Sign in with ${row.provider}`,
              body: `${row.provider}'s sign-in opens in your browser.${as} Once you allow GateRook on ${row.host}, the connection signs in instead of using its token and renews itself; its tasks stay.`,
            },
      );
    } catch (err) {
      const p = problem(err, failed);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.starting.set(null);
    }
  }

  /** The desktop opens a sign-in's page from its id; what it says when it can't is shown as it is. */
  private async openSignIn(flowId: string, failed: string): Promise<boolean> {
    try {
      await this.desktop.openDevelopmentSignIn(flowId);
      return true;
    } catch (e) {
      this.toasts.show({
        tone: 'danger',
        title: failed,
        body: e instanceof Error ? e.message : String(e),
      });
      return false;
    }
  }

  // ── Disconnect ───────────────────────────────────────────────────────────────────────────────────────────────

  protected openDisconnect(row: Row, opener: EventTarget | null): void {
    this.disconnecting.set(row);
    this.disconnectDialog().openAfterRender(opener as HTMLElement | null);
  }

  protected async disconnect(): Promise<void> {
    const row = this.disconnecting();
    if (!row || this.disconnectBusy()) return;
    this.disconnectBusy.set(true);
    try {
      await this.api.disconnect(row.c.id);
      this.disconnectDialog().close('disconnected');
      this.toasts.show({
        tone: 'success',
        title: `${row.host} disconnected`,
        body: `Its ${row.oauth ? 'sign-in' : 'token'} is deleted. Tasks no longer lists its tickets.`,
      });
    } catch (err) {
      this.disconnectDialog().close();
      const p = problem(err, `${row.host} wasn’t disconnected`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.disconnectBusy.set(false);
      void this.store.refreshTrackers();
    }
  }

  // ── Edit a project or repository ─────────────────────────────────────────────────────────────────────────────

  protected openEdit(row: Row, scope: TrackerScope, opener: EventTarget | null): void {
    this.editing.set({ row, scope });
    this.pickingFolder.set(false);
    this.remoteBranch.set(!scope.folders.length ? (scope.baseBranch ?? '') : '');
    const folders = scope.folders.map((folder) =>
      this.folderDraft({ id: folder.id }, folder.folderDisplay, folder.baseBranch),
    );
    this.editFolders.set(folders);
    for (const folder of folders) void this.loadBranches(folder);
    this.editAgent.set(
      scope.defaultAgent ? `${scope.defaultAgent} ${scope.defaultAccountId ?? ''}`.trim() : '',
    );
    this.editRules.set(scope.rules ?? []);
    this.editStage.set(scope.workflows?.stage ?? '');
    this.editProd.set(scope.workflows?.prod ?? '');
    this.editError.set(null);
    this.editDialog().openAfterRender(opener as HTMLElement | null);
  }

  /** Takes a rule out of the draft; focus goes to the next rule's Remove, else the one before, else Save. */
  protected removeRule(id: string, button: HTMLElement): void {
    const row = button.closest('tr');
    const next = (
      row?.nextElementSibling ?? row?.previousElementSibling
    )?.querySelector<HTMLElement>('button');
    this.editRules.update((rules) => rules.filter((rule) => rule.id !== id));
    (next ?? this.saveButton()?.nativeElement)?.focus();
  }

  protected rulesCount(count: number): string {
    return count === 1 ? '1 rule for agents' : `${count} rules for agents`;
  }

  private workflowsChanged(scope: TrackerScope): boolean {
    const saved = scope.workflows;
    return (
      !!saved &&
      (this.editStage() !== (saved.stage ?? '') || this.editProd() !== (saved.prod ?? ''))
    );
  }

  private folderDraft(
    ref: ProjectFolderRef,
    display: string,
    baseBranch: string | null,
  ): FolderDraft {
    const name = display.split(/[\\/]/).filter(Boolean).at(-1) ?? display;
    return {
      key: ++this.nextFolderKey,
      ref,
      display,
      name,
      baseBranch,
      options: [],
      loading: true,
      error: null,
      searching: false,
      needsPicker: false,
    };
  }

  protected updateFolder(key: number, change: Partial<FolderDraft>): void {
    this.editFolders.update((rows) =>
      rows.map((row) => (row.key === key ? { ...row, ...change } : row)),
    );
  }

  protected removeFolder(key: number): void {
    this.editFolders.update((rows) => rows.filter((row) => row.key !== key));
  }

  protected async loadBranches(folder: FolderDraft): Promise<void> {
    const target = this.editing();
    if (!target) return;
    this.updateFolder(folder.key, { loading: true, error: null, needsPicker: false });
    try {
      const { branches, defaultBranch } = await this.api.scopeBranches(
        target.row.c.id,
        target.scope.key,
        folder.ref,
      );
      const candidate = folder.baseBranch ?? defaultBranch;
      const baseBranch = branches.length
        ? candidate && branches.includes(candidate)
          ? candidate
          : null
        : folder.baseBranch;
      this.updateFolder(folder.key, {
        baseBranch,
        options: branches.map((value) => ({ value, label: value })),
        loading: false,
        error: branches.length
          ? null
          : 'This repository has no branches. Create a branch with a commit, then try again.',
      });
    } catch (err) {
      this.updateFolder(folder.key, {
        loading: false,
        error: problem(err, 'Branches could not be loaded').detail,
        needsPicker: isApiError(err) && err.field === '/folderToken',
      });
    }
  }

  protected async chooseFolder(replacing?: FolderDraft): Promise<void> {
    const target = this.editing();
    if (!target || !this.folderPicker || this.pickingFolder() || this.editBusy()) return;
    this.pickingFolder.set(true);
    this.editError.set(null);
    try {
      const picked = await this.desktop.chooseProjectFolder();
      if (!picked || this.editing() !== target) return;
      const folder = this.folderDraft(
        { folderToken: picked.token },
        picked.display,
        replacing?.display === picked.display ? replacing.baseBranch : null,
      );
      this.editFolders.update((rows) =>
        replacing
          ? rows.map((row) => (row.key === replacing.key ? folder : row))
          : [...rows, folder],
      );
      void this.loadBranches(folder);
    } catch (err) {
      if (this.editing() === target)
        this.editError.set({
          title: 'The folder wasn’t chosen',
          detail: err instanceof Error ? err.message : String(err),
        });
    } finally {
      if (this.editing() === target) this.pickingFolder.set(false);
    }
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    const target = this.editing();
    if (!target || this.cannotSave()) return;
    const [agent, account] = this.editAgent().split(' ');
    this.editBusy.set(true);
    this.editError.set(null);
    try {
      const folders = this.editFolders().map((folder) => ({
        ...folder.ref,
        baseBranch: folder.baseBranch,
      }));
      const saved = await this.api.saveScope(target.row.c.id, {
        scope: target.scope.key,
        folders,
        baseBranch: folders.length ? null : this.remoteBranch().trim() || null,
        defaultAgent: agent || null,
        defaultAccountId: account || null,
        version: target.scope.version,
        // A core that lists no rules keeps them all.
        ...(target.scope.rules ? { rules: this.editRules().map((rule) => rule.id) } : {}),
        // Both workflows go together, and only when one changed; a core that lists none keeps them.
        ...(this.workflowsChanged(target.scope)
          ? { workflows: { stage: this.editStage(), prod: this.editProd() } }
          : {}),
      });
      const id = target.row.c.id;
      this.scopes.update((s) => {
        const state = s[id];
        if (!state || !('items' in state)) return s;
        return { ...s, [id]: { items: state.items.map((x) => (x.key === saved.key ? saved : x)) } };
      });
      if (this.editing() === target) this.editDialog().close('saved');
      this.toasts.show({
        tone: 'success',
        title: `${target.row.jira ? 'Project' : 'Repository'} ${target.scope.key} saved`,
      });
    } catch (err) {
      if (this.editing() === target) {
        this.editError.set(problem(err, 'The settings weren’t saved'));
        if (isApiError(err) && err.field === '/folderToken') {
          // Identify which grants expired while the person was editing, keeping the other choices.
          for (const folder of this.editFolders()) {
            if ('folderToken' in folder.ref) void this.loadBranches(folder);
          }
        }
      }
    } finally {
      this.editBusy.set(false);
    }
  }

  protected openPage(e: Event, url: string): void {
    e.preventDefault();
    void openOutside(this.desktop, this.toasts, url);
  }
}
