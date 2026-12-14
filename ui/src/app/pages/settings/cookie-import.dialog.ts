import { afterNextRender, ChangeDetectionStrategy, Component, computed, DOCUMENT, inject, Injector, output, signal, viewChild } from '@angular/core';
import { BrowserAccessRefused, BrowserSignIns, DesktopBridge, ProfileSite } from '../../core/desktop/desktop-bridge';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';

let nextId = 0;

const count = (n: number, one: string, many: string): string => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * Import cookies (docs/coding-agents.md §6.8, "Sign-ins from your browser"): the person picks a profile of one of their
 * browsers, then the sites whose sign-ins (cookies and Local Storage) the browsers of task runs start with. A site can be
 * put on the list of domains never imported from here too. Main reads them; this page only ever sees sites and counts.
 */
@Component({
  selector: 'gw-cookie-import',
  imports: [GwDialog, GwDialogClose, GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    .ci-sites { max-block-size: 18rem; overflow: auto; margin: 0; padding: var(--gw-space-1) 0; list-style: none; }
    .ci-site { display: flex; align-items: center; justify-content: space-between; gap: var(--gw-space-2); padding: var(--gw-space-1) 0; }
    .ci-site .gw-checkbox { min-inline-size: 0; }
    .ci-tools { display: flex; align-items: center; gap: var(--gw-space-2); }
    .ci-tools > .gw-search { flex: 1 1 auto; }
    /* The kit takes the numbers off lists with a class: the steps keep theirs. */
    .ci-steps { margin: 0; padding-inline-start: var(--gw-space-5); list-style: decimal; }
    .ci-steps > li + li { margin-block-start: var(--gw-space-0-5); }
  `,
  template: `
    <dialog class="gw-dialog gw-dialog--md" gwDialog gwDialogStatic #dlg="gwDialog" [attr.aria-labelledby]="uid + '-t'" [attr.aria-describedby]="uid + '-d'">
      <header class="gw-dialog__header">
        <span class="gw-icon-tile"><svg lucideIcon="key-round" class="gw-icon"></svg></span>
        <h2 class="gw-dialog__title" [id]="uid + '-t'">Import cookies</h2>
        <p class="gw-dialog__description" [id]="uid + '-d'">Task browsers start signed in to the sites you choose, with their cookies and Local Storage. Agents still ask before they open a site, and send a site's cookies only to sites they may use.</p>
        <button class="gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm gw-dialog__close" type="button" aria-label="Close" gwDialogClose><svg lucideIcon="x" class="gw-icon"></svg></button>
      </header>
      <div class="gw-dialog__body gw-stack">
        @if (refusal(); as r) {
          <!-- macOS keeps the browser's data from GateRook: what the person does, then the pane where they do it. -->
          <div class="gw-alert gw-alert--warning" role="alert">
            <svg lucideIcon="folder-lock" class="gw-icon gw-alert__icon"></svg>
            <div class="gw-alert__content">
              <p class="gw-alert__title">macOS doesn’t let GateRook read {{ r.browser }}’s data</p>
              <ol class="gw-alert__body ci-steps">
                <li>Choose <strong>Open System Settings</strong>. It opens Privacy &amp; Security › Files &amp; Folders.</li>
                <li>@if (r.app) {Expand <strong>{{ r.app }}</strong>} @else {Expand the app you started GateRook from, such as your terminal or code editor,} and turn on <strong>{{ r.browser }}</strong>.</li>
                <li>Come back and choose <strong>{{ failed() ? 'Try again' : 'Import' }}</strong>.</li>
              </ol>
              @if (settingsNote(); as note) {
                <p class="gw-alert__body gw-text-caption" role="status">{{ note }}</p>
              }
              <div class="gw-alert__actions">
                <button class="gw-btn gw-btn--sm" type="button" [id]="uid + '-settings'" (click)="openSettings()">Open System Settings</button>
                @if (failed()) {
                  <button class="gw-btn gw-btn--sm" type="button" [id]="uid + '-retry'" (click)="retry()">Try again</button>
                }
              </div>
            </div>
          </div>
        } @else if (error()) {
          <div class="gw-alert gw-alert--danger gw-alert--compact" role="alert">
            <svg lucideIcon="circle-alert" class="gw-icon gw-alert__icon"></svg>
            <div class="gw-alert__content"><p class="gw-alert__body">{{ error() }}</p></div>
            @if (failed()) {
              <div class="gw-alert__actions"><button class="gw-btn gw-btn--sm" type="button" [id]="uid + '-retry'" (click)="retry()">Try again</button></div>
            }
          </div>
        }
        @if (state()?.unavailable; as reason) {
          <div class="gw-alert gw-alert--warning gw-alert--compact" role="status">
            <svg lucideIcon="triangle-alert" class="gw-icon gw-alert__icon"></svg>
            <div class="gw-alert__content"><p class="gw-alert__body">{{ reason }}</p></div>
          </div>
        }
        @if (state(); as s) {
          @if (s.profiles.length === 0) {
            <p class="gw-text-small gw-fg-muted">No profile of Chrome, Edge, Brave, Chromium or Firefox was found on this computer.</p>
          } @else {
            <div class="gw-field">
              <label class="gw-field__label" [for]="uid + '-profile'">Browser profile</label>
              <select class="gw-select" [id]="uid + '-profile'" autofocus [attr.aria-describedby]="uid + '-profile-hint'" (change)="choose($any($event.target).value)">
                <option value="" [selected]="!profile()">Choose a profile</option>
                @for (p of s.profiles; track p.id) {
                  <option [value]="p.id" [selected]="p.id === profile()">{{ p.browser }} · {{ p.profile }}</option>
                }
              </select>
              <p class="gw-field__hint" [id]="uid + '-profile-hint'">Your computer may ask whether GateRook can read the browser’s data and its key: choose Allow. Firefox needs no key.</p>
            </div>
          }
        } @else if (failed() !== 'state') {
          <span class="gw-spinner gw-spinner--sm" role="status" aria-label="Looking for browsers"></span>
        }
        @if (profile()) {
          @if (sites(); as all) {
            <fieldset class="gw-field" [attr.aria-describedby]="uid + '-sites-hint'">
              <legend class="gw-field__label">Sites</legend>
              <div class="ci-tools">
                <div class="gw-search">
                  <svg lucideIcon="search" class="gw-icon gw-search__icon"></svg>
                  <input class="gw-search__input" type="search" [id]="uid + '-q'" aria-label="Filter sites" placeholder="Filter sites" autocomplete="off" spellcheck="false" [value]="query()" (input)="query.set($any($event.target).value)">
                </div>
                <button class="gw-btn gw-btn--ghost gw-btn--sm" type="button" (click)="selectShown(true)">Select all</button>
                <button class="gw-btn gw-btn--ghost gw-btn--sm" type="button" (click)="selectShown(false)">Clear</button>
              </div>
              @if (shown().length) {
                <ul class="ci-sites" [attr.aria-label]="'Sites of ' + profileLabel()">
                  @for (x of shown(); track x.site) {
                    <li class="ci-site">
                      <label class="gw-checkbox">
                        <input class="gw-checkbox__input" type="checkbox" [name]="uid + '-site'" [value]="x.site" [checked]="picked().has(x.site)" [disabled]="x.excluded" (change)="toggle(x.site, $any($event.target).checked)">
                        <span class="gw-checkbox__control" aria-hidden="true"></span>
                        <span class="gw-checkbox__label"><span class="gw-mono">{{ x.site }}</span> <span class="gw-fg-muted">· {{ amounts(x) }}@if (x.imported) { · imported}@if (x.excluded) { · never imported}</span></span>
                      </label>
                      @if (x.excluded) {
                        <button class="gw-btn gw-btn--ghost gw-btn--sm" type="button" [attr.aria-label]="'Allow importing ' + x.site" [attr.aria-disabled]="busy() ? 'true' : null" (click)="exclude(x.site, false)">Allow</button>
                      } @else {
                        <button class="gw-btn gw-btn--ghost gw-btn--sm" type="button" [attr.aria-label]="'Never import ' + x.site" [attr.aria-disabled]="busy() ? 'true' : null" (click)="exclude(x.site, true)"><svg lucideIcon="ban" class="gw-icon gw-icon--sm"></svg> Never import</button>
                      }
                    </li>
                  }
                </ul>
              } @else {
                <p class="gw-text-small gw-fg-muted">@if (all.length) {No site matches the filter.} @else {This profile has no cookies that are still valid and no Local Storage.}</p>
              }
              <p class="gw-field__hint" [id]="uid + '-sites-hint'">A site covers its subdomains. Importing a site again replaces its cookies and Local Storage. Never import keeps a domain out of every import and removes what was imported of it.</p>
            </fieldset>
          } @else if (failed() !== 'sites') {
            <span class="gw-spinner gw-spinner--sm" role="status" aria-label="Reading the profile’s sites"></span>
          }
        }
      </div>
      <footer class="gw-dialog__footer">
        <button class="gw-btn" type="button" gwDialogClose>Cancel</button>
        <button class="gw-btn gw-btn--primary" type="button" [attr.aria-disabled]="!canImport() || busy() ? 'true' : null" [attr.aria-busy]="busy() === 'import' ? 'true' : null" (click)="run()">@if (busy() === 'import') {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>}{{ picked().size ? 'Import ' + count(picked().size, 'site', 'sites') : 'Import' }}</button>
      </footer>
    </dialog>
  `,
})
export class GwCookieImport {
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<GwDialog>('dlg');

  /** An import or an exclusion changed what is imported. */
  readonly changed = output<BrowserSignIns>();

  protected readonly uid = `ci-${++nextId}`;
  protected readonly count = count;
  protected readonly state = signal<BrowserSignIns | null>(null);
  protected readonly profile = signal('');
  protected readonly sites = signal<ProfileSite[] | null>(null);
  protected readonly picked = signal<ReadonlySet<string>>(new Set());
  protected readonly query = signal('');
  protected readonly busy = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  /** macOS keeps the browser's data from GateRook: the alert says what to turn on, and opens Files & Folders. */
  protected readonly refusal = signal<BrowserAccessRefused | null>(null);
  /** Why System Settings didn't open, when it didn't. */
  protected readonly settingsNote = signal<string | null>(null);
  /** What couldn't be read, so the alert offers to read it again: the browsers, or the chosen profile's sites. */
  protected readonly failed = signal<'state' | 'sites' | null>(null);

  protected readonly shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    const all = this.sites() ?? [];
    return (q ? all.filter((x) => x.site.includes(q)) : all).slice().sort((a, z) => Number(a.excluded) - Number(z.excluded));
  });
  protected readonly canImport = computed(() => this.picked().size > 0 && !this.state()?.unavailable);
  protected readonly profileLabel = computed(() => {
    const p = this.state()?.profiles.find((x) => x.id === this.profile());
    return p ? `${p.browser} · ${p.profile}` : '';
  });

  /** Opens the dialog; focus returns to `opener`. */
  open(opener?: HTMLElement | null): void {
    this.clearError();
    this.failed.set(null);
    this.query.set('');
    this.picked.set(new Set());
    this.sites.set(null);
    this.state.set(null);
    this.dialog().open(opener);
    void this.load();
  }

  private async load(): Promise<void> {
    this.clearError();
    this.failed.set(null);
    try {
      const s = await this.desktop.browserSignIns();
      this.state.set(s);
      const keep = s.profiles.some((p) => p.id === this.profile()) ? this.profile() : s.profiles.length === 1 ? s.profiles[0]!.id : '';
      if (keep) await this.choose(keep);
      else this.profile.set('');
    } catch (e) {
      this.fail('state', e);
    }
  }

  protected async choose(id: string): Promise<void> {
    this.profile.set(id);
    this.sites.set(null);
    this.picked.set(new Set());
    this.clearError();
    this.failed.set(null);
    if (!id) return;
    try {
      const sites = await this.desktop.profileSites(id);
      if (this.profile() === id) this.sites.set(sites);
    } catch (e) {
      if (this.profile() === id) this.fail('sites', e);
    }
  }

  private fail(what: 'state' | 'sites', e: unknown): void {
    this.showError(e);
    this.failed.set(what);
  }

  private clearError(): void {
    this.error.set(null);
    this.refusal.set(null);
    this.settingsNote.set(null);
  }

  private showError(e: unknown): void {
    this.error.set(e instanceof Error ? e.message : String(e));
    this.refusal.set(e instanceof BrowserAccessRefused ? e : null);
    this.settingsNote.set(null);
  }

  /** Opens Files & Folders in System Settings, where the person turns the browser on for GateRook. */
  protected async openSettings(): Promise<void> {
    this.settingsNote.set(null);
    try {
      await this.desktop.openBrowserAccessSettings();
    } catch {
      this.settingsNote.set('System Settings didn’t open. Open it from the Apple menu, then Privacy & Security › Files & Folders.');
    }
  }

  /** Reads again what failed: once the person has done what the message asked, say. */
  protected async retry(): Promise<void> {
    const what = this.failed();
    if (what === 'state') await this.load();
    else if (what === 'sites') await this.choose(this.profile());
    // The button went with the alert: the keyboard goes on from the profile, or to the button of a new failure.
    afterNextRender(() => this.doc.getElementById(`${this.uid}-${this.failed() ? 'retry' : 'profile'}`)?.focus(), { injector: this.injector });
  }

  /** "12 cookies · 3 Local Storage items", without a kind the site has none of. */
  protected amounts(x: Pick<ProfileSite, 'cookies' | 'storage'>): string {
    return [x.cookies || !x.storage ? count(x.cookies, 'cookie', 'cookies') : '',
      x.storage ? count(x.storage, 'Local Storage item', 'Local Storage items') : ''].filter(Boolean).join(' · ');
  }

  protected toggle(site: string, on: boolean): void {
    const next = new Set(this.picked());
    if (on) next.add(site);
    else next.delete(site);
    this.picked.set(next);
  }

  protected selectShown(on: boolean): void {
    const next = new Set(this.picked());
    for (const x of this.shown()) {
      if (on && !x.excluded) next.add(x.site);
      else if (!on) next.delete(x.site);
    }
    this.picked.set(next);
  }

  protected async exclude(site: string, excluded: boolean): Promise<void> {
    if (this.busy()) return;
    this.busy.set(`exclude ${site}`);
    this.clearError();
    try {
      const s = await this.desktop.excludeDomain(site, excluded);
      this.state.set(s);
      this.sites.update((all) => all?.map((x) => (x.site === site ? { ...x, excluded, imported: excluded ? false : x.imported } : x)) ?? null);
      if (excluded) this.toggle(site, false);
      this.changed.emit(s);
    } catch (e) {
      this.showError(e);
    } finally {
      this.busy.set(null);
    }
  }

  protected async run(): Promise<void> {
    if (!this.canImport() || this.busy()) return;
    this.busy.set('import');
    this.clearError();
    const from = this.profileLabel();
    try {
      const r = await this.desktop.importCookies(this.profile(), [...this.picked()]);
      this.changed.emit(r.state);
      this.dialog().element.close('import');
      const notes = (r.unreadable ? ` ${count(r.unreadable, 'cookie is', 'cookies are')} protected by the browser and stayed there.` : '')
        + (r.storageError ? ` ${r.storageError}` : '');
      const got = [r.cookies ? count(r.cookies, 'cookie', 'cookies') : '',
        r.storage ? count(r.storage, 'Local Storage item', 'Local Storage items') : ''].filter(Boolean).join(' and ');
      this.toasts.show({ tone: got && !r.storageError ? 'success' : 'warning', title: got ? 'Sign-ins imported' : 'Nothing imported',
        body: got ? `${got} of ${count(r.sites, 'site', 'sites')} from ${from}.${notes}`
          : `No cookie or Local Storage of the chosen sites could be read.${notes}` });
    } catch (e) {
      this.showError(e);
    } finally {
      this.busy.set(null);
    }
  }
}
