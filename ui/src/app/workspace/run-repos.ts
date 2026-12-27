import {
  Component,
  DestroyRef,
  Injectable,
  booleanAttribute,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { BranchMenu } from './branch-menu';
import { codeOf, request } from './client';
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
  type FolderNames,
} from './folders';
import type { Branches, Checkout, Project, Run, Selection } from './model';
import { BusyButton } from './parts';
import { RemedyButton } from './remedy';
import { active, plural } from './run-view';

/** Stands in for the branches of a folder that was not read. */
const UNREAD: Branches = { branch: '', head: '', heads: {}, branches: [], dirty: false };

/** A missing or deleted preference follows the current local branch. */
function defaultBase(repo: Branches, branch?: string) {
  return branch && repo.branches.includes(branch) ? branch : repo.branch;
}

/** What the person set up for a repository, as far as its folder still allows it. */
function still(row: Selection, repo: Branches, branch?: string): Selection {
  if (row.fixed) return { ...row, repo };
  const direct = !!repo.plain || (row.direct && !repo.dirty && row.base === repo.branch);
  const base = repo.branches.includes(row.base) ? row.base : defaultBase(repo, branch);
  return { ...row, repo, base, direct };
}
/** A repository that a run works in, or worked in. */
const started = ({ id, name, base, direct }: Checkout, repo = UNREAD): Selection => ({
  id,
  name,
  repo,
  base,
  direct,
  included: true,
  extra: true,
  fixed: true,
});

/**
 * Reads the repositories of a project for a new run. What the person set up before stays while the folder still
 * allows it. `lost` names the folders of that run alone that no longer open.
 */
