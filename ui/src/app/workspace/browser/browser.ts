import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injectable,
  Injector,
  type OnChanges,
  type OnInit,
  afterNextRender,
  booleanAttribute,
  computed,
  effect,
  forwardRef,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgTemplateOutlet } from '@angular/common';
import { workspaceIcons } from '../icons';
import { AgentMark, agentName } from '../parts';
import { Announcer } from '../../kit/announcer';
import { GwIcon } from '../../kit/icons';
import { GwDialog } from '../../kit/dialog';
import { Toasts } from '../../kit/toast';

type Bridge = (action: string, payload: object) => Promise<{ error?: string; value?: unknown }>;
const errors: Record<string, string> = {
  DENIED: 'Check permissions in the current conversation.',
  CANCELLED: 'Cancelled.',
  WINDOW: 'Choose a visible, unprotected window. Check Mac permissions and try the review again.',
  STALE: 'The selection changed or expired. Review it again.',
  ADDRESS: 'Enter an HTTP or HTTPS address without credentials, query or fragment.',
  FILES: 'Allow GateRook to read browser data under Files & Folders, then retry.',
  BUSY: 'Wait for the current operation to finish.',
};
async function browser<T>(action: string, data: object = {}): Promise<T> {
  const api = (window as Window & { workspaceBrowser?: Bridge }).workspaceBrowser;
  if (!api) throw new Error('Open the GateRook desktop workspace to use the browser.');
  const reply = await api(action, data);
  if (reply.error)
    throw Object.assign(
      new Error(
        errors[reply.error] ?? 'Browser unavailable. Check permissions or close the source browser and retry.',
      ),
      { code: reply.error },
    );
  return reply.value as T;
}

interface Review {
  agent: string;
  mac: boolean;
  tabPairing: boolean;
  permissions: boolean;
}
interface AppChoice {
  id: string;
  name: string;
  bundleId: string;
}
interface Share {
  kind: 'tab' | 'app';
  agent: string;
  label: string;
  expires: number;
  connected: boolean;
}

