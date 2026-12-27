import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger } from '../kit/menu';

/** Finds a branch by any words of its name and picks it with the mouse or from the keyboard. */
@Component({
  selector: 'gw-branch-menu',
  imports: [GwIcon, GwMenu, GwMenuTrigger],
  templateUrl: './branch-menu.html',
  host: { class: 'gw-menu-host' },
})
export class BranchMenu {
  /** Tells the menus of one dialog apart. */
  readonly index = input.required<number>();
  readonly kind = input<'source' | 'merge' | 'default'>('source');
  readonly repository = input.required<string>();
  readonly branches = input.required<readonly string[]>();
  readonly value = input.required<string>();
  readonly disabled = input(false);
  /** Takes the focus when its dialog opens. */
  readonly initial = input(false);
  readonly picked = output<string>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly menu = viewChild.required(GwMenu);
  protected readonly query = signal('');
  private readonly row = signal(0);
  protected readonly purpose = computed(() => {
    if (this.kind() === 'default') return 'Default branch';
    return this.kind() === 'source' ? 'Base branch' : 'Merge target';
  });
  /** An empty project preference follows whichever local branch is checked out. */
  private readonly options = computed(() =>
    this.kind() === 'default' ? ['', ...this.branches()] : this.branches(),
  );
  protected readonly current = 'Current branch';
  protected readonly selection = computed(() => {
    if (this.kind() !== 'default') return this.value();
    if (!this.value()) return this.current;
    return this.branches().includes(this.value()) ? this.value() : this.value() + ' (unavailable)';
  });
  protected readonly label = computed(() => this.purpose() + ' for ' + this.repository());
  protected readonly id = computed(() => this.kind() + '-' + this.index());
  protected readonly visible = computed(() => {
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    return this.options().filter((b) =>
      words.every((word) => (b || this.current).toLowerCase().includes(word)),
    );
  });
  protected readonly cursor = computed(() => Math.min(this.row(), this.visible().length - 1));

  constructor() {
    // Every opening starts at the current branch with an empty search.
    effect(() => {
      if (this.menu().open) untracked(() => this.search(''));
    });
  }
  protected search(value: string) {
    this.query.set(value);
    this.move(value ? 0 : Math.max(0, this.options().indexOf(this.value())));
  }
  protected clear(input: HTMLInputElement) {
    this.search('');
    input.value = '';
    input.focus();
  }
  private move(to: number) {
    this.row.set(to);
    afterNextRender(
      () => this.host.querySelector('[data-cursor]')?.scrollIntoView?.({ block: 'nearest' }),
      { injector: this.injector },
    );
  }
  protected keydown(e: KeyboardEvent) {
    const n = this.visible().length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (n) this.move((this.cursor() + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const branch = this.visible()[this.cursor()];
      if (branch === undefined) return;
      this.picked.emit(branch);
      this.menu().close();
    }
  }
}
