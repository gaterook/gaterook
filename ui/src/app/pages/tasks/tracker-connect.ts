import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  DevelopmentApi,
  SignInFlow,
  TrackerConnection,
  TrackerKind,
  trackerHost,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwReveal } from '../../kit/reveal';
import { ToastService } from '../../kit/toast.service';
import {
  KIT_KINDS,
  KitKind,
  NO_ANSWER,
  connectionName,
  followSignIn,
  kitKindInfo,
  openOutside,
  problem,
  withScheme,
} from './trackers.data';

/** A question of the form, in the kit's words; `link` puts a provider's page inside the hint. */
export interface ConnectQuestion {
  readonly id: string;
  readonly label: string;
  readonly type: 'url' | 'email' | 'text';
  readonly secret: boolean;
  readonly mono: boolean;
  readonly required: boolean;
  readonly placeholder: string | null;
  readonly hint: string | null;
  readonly link: {
    readonly before: string;
    readonly text: string;
    readonly url: string;
    readonly after: string;
  } | null;
}

const q = (id: string, label: string, more: Partial<ConnectQuestion> = {}): ConnectQuestion => ({
  id,
  label,
  type: 'text',
  secret: false,
  mono: false,
  required: true,
  placeholder: null,
  hint: null,
  link: null,
  ...more,
});
const ENCRYPTED = 'is encrypted on this computer and never shown again.';

/** The kit's form of each kind: the address (`baseUrl`) and the connect form's fields the kind uses. */
export const KIT_QUESTIONS: Readonly<Record<KitKind, readonly ConnectQuestion[]>> = {
  'jira-cloud': [
    q('baseUrl', 'Site address', {
      type: 'url',
      mono: true,
      placeholder: 'https://your-site.atlassian.net',
    }),
    q('email', 'Atlassian account email', {
      type: 'email',
      placeholder: 'you@example.com',
      hint: 'The account the token belongs to. GateRook works in Jira as this account.',
    }),
    q('token', 'API token', {
      secret: true,
      link: {
        before: 'Create one on ',
        text: "Atlassian's API token page",
        url: 'https://id.atlassian.com/manage-profile/security/api-tokens',
        after: `. It goes only to your site, not through gaterook.com, and ${ENCRYPTED}`,
      },
    }),
  ],
  'jira-dc': [
    q('baseUrl', 'Base URL', {
      type: 'url',
      mono: true,
      placeholder: 'https://jira.example.com',
      hint: "The address you open Jira at. It may be on your company's network.",
    }),
    q('token', 'Personal access token', {
      secret: true,
      hint: `Create it in Jira under your profile, Personal access tokens. It ${ENCRYPTED}`,
    }),
  ],
  github: [
    q('token', 'Fine-grained personal access token', {
      secret: true,
      link: {
        before: 'Create one on ',
        text: "GitHub's fine-grained token page",
        url: 'https://github.com/settings/personal-access-tokens/new',
        after: ` for the repositories Tasks should list. It goes only to GitHub, not through gaterook.com, and ${ENCRYPTED}`,
      },
    }),
  ],
  ghes: [
    q('baseUrl', 'Host', {
      mono: true,
      placeholder: 'github.example.com',
      hint: "The address you open GitHub at. It may be on your company's network.",
    }),
    q('token', 'Personal access token', {
      secret: true,
      hint: `Create it on your GitHub Enterprise Server under Settings, Developer settings, with Issues and Pull requests read and write. It goes only to your server, not through gaterook.com, and ${ENCRYPTED}`,
    }),
  ],
};

/**
 * The kinds with a sign-in in the browser: it comes first, and the token form opens below it. `browser` is what the
 * wait for the browser says.
 */
export const SIGN_IN: Partial<
  Record<
    KitKind,
    {
      readonly provider: string;
      readonly button: string;
      readonly hint: string;
      readonly useToken: string;
      readonly browser: string;
    }
  >
> = {
  'jira-cloud': {
    provider: 'Atlassian',
    button: 'Sign in with Atlassian',
    hint: "Opens Atlassian's sign-in in your browser, to let GateRook read and write your Jira tickets; with several sites, you choose one next. It completes through gaterook.com, which keeps nothing; the token stays on this computer.",
    useToken: 'Use an API token instead',
    browser:
      "Sign in to your Atlassian account there and choose Accept to let GateRook read and write your Jira tickets. GateRook goes on by itself when you're done.",
  },
  github: {
    provider: 'GitHub',
    button: 'Sign in with GitHub',
    hint: "Opens GitHub's sign-in in your browser, to let GateRook read and write your tickets and pull requests. It completes through gaterook.com, which keeps nothing; the token stays on this computer.",
    useToken: 'Use a token instead',
    browser:
      "Sign in to GitHub there and choose Authorize to let GateRook read and write your tickets and pull requests. GateRook goes on by itself when you're done.",
  },
};

