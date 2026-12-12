import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { BrowserSignIns, DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwCookieImport } from './cookie-import.dialog';

const MESSAGE = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Settings › General › Task agents, "Sign-ins from your browser" (docs/coding-agents.md §6.8): the sites whose cookies
 * and Local Storage were imported from one of the person's browsers, the domains never imported, and Import cookies.
 * Shown only in the desktop app; main keeps what was imported, this page only sees sites.
 */
@Component({
  selector: 'gw-browser-sign-ins',
  imports: [GwIcon, GwCookieImport],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host { display: block; }
    .bs-add { display: flex; gap: var(--gw-space-2); align-items: center; }
    .bs-add > .gw-input { flex: 1 1 auto; min-inline-size: 0; }
  `,
  template: `
    <div class="gw-field">
      <span class="gw-field__label" id="st-signins-t">Sign-ins from your browser</span>
      <p class="gw-field__hint" id="st-signins-hint">Task browsers start signed in to these sites with cookies and Local Storage imported from Chrome, Edge, Brave, Chromium or Firefox. A site's cookies and Local Storage go only to sites the agent may use. They stay encrypted on this computer.</p>
      @if (state()?.unavailable; as reason) {
        <p class="gw-text-small gw-fg-warning">{{ reason }}</p>
      }
      @if (state()?.sites?.length) {
        <ul class="gw-tag-list" aria-labelledby="st-signins-t">
          @for (s of state()?.sites; track s.site) {
            <li class="gw-tag gw-tag--mono"><span class="gw-tag__label" [title]="s.site + ' · ' + s.from">{{ s.site }}</span><button class="gw-tag__remove" type="button" [attr.aria-label]="'Remove the sign-ins of ' + s.site" [attr.aria-disabled]="busy() ? 'true' : null" (click)="remove(s.site)"><svg lucideIcon="x" class="gw-icon"></svg></button></li>
          }
        </ul>
      } @else if (state()) {
        <span class="gw-text-small gw-fg-muted">None imported.</span>
      }
      <div>
        <button #importBtn class="gw-btn gw-btn--sm" type="button" aria-describedby="st-signins-hint" [attr.aria-disabled]="busy() ? 'true' : null" (click)="dlg.open(importBtn)"><svg lucideIcon="key-round" class="gw-icon"></svg> Import cookies…</button>
      </div>
    </div>
    <div class="gw-field">
      <label class="gw-field__label" for="st-signins-never">Domains never imported</label>
      @if (state()?.excluded?.length) {
        <ul class="gw-tag-list" aria-label="Domains never imported">
          @for (d of state()?.excluded; track d) {
            <li class="gw-tag gw-tag--mono"><span class="gw-tag__label">{{ d }}</span><button class="gw-tag__remove" type="button" [attr.aria-label]="'Allow importing ' + d" [attr.aria-disabled]="busy() ? 'true' : null" (click)="include(d)"><svg lucideIcon="x" class="gw-icon"></svg></button></li>
          }
        </ul>
      }
      <form class="bs-add" (submit)="$event.preventDefault(); add()">
        <input #never class="gw-input gw-input--mono" id="st-signins-never" type="text" placeholder="bank.example" autocomplete="off" spellcheck="false" maxlength="253" aria-describedby="st-signins-never-hint" [value]="domain()" (input)="domain.set($any($event.target).value)">
        <button class="gw-btn gw-btn--sm" type="submit" [attr.aria-disabled]="!domain().trim() || busy() ? 'true' : null" [attr.aria-busy]="busy() === 'add' ? 'true' : null">Add</button>
      </form>
      <p class="gw-field__hint" id="st-signins-never-hint">No import takes cookies or Local Storage of these domains or their subdomains. Adding one removes what was imported of it.</p>
    </div>
    <gw-cookie-import #dlg (changed)="state.set($event)" />
  `,
})
export class GwBrowserSignIns implements OnInit {
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  protected readonly state = signal<BrowserSignIns | null>(null);
  protected readonly domain = signal('');
  protected readonly busy = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.state.set(await this.desktop.browserSignIns());
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'Couldn’t read browser sign-ins', body: MESSAGE(e) });
    }
  }

  private async act(key: string, work: () => Promise<BrowserSignIns>, done: string): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(key);
    try {
      this.state.set(await work());
      this.toasts.show({ tone: 'success', title: done });
      return true;
    } catch (e) {
      this.toasts.show({ tone: 'danger', title: 'Couldn’t change browser sign-ins', body: MESSAGE(e) });
      return false;
    } finally {
      this.busy.set(null);
    }
  }

  protected remove(site: string): void {
    void this.act(`remove ${site}`, () => this.desktop.removeImportedSites([site]), `Sign-ins of ${site} removed`);
  }

  protected include(domain: string): void {
    void this.act(`include ${domain}`, () => this.desktop.excludeDomain(domain, false), `${domain} can be imported again`);
  }

  protected async add(): Promise<void> {
    const d = this.domain().trim();
    if (!d) return;
    if (await this.act('add', () => this.desktop.excludeDomain(d, true), `${d} is never imported`)) this.domain.set('');
  }
}
