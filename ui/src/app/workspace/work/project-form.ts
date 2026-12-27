import {
  Component,
  OnInit,
  afterNextRender,
  booleanAttribute,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { BranchMenu } from '../branch-menu';
import { request } from '../client';
import { FolderTrust } from '../folder-trust';
import {
  FOLDERS_ONLY,
  MOST_FOLDERS,
  Origins,
  droppedFolders,
  folderIcon,
  folderProblem,
  onlyFolders,
  pickFolder,
  type Folder,
  type FolderNames,
} from '../folders';
import { plain, type Branches, type Project } from '../model';
import { BusyButton, Loading } from '../parts';
import { TicketsStore, failure, hasError } from '../tickets/tickets-store';
import { repositoriesFor, scopesOf, sourcesOf } from './sources';

/** The core takes no longer name. */
const NAME = 80;

interface SourceFolder extends Folder {
  readonly branch: string;
  /** Undefined while reading, null when the folder could not be opened. */
  readonly branches?: readonly string[] | null;
}

/** The window for the name and the folders of a project. Without a project it creates one. */
@Component({
  selector: 'gw-project-form',
  imports: [BranchMenu, BusyButton, GwDialog, GwIcon, Loading],
  templateUrl: './project-form.html',
})
export class ProjectForm implements OnInit {
  readonly project = input<Project>();
  readonly projects = input<readonly Project[]>([]);
  /** The folders of all projects. */
  readonly folders = input<FolderNames>({});
  /** The ones among them that have no branches. */
  readonly branchless = input<Readonly<Record<string, boolean>>>({});
  readonly simulated = input(false, { transform: booleanAttribute });
  /** How many entries the memory of the project has. */
  readonly known = input(0);
  readonly saved = output<Project>();
  readonly deleted = output<Project>();
  readonly dismiss = output<void>();

  private readonly store = inject(TicketsStore);
  private readonly origins = inject(Origins);
  private readonly trust = inject(FolderTrust);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly longest = NAME;
  protected readonly folderIcon = folderIcon;
  protected readonly name = signal('');
  protected readonly rows = signal<readonly SourceFolder[]>([]);
  protected readonly memory = signal('');
  protected readonly adding = signal(false);
  protected readonly saving = signal(false);
  /** The person has pressed Delete project, and the window asks about it. */
  protected readonly leaving = signal(false);
  protected readonly heading = computed(() => {
    if (!this.project()) return 'New project';
    return this.leaving() ? 'Delete project?' : 'Edit project';
  });
  protected readonly nameError = signal('');
  protected readonly folderError = signal('');
  protected readonly error = signal('');
  private closed = false;

  protected readonly quick = computed(() =>
    Object.keys(this.folders())
      .filter((id) => !this.rows().some((row) => row.id === id))
      .map((id) => this.stored(id)),
  );

  constructor() {
    afterNextRender(() => this.dialog().open());
  }
  ngOnInit() {
    const project = this.project();
    if (!project) return;
    this.name.set(project.name);
    this.memory.set(project.memory);
    this.rows.set(project.folders.map((id) => this.source(this.stored(id))));
  }
  private stored(id: string): Folder {
    return { id, name: this.folders()[id] ?? '', plain: this.branchless()[id] };
  }

  private source(folder: Folder): SourceFolder {
    const row = { ...folder, branch: this.project()?.defaultBranches?.[folder.id] ?? '' };
    void this.readBranches(row);
    return row;
  }
  private replace(row: SourceFolder, next: SourceFolder) {
    this.rows.update((rows) => rows.map((item) => (item === row ? next : item)));
  }
  protected async readBranches(row: SourceFolder) {
    if (row.branches === null) {
      const pending = { ...row, branches: undefined };
      this.replace(row, pending);
      row = pending;
    }
    const repo = await request<Branches>('repository.branches', { id: row.id }).catch(() => null);
    if (this.closed) return;
    // A removed folder can already have been added again with the same ID.
    this.replace(row, {
      ...row,
      plain: repo ? !!repo.plain : row.plain,
      branches: repo?.branches ?? null,
    });
  }
  protected pickBranch(row: SourceFolder, branch: string) {
    this.replace(row, { ...row, branch });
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
    const before = this.rows().length;
    this.folderError.set('');
    this.adding.set(true);
    try {
      for (const folder of await find()) {
        if (!this.closed) await this.include(folder);
        if (this.closed) return;
      }
      if (this.rows().length === before) this.refuse('This folder is already included.');
    } catch (e) {
      const problem = folderProblem(e);
      if (problem) this.refuse(problem);
    } finally {
      this.adding.set(false);
      this.focus('#repo-choose');
    }
  }
  private async include(folder: Folder) {
    const { id, name } = folder;
    if (this.rows().some((row) => row.id === id)) return;
    if (this.rows().length >= MOST_FOLDERS)
      throw Error(`A project can have up to ${MOST_FOLDERS} folders.`);
    await this.trust.settle(id, () => !this.closed);
    if (this.closed) return;
    this.rows.update((rows) => [...rows, this.source(folder)]);
    if (this.project() || this.name().trim()) return;
    this.name.set(this.free(name));
    this.nameError.set('');
  }
  /** The name of a folder, with a number when another project has it. */
  private free(folder: string) {
    const base = folder.trim().slice(0, NAME - 4);
    let name = base;
    for (let n = 2; this.taken(name); n++) name = base + ' ' + n;
    return name;
  }
  private taken(name: string) {
    const own = this.project()?.id;
    return this.projects().some((p) => p.id !== own && plain(p.name) === plain(name));
  }
  protected first(id: string) {
    this.rows.update((rows) => [
      ...rows.filter((row) => row.id === id),
      ...rows.filter((row) => row.id !== id),
    ]);
    this.changed();
  }
  protected remove(id: string) {
    this.rows.update((rows) => rows.filter((row) => row.id !== id));
    this.changed();
  }
  private changed() {
    this.folderError.set('');
    this.focus('#repo-choose');
  }
  protected rename(name: string) {
    this.name.set(name);
    this.nameError.set('');
  }
  private refuse(message: string) {
    this.folderError.set(message);
    this.focus('#repo-choose');
  }
  private refuseName(message: string) {
    this.nameError.set(message);
    this.focus('#project-name');
  }

  protected async save() {
    if (this.saving() || this.adding()) return;
    const name = this.name().trim();
    this.error.set('');
    if (!this.rows().length) return;
    if (!name) return this.refuseName('Enter a project name.');
    if (this.taken(name)) return this.refuseName(TAKEN);
    this.saving.set(true);
    try {
      const sources = await this.sources();
      if (this.closed) return;
      const defaults = this.rows().filter((row) => row.branch);
      const saved = await request<Project>('project.save', {
        ...(this.project() ?? empty),
        name,
        folders: this.rows().map(({ id }) => id),
        defaultBranches: defaults.length
          ? Object.fromEntries(defaults.map(({ id, branch }) => [id, branch]))
          : undefined,
        memory: this.memory(),
        sources,
      });
      this.saved.emit(saved);
      this.close();
    } catch (e) {
      if (hasError(e, 'CONFLICT')) this.refuseName(TAKEN);
      else
        this.error.set(
          hasError(e, 'STALE') ? 'This project has just changed. Try saving again.' : failure(e),
        );
    } finally {
      this.saving.set(false);
    }
  }
  /**
   * A new project suggests the issues of every connected repository among its folders. Later the person chooses
   * them, and only the repository of a removed folder goes along with it.
   */
  private async sources() {
    const project = this.project();
    const ids = this.rows().map(({ id }) => id);
    const gone = project?.folders.filter((id) => !ids.includes(id)) ?? [];
    if (project && !gone.length) return project.sources;
    await this.origins.load([...ids, ...gone]);
    const names = Object.fromEntries(this.rows().map(({ id, name }) => [id, name]));
    const origins = this.origins.known();
    if (!project) {
      const scopes = scopesOf(this.store.bindings(), 'github');
      return repositoriesFor(ids, names, origins, scopes).map((scope) => 'github:' + scope);
    }
    const own = sourcesOf(project, 'github');
    const kept = repositoriesFor(ids, names, origins, own);
    const lost = repositoriesFor(gone, this.folders(), origins, own)
      .filter((scope) => !kept.includes(scope))
      .map((scope) => 'github:' + scope);
    return project.sources.filter((source) => !lost.includes(source));
  }
  protected ask(leaving: boolean) {
    this.error.set('');
    this.leaving.set(leaving);
    this.focus(leaving ? '#project-keep' : '#project-delete');
  }
  /** Only the project goes. Its tasks and chats stay, and nothing changes on the disk. */
  protected async delete() {
    const project = this.project();
    if (!project || this.saving()) return;
    this.error.set('');
    this.saving.set(true);
    try {
      await request('project.delete', { id: project.id, revision: project.revision });
      this.deleted.emit(project);
      this.close();
    } catch (e) {
      this.error.set(
        hasError(e, 'STALE') ? 'This project has just changed. Try again.' : failure(e),
      );
    } finally {
      this.saving.set(false);
    }
  }
  protected close() {
    this.dialog().close();
  }
  protected finish() {
    this.closed = true;
    this.dismiss.emit();
  }
  private focus(selector: string) {
    setTimeout(() => this.dialog().element.querySelector<HTMLElement>(selector)?.focus());
  }
}
const TAKEN = 'Choose a different project name. This one is already in use.';
const empty = { id: '', assignee: '', status: '', keyword: '', revision: 0 };
