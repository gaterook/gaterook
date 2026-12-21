import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injectable,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgTemplateOutlet } from '@angular/common';
import {
  LucideCloudOff,
  LucideCookie,
  LucideScan,
  LucideImport,
  LucidePanelsTopLeft,
  LucideMaximize2,
  LucideMinimize2,
  LucideMousePointerSquareDashed,
  LucidePanelRightClose,
  LucideSmartphone,
  LucideSquare,
  provideLucideIcons,
} from '@lucide/angular';
import { KIT_ICONS } from '../../kit/icons.generated';
import { GwIcon } from '../../kit/icons';
import { GwDialog } from '../../kit/dialog';

type Bridge = (action: string, payload: object) => Promise<{ error?: string; value?: unknown }>;
const errors: Record<string, string> = {
  DENIED: 'Open the browser from the current conversation.',
  CANCELLED: 'Cancelled.',
  STALE: 'The selection changed. Review the sites again.',
  ADDRESS: 'Enter an HTTP or HTTPS address without credentials, query or fragment.',
  FILES: 'Allow GateRook to read browser data under Files & Folders, then retry.',
  BUSY: 'Wait for the current operation to finish.',
};
async function browser<T>(action: string, data: object = {}): Promise<T> {
  const api = (window as Window & { workspaceBrowser?: Bridge }).workspaceBrowser;
  if (!api) throw new Error('Open the GateRook desktop workspace to use the browser.');
  const reply = await api(action, data);
  if (reply.error)
    throw new Error(
      errors[reply.error] ?? 'Browser unavailable. Check permissions or close the source browser and retry.',
    );
  return reply.value as T;
}

