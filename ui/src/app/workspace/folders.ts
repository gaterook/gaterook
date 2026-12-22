import { Injectable, signal } from '@angular/core';
import { request } from './client';

/** A Git folder that the person gave to the workspace. */
export interface Folder {
  readonly id: string;
  readonly name: string;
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
export function folderProblem(e: unknown, name = 'this folder') {
  const code = e instanceof Error && 'code' in e ? e.code : '';
  if (code === 'CANCELLED') return '';
  if (code !== 'DENIED' && e instanceof Error) return e.message;
  return `Could not open ${name} as a Git repository. Choose another folder or drag it here.`;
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
