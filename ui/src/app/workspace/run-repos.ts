import {
  Component,
  booleanAttribute,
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
import { request } from './client';
import { FolderTrust } from './folder-trust';
import {
  FOLDERS_ONLY,
  MOST_FOLDERS,
  droppedFolders,
  folderIcon,
  folderProblem,
  onlyFolders,
  pickFolder,
  withoutBranches,
  type Folder,
} from './folders';
import type { Branches, Checkout, Project, Selection } from './model';
import { BusyButton } from './parts';
import { RemedyButton } from './remedy';
import { plural } from './run-view';

/**
 * Reads the repositories of a project for a new run. What the person set up before stays while the folder still
 * allows it. `lost` names the folders of that run alone that no longer open.
 */
export async function repositoriesOf(
  project: Project,
  names: Readonly<Record<string, string>>,
  kept: readonly Selection[] = [],
) {
  const lost: string[] = [];
  const own = project.folders.map((id) => ({ id, name: names[id] ?? '' }));
  const extra = kept.filter((row) => row.extra && !project.folders.includes(row.id));
  const read = async ({ id, name }: Folder, added: boolean): Promise<Selection[]> => {
    const row = kept.find((k) => k.id === id);
    let repo: Branches;
    try {
      repo = await request<Branches>('repository.branches', { id });
    } catch (e) {
      if (!added) throw e;
      lost.push(name);
      return [];
    }
    const direct = !!repo.plain || (!!row?.direct && !repo.dirty && row.base === repo.branch);
    const base = row && repo.branches.includes(row.base) ? row.base : repo.branch;
    const included = row?.included ?? true;
    return [{ id, name, repo, base, direct, included, ...(added ? { extra: true } : {}) }];
  };
  const rows = await Promise.all([
    ...own.map((folder) => read(folder, false)),
    ...extra.map((folder) => read(folder, true)),
  ]);
  return { rows: rows.flat(), lost };
}

/** How a run uses a folder, in one line. */
export const placement = (r: Pick<Checkout, 'name' | 'base' | 'direct'>) =>
  `${r.name} · ${r.base || 'No branch'} · ${r.direct ? 'Local' : 'Worktree'}`;

/** The repositories of a run with their branches, and the dialog that sets them before it starts. */
@Component({
  selector: 'gw-run-repos',
  imports: [BranchMenu, BusyButton, GwDialog, GwIcon, RemedyButton],
  templateUrl: './run-repos.html',
})
export class RunRepos {
  readonly project = input('');
  /** Every folder of the project. The included ones belong to the run being prepared. */
  readonly rows = input<readonly Selection[]>([]);
  /** The names of the folders of all projects. */
  readonly folders = input<Readonly<Record<string, string>>>({});
  /** The repositories of a started run, which stay as they are. */
  readonly checkouts = input<readonly Checkout[]>();
  readonly disabled = input(false);
  /** Only the dialog, which something else opens. */
  readonly bare = input(false, { transform: booleanAttribute });
  readonly applied = output<Selection[]>();

  private readonly trust = inject(FolderTrust);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly plural = plural;
  protected readonly folderIcon = folderIcon;
  protected readonly withoutBranches = withoutBranches;
  protected readonly shown = signal(false);
  protected readonly editing = signal<readonly Selection[]>([]);
  /** Folders to offer again: the ones of all projects, and those that this run had. */
  private readonly names = signal<Readonly<Record<string, string>>>({});
  protected readonly adding = signal(false);
  protected readonly error = signal('');
  /** Tells an answer for this opening of the dialog from one that came too late. */
  private opening = 0;
  /** The branch picked last. Every repository that has it can use it too. */
  private readonly shared = signal('');

  protected readonly started = computed(() => !!this.checkouts());
  protected readonly used = computed<readonly Pick<Checkout, 'name' | 'base' | 'direct'>[]>(
    () => this.checkouts() ?? this.rows().filter((r) => r.included),
  );
  protected readonly summary = computed(() => this.used().map(placement).join('\n'));
  private readonly tracked = computed(() => this.used().filter((r) => r.base));
  protected readonly unit = computed(() =>
    this.tracked().length === this.used().length ? 'repo' : 'folder',
  );
  protected readonly branch = computed(
    () => this.checkouts()?.find((c) => c.branch)?.branch || this.tracked()[0]?.base || '',
  );
  protected readonly others = computed(
    () => this.tracked().filter((r) => r.base !== this.tracked()[0].base).length,
  );
  protected readonly local = computed(() => this.used().filter((r) => r.direct).length);

  protected readonly chosen = computed(() => this.editing().filter((r) => r.included));
  protected readonly known = computed<readonly Folder[]>(() => {
    const used = this.chosen().map((r) => r.id);
    return Object.entries(this.names())
      .filter(([id]) => !used.includes(id))
      .map(([id, name]) => ({ id, name }));
  });
  /**
   * Local changes stay out of a run, so an unclean folder always gets its own worktree. A folder without
   * branches never has one.
   */
  protected readonly changeable = computed(() =>
    this.chosen().filter((r) => !r.repo.dirty && !r.repo.plain),
  );
  protected readonly isolated = computed(() => this.changeable().every((r) => !r.direct));
  /** What the agent does to the person's own folders. */
  protected readonly policy = computed(() => {
    const direct = (this.checkouts() ?? this.chosen()).filter((r) => r.direct);
    const names = (tracked: boolean) =>
      direct
        .filter((r) => !!r.base === tracked)
        .map((r) => r.name)
        .join(', ');
    const [repos, plain] = [names(true), names(false)];
    return [
      repos && `Direct edits in ${repos}. Local changes may be affected.`,
      plain &&
        `The agent edits ${plain} directly. Without Git, changes there have no review and no undo.`,
    ]
      .filter(Boolean)
      .join(' ');
  });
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
    this.opening++;
    this.shared.set('');
    this.error.set('');
    this.adding.set(false);
    this.editing.set(this.rows());
    // The project's own folders come first.
    const own = Object.fromEntries(this.rows().map(({ id, name }) => [id, name]));
    this.names.set({ ...own, ...this.folders() });
    this.shown.set(true);
    this.dialog().openAfterRender(opener);
  }
  protected close() {
    this.dialog().close();
  }
  protected closed() {
    this.opening++;
    this.shown.set(false);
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
    this.focus('[data-branch-control]');
  }
  private fresh({ repo }: Selection) {
    return { direct: !!repo.plain, base: repo.branch };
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
    const rows = this.changeable();
    this.update((row) => (rows.includes(row) ? this.place(row, worktree) : {}));
  }
  protected remove(id: string) {
    this.error.set('');
    this.editing.update((rows) =>
      rows
        .filter((row) => row.id !== id || !row.extra)
        .map((row) => (row.id === id ? { ...row, included: false, ...this.fresh(row) } : row)),
    );
    this.focus('#repo-choose');
  }
  protected choose() {
    void this.adopt(pickFolder);
  }
  protected drag(e: DragEvent) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  }
  protected drop(e: DragEvent) {
    e.preventDefault();
    if (!e.isTrusted || !e.dataTransfer) return;
    if (onlyFolders(e)) void this.adopt(droppedFolders);
    else this.refuse(FOLDERS_ONLY);
  }
  protected add(folder: Folder) {
    void this.adopt(async () => [folder]);
  }
  /** Takes new folders one by one. A window that was closed meanwhile takes none of them. */
  private async adopt(find: () => Promise<readonly Folder[]>) {
    if (this.adding()) return;
    const opening = this.opening;
    const before = this.chosen().length;
    this.error.set('');
    this.adding.set(true);
    try {
      for (const folder of await find()) {
        if (opening === this.opening) await this.include(folder, opening);
        if (opening !== this.opening) return;
      }
      if (this.chosen().length === before) this.refuse('This folder is already included.');
    } catch (e) {
      const problem = folderProblem(e);
      if (problem && opening === this.opening) this.refuse(problem);
    } finally {
      if (opening === this.opening) {
        this.adding.set(false);
        this.focus('#repo-choose');
      }
    }
  }
  private async include({ id, name }: Folder, opening: number) {
    const row = this.editing().find((r) => r.id === id);
    if (row?.included) return;
    if (this.chosen().length >= MOST_FOLDERS)
      throw Error(`A run can use up to ${MOST_FOLDERS} repositories.`);
    await this.trust.settle(id, () => opening === this.opening);
    if (opening !== this.opening) return;
    if (row) {
      this.update((r) => (r.id === id ? { included: true } : {}));
      return;
    }
    const repo = await request<Branches>('repository.branches', { id });
    if (opening !== this.opening) return;
    this.names.update((names) => ({ ...names, [id]: name }));
    const added = {
      id,
      name,
      repo,
      base: repo.branch,
      direct: !!repo.plain,
      included: true,
      extra: true,
    };
    this.editing.update((rows) => [...rows, added]);
  }
  /** Git is there now, so the folder has branches. */
  protected async reread(id: string) {
    const opening = this.opening;
    try {
      const repo = await request<Branches>('repository.branches', { id });
      if (opening !== this.opening) return;
      this.update((row) => (row.id === id ? { repo, ...this.fresh({ ...row, repo }) } : {}));
      this.focus('[data-branch-control]');
    } catch (e) {
      if (opening === this.opening) this.refuse(folderProblem(e));
    }
  }
  private refuse(message: string) {
    this.error.set(message);
    this.focus('#repo-choose');
  }
  protected restore() {
    this.shared.set('');
    this.error.set('');
    this.editing.update((rows) =>
      rows
        .filter((row) => !row.extra)
        .map((row) => ({ ...row, included: true, ...this.fresh(row) })),
    );
  }
  protected apply() {
    this.applied.emit([...this.editing()]);
    this.close();
  }
  private focus(selector: string) {
    setTimeout(() => this.dialog().element.querySelector<HTMLElement>(selector)?.focus());
  }
}