export async function repositoriesOf(
  project: Project,
  names: FolderNames,
  kept: readonly Selection[] = [],
) {
  const lost: string[] = [];
  const own = project.folders.map((id) => ({ id, name: names[id] ?? '' }));
  const extra = kept.filter((row) => row.extra && !project.folders.includes(row.id));
  const read = async ({ id, name }: Folder, added: boolean): Promise<Selection[]> => {
    const fresh = { id, name, repo: UNREAD, base: '', direct: false, included: true };
    const row = kept.find((k) => k.id === id) ?? fresh;
    let repo: Branches;
    try {
      repo = await request<Branches>('repository.branches', { id });
    } catch (e) {
      if (!added) throw e;
      lost.push(name);
      return [];
    }
    const selection = still(row, repo, project.defaultBranches?.[id]);
    return [{ ...selection, name, extra: added || undefined }];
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

const refusals: Readonly<Record<string, string>> = {
  DENIED: 'Each folder has to be apart from the others and still in its place.',
  STALE: 'Something has changed in the meantime. Check the branches and apply again.',
  BUSY: 'Something else is working in one of these repositories. Try again when it has finished.',
  WORKTREE_CHANGED:
    'The worktree is on another branch or cannot be read. Switch it back to the branch of this run and apply again.',
  OUTCOME_UNKNOWN: 'This took too long. Check the repositories of the run before you try again.',
};
/** Why a run kept its repositories. It names the ones that could not join. */
function refusal(e: unknown, joining: readonly Selection[]) {
  const code = codeOf(e);
  const rows = code === 'WORKTREE_CHANGED' ? joining.filter((row) => row.fixed) : joining;
  const names = code === 'OUTCOME_UNKNOWN' ? '' : rows.map((row) => row.name).join(', ');
  const local = code === 'STALE' && rows.some((row) => row.direct && row.base);
  return (
    (names && `Could not add ${names}. `) +
    (refusals[code] ?? (e instanceof Error ? e.message : 'Try again.')) +
    (local ? ' An original folder has to be on its branch and without uncommitted changes.' : '')
  );
}
/** A change of the repositories of a started run that is on its way. */
interface Change {
  readonly rows: readonly Selection[];
  /** The window that tells how it ends. */
  readonly by: RunRepos;
}
/** A change goes on when the person leaves its run, and can still be on its way when they come back. */
@Injectable({ providedIn: 'root' })
class RepoChanges {
  private readonly all = signal<ReadonlyMap<string, Change>>(new Map());

  of(run: Run | undefined) {
    return run && this.all().get(run.id);
  }
  set(run: Run, change?: Change) {
    this.all.update((all) => {
      const next = new Map(all);
      if (change) next.set(run.id, change);
      else next.delete(run.id);
      return next;
    });
  }
}
/** Changes the repositories of a started run. */
export type SaveRepos = (run: Run, checkouts: readonly object[]) => Promise<void>;

/** The repositories of a run with their branches, and the dialog that sets them. */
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
  readonly folders = input<FolderNames>({});
  /** The run has started. It keeps the base and the place of work of what it has. */
  readonly run = input<Run>();
  /** The project's folders and their starting branches. */
  readonly defaults = input<Pick<Project, 'folders' | 'defaultBranches'>>();
  readonly disabled = input(false);
  /** Only the dialog, which something else opens. */
  readonly bare = input(false, { transform: booleanAttribute });
  readonly applied = output<Selection[]>();
  /** Both belong to the page. It is still there when the answer comes after the person has left the run. */
  readonly save = input<SaveRepos>();
  readonly report = input<(problem: string) => void>();

  private readonly trust = inject(FolderTrust);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly plural = plural;
  protected readonly folderIcon = folderIcon;
  protected readonly withoutBranches = withoutBranches;
  protected readonly shown = signal(false);
  protected readonly editing = signal<readonly Selection[]>([]);
  /** Folders to offer again: the ones of all projects, and those that this run had. */
  private readonly names = signal<FolderNames>({});
  /** The folder that the person came here to add. */
  protected readonly wanted = signal('');
  protected readonly adding = signal(false);
  private readonly changes = inject(RepoChanges);
  private readonly change = computed(() => this.changes.of(this.run()));
  protected readonly saving = computed(() => !!this.change());
  protected readonly error = signal('');
  /** Tells a folder for this opening of the dialog from one that came too late. */
  private opening = 0;
  /** The started run that the window was opened for. */
  private subject = '';
  /** The branch picked last. Every repository that has it can use it too. */
  private readonly shared = signal('');

  protected readonly used = computed<readonly Pick<Checkout, 'name' | 'base' | 'direct'>[]>(() => {
    const run = this.run();
    return run ? (run.checkouts ?? []) : this.rows().filter((r) => r.included);
  });
  protected readonly summary = computed(() => this.used().map(placement).join('\n'));
  private readonly tracked = computed(() => this.used().filter((r) => r.base));
  protected readonly unit = computed(() =>
    this.tracked().length === this.used().length ? 'repo' : 'folder',
  );
  protected readonly branch = computed(
    () => this.run()?.checkouts?.find((c) => c.branch)?.branch || this.tracked()[0]?.base || '',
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
    this.chosen().filter((r) => !r.fixed && !r.repo.dirty && !r.repo.plain),
  );
  protected readonly isolated = computed(() => this.changeable().every((r) => !r.direct));
  /** What the agent does to the person's own folders. */
  protected readonly policy = computed(() => {
    const direct = this.chosen().filter((r) => r.direct);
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
    const rows = this.chosen().filter((r) => !r.fixed && !r.direct);
    return base &&
      rows.some((r) => r.base === base) &&
      rows.some((r) => r.base !== base) &&
      rows.every((r) => r.repo.branches.includes(base))
      ? base
      : '';
  });
  /** An agent keeps its folders for a whole turn. */
  protected readonly working = computed(() => {
    const run = this.run();
    return !!run && active(run);
  });
  /** The repositories of the started run that would leave it. */
  private readonly leaving = computed(() => {
    const ids = this.chosen().map((r) => r.id);
    return (this.run()?.checkouts ?? []).filter((c) => !ids.includes(c.id));
  });
  private readonly unchanged = computed(
    () => !this.leaving().length && this.chosen().length === this.run()?.checkouts?.length,
  );
  protected readonly note = computed(() => {
    if (this.working())
      return 'The agent is working. You can change the repositories when it has finished.';
    if (!this.run() || this.unchanged())
      return 'Adding a folder only reads its branches. Your files stay unchanged.';
    return (
      (this.leaving().length ? 'Removed repositories keep their branch and changes. ' : '') +
      'With your next message the agent starts a new session and reads this conversation.'
    );
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.closed());
    // The person came back to the run during a change from before. The page tells how that one ends.
    let earlier = false;
    effect(() => {
      const change = this.change();
      if (earlier && !change) untracked(() => this.close());
      earlier = !!change && change.by !== this;
    });
  }

  /** Offers the named repositories first. They left the run with work that waits for them. */
  open(opener?: HTMLElement | null, wanted: readonly string[] = []) {
    this.start(this.run(), wanted);
    this.shown.set(true);
    this.dialog().openAfterRender(opener);
  }
  private start(run: Run | undefined, wanted: readonly string[]) {
    this.opening++;
    this.subject = run?.id ?? '';
    this.shared.set('');
    this.error.set('');
    this.adding.set(false);
    const own = run ? (run.checkouts ?? []).map((c) => started(c)) : this.rows();
    this.editing.set(this.change()?.rows ?? own);
    // The project's own folders come first, and those of this run alone last.
    const all = Object.entries(this.folders()).map(([id, name]) => ({ id, name }));
    const defaults = (this.defaults()?.folders ?? []).flatMap((id) =>
      all.filter((folder) => folder.id === id),
    );
    const rows = this.editing();
    const removed = run?.removed ?? [];
    const back = removed.filter(({ name }) => wanted.includes(name));
    this.wanted.set(back[0]?.id ?? '');
    const first = [...back, ...defaults, ...rows.filter((row) => !row.extra)];
    const named = [...first, ...all, ...rows, ...removed];
    this.names.set(Object.fromEntries(named.map(({ id, name }) => [id, name])));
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
    this.update((row) => (row.included && !row.direct && !row.fixed ? { base } : {}));
    this.focus('[data-branch-control]');
  }
  private fresh({ id, repo }: Pick<Selection, 'id' | 'repo'>) {
    return {
      direct: !!repo.plain,
      base: defaultBase(repo, this.defaults()?.defaultBranches?.[id]),
    };
  }
  /** Direct work happens on the branch that is checked out. */
  private place(row: Selection, worktree: boolean): Partial<Selection> {
    if (!worktree) return { direct: true, base: row.repo.branch };
    return row.direct ? this.fresh(row) : {};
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
  private async adopt(
    find: () => Promise<readonly Folder[]>,
    { next = '#repo-choose', ask = true } = {},
  ) {
    if (this.adding()) return;
    const opening = this.opening;
    const before = this.chosen().length;
    let problem = 'This folder is already included.';
    this.error.set('');
    this.adding.set(true);
    let folders: readonly Folder[] = [];
    try {
      folders = await find();
    } catch (e) {
      problem = folderProblem(e);
      if (problem && opening === this.opening) this.error.set(problem);
    }
    for (const folder of folders) {
      if (opening !== this.opening) break;
      try {
        await this.include(folder, opening, ask);
      } catch (e) {
        problem = folderProblem(e, folder.name);
        // Closing the question about a folder ends the choice.
        if (!problem) break;
        // The other folders can still come in.
        if (opening === this.opening) this.error.update((first) => first || problem);
      }
    }
    if (opening !== this.opening) return;
    this.adding.set(false);
    if (this.error()) this.focus('#repo-choose');
    else if (problem && this.chosen().length === before) this.refuse(problem);
    else this.focus(next);
  }
  private async include({ id, name }: Folder, opening: number, ask: boolean) {
    const row = this.editing().find((r) => r.id === id);
    if (row?.included) return;
    if (this.chosen().length >= MOST_FOLDERS)
      throw Error(`A run can use up to ${MOST_FOLDERS} repositories.`);
    if (ask) await this.trust.settle(id, () => opening === this.opening);
    if (opening !== this.opening) return;
    if (row) {
      this.update((r) => (r.id === id ? { included: true } : {}));
      return;
    }
    const { checkouts, removed } = this.run() ?? {};
    const here = checkouts?.find((c) => c.id === id);
    const repo = here ? UNREAD : await request<Branches>('repository.branches', { id });
    if (opening !== this.opening) return;
    const had = here ?? removed?.find((c) => c.id === id);
    const added = had
      ? started(had, repo)
      : { id, name, repo, ...this.fresh({ id, repo }), included: true, extra: true };
    this.names.update((names) => ({ ...names, [id]: name }));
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
    // A folder that is still being read would come after the defaults.
    this.opening++;
    this.adding.set(false);
    if (this.run()) {
      const [primary] = this.editing();
      const others = (this.defaults()?.folders ?? []).filter((id) => id !== primary.id);
      this.editing.set([primary]);
      // The folders of the project are no new choice, so there is nothing to ask about them.
      const own = async () => others.map((id) => ({ id, name: this.names()[id] }));
      if (others.length) void this.adopt(own, { next: '#repo-restore', ask: false });
      return;
    }
    this.editing.update((rows) =>
      rows
        .filter((row) => !row.extra)
        .map((row) => ({ ...row, included: true, ...this.fresh(row) })),
    );
  }
  protected async apply() {
    const run = this.run();
    if (this.saving() || this.working()) return;
    if (!run) this.applied.emit([...this.editing()]);
    if (!run || run.id !== this.subject || this.unchanged()) return this.close();
    const report = this.report();
    const joining = this.chosen().filter((r) => !run.checkouts?.some((c) => c.id === r.id));
    const here = () => this.shown() && run.id === this.subject;
    this.error.set('');
    this.changes.set(run, { rows: this.editing(), by: this });
    try {
      const checkouts = this.chosen().map(({ id, base, direct, repo }) => {
        const head = repo.heads[base] ?? '';
        return { id, base, head, direct };
      });
      await this.save()?.(run, checkouts);
      if (here()) this.close();
    } catch (e) {
      // The person closed the system's confirmation, which needs no message.
      if (codeOf(e) === 'CANCELLED') return;
      if (codeOf(e) === 'STALE') await this.readAgain(joining);
      const problem = refusal(e, joining);
      if (here()) this.refuse(problem);
      else report?.(`${run.title}: ${problem}`);
    } finally {
      this.changes.set(run);
    }
  }
  /** Reads the branches again of the folders that would join the run. */
  private async readAgain(joining: readonly Selection[]) {
    for (const { id } of joining) {
      const repo = await request<Branches>('repository.branches', { id }).catch(() => undefined);
      if (repo)
        this.update((row) =>
          row.id === id ? still(row, repo, this.defaults()?.defaultBranches?.[id]) : {},
        );
    }
  }
  private focus(selector: string) {
    setTimeout(() => this.dialog().element.querySelector<HTMLElement>(selector)?.focus());
  }
}
