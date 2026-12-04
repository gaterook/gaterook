import { ChangeDetectionStrategy, Component, DestroyRef, DOCUMENT, computed, inject, output, signal } from '@angular/core';
import { DesktopBridge, OverviewPromotion } from '../../core/desktop/desktop-bridge';
import { Announcer } from '../../kit/announcer';
import { GwIcon } from '../../kit/icons';
import { safeStorage } from '../../kit/storage';
import { ToastService } from '../../kit/toast.service';

const DISMISSAL_KEY = 'gw-overview-promos-dismissed';
const REFRESH_MS = 60_000;
const ROTATE_MS = 8_000;

function activeAt(promotion: OverviewPromotion, now: number): boolean {
  return Date.parse(promotion.startsAt) <= now && now < Date.parse(promotion.endsAt);
}

@Component({
  selector: 'gw-overview-promotions',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-card gw-card--carousel',
    role: 'region',
    'aria-label': 'GateRook highlights',
    '[attr.aria-roledescription]': 'promotions().length > 1 ? "carousel" : null',
    '[hidden]': '!current()',
    '(mouseenter)': 'hover(true)',
    '(mouseleave)': 'hover(false)',
    '(focusin)': 'focus(true)',
    '(focusout)': 'leaveFocus($event)',
  },
  templateUrl: './overview-promotions.html',
})
export class OverviewPromotions {
  private readonly desktop = inject(DesktopBridge);
  private readonly announcer = inject(Announcer);
  private readonly toasts = inject(ToastService);
  private readonly doc = inject(DOCUMENT);
  private readonly destroy = inject(DestroyRef);
  private readonly motion = this.doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
  readonly dismissed = output<void>();
  protected readonly promotions = signal<readonly OverviewPromotion[]>([]);
  protected readonly index = signal(0);
  protected readonly current = computed(() => this.promotions()[this.index()]);
  protected readonly failedIllustration = signal<string | undefined>(undefined);
  protected readonly illustration = computed(() => {
    const src = this.current()?.illustration;
    return src?.startsWith('data:image/png;base64,') && src !== this.failedIllustration() ? src : null;
  });
  private hidden = safeStorage.get(DISMISSAL_KEY) === 'true';
  private hovered = false;
  private focused = false;
  private generation = 0;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private rotationTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    if (this.hidden || !this.desktop.promotionsAvailable) return;
    const updateVisibility = () => {
      this.stop();
      if (!this.doc.hidden && !this.hidden) void this.refresh();
    };
    const updateMotion = () => this.scheduleRotation();
    this.doc.addEventListener('visibilitychange', updateVisibility);
    this.motion?.addEventListener('change', updateMotion);
    this.destroy.onDestroy(() => {
      this.stop();
      this.doc.removeEventListener('visibilitychange', updateVisibility);
      this.motion?.removeEventListener('change', updateMotion);
    });
    if (!this.doc.hidden) void this.refresh();
  }

  private async refresh(): Promise<void> {
    clearTimeout(this.refreshTimer);
    const generation = ++this.generation;
    let items: readonly OverviewPromotion[] = [];
    try { items = await this.desktop.getPromotions(); }
    catch { /* An unavailable feed leaves Overview usable. */ }
    if (generation !== this.generation) return;
    this.showActive(items);
    this.refreshTimer = setTimeout(() => void this.refresh(), REFRESH_MS);
  }

  /** Expire cards on schedule even while the pointer is over them or a replacement fetch is pending. */
  private showActive(items: readonly OverviewPromotion[]): void {
    const now = Date.now();
    const visible = items.filter(item => activeAt(item, now));
    const previousId = this.current()?.id;
    this.index.set(Math.max(0, visible.findIndex(item => item.id === previousId)));
    this.promotions.set(visible);
    clearTimeout(this.expiryTimer);
    if (visible.length) {
      const nextExpiry = Math.min(...visible.map(item => Date.parse(item.endsAt)));
      // Cap long waits to keep them within the browser's timer range and follow changes to the clock.
      this.expiryTimer = setTimeout(() => this.showActive(this.promotions()), Math.min(REFRESH_MS, nextExpiry - now));
    }
    this.scheduleRotation();
  }

  private stop(): void {
    ++this.generation;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.expiryTimer);
    clearTimeout(this.rotationTimer);
    this.promotions.set([]);
    this.index.set(0);
    this.hovered = false;
    this.focused = false;
  }

  private scheduleRotation(): void {
    clearTimeout(this.rotationTimer);
    if (this.promotions().length < 2 || this.hovered || this.focused || this.motion?.matches || this.doc.hidden) return;
    this.rotationTimer = setTimeout(() => this.browse(1, false), ROTATE_MS);
  }

  protected browse(step: number, announce = true): void {
    const count = this.promotions().length;
    if (!count) return;
    this.index.set((this.index() + step + count) % count);
    if (announce) this.announcer.announce(`Message ${this.index() + 1} of ${count}. ${this.current()!.title}`);
    this.scheduleRotation();
  }

  protected hover(inside: boolean): void {
    this.hovered = inside;
    this.scheduleRotation();
  }

  protected focus(inside: boolean): void {
    this.focused = inside;
    this.scheduleRotation();
  }

  protected leaveFocus(event: FocusEvent): void {
    this.focus(event.currentTarget instanceof HTMLElement && event.relatedTarget instanceof Node
      && event.currentTarget.contains(event.relatedTarget));
  }

  protected async open(promotion: OverviewPromotion): Promise<void> {
    if (this.hidden || this.current()?.id !== promotion.id) return;
    if (!activeAt(promotion, Date.now())) {
      this.showActive(this.promotions());
      return;
    }
    try { await this.desktop.openPromotion(promotion.id); }
    catch {
      if (this.destroy.destroyed || this.hidden || this.doc.hidden) return;
      this.toasts.show({ tone: 'warning', title: 'Could not open promotion', body: 'Check your connection and try again.' });
      void this.refresh();
    }
  }

  protected dismiss(): void {
    this.hidden = true;
    safeStorage.set(DISMISSAL_KEY, 'true');
    this.stop();
    this.dismissed.emit();
  }
}
