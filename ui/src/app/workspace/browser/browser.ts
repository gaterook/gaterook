import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  type OnChanges,
  type OnInit,
  afterNextRender,
  booleanAttribute,
  computed,
  forwardRef,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgTemplateOutlet } from '@angular/common';
import { AssistStore, kinds, type Idea } from '../assist/assist-store';
import { workspaceIcons } from '../icons';
import { ComputerSettings } from '../computer/computer-settings';
import { agentName } from '../parts';
import { Announcer } from '../../kit/announcer';
import { GwIcon } from '../../kit/icons';
import { GwDialog } from '../../kit/dialog';
import { Toasts } from '../../kit/toast';
import { PaneLayout, PaneResize } from './pane-resize';

type Bridge = (action: string, payload: object) => Promise<{ error?: string; value?: unknown }>;
const errors: Record<string, string> = {
  DENIED: 'Check permissions in the current conversation.',
  CANCELLED: 'Cancelled.',
  STALE: 'The selection changed or expired. Review it again.',
  ADDRESS: 'Enter an HTTP or HTTPS address without credentials, query or fragment.',
  DOMAIN: 'Enter a domain or an address, such as bank.example.',
  LIMIT: 'The list is full. Remove a site first.',
  FILES: 'Allow GateRook to read browser data under Files & Folders, then retry.',
  BUSY: 'Wait for the current operation to finish.',
};
export async function browser<T>(action: string, data: object = {}): Promise<T> {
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
  tabPairing: boolean;
}
interface Share {
  agent: string;
  label: string;
  expires: number;
  connected: boolean;
}

/** Shares one tab of the person's own browser for a turn, and says so for as long as it is shared. */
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
  readonly working = signal(false);
  readonly reason = signal('');
  origin = '';
  private scope = 0;

  ngOnChanges() {
    // Another run can come on screen while a native dialog is open.
    if (this.scope > 0) this.connect().close();
    this.scope++;
    this.failed.set(false);
    this.working.set(false);
    this.sharing.set(null);
  }

  async open() {
    if (this.working() || this.share()) return;
    this.reason.set('');
    this.sharing.set(null);
    this.origin = '';
    this.connect().open();
    await this.requestAccess('access');
  }

  async requestAccess(name: 'access' | 'extension' | 'pair') {
    if (this.working() || !this.connect().element.open) return;
    const id = this.runId();
    const scope = this.scope;
    const current = () => this.live && this.scope === scope && this.connect().element.open;
    const call = <T>(action: string, fields: object = {}) => browser<T>(action, { runId: id, ...fields });
    this.working.set(true);
    this.reason.set('');
    try {
      if (name === 'access') {
        const review = await call<Review>('access');
        if (current()) this.sharing.set(review);
      } else if (name === 'extension') await call(name);
      else {
        const site = URL.parse(this.origin.trim());
        if (
          !site ||
          site.protocol !== 'https:' ||
          site.username ||
          site.password ||
          site.pathname !== '/' ||
          site.search ||
          site.hash
        ) {
          this.reason.set('Enter the exact HTTPS origin without a path or credentials.');
          return;
        }
        await call(name, { origin: site.origin });
        if (!current()) return;
        this.connect().close();
        await this.refresh();
      }
    } catch (e) {
      if (!current()) return;
      if (name === 'pair') this.sharing.set(null);
      this.reason.set(
        name === 'access'
          ? 'Start a turn with a connected, supported AI app to share access.'
          : (e as Error).message,
      );
    } finally {
      if (scope === this.scope) this.working.set(false);
    }
  }
}

interface Page {
  current: string;
  tabs: { id: string; title: string; own?: boolean }[];
  /** The page on screen is one of GateRook itself. */
  own?: boolean;
  address: string;
  back: boolean;
  forward: boolean;
  loading: boolean;
  failed: boolean;
  selecting: boolean;
  /** The blocked domain that covers this page. Agents stay away from it. */
  rule?: string;
  /** The person decides about the requests of agents here, so the page is closed to them anyway. */
  decides?: boolean;
  /** Where the sign-in for this page was imported from. */
  imported: string;
  mention?: string;
  escape?: boolean;
}

/** The sites that agents have to stay away from, as they are after a change. `by` covers the site already. */
interface Blocked {
  blocked: string[];
  by?: string;
}
const closes = (domain: string) => `Agents can no longer use ${domain}.`;
const opens = (domain: string) => `Agents can use ${domain} again.`;