@Component({
  selector: 'gw-access-banner',
  imports: [GwIcon, GwDialog, FormsModule],
  providers: [workspaceIcons()],
  host: { '[style.display]': '"contents"' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './access.html',
})
export class AccessBanner implements OnChanges {
  readonly runId = input.required<string>();
  readonly requested = input(false);
  readonly answered = output<void>();
  readonly share = linkedSignal({ source: this.runId, computation: (): Share | null => null });
  readonly time = signal('');
  readonly failed = signal(false);
  private live = true;
  private seq = 0;
  constructor() {
    let timer: number | undefined;
    afterNextRender(() => {
      void this.refresh();
      timer = window.setInterval(() => void this.refresh(), 500);
    });
    inject(DestroyRef).onDestroy(() => {
      this.live = false;
      window.clearInterval(timer);
    });
  }
  async refresh() {
    const id = this.runId();
    const seq = ++this.seq;
    try {
      const s = await browser<Share | null>('shareState', { runId: id });
      if (!this.live || id !== this.runId() || seq !== this.seq) return;
      this.failed.set(false);
      this.share.set(s?.expires && s.expires > Date.now() ? s : null);
      if (s) {
        const sec = Math.max(0, Math.ceil((s.expires - Date.now()) / 1000));
        this.time.set(Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'));
      }
    } catch {
      if (this.live && this.share()) this.failed.set(true);
    }
  }
  async stop() {
    const id = this.runId();
    this.seq++;
    try {
      await browser('revoke', { runId: id });
      if (!this.live || id !== this.runId()) return;
      this.share.set(null);
      this.failed.set(false);
    } catch {
      if (this.live && id === this.runId()) this.failed.set(true);
    }
  }

  readonly connect = viewChild.required<GwDialog>('connect');
  readonly sharing = signal<Review | null>(null);
  readonly choices = signal<AppChoice[]>([]);
  readonly method = signal<'tab' | 'app'>('tab');
  readonly working = signal(false);
  readonly reason = signal('');
  readonly selection = signal('');
  readonly app = computed(() => this.choices().find((c) => c.id === this.selection()));
  origin = '';
  private scope = 0;
  readonly denialFailed = signal(false);

  ngOnChanges() {
    // A poll can end a request while a native permission dialog is open.
    if (this.scope > 0) this.connect().close();
    this.scope++;
    this.failed.set(false);
    this.working.set(false);
    this.denialFailed.set(false);
    this.sharing.set(null);
    this.choices.set([]);
  }

  async decline() {
    if (!this.requested() || this.working()) return;
    const scope = this.scope;
    this.working.set(true);
    this.denialFailed.set(false);
    try {
      await browser('decline', { runId: this.runId() });
      if (this.live && this.scope === scope) this.answered.emit();
    } catch {
      if (this.live && this.scope === scope) this.denialFailed.set(true);
    } finally {
      if (this.scope === scope) this.working.set(false);
    }
  }

  async open() {
    if (this.working() || this.share()) return;
    this.reason.set('');
    this.sharing.set(null);
    this.method.set(this.requested() ? 'app' : 'tab');
    this.selection.set('');
    this.choices.set([]);
    this.origin = '';
    this.connect().open();
    await this.requestAccess('access');
  }

  async requestAccess(name: 'access' | 'apps' | 'permissions' | 'extension' | 'pair' | 'allow') {
    if (this.working() || !this.connect().element.open) return;
    const id = this.runId();
    const scope = this.scope;
    const current = () => this.live && this.scope === scope && this.connect().element.open;
    const call = <T>(action: string, fields: object = {}) => browser<T>(action, { runId: id, ...fields });
    this.working.set(true);
    this.reason.set('');
    try {
      if (name === 'access' || name === 'permissions') {
        if (name === 'permissions') {
          await call(name);
          if (!current()) return;
        }
        const review = await call<Review>('access', this.requested() ? { requested: true } : {});
        if (current()) this.sharing.set(review);
      } else if (name === 'apps') {
        this.choices.set([]);
        this.selection.set('');
        const choices = await call<AppChoice[]>(name);
        if (!current()) return;
        this.choices.set(choices);
        if (!choices.length) this.reason.set('No eligible applications found. Open an app and try again.');
      } else if (name === 'extension') await call(name);
      else {
        const site = URL.parse(this.origin.trim());
        if (
          name === 'pair' &&
          (!site ||
            site.protocol !== 'https:' ||
            site.username ||
            site.password ||
            site.pathname !== '/' ||
            site.search ||
            site.hash)
        ) {
          this.reason.set('Enter the exact HTTPS origin without a path or credentials.');
          return;
        }
        await call(name, name === 'pair' ? { origin: site!.origin } : { choice: this.selection() });
        if (!current()) return;
        this.connect().close();
        if (this.requested()) this.answered.emit();
        await this.refresh();
      }
    } catch (e) {
      if (!current()) return;
      if (name === 'apps' || name === 'allow' || name === 'pair') {
        this.sharing.set(null);
        this.choices.set([]);
        this.selection.set('');
      }
      if (name === 'access') {
        this.reason.set(
          this.requested()
            ? 'This request is unavailable. Close the dialog and check the current turn.'
            : 'Start a turn with a connected, supported AI app to share access.',
        );
      } else {
        this.reason.set((e as Error).message);
      }
    } finally {
      if (scope === this.scope) this.working.set(false);
    }
  }
}

interface Page {
  current: string;
  tabs: { id: string; title: string }[];
  address: string;
  back: boolean;
  forward: boolean;
  loading: boolean;
  failed: boolean;
  selecting: boolean;
  /** The origins that the agent of this run can use. */
  sites: string[];
  /** Where the sign-in for this page was imported from. */
  imported: string;
  mention?: string;
  escape?: boolean;
}

/** Keeps the page of a closed browser one click away from the conversation. */
@Component({
  selector: 'gw-web-peek',
  imports: [GwIcon],
  host: { id: 'web-peek', '[style.display]': '"contents"', '(window:focus)': 'read()' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `@if (page(); as p) {
    <button
      type="button"
      class="gw-card gw-card--interactive studio-web-peek"
      (click)="show.emit()"
      ><span class="studio-web-thumbnail" aria-hidden="true"
        ><span class="studio-store-mark"
          ><svg lucideIcon="globe" class="gw-icon gw-icon--xs"></svg></span
        ><span></span><span></span><span></span></span
      ><span class="gw-card__heading"
        ><span class="studio-meta gw-text-caption gw-fg-muted"
          ><svg lucideIcon="globe" class="gw-icon gw-icon--sm"></svg>Browser · {{ p.host }}</span
        ><span class="gw-text-h3 gw-truncate">{{ p.title }}</span></span
      ><span class="studio-meta gw-text-small gw-fg-brand"
        ><span>Open browser</span
        ><svg lucideIcon="panel-right-open" class="gw-icon gw-icon--sm"></svg></span
    ></button>
  }`,
})
export class WebPeek {
  readonly runId = input.required<string>();
  /** An agent can open pages too, so every change of the run may bring another one. */
  readonly revision = input(0);
  /** There is a page to show, where there was none before. */
  readonly ready = output<void>();
  readonly show = output<void>();
  readonly page = signal<{ host: string; title: string } | undefined>(undefined);
  private seq = 0;
  constructor() {
    effect(() => {
      this.runId();
      this.revision();
      untracked(() => void this.read());
    });
    inject(DestroyRef).onDestroy(() => this.seq++);
  }
  async read() {
    const seq = ++this.seq;
    let page: { host: string; title: string } | undefined;
    try {
      const s = await browser<Partial<Page>>('status', { runId: this.runId() });
      const host = s.address && new URL(s.address).host;
      const title = s.tabs?.find((t) => t.id === s.current)?.title;
      if (host) page = { host, title: s.failed ? 'Page unavailable' : title || host };
    } catch {
      // No browser for this run: there is nothing to go back to.
    }
    if (seq !== this.seq) return;
    if (page && !this.page()) this.ready.emit();
    this.page.set(page);
  }
}

/** What the window about site access says. */
type SiteQuestion = 'allow' | 'connect' | 'expired' | 'refused' | 'approvals' | 'limit' | 'failed';
const siteQuestions: Record<string, SiteQuestion> = {
  STALE: 'expired',
  DENIED: 'refused',
  APPROVALS: 'approvals',
  LIMIT: 'limit',
};
const siteAnswers: Record<SiteQuestion, { title: string; text: string }> = {
  allow: { title: 'Allow access to this site?', text: '' },
  connect: { title: 'Connect an AI app first', text: '' },
  expired: {
    title: 'Site access expired',
    text: 'Check the current tab and connected AI account before allowing access.',
  },
  refused: {
    title: 'Site access unavailable',
    text: 'Open the page in this run and choose Allow agent again.',
  },
  approvals: {
    title: 'Site access unavailable',
    text: 'You approve what agents do in GRAI on this page, so no agent can use it.',
  },
  limit: {
    title: 'Too many allowed sites',
    text: 'Remove a site under Browser options, then allow this one.',
  },
  failed: { title: 'Site access unavailable', text: 'Nothing was allowed. Try again.' },
};

/** The size of the pane and of its page stay as the person left them. */
@Injectable({ providedIn: 'root' })
class BrowserLayout {
  readonly split = signal(53);
  readonly phones = signal<ReadonlySet<string>>(new Set());
}

@Component({
  selector: 'gw-workspace-browser',
  imports: [AgentMark, GwIcon, GwDialog, AccessBanner, forwardRef(() => BrowserSettings)],
  providers: [workspaceIcons()],
  host: {
    '[style.display]': '"contents"',
    '(keydown.escape)': 'escape($event)',
    '(document:keydown.escape)': 'stopSelecting($event)',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './browser.html',
})
export class WorkspaceBrowser {
  readonly runId = input.required<string>();
  readonly agent = input('');
  /** The app of this run is connected with the account that the run belongs to. */
  readonly connected = input(false);
  /** The name of that account. Not every app tells it. */
  readonly account = input('');
  readonly requested = input(false);
  readonly answered = output<void>();
  readonly dismiss = output<void>();
  /** Task browsers are turned off in Settings. */
  readonly off = output<void>();
  readonly settings = output<void>();
  readonly mention = output<string>();
  readonly state = signal<Page | undefined>(undefined);
  readonly error = signal('');
  private readonly layout = inject(BrowserLayout);
  readonly phone = computed(() => this.layout.phones().has(this.runId()));
  readonly full = signal(false);
  readonly split = this.layout.split;
  readonly address = viewChild.required<ElementRef<HTMLInputElement>>('address');
  readonly options = viewChild.required<GwDialog>('options');
  readonly access = viewChild.required<GwDialog>('access');
  readonly question = signal<{ kind: SiteQuestion; origin: string }>({ kind: 'allow', origin: '' });
  readonly answer = computed(() => siteAnswers[this.question().kind]);
  readonly allowing = signal(false);
  /** Counts the questions, so that a late answer never counts for the next one. */
  private asking = 0;
  readonly name = computed(() => agentName(this.agent()));
  readonly origin = computed(() => {
    const address = this.state()?.address;
    return address ? new URL(address).origin : '';
  });
  readonly allowed = computed(() => !!this.state()?.sites?.includes(this.origin()));
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  readonly banner = viewChild.required(AccessBanner);
  readonly importer = viewChild.required(BrowserSettings);
  readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private alive = true;
  private moving = false;
  private pending = false;
  /** The page could not be shown. The next successful try takes the message away. */
  private lost = false;
  private get pane() {
    return this.host.nativeElement.parentElement!;
  }
  constructor() {
    afterNextRender(() => {
      const observer = new ResizeObserver(() => void this.position());
      observer.observe(this.viewport().nativeElement);
      const modal = new MutationObserver(() => void this.position());
      modal.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ['open', 'aria-modal'],
      });
      const timer = window.setInterval(() => void this.position(), 500);
      this.cleanup = () => {
        window.clearInterval(timer);
        observer.disconnect();
        modal.disconnect();
        this.park();
      };
      this.resize(this.split());
      void this.position();
    });
    inject(DestroyRef).onDestroy(() => {
      this.alive = false;
      this.cleanup?.();
    });
  }
  private cleanup?: () => void;
  park() {
    void browser('hide', { runId: this.runId() }).catch(() => undefined);
  }
  async position() {
    if (!this.alive || this.pending) return;
    const { x, y, width, height } = this.viewport().nativeElement.getBoundingClientRect();
    if (
      this.moving ||
      document.hidden ||
      width < 20 ||
      height < 20 ||
      document.querySelector('dialog[open], [aria-modal="true"]:not(dialog), :popover-open')
    ) {
      this.park();
      return;
    }
    await this.action('show', { x, y, width, height });
  }
  async action(name: string, data: object = {}) {
    if (this.pending || !this.alive) return;
    this.pending = true;
    if (name !== 'show') this.error.set('');
    try {
      const page = await browser<Page | { closed: true } | { off: true }>(name, {
        runId: this.runId(),
        ...data,
      });
      if (!this.alive) return;
      if ('closed' in page) {
        this.alive = false;
        this.dismiss.emit();
        return;
      }
      if ('off' in page) {
        this.alive = false;
        this.off.emit();
        return;
      }
      if (this.lost) this.error.set('');
      this.lost = false;
      const address = this.address().nativeElement;
      const changed = this.state()?.current !== page.current;
      if (changed || document.activeElement !== address || name === 'open') address.value = page.address;
      this.state.set(page);
      if (changed)
        requestAnimationFrame(() => {
          if (!this.alive) return;
          const tab = this.pane.querySelector<HTMLElement>('[aria-current="page"]');
          tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          if (name === 'close') tab?.focus();
          // Returning to a run leaves the focus where the person put it.
          else if (!page.address && this.pane.contains(document.activeElement)) address.focus();
        });
      if (page.mention) this.mention.emit(page.mention);
      if (page.escape) this.escape();
    } catch (e) {
      this.lost = name === 'show';
      this.error.set((e as Error).message);
    } finally {
      this.pending = false;
    }
  }
  resizePage() {
    this.layout.phones.update((all) => {
      const next = new Set(all);
      if (!next.delete(this.runId())) next.add(this.runId());
      return next;
    });
  }
  showOptions() {
    this.park();
    this.options().open();
  }

  // The desktop checks every answer again. It knows the page in front, and the core knows the account.
  async askAccess() {
    const origin = this.origin();
    const asked = ++this.asking;
    this.park();
    this.question.set({ kind: this.connected() ? 'allow' : 'connect', origin });
    this.access().openAfterRender();
    if (!this.connected()) return;
    try {
      const { connected } = await browser<{ connected: boolean }>('site', {
        runId: this.runId(),
        origin,
      });
      if (!connected) this.answerAccess(asked, 'connect');
    } catch (e) {
      this.refuseAccess(asked, e);
    }
  }
  async allowAccess() {
    if (this.allowing()) return;
    const asked = this.asking;
    const { origin } = this.question();
    // Only the click itself can allow the site. Nothing may come before this call.
    const answer = browser<string[]>('siteAllow', { runId: this.runId(), origin });
    this.allowing.set(true);
    try {
      const sites = await answer;
      // Closing the question before the answer means no.
      if (asked !== this.asking || !this.access().element.open) return await this.revokeAccess(origin);
      this.access().close();
      this.settleAccess(origin, sites);
    } catch (e) {
      this.refuseAccess(asked, e);
    } finally {
      this.allowing.set(false);
    }
  }
  async revokeAccess(origin: string) {
    const answer = browser<string[]>('siteRevoke', { runId: this.runId(), origin });
    this.options().close();
    try {
      this.settleAccess(origin, await answer);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }
  private settleAccess(origin: string, sites: string[]) {
    if (!this.alive) return;
    this.state.update((page) => page && { ...page, sites });
    this.announcer.announce(
      sites.includes(origin)
        ? `${this.name()} can use ${origin} for this run.`
        : `${this.name()} can no longer use ${origin}.`,
    );
    if (this.origin() !== origin) return;
    afterNextRender(() => this.pane.querySelector<HTMLElement>('#web-site-access')?.focus({ preventScroll: true }), {
      injector: this.injector,
    });
  }
  private refuseAccess(asked: number, error: unknown) {
    this.answerAccess(asked, siteQuestions[(error as { code?: string }).code ?? ''] ?? 'failed');
  }
  private answerAccess(asked: number, kind: SiteQuestion) {
    if (this.alive && asked === this.asking) this.question.update(({ origin }) => ({ kind, origin }));
  }
  startImport() {
    this.options().close();
    this.park();
    this.importer().start(this.state()?.address);
  }
  expand() {
    this.full.update((v) => !v);
    this.pane.toggleAttribute('data-full', this.full());
  }
  escape(event?: Event) {
    event?.stopPropagation();
    if (this.state()?.selecting) void this.action('select');
    else if (this.full()) this.expand();
    else this.dismiss.emit();
  }
  /** Escape ends a selection from the message box too. */
  stopSelecting(event: Event) {
    if (!this.state()?.selecting || event.defaultPrevented || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    void this.action('select');
  }
  start(e: PointerEvent) {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.moving = true;
    this.park();
  }
  move(e: PointerEvent) {
    if (!this.moving) return;
    const bounds = this.pane.parentElement!.getBoundingClientRect();
    this.resize(Math.round((100 * (bounds.right - e.clientX)) / bounds.width));
  }
  stop() {
    this.moving = false;
    void this.position();
  }
  key(e: KeyboardEvent) {
    const next: Record<string, number> = {
      ArrowLeft: this.split() + 2,
      ArrowRight: this.split() - 2,
      Home: 35,
      End: 65,
      Enter: 53,
    };
    if (!Object.hasOwn(next, e.key)) return;
    e.preventDefault();
    this.resize(next[e.key]);
  }
  resize(value: number) {
    this.split.set(Math.max(35, Math.min(65, value)));
    this.pane.parentElement!.style.setProperty('--web-width', this.split() + '%');
  }
}

interface Site {
  site: string;
  cookies: number;
  storage: number;
  excluded: boolean;
  imported: boolean;
}
interface Settings {
  capabilities?: { tabPairing: boolean; sampleData: boolean };
  enabled: boolean;
  sites: { site: string; cookies: number; storage: number; from: string }[];
  profiles: { id: string; browser: string; profile: string }[];
  excluded: string[];
  unavailable: string | null;
  computer: { control: boolean; screen: boolean } | null;
}
interface ImportResult {
  sites: number;
  cookies: number;
  storage: number;
  storageError: string | null;
  unreadable: number;
}

@Component({
  selector: 'gw-browser-settings',
  providers: [workspaceIcons()],
  host: { '[style.display]': '"contents"' },
  imports: [GwIcon, GwDialog, FormsModule, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './settings.html',
})
export class BrowserSettings implements OnInit {
  /** Only the window that imports cookies, for a browser next to a conversation. */
  readonly bare = input(false, { transform: booleanAttribute });
  readonly state = signal<Settings | undefined>(undefined);
  readonly rows = signal<Site[]>([]);
  readonly profile = signal('');
  readonly query = signal('');
  readonly busy = signal(false);
  readonly review = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  /** Why the domain in the field cannot be excluded. */
  readonly problem = signal('');
  readonly files = errors['FILES'];
  readonly dialog = viewChild.required(GwDialog);
  private readonly toasts = inject(Toasts);
  private readonly injector = inject(Injector);
  private readonly lifetime = inject(DestroyRef);
  /** The site of the page in front. Its sign-in comes first in the list. */
  private readonly site = signal('');
  current(site: string) {
    return this.site() === site || this.site().endsWith('.' + site);
  }
  private readonly ordered = computed(() =>
    [...this.rows()].sort((a, b) => Number(this.current(b.site)) - Number(this.current(a.site))),
  );
  readonly eligible = computed(() => this.ordered().filter((r) => !r.excluded));
  readonly visible = computed(() => {
    const query = this.query().trim().toLowerCase();
    return this.ordered().filter((r) => r.site.includes(query));
  });
  readonly selected = computed(() => this.state()?.profiles.find((p) => p.id === this.profile()));
  readonly count = computed(() => (this.eligible().length === 1 ? '1 site' : this.eligible().length + ' sites'));
  amounts(site: Site) {
    return (
      site.cookies +
      (site.cookies === 1 ? ' cookie' : ' cookies') +
      ' · ' +
      site.storage +
      (site.storage === 1 ? ' storage item' : ' storage items')
    );
  }
  setReview(value: boolean) {
    this.review.set(value);
    const modal = this.dialog().element;
    requestAnimationFrame(() => {
      if (!modal.open) return;
      const body = modal.querySelector('.gw-dialog__body');
      if (body) body.scrollTop = 0;
      modal.querySelector<HTMLElement>(value ? '#signin-cancel' : '#signin-profile')?.focus();
    });
  }
  /** Import takes the place of Review, so the second click of a double click must not answer for the list. */
  proceed(event: MouseEvent) {
    if (!this.review()) this.setReview(true);
    else if (event.detail < 2) void this.act('import');
  }
  domain = '';
  ngOnInit() {
    if (!this.bare()) void this.act('settings');
  }
  /** Asks for the browser profiles. The desktop takes that only from a click on Import cookies, in the same turn. */
  start(address = '') {
    this.site.set(URL.parse(address)?.hostname ?? '');
    void this.act('profiles');
  }
  async act(name: string, data: object = {}) {
    if (this.busy()) return;
    const from = document.activeElement;
    const ruleChange = name === 'excludeSite' || name === 'exclude' || name === 'include';
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    this.problem.set('');
    try {
      if (name === 'sites') {
        this.rows.set([]);
        this.query.set('');
        this.review.set(false);
        this.rows.set(await browser<Site[]>(name, { profile: this.profile() }));
        return;
      }
      if (name === 'import') {
        const r = await browser<ImportResult>('import', { profile: this.profile() });
        if (r.sites) this.toasts.report('Imported sign-ins for ' + (r.sites === 1 ? '1 site' : r.sites + ' sites'));
        // What is missing has to stay on screen.
        const missing = [
          r.sites ? '' : 'No sign-ins were imported.',
          r.unreadable
            ? 'Skipped ' + r.unreadable + ' unreadable ' + (r.unreadable === 1 ? 'cookie.' : 'cookies.')
            : '',
          r.storageError ? 'Some local storage was unavailable.' : '',
        ];
        this.notice.set(missing.filter(Boolean).join(' '));
        this.dialog().close();
        // Beside a conversation no list of imported sites has to follow.
        if (this.bare()) return;
        name = 'settings';
      }
      const profile = ruleChange && this.dialog().isOpen() && this.profile();
      const { profileSites, ...state } = await browser<Settings & { profileSites?: Site[] }>(
        name,
        profile ? { ...data, profile } : data,
      );
      this.state.set(state);
      if (name === 'profiles') {
        this.rows.set([]);
        this.query.set('');
        this.review.set(false);
        this.profile.set('');
        this.clear();
        this.dialog().openAfterRender();
      }
      if (ruleChange) {
        if (name !== 'excludeSite') this.domain = '';
        if (profile) {
          this.rows.set(profileSites ?? []);
          if (!profileSites) this.error.set(errors['STALE']);
        }
      }
    } catch (e) {
      // Closing a system window is an answer, not a problem.
      if ((e as { code?: string }).code !== 'CANCELLED') this.error.set((e as Error).message);
      if (name === 'import') {
        this.rows.set([]);
        this.review.set(false);
      }
    } finally {
      this.busy.set(false);
      this.resume(from, ruleChange);
    }
  }
  /** The controls rest while the desktop works, and a row can leave with its button. The keyboard goes on close to it. */
  private resume(from: Element | null, ruleChange: boolean) {
    if (!from || from === document.body || this.lifetime.destroyed) return;
    afterNextRender(
      () => {
        const near = this.dialog().isOpen() ? '#signin-domain' : ruleChange ? '#web-domain' : '#web-settings [data-web=import]';
        for (const target of [from, document.querySelector(near)])
          if (document.activeElement === document.body) (target as HTMLElement | null)?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
  /** The window and the page share the field, never what was left in it. */
  clear() {
    this.domain = '';
    this.problem.set('');
    if (this.bare()) this.error.set('');
  }
  exclude(domain: string, field: HTMLElement) {
    const d = domain.trim().toLowerCase().replace(/\.$/, '');
    const rule = this.state()?.excluded.find((x) => x === d || d.endsWith('.' + x));
    // A name without a dot would cover every site under a top-level domain.
    const whole = d.includes('.') || d === 'localhost';
    if (whole && !rule && !/[\s/:?#@]/.test(d)) return void this.act('exclude', { domain: d });
    this.problem.set(rule ? `Already excluded by ${rule}.` : 'Enter a domain without a protocol or path.');
    field.focus();
  }
}
