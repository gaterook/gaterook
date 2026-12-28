import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { calm } from '../computer/computer';
import { PreviewCard } from '../preview/preview-card';
import { browser } from './browser';

/** The page that the desktop has for the card of a run. */
interface PageCard {
  /** The tab that the card leads to. One of the person's own browser has none here. */
  tab?: string;
  /** Empty for a page of GateRook itself. */
  host: string;
  title: string;
  icon?: string;
  failed?: boolean;
  /** The person shares this tab from their own browser. Its name is empty when the browser does not tell it. */
  shared?: string;
}
type News = { run: string } & ({ card: PageCard | null } | { picture: string });
interface Desktop {
  onWorkspaceBrowser?: (listener: (news: News) => void) => () => void;
}

/**
 * The page that the agent works on, or the one that the person has left. One card follows it from page to page while the
 * browser is closed. The desktop tells about each change, and takes pictures only while the card is in sight.
 */
@Component({
  selector: 'gw-web-peek',
  imports: [GwIcon, PreviewCard],
  host: { id: 'web-peek', '[style.display]': '"contents"', '(window:focus)': 'read()' },
  template: `@if (shown(); as p) {
    <section
      gwPreview="web-preview"
      [name]="p.host || 'GateRook'"
      [hint]="p.title"
      [place]="place()"
      [problem]="problem()"
      [picture]="p.failed ? '' : picture()"
      alt="Picture of the page"
      [glyph]="p.failed ? 'cloud-off' : p.tab ? 'globe' : 'panels-top-left'"
      [leads]="!!p.tab"
      [bare]="!p.tab"
    >
      <ng-container ngProjectAs="[mark]">
        @if (p.tab) {
          <span class="studio-preview-mark" aria-hidden="true"><img src="assets/logo-mark.svg" alt="" /></span>
        }
      </ng-container>
      <ng-container ngProjectAs="[lead]">
        @if (p.icon) {
          <img class="gw-icon" [src]="p.icon" alt="" />
        } @else {
          <svg class="gw-icon gw-icon--sm" [lucideIcon]="p.host ? 'globe' : 'app-window'"></svg>
        }
      </ng-container>
      @if (p.host && !p.failed) {
        <button
          type="button"
          class="gw-btn gw-btn--sm gw-btn--ghost gw-btn--icon"
          data-web="outside"
          [attr.data-run-id]="runId()"
          [attr.data-page-tab]="p.tab"
          aria-label="Open in your browser"
          title="Open in your browser"
          (click)="outside(p.tab)"
          ><svg class="gw-icon gw-icon--sm" lucideIcon="external-link"></svg
        ></button>
      }
      <button
        type="button"
        class="gw-btn gw-btn--sm gw-btn--ghost gw-btn--icon studio-preview-open"
        data-web="show"
        aria-label="Show beside the chat"
        title="Show beside the chat"
        (click)="open(p.tab)"
        ><svg class="gw-icon gw-icon--sm" lucideIcon="maximize-2"></svg
      ></button>
    </section>
  }`,
})
export class WebPeek {
  readonly runId = input.required<string>();
  /** The agent is at work, so the page can go on to change. */
  readonly live = input(false);
  /** A card is about to appear where there was none. */
  readonly ready = output<void>();
  readonly show = output<void>();
  protected readonly page = signal<PageCard | null>(null);
  /** What an agent has started ends with its turn. A page of it that is gone then is nothing to go back to. */
  protected readonly shown = computed(() => {
    const page = this.page();
    const gone = page?.failed && !this.live() && /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(page.host);
    return gone ? null : page;
  });
  protected readonly picture = signal('');
  protected readonly problem = signal('');
  protected readonly place = computed(() => {
    const { failed, shared } = this.page() ?? {};
    if (shared !== undefined) return shared ? shared + ' on your computer' : 'Your browser';
    return failed ? 'Page unavailable' : 'Built-in browser';
  });
  private readonly preview = viewChild(PreviewCard);
  /** The card is in sight and can have a picture. */
  private readonly wanted = computed(() => !!this.preview()?.seen() && !!this.page()?.tab);
  /** The run whose card the desktop takes pictures for. */
  private watched = '';
  private asked = 0;

  constructor() {
    const off = (window as Window & Desktop).onWorkspaceBrowser?.((news) => this.hear(news));
    effect(() => {
      this.runId();
      untracked(() => {
        this.use(null);
        void this.read();
      });
    });
    effect(() => this.look(this.runId(), this.wanted(), this.live()));
    inject(DestroyRef).onDestroy(() => {
      this.asked++;
      off?.();
      if (this.watched) this.look(this.watched, false, false);
    });
  }

  private hear(news: News) {
    if (news.run !== this.runId()) return;
    if ('card' in news) this.use(news.card);
    else this.picture.set('data:image/jpeg;base64,' + news.picture);
  }
  private use(card: PageCard | null) {
    this.asked++;
    const before = this.page();
    if (card?.tab !== before?.tab) this.picture.set('');
    this.problem.set('');
    if (card && !before) this.ready.emit();
    this.page.set(card);
  }
  protected async read() {
    const asked = ++this.asked;
    // Without a browser for this run there is nothing to go back to.
    const card = await browser<PageCard | null>('card', { runId: this.runId() }).catch(() => null);
    // News from meanwhile is newer than this answer.
    if (asked === this.asked) this.use(card);
  }
  private look(runId: string, seen: boolean, live: boolean) {
    if (!seen && this.watched !== runId) return;
    this.watched = seen ? runId : '';
    void browser('watch', { runId, seen, live, calm: calm() }).catch(() => undefined);
  }

  /** Leads to the very page of the card, which can lie behind another tab. */
  protected async open(tab?: string) {
    await browser('tab', { runId: this.runId(), tab }).catch(() => undefined);
    this.show.emit();
  }
  protected async outside(tab?: string) {
    // Only the click itself can open a page there. Nothing may come before this call.
    const opened = browser('outside', { runId: this.runId(), tab });
    this.problem.set('');
    await opened.catch(() => this.problem.set('Your browser could not open this page.'));
  }
}