/** The list of these sites. It counts for every run, and the person can open them all the same. */
@Component({
  selector: 'gw-blocked-sites',
  imports: [FormsModule, GwIcon],
  providers: [workspaceIcons()],
  host: { '[style.display]': '"contents"' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './blocked-sites.html',
})
export class BlockedSites implements OnInit {
  /** Tells two of these lists on a page apart. */
  readonly prefix = input.required<string>();
  readonly sites = signal<readonly string[]>([]);
  readonly problem = signal('');
  site = '';
  private readonly announcer = inject(Announcer);

  ngOnInit() {
    void this.change(browser<Blocked>('blocked'));
  }
  /** The desktop reads the text, because it knows how a browser writes a host. */
  protected async add(field: HTMLElement) {
    field.focus();
    const now = await this.change(browser<Blocked>('block', { site: this.site }));
    if (!now) return;
    if (now.by) return this.problem.set(`Already blocked by ${now.by}.`);
    this.site = '';
    this.announcer.announce(closes(now.blocked.at(-1)!));
  }
  /** Only the click itself can open a site to agents. Nothing may come before the call. */
  protected async unblock(domain: string, field: HTMLElement) {
    if (!(await this.change(browser<Blocked>('unblock', { domain })))) return;
    field.focus();
    this.announcer.announce(opens(domain));
  }
  private async change(answer: Promise<Blocked>) {
    this.problem.set('');
    try {
      const now = await answer;
      this.sites.set(now.blocked);
      return now;
    } catch (e) {
      this.problem.set((e as Error).message);
      return;
    }
  }
}

@Component({
  selector: 'gw-workspace-browser',
  imports: [GwIcon, GwDialog, AccessBanner, BlockedSites, PaneResize, forwardRef(() => BrowserSettings)],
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
  readonly dismiss = output<void>();
  /** Task browsers are turned off in Settings. */
  readonly off = output<void>();
  readonly settings = output<void>();
  readonly mention = output<string>();
  /** The person wants to work on an idea about this page. */
  readonly take = output<Idea>();
  readonly state = signal<Page | undefined>(undefined);
  private readonly assist = inject(AssistStore);
  readonly kinds = kinds;
  readonly ideas = computed(() => (this.state()?.own ? [] : this.assist.ideasAbout(this.state()?.address)));
  readonly error = signal('');
  private readonly layout = inject(PaneLayout);
  readonly phone = computed(() => this.layout.phones().has(this.runId()));
  readonly full = signal(false);
  readonly address = viewChild.required<ElementRef<HTMLInputElement>>('address');
  readonly options = viewChild.required<GwDialog>('options');
  readonly name = computed(() => agentName(this.agent()));
  /** The host of the page, which a press can close to agents. */
  readonly host = computed(() => URL.parse(this.state()?.address ?? '')?.hostname ?? '');
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  readonly banner = viewChild.required(AccessBanner);
  readonly importer = viewChild.required(BrowserSettings);
  readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private element = inject<ElementRef<HTMLElement>>(ElementRef);
  private alive = true;
  private moving = false;
  private pending = false;
  /** The page could not be shown. The next successful try takes the message away. */
  private lost = false;
  private get pane() {
    return this.element.nativeElement.parentElement!;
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
      if (changed || document.activeElement !== address || name === 'open')
        address.value = page.own ? 'GateRook' : page.address;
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

  /** One press closes the site of the page to every agent. */
  block(host: string) {
    void this.change(browser('block', { site: this.state()!.address }), host, closes(host));
  }
  /** Takes back the rule that covers the page. Only the click itself can do that, so nothing comes before the call. */
  unblock(rule: string) {
    void this.change(browser('unblock', { domain: rule }), '', opens(rule));
  }
  private async change(answer: Promise<unknown>, rule: string, words: string) {
    this.error.set('');
    try {
      await answer;
      if (!this.alive) return;
      // Another rule can cover the page as well. The next look at the page says so.
      this.state.update((page) => page && { ...page, rule });
      this.announcer.announce(words);
      afterNextRender(() => this.pane.querySelector<HTMLElement>('#web-site-access')?.focus({ preventScroll: true }), {
        injector: this.injector,
      });
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }
  /** Takes the page of GateRook away from the agent. Its tab closes. */
  async leavePage() {
    try {
      await browser('leave', { runId: this.runId() });
      this.announcer.announce(`${this.name()} can no longer use this GateRook.`);
    } catch (e) {
      this.error.set((e as Error).message);
    }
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
  /** The page of the browser lies over ours, so it goes away while the edge moves. */
  drag(moving: boolean) {
    this.moving = moving;
    if (moving) this.park();
    else void this.position();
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
  imports: [BlockedSites, ComputerSettings, GwIcon, GwDialog, FormsModule, NgTemplateOutlet],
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