/**
 * Connect a tracker (kit trackers.html `#tr-connect`): the four kinds, then that kind's way in, then Check and
 * connect. Jira Cloud and GitHub offer their sign-in first, when the core has one, and their token form under
 * "Use … instead"; the others are a token form. The core checks the token with the tracker before it keeps anything.
 * A required field the core's connect form adds beyond the kit's is asked in the core's words. The token is sent once
 * and cleared after every attempt.
 *
 * A sign-in in the browser is followed by its flow id only: the wait for the browser (Cancel in focus), then for a
 * Jira account with several sites the choice of one (an already connected site can't be chosen). Cancel goes back to
 * the form and the core forgets the sign-in, as closing the dialog does; a failed one says what the core says.
 */
@Component({
  selector: 'gw-tracker-connect',
  imports: [GwDialog, GwDialogClose, GwIcon, GwReveal],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tracker-connect.html',
})
export class GwTrackerConnect {
  private readonly api = inject(DevelopmentApi);
  private readonly events = inject(EventStream);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly injector = inject(Injector);
  private readonly host: HTMLElement = inject(ElementRef<HTMLElement>).nativeElement;

  /** The kinds the core can connect, with their connect forms (null while unknown: the kit's forms alone). */
  readonly kinds = input<readonly TrackerKind[] | null>(null);
  /** Names of the connections there are: a new one gets another. */
  readonly taken = input<readonly string[]>([]);
  /** Hosts of the connections there are: a Jira site among them can't be chosen again. */
  readonly hosts = input<readonly string[]>([]);
  /** `accountName`: who signed in, as the sign-in said (Jira's display name, GitHub's name or login). */
  readonly connected = output<{
    readonly connection: TrackerConnection;
    readonly kind: KitKind;
    readonly accountName?: string | null;
  }>();
  readonly closed = output<void>();

  protected readonly dialog = viewChild.required<GwDialog>('dlg');
  protected readonly choices = KIT_KINDS;
  protected readonly kind = signal<KitKind>('jira-cloud');
  /** Opened for one kind: its first control has the focus; otherwise the chosen kind does (kit). */
  protected readonly focusField = signal(false);
  /** The kinds whose token form is open under their sign-in. */
  protected readonly tokenOpen = signal<ReadonlySet<KitKind>>(new Set());
  protected readonly values = signal<Readonly<Record<string, string>>>({});
  protected readonly busy = signal(false);
  /** The form exists while the dialog is open: each opening starts with hidden, empty fields. */
  protected readonly shown = signal(false);
  protected readonly error = signal<{
    readonly title: string;
    readonly detail: string;
    readonly field: string | null;
  } | null>(null);

  /** The kind's sign-in in the kit's words, when the core offers one for it (assumed while its kinds are unknown). */
  protected readonly signIn = computed(() => {
    const kit = SIGN_IN[this.kind()] ?? null;
    const kinds = this.kinds();
    if (!kit || !kinds) return kit;
    const form = kinds.find((k) => k.kind === kitKindInfo(this.kind()).kind)?.connectForm;
    return form?.signIn?.available ? kit : null;
  });
  /** The token form shows, and Check and connect with it: always, or once "Use … instead" opened it. */
  protected readonly tokenForm = computed(
    () => !this.signIn() || this.tokenOpen().has(this.kind()),
  );
  protected readonly questions = computed(() => {
    const kit = KIT_QUESTIONS[this.kind()];
    const form = this.kinds()?.find((k) => k.kind === kitKindInfo(this.kind()).kind)?.connectForm;
    const extra = (form?.fields ?? [])
      .filter((f) => f.required && !kit.some((k) => k.id === f.id))
      .map((f) =>
        q(f.id, f.label, {
          secret: f.kind === 'secret',
          type: f.kind === 'url' ? 'url' : 'text',
          mono: f.kind === 'url',
          hint: f.hint,
        }),
      );
    return [...kit, ...extra];
  });
  protected readonly ready = computed(
    () =>
      this.tokenForm() &&
      this.questions().every((f) => !f.required || (this.values()[f.id] ?? '').trim() !== ''),
  );

  // ── Sign-in in the browser ───────────────────────────────────────────────────────────────────────────────────