// A user action can cross the transition to settings. A deep link alone
// cannot trigger profile discovery. Native confirmation remains mandatory.
@Injectable({ providedIn: 'root' })
class BrowserImport {
  private until = 0;
  private site = '';
  request(address: string) {
    this.site = URL.parse(address)?.hostname ?? '';
    this.until = performance.now() + 2000;
  }
  consume() {
    const site = performance.now() < this.until ? this.site : undefined;
    this.until = 0;
    this.site = '';
    return site;
  }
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
  imports: [GwIcon],
  providers: [provideLucideIcons(...KIT_ICONS, LucidePanelsTopLeft.icon, LucideSquare.icon)],
  host: { '[style.display]': '"contents"' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (share(); as s) {
      <div class="studio-sharing gw-text-small" role="status">
        <svg [lucideIcon]="s.kind === 'tab' ? 'panels-top-left' : 'monitor'" class="gw-icon gw-icon--sm"></svg>
        <span class="gw-truncate" [title]="s.label"
          >{{ s.agent }} · {{ s.label }} ·
          {{ !s.connected ? 'Waiting for extension' : s.kind === 'tab' ? 'Sharing tab' : 'App control' }}</span
        >
        <span class="gw-text-code-sm" id="web-time" aria-live="off">{{ time() }}</span>
        <button type="button" class="gw-btn gw-btn--sm" data-web="stop-share" (click)="stop()">
          <svg lucideIcon="square" class="gw-icon gw-icon--sm"></svg
          >{{ s.kind === 'tab' ? 'Stop sharing' : 'Stop access' }}
        </button>
      </div>
    }
    @if (failed()) {
      <p role="alert" class="gw-field__error">Could not verify access. Close the browser or stop the run.</p>
    }
  `,
})
export class AccessBanner {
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
    this.seq++;
    try {
      await browser('revoke', { runId: this.runId() });
      this.share.set(null);
      this.failed.set(false);
    } catch {
      this.failed.set(true);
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
  imported: boolean;
  mention?: string;
  escape?: boolean;
}

@Component({
  selector: 'gw-workspace-browser',
  imports: [GwIcon, GwDialog, AccessBanner, FormsModule],
  providers: [
    provideLucideIcons(
      ...KIT_ICONS,
      LucideSmartphone.icon,
      LucidePanelsTopLeft.icon,
      LucideCloudOff.icon,
      LucideCookie.icon,
      LucideScan.icon,
      LucidePanelRightClose.icon,
      LucideMaximize2.icon,
      LucideMinimize2.icon,
      LucideMousePointerSquareDashed.icon,
    ),
  ],
  host: { '[style.display]': '"contents"', '(keydown.escape)': 'escape($event)' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './browser.html',
})
export class WorkspaceBrowser {
  readonly runId = input.required<string>();
  readonly dismiss = output<void>();
  readonly settings = output<void>();
  readonly mention = output<string>();
  readonly state = signal<Page | undefined>(undefined);
  readonly error = signal('');
  readonly phone = signal(false);
  readonly full = signal(false);
  readonly split = signal(53);
  readonly address = viewChild.required<ElementRef<HTMLInputElement>>('address');
  readonly options = viewChild.required<GwDialog>('options');
  readonly connect = viewChild.required<GwDialog>('connect');
  readonly banner = viewChild.required(AccessBanner);
  readonly sharing = signal<Review | null>(null);
  readonly choices = signal<AppChoice[]>([]);
  readonly method = signal<'tab' | 'app'>('tab');
  readonly working = signal(false);
  readonly reason = signal('');
  readonly selection = signal('');
  readonly app = computed(() => this.choices().find((c) => c.id === this.selection()));
  origin = '';
  async connectBrowser() {
    if (this.working()) return;
    this.park();
    this.reason.set('');
    this.sharing.set(null);
    this.method.set('tab');
    this.selection.set('');
    this.choices.set([]);
    this.origin = '';
    this.connect().open();
    await this.requestAccess('access');
  }
  async requestAccess(name: string) {
    if (this.working()) return;
    const id = this.runId();
    const call = <T>(action: string, fields: object = {}) => browser<T>(action, { runId: id, ...fields });
    this.working.set(true);
    this.reason.set('');
    try {
      if (name === 'access') this.sharing.set(await call<Review>(name));
      else if (name === 'apps') {
        this.choices.set([]);
        this.selection.set('');
        const choices = await call<AppChoice[]>(name);
        this.choices.set(choices);
        this.selection.set(choices[0]?.id ?? '');
        if (!choices.length) this.reason.set('No eligible applications found. Open an app and try again.');
      } else if (name === 'permissions') {
        await call<boolean>(name);
        this.sharing.set(await call<Review>('access'));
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
        if (!this.alive || this.runId() !== id) return;
        this.connect().close();
        await this.banner().refresh();
      }
    } catch (e) {
      this.reason.set(
        name === 'access' ? 'Start a turn with a connected, supported AI app to share access.' : (e as Error).message,
      );
    } finally {
      this.working.set(false);
    }
  }
  private request = inject(BrowserImport);
  readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private host = inject<ElementRef<HTMLElement>>(ElementRef);
  private alive = true;
  private moving = false;
  private pending = false;
  private get pane() {
    return this.host.nativeElement.parentElement!;
  }
  constructor() {
    afterNextRender(() => {
      const observer = new ResizeObserver(() => void this.position());
      observer.observe(this.viewport().nativeElement);
      const modal = new MutationObserver(() => void this.position());
      modal.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal'] });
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
      const page = await browser<Page | { closed: true } | { off: true }>(name, { runId: this.runId(), ...data });
      if (!this.alive) return;
      if ('closed' in page) {
        this.alive = false;
        this.dismiss.emit();
        return;
      }
      if ('off' in page) {
        this.error.set('Task browsers are off. Turn them on in Browser settings.');
        return;
      }
      const address = this.address().nativeElement;
      const changed = this.state()?.current !== page.current;
      if (changed || document.activeElement !== address || name === 'open') address.value = page.address;
      this.state.set(page);
      if (changed)
        requestAnimationFrame(() => {
          if (!this.alive) return;
          this.pane.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          if (!page.address) address.focus();
        });
      if (page.mention) this.mention.emit(page.mention);
      if (page.escape) this.escape();
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.pending = false;
    }
  }
  showOptions() {
    this.park();
    this.options().open();
  }
  startImport() {
    this.park();
    this.request.request(this.state()?.address ?? '');
    this.settings.emit();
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
  providers: [provideLucideIcons(...KIT_ICONS, LucideImport.icon, LucidePanelsTopLeft.icon)],
  host: { '[style.display]': '"contents"' },
  imports: [GwIcon, GwDialog, FormsModule, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './settings.html',
})
export class BrowserSettings {
  readonly state = signal<Settings | undefined>(undefined);
  readonly rows = signal<Site[]>([]);
  readonly profile = signal('');
  readonly query = signal('');
  readonly busy = signal(false);
  readonly review = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly files = errors['FILES'];
  readonly dialog = viewChild.required(GwDialog);
  readonly site = inject(BrowserImport).consume();
  current(site: string) {
    return this.site === site || !!this.site?.endsWith('.' + site);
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
      modal.querySelector('.gw-dialog__body')?.scrollTo(0, 0);
      modal.querySelector<HTMLElement>(value ? '#signin-cancel' : '#signin-profile')?.focus();
    });
  }
  domain = '';
  constructor() {
    void this.act(this.site === undefined ? 'settings' : 'profiles');
  }
  async act(name: string, data: object = {}) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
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
        this.notice.set(
          'Imported ' +
            r.sites +
            ' sites, ' +
            r.cookies +
            ' cookies and ' +
            r.storage +
            ' storage items.' +
            (r.unreadable ? ' Skipped ' + r.unreadable + ' unreadable cookies.' : '') +
            (r.storageError ? ' Some local storage was unavailable.' : ''),
        );
        this.dialog().close();
        name = 'settings';
      }
      const ruleChange = name === 'excludeSite' || name === 'exclude' || name === 'include';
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
      if (name === 'profiles' && !this.state()) {
        this.busy.set(false);
        await this.act('settings');
      }
      this.error.set((e as Error).message);
      if (name === 'import') {
        this.rows.set([]);
        this.review.set(false);
      }
    } finally {
      this.busy.set(false);
    }
  }
  exclude(domain: string) {
    const d = domain.trim().toLowerCase().replace(/\.$/, '');
    if (!d || /[\s/:?#@]/.test(d)) {
      this.error.set('Enter a domain without protocol, port or path.');
      return;
    }
    if (this.state()?.excluded.some((x) => x === d || d.endsWith('.' + x))) {
      this.error.set('This domain is already excluded.');
      return;
    }
    void this.act('exclude', { domain: d });
  }
}
