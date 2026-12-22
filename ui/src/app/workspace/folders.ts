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
export const pickFolder = async (): Promise<readonly Folder[]> => [
  await request<Folder>('repository.pick'),
];

/** Registers the folders of a drop. The desktop takes them only while the page handles that drop. */
export const droppedFolders = () => request<readonly Folder[]>('repository.drop');

/** Whether the person dropped folders and nothing else. */
export function onlyFolders({ dataTransfer }: DragEvent) {
  const entries = Array.from(dataTransfer?.items ?? [], (item) => item.webkitGetAsEntry());
  return !!entries.length && entries.every((entry) => entry?.isDirectory);
}
export const FOLDERS_ONLY = 'Drop folders only. Remove any individual files and try again.';

/** Why a folder did not open. Closing the folder window is an answer, not a problem. */
export function folderProblem(e: unknown, name = 'this folder') {
  const code = e instanceof Error && 'code' in e ? e.code : '';
  if (code === 'CANCELLED') return '';
  if (code !== 'DENIED' && e instanceof Error) return e.message;
  return `Could not open ${name} as a Git repository. Choose another folder.`;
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
