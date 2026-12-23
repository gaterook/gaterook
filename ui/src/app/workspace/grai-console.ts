import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { type Status } from './model';

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

declare global {
  interface Window {
    workspaceGrai?: (
      action: 'show' | 'hide' | 'close' | 'reload' | 'focus',
      bounds?: Bounds,
      target?: string,
    ) => Promise<{ value?: true; error?: string }>;
    onGraiFailure?: (listener: (code: string) => void) => () => void;
    onGraiPairing?: (listener: (code: string) => void) => () => void;
    onGraiBlur?: (listener: () => void) => () => void;
  }
}

function failureMessage(code?: string) {
  switch (code) {
    case 'INCOMPATIBLE':
      return 'Update GRAI to a version that supports the embedded console, then retry.';
    case 'CANCELLED':
      return 'Opening the GRAI console was cancelled.';
    case 'DENIED':
      return 'GateRook could not verify access to the GRAI console. Check your installation and retry.';
    default:
      return 'Check that GRAI is running on this computer and retry.';
  }
}

@Component({
  selector: 'gw-grai-console',
  host: { class: 'studio-web-content', '[style.height.%]': '100' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './grai-console.html',
})
export class GraiConsole {
  readonly status = input.required<Status>();
  readonly checking = input(false);
  readonly heading = input('GRAI console');
  /** One request as "run/request". Without it, all of GRAI opens. */
  readonly target = input('');
  readonly retry = output<void>();
  readonly available = computed(() => ['ready', 'authorization'].includes(this.status().state));
  readonly loading = signal(true);
  readonly error = signal('');
  readonly pairing = signal('');
  readonly viewport = viewChild.required<ElementRef<HTMLElement>>('viewport');
  private generation = 0;
  private visible?: Bounds;

  constructor() {
    // A change in the service count or the agent's grant does not start another sign-in.
    afterRenderEffect((cleanup) => {
      if (!this.available()) return;
      untracked(() => cleanup(this.attach()));
    });
    // Another page of GRAI opens in the same view, without another sign-in.
    let last: string | undefined;
    afterRenderEffect(() => {
      const target = this.target();
      const other = last !== undefined && last !== target;
      last = target;
      if (other && this.available()) untracked(() => this.reopen());
    });
  }

  private attach() {
    const viewport = this.viewport().nativeElement;
    const sidebar = document.getElementById('gw-sidebar');
    const main = viewport.closest('main');
    this.loading.set(true);
    this.error.set('');
    const stopFailure = window.onGraiFailure?.((code) => this.fail(code));
    const stopPairing = window.onGraiPairing?.((code) => {
      if (this.loading()) this.pairing.set(/^\d{6}$/.test(code) ? code : '');
    });
    const stopBlur = window.onGraiBlur?.(() =>
      document.querySelector<HTMLElement>('#gw-sidebar a[href="#grai"]')?.focus(),
    );

    // Native views sit above HTML. Never let the console cover a workspace dialog
    // or the expanded sidebar, even if it is still signing in.
    const update = () => this.position();
    const size = new ResizeObserver(update);
    size.observe(viewport);
    if (sidebar) size.observe(sidebar);
    const modal = new MutationObserver(update);
    modal.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'aria-modal'],
    });
    if (main) modal.observe(main, { childList: true });
    main?.addEventListener('scroll', update);
    document.addEventListener('visibilitychange', update);
    document.addEventListener('toggle', update, true);
    update();
    return () => {
      ++this.generation;
      this.visible = undefined;
      this.pairing.set('');
      size.disconnect();
      modal.disconnect();
      main?.removeEventListener('scroll', update);
      document.removeEventListener('visibilitychange', update);
      document.removeEventListener('toggle', update, true);
      stopBlur?.();
      stopFailure?.();
      stopPairing?.();
      void window.workspaceGrai?.('close').catch(() => {});
    };
  }

  private reopen() {
    this.visible = undefined;
    this.loading.set(true);
    this.error.set('');
    this.position();
  }

  private fail(code?: string) {
    ++this.generation;
    this.pairing.set('');
    this.loading.set(false);
    this.error.set(failureMessage(code));
    this.hide();
  }

  private hide() {
    if (!this.visible) return;
    this.visible = undefined;
    void window.workspaceGrai?.('hide').catch(() => {});
  }

  private position(reload = false) {
    if (this.error()) return;
    const area = this.viewport().nativeElement.getBoundingClientRect();
    const sidebar = document.getElementById('gw-sidebar')?.getBoundingClientRect();
    // A compact sidebar expands on hover without moving the workspace content.
    // Keep its controls clickable while the console opens beside it.
    const x = Math.ceil(Math.max(56, area.left, sidebar?.right ?? 0));
    const titlebar = document.querySelector('.gw-titlebar')?.getBoundingClientRect();
    const y = Math.ceil(Math.max(area.top, titlebar?.bottom ?? 0));
    const width = Math.floor(Math.min(area.right, window.innerWidth)) - x;
    const height = Math.floor(Math.min(area.bottom, window.innerHeight)) - y;
    if (
      document.hidden ||
      width < 20 ||
      height < 20 ||
      document.querySelector('dialog[open], [aria-modal="true"]:not(dialog), :popover-open')
    ) {
      this.hide();
      return;
    }

    const old = this.visible;
    if (
      !reload &&
      old &&
      x === old.x &&
      y === old.y &&
      width === old.width &&
      height === old.height
    )
      return;
    this.visible = { x, y, width, height };
    void this.show(reload, this.visible);
  }

  private async show(reload: boolean, bounds: Bounds) {
    const request = ++this.generation;
    try {
      const action = reload ? 'reload' : 'show';
      const result = await window.workspaceGrai?.(action, bounds, this.target());
      if (request !== this.generation) return;
      if (!result?.value) return this.fail(result?.error);
      this.pairing.set('');
      this.loading.set(false);
    } catch {
      if (request === this.generation) this.fail();
    }
  }

  reload() {
    if (!this.available()) {
      this.retry.emit();
      return;
    }
    this.loading.set(true);
    this.error.set('');
    this.position(true);
  }

  focus() {
    void window.workspaceGrai?.('focus').catch(() => {});
  }
}
