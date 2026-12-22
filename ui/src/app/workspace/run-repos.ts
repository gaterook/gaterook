import {
  Component,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { BranchMenu } from './branch-menu';
import type { Checkout, Selection } from './model';
import { plural } from './run-view';

/** The repositories of a run with their branches, and the dialog that sets them before it starts. */
@Component({
  selector: 'gw-run-repos',
  imports: [BranchMenu, GwDialog, GwIcon],
  templateUrl: './run-repos.html',
})
export class RunRepos {
  readonly project = input('');
  /** Every folder of the project. The included ones belong to the run being prepared. */
  readonly rows = input<readonly Selection[]>([]);
  /** The repositories of a started run, which stay as they are. */
  readonly checkouts = input<readonly Checkout[]>();
  readonly disabled = input(false);
  readonly applied = output<Selection[]>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly plural = plural;
  protected readonly editing = signal<readonly Selection[]>([]);
  /** The branch picked last. Every repository that has it can use it too. */
  private readonly shared = signal('');

  protected readonly started = computed(() => !!this.checkouts());
  protected readonly used = computed<readonly Pick<Checkout, 'name' | 'base' | 'direct'>[]>(
    () => this.checkouts() ?? this.rows().filter((r) => r.included),
  );
  protected readonly summary = computed(() =>
    this.used()
      .map((r) => `${r.name} · ${r.base} · ${r.direct ? 'Local' : 'Worktree'}`)
      .join('\n'),
  );
  protected readonly branch = computed(
    () => this.checkouts()?.[0]?.branch || this.used()[0]?.base || '',
  );
  protected readonly others = computed(
    () => this.used().filter((r) => r.base !== this.used()[0].base).length,
  );
  protected readonly local = computed(() => this.used().filter((r) => r.direct).length);

  protected readonly chosen = computed(() => this.editing().filter((r) => r.included));
  protected readonly known = computed(() => this.editing().filter((r) => !r.included));
  /** Local changes stay out of a run, so an unclean folder always gets its own worktree. */
  protected readonly changeable = computed(() => this.chosen().filter((r) => !r.repo.dirty));
  protected readonly isolated = computed(() => this.chosen().every((r) => !r.direct));
  protected readonly direct = computed(() =>
    (this.checkouts() ?? this.chosen())
      .filter((r) => r.direct)
      .map((r) => r.name)
      .join(', '),
  );
  protected readonly same = computed(() => {
    const base = this.shared();
    const rows = this.chosen().filter((r) => !r.direct);
    return base &&
      rows.some((r) => r.base === base) &&
      rows.some((r) => r.base !== base) &&
      rows.every((r) => r.repo.branches.includes(base))
      ? base
      : '';
  });

  open(opener?: HTMLElement | null) {
    this.shared.set('');
    this.editing.set(this.rows());
    this.dialog().openAfterRender(opener);
  }
  protected close() {
    this.dialog().close();
  }
  private update(change: (row: Selection) => Partial<Selection>) {
    this.editing.update((rows) => rows.map((row) => ({ ...row, ...change(row) })));
  }
  protected pickBase(id: string, base: string) {
    this.shared.set(base);
    this.update((row) => (row.id === id ? { base } : {}));
  }
  protected useSame() {
    const base = this.same();
    this.update((row) => (row.included && !row.direct ? { base } : {}));
  }
  /** Direct work happens on the branch that is checked out. */
  private place(row: Selection, worktree: boolean): Partial<Selection> {
    return worktree ? { direct: false } : { direct: true, base: row.repo.branch };
  }
  protected isolate(id: string, worktree: boolean) {
    this.update((row) => (row.id === id ? this.place(row, worktree) : {}));
  }
  protected isolateAll() {
    const worktree = !this.isolated();
    this.update((row) => (row.included && !row.repo.dirty ? this.place(row, worktree) : {}));
  }
  protected remove(id: string) {
    this.update((row) =>
      row.id === id ? { included: false, direct: false, base: row.repo.branch } : {},
    );
    this.focus('[data-add-repo]');
  }
  protected add(id: string) {
    this.update((row) => (row.id === id ? { included: true } : {}));
    this.focus(`[data-remove-repo="${id}"]`);
  }
  protected restore() {
    this.shared.set('');
    this.update((row) => ({ included: true, direct: false, base: row.repo.branch }));
  }
  protected apply() {
    this.applied.emit([...this.editing()]);
    this.close();
  }
  private focus(selector: string) {
    setTimeout(() => this.host.querySelector<HTMLElement>(selector)?.focus());
  }
}
