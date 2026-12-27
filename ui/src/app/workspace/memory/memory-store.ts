import { Injectable, inject, signal } from '@angular/core';
import { Toasts } from '../../kit/toast';
import { codeOf, request } from '../client';
import type { MemoryEntry, MemoryList } from '../model';

/** The memory of a project, or that of the task to which a run belongs. */
export type MemoryPlace = { readonly project: string } | { readonly run: string };
/** What the person writes down. With an id it changes that entry. */
export interface MemoryDraft {
  readonly id?: string;
  /** The entry as the person has seen it. Another change since then is not lost. */
  readonly revision?: number;
  readonly title: string;
  readonly text: string;
  readonly words: readonly string[];
}

const refusals: Readonly<Record<string, string>> = {
  SECRET: 'This looks like a password or a key. Say where it is kept instead.',
  KNOWN: 'The memory has an entry that says this already.',
  MEMORY_FULL: 'This memory is full. Delete entries that no longer hold, then try again.',
  STALE: 'This entry has changed in the meantime. Close this window and open the entry again.',
};
/** Why the core did not do something with an entry. */
export const refusalOf = (e: unknown) =>
  refusals[codeOf(e)] ?? (e instanceof Error ? e.message : 'Unavailable. Try again.');

/** What agents and the person have written down for later. The core keeps it, and nothing of it stays here. */
@Injectable({ providedIn: 'root' })
export class MemoryStore {
  private readonly toasts = inject(Toasts);
  private readonly changes = signal(0);
  /** Goes up with each change in this window. What shows entries reads them again. */
  readonly version = this.changes.asReadonly();
  private readonly dropped = signal<ReadonlySet<string>>(new Set());
  /** The entries that the person has just deleted here. The conversation stops naming them at once. */
  readonly gone = this.dropped.asReadonly();

  list(place: MemoryPlace, query = '', from = 0) {
    return request<MemoryList>('memory.list', { ...place, query, from });
  }
  read(place: MemoryPlace, id: string) {
    return request<MemoryEntry>('memory.read', { ...place, id });
  }
  async save(place: MemoryPlace, draft: MemoryDraft) {
    const saved = await request<MemoryEntry>('memory.put', { ...place, ...draft });
    this.touch();
    this.toasts.report(draft.id ? 'Entry saved' : 'Entry added', saved.title);
    return saved;
  }
  /** Nobody is asked before it, because it can be taken back. */
  async drop(place: MemoryPlace, { id, title }: Pick<MemoryEntry, 'id' | 'title'>) {
    await request('memory.drop', { ...place, id });
    this.dropped.update((all) => new Set(all).add(id));
    this.touch();
    this.toasts.report('Entry deleted', title, 'success', { label: 'Undo', run: () => void this.restore(place, id, title) });
  }
  private async restore(place: MemoryPlace, id: string, title: string) {
    try {
      await request('memory.restore', { ...place, id });
      this.dropped.update((all) => new Set([...all].filter((other) => other !== id)));
      this.touch();
    } catch {
      this.toasts.report('The entry could not come back', title, 'warning');
    }
  }
  /** Moves an entry from the task of a run to its project, where later tasks find it. */
  async keep(run: string, { id }: Pick<MemoryEntry, 'id'>, project: string) {
    const kept = await request<MemoryEntry>('memory.keep', { run, id });
    this.touch();
    this.toasts.report('Kept for ' + project, kept.title, 'success', { label: 'Open', href: memoryPath(kept.project ?? '', kept.id) });
  }
  /** Whether agents write in the memory of a project. They can read it in any case. */
  async letAgents(project: string, agents: boolean) {
    await request('memory.agents', { project, agents });
    this.touch();
    this.toasts.report(agents ? 'Agents add entries themselves' : 'Agents only read this memory');
  }
  private touch() {
    this.changes.update((n) => n + 1);
  }
}

/** The address of the memory of a project, or of one entry in it. */
export const memoryPath = (project: string, entry = '') =>
  '#project/' + encodeURIComponent(project) + '/memory' + (entry && '/' + encodeURIComponent(entry));

/** Names of files and commands stand between backticks. */
export const parts = (text = '') =>
  text.split(/`([^`\n]+)`/).map((part, i) => ({ text: part, code: i % 2 === 1 })).filter((part) => part.text);