  /** The sign-in under way; its state is the dialog's step. */
  protected readonly flow = signal<SignInFlow | null>(null);
  protected readonly step = computed(() => {
    const state = this.flow()?.state;
    return state === 'waiting' ? 'browser' : state === 'choose-site' ? 'site' : 'form';
  });
  protected readonly starting = signal(false);
  /** Why the last sign-in didn't connect: the core's words; a failed flow's have no title. */
  protected readonly signInError = signal<{
    readonly title: string | null;
    readonly detail: string;
  } | null>(null);
  /** The chosen Jira site's cloud id. */
  protected readonly site = signal<string | null>(null);
  protected readonly sites = computed(() =>
    (this.flow()?.sites ?? []).map((s) => {
      const host = trackerHost(s.url);
      return { ...s, host, taken: this.hosts().includes(host) };
    }),
  );
  protected readonly siteHost = computed(
    () => this.sites().find((s) => s.cloudId === this.site())?.host ?? null,
  );
  protected readonly sitesHint = computed(() => {
    const n = this.sites().length;
    const rest = n > 2 ? 'the others too, connect them' : 'the other one too, connect it';
    return `Your Atlassian account has ${n} Jira sites. Tasks lists the tickets of the one you choose; to list ${rest} the same way.`;
  });
  private signingIn: KitKind = 'jira-cloud';
  private stopFollowing: (() => void) | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.abandon());
  }

  /**
   * Opens the dialog, on `kind` when a page asked for one (`?connect=ghes`), with that kind's token form open for
   * `method` `token` (`&method=token`).
   */
  open(
    kind: KitKind | null,
    opener: HTMLElement | null = null,
    method: string | null = null,
  ): void {
    this.abandon();
    this.kind.set(kind ?? 'jira-cloud');
    this.focusField.set(kind !== null);
    this.tokenOpen.set(new Set(kind && method === 'token' ? [kind] : []));
    this.values.set({});
    this.error.set(null);
    this.signInError.set(null);
    this.shown.set(true);
    this.dialog().openAfterRender(opener);
  }

  protected onClosed(): void {
    this.abandon();
    this.forgetSecrets();
    this.shown.set(false);
    this.closed.emit();
  }

  protected choose(kind: KitKind): void {
    this.kind.set(kind);
    this.error.set(null);
    this.signInError.set(null);
  }

  /** "Use … instead" opens or closes the token form; opened, its first field takes the focus (kit). */
  protected toggleToken(): void {
    const kind = this.kind();
    const open = new Set(this.tokenOpen());
    if (open.has(kind)) open.delete(kind);
    else open.add(kind);
    this.tokenOpen.set(open);
    if (open.has(kind)) this.focus(`tr-f-${this.questions()[0].id}`);
  }

  protected set(id: string, value: string): void {
    this.values.update((v) => ({ ...v, [id]: value }));
    if (this.error()?.field) this.error.set(null);
  }

  protected invalid(id: string): boolean {
    const field = this.error()?.field;
    return !!field && (field === `/${id}` || field === `/fields/${id}`);
  }

  /** A refused field names the refusal first, then its hint. */
  protected describedBy(f: ConnectQuestion): string | null {
    const ids = [
      this.invalid(f.id) ? 'tr-connect-error' : null,
      f.hint || f.link ? `tr-f-${f.id}-hint` : null,
    ].filter((id) => id !== null);
    return ids.length ? ids.join(' ') : null;
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.step() === 'site') return this.connectSite();
    if (this.step() !== 'form' || !this.ready() || this.busy()) return;
    const kind = this.kind();
    const info = kitKindInfo(kind);
    const typed = this.values();
    const baseUrl = kind === 'github' ? '' : withScheme(typed['baseUrl'] ?? '');
    const fields: Record<string, string> = {};
    for (const f of this.questions()) {
      const v = typed[f.id] ?? '';
      if (f.id !== 'baseUrl' && v.trim()) fields[f.id] = f.secret ? v : v.trim();
    }
    this.busy.set(true);
    this.error.set(null);
    try {
      const host = kind === 'github' ? 'github.com' : trackerHost(baseUrl);
      const connection = await this.api.connect({
        kind: info.kind,
        name: connectionName(host, this.taken()),
        baseUrl,
        // A company's own Jira or GitHub may be on its network: only for those may the core reach private addresses.
        allowPrivate: kind === 'jira-dc' || kind === 'ghes',
        fields,
      });
      this.dialog().close('connected');
      this.connected.emit({ connection, kind });
    } catch (err) {
      const p = problem(err, `${info.name} wasn’t connected`);
      this.error.set({ ...p, field: (err as { field?: string | null } | null)?.field ?? null });
    } finally {
      this.busy.set(false);
      this.forgetSecrets();
    }
  }

  /**
   * Sign in with Atlassian or GitHub: the core starts the sign-in, the desktop opens its page from the flow id (the
   * address never reaches this page) and the dialog waits for it.
   */
  protected async begin(): Promise<void> {
    if (this.starting() || this.flow()) return;
    const kind = this.kind();
    this.starting.set(true);
    this.signInError.set(null);
    try {
      const flow = await this.api.startSignIn(kitKindInfo(kind).kind);
      this.signingIn = kind;
      this.stopFollowing = followSignIn(this.api, this.events, flow.flowId, (next) =>
        this.follow(next),
      );
      this.follow(flow);
      if (flow.state === 'waiting') await this.openSignIn(flow.flowId, true);
    } catch (err) {
      this.signInError.set(problem(err, 'The sign-in didn’t start'));
    } finally {
      this.starting.set(false);
    }
  }

  /** Not in the browser: the desktop opens the same sign-in's page again. */
  protected reopen(): void {
    const flow = this.flow();
    if (flow) void this.openSignIn(flow.flowId, false);
  }

  /** A first page that doesn't open ends the sign-in: nothing waits for a browser that never got it. */
  private async openSignIn(flowId: string, first: boolean): Promise<void> {
    this.signInError.set(null);
    try {
      await this.desktop.openDevelopmentSignIn(flowId);
    } catch (e) {
      if (this.flow()?.flowId !== flowId) return;
      const detail = e instanceof Error ? e.message : String(e);
      if (!first) {
        this.signInError.set({ title: null, detail });
        return;
      }
      this.abandon();
      this.signInError.set({ title: 'The sign-in didn’t start', detail });
      this.focus('tr-signin');
    }
  }

  /** Cancel while waiting or choosing a site: back to the form, and the core forgets the sign-in. */
  protected back(): void {
    this.abandon();
    this.signInError.set(null);
    this.focus('tr-signin');
  }

  private async connectSite(): Promise<void> {
    const flow = this.flow();
    const cloudId = this.site();
    if (!flow || !cloudId || this.busy()) return;
    this.busy.set(true);
    this.signInError.set(null);
    try {
      this.follow(await this.api.chooseSite(flow.flowId, cloudId));
    } catch (err) {
      this.signInError.set(problem(err, 'The site wasn’t connected'));
    } finally {
      this.busy.set(false);
    }
  }

  /** A flow's news: a step of the dialog, or its end. News of another flow, or after it ended, changes nothing. */
  private follow(next: SignInFlow): void {
    const before = this.flow();
    if (before && before.flowId !== next.flowId) return;
    if (next.state === 'waiting' || next.state === 'choose-site') {
      this.flow.set(next);
      if (before?.state === next.state) return;
      if (next.state === 'waiting') {
        this.focus('tr-back');
        return;
      }
      const index = this.sites().findIndex((s) => !s.taken);
      this.site.set(index < 0 ? null : this.sites()[index].cloudId);
      this.focus(index < 0 ? 'tr-back' : `tr-site-${index}`);
      return;
    }
    this.endFlow();
    if (next.state === 'done' && next.connection) {
      this.dialog().close('connected');
      this.connected.emit({
        connection: next.connection,
        kind: this.signingIn,
        accountName: next.accountName ?? null,
      });
      return;
    }
    if (next.state === 'failed') this.signInError.set({ title: null, detail: next.error ?? NO_ANSWER });
    this.focus('tr-signin');
  }

  private endFlow(): void {
    this.stopFollowing?.();
    this.stopFollowing = null;
    this.flow.set(null);
  }

  /** A sign-in left behind (Cancel, a closed dialog) stops being followed, and the core forgets it. */
  private abandon(): void {
    const flow = this.flow();
    this.endFlow();
    if (flow) void this.api.cancelSignIn(flow.flowId).catch(() => undefined);
  }

  private focus(id: string): void {
    afterNextRender(() => this.host.querySelector<HTMLElement>(`#${id}`)?.focus(), {
      injector: this.injector,
    });
  }

  /** The token never outlives the attempt: in this component's state or in the field. */
  protected forgetSecrets(): void {
    const secret = new Set(
      [...Object.values(KIT_QUESTIONS).flat(), ...this.questions()]
        .filter((f) => f.secret)
        .map((f) => f.id),
    );
    this.values.update((v) =>
      Object.fromEntries(Object.entries(v).filter(([id]) => !secret.has(id))),
    );
  }

  protected openPage(e: Event, url: string): void {
    e.preventDefault();
    void openOutside(this.desktop, this.toasts, url);
  }
}
