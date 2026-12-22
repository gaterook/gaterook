import { Injectable, signal } from '@angular/core';
import { codeOf, request } from './client';
import { downloadProblem } from './remedy';

/** A folder that the person gave to the workspace. */
export interface Folder {
  readonly id: string;
  readonly name: string;
  /** It has no branches to use. */
  readonly plain?: boolean;
}
export type FolderNames = Readonly<Record<string, string>>;
/** The core takes no more in one project or one run. */
export const MOST_FOLDERS = 16;

/** The desktop shows its own folder window and registers what the person picks there. */
export const pickFolder = () => request<Folder>('repository.pick');

/** Opens the folders that the person dropped. Anything else among them gives nothing. */
export function droppedFolders({ dataTransfer }: DragEvent) {
  const entries = Array.from(dataTransfer?.items ?? [], (item) => item.webkitGetAsEntry());
  const files = Array.from(dataTransfer?.files ?? []);
  if (!files.length || entries.some((entry) => !entry?.isDirectory)) return undefined;
  return files.map((file) => () => request<Folder>('repository.drop', { file }));
}
export const FOLDERS_ONLY = 'Drop folders only. Remove any individual files and try again.';

/** Why a folder did not open. Closing the folder window is an answer, not a problem. */
export function folderProblem(e: unknown) {
  const code = codeOf(e);
  if (code === 'CANCELLED') return '';
  if (code !== 'DENIED' && e instanceof Error) return downloadProblem(code) ?? e.message;
  return 'Could not open this folder. Check that it is still there and that you can read it.';
}

export const folderIcon = (branches: boolean) => (branches ? 'folder-git-2' : 'folder');

/** Why a run cannot use branches in a folder: in a few words, and in a sentence. */
const reasons: Readonly<Record<string, readonly [string, string]>> = {
  none: ['No Git', 'This folder is not a Git repository.'],
  inside: [
    'Part of a repository',
    'This folder belongs to a Git repository above it. Add that one to use its branches.',
  ],
  empty: ['No commits yet', 'This Git repository needs a first commit before it has branches.'],
  settings: [
    'Special Git setup',
    'The settings of this Git repository can start other programs, so GateRook leaves its branches alone.',
  ],
  missing: ['Git not installed', 'This Git repository needs a recent version of Git.'],
  other: ['Special Git setup', 'GateRook cannot use the branches of this Git repository.'],
};
export function withoutBranches(plain: string) {
  const [label, hint] = reasons[plain] ?? reasons['other'];
  return { label, hint };
}

/** The github.com repositories that the folders come from. */
@Injectable({ providedIn: 'root' })
export class Origins {
  private readonly found = signal<ReadonlyMap<string, string>>(new Map());
  /** Repositories by folder. An empty name means that the folder has none, or that it did not say. */
  readonly known = this.found.asReadonly();

  /** Reads them again, because the person can change the remote of a folder at any time. */
  async load(folders: readonly string[]) {
    if (!folders.length) return;
    // Without an answer the names of the folders are still a good guess.
    const origins = await request<Record<string, string>>('repository.origins', {
      ids: folders,
    }).catch(() => undefined);
    this.found.update((all) => {
      const next = new Map(all);
      for (const id of folders) next.set(id, origins ? (origins[id] ?? '') : (all.get(id) ?? ''));
      return next;
    });
  }
}
