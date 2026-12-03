import { ChangeDetectionStrategy, Component, OnChanges, OnDestroy, SimpleChanges, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { ApiError } from '../../core/api/api-error';
import { ChangedFile, DevelopmentApi, Run, RunDiff, RunFileDiff } from '../../core/api/development.api';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwToggle } from '../../kit/disclosure';
import { GwIcon } from '../../kit/icons';
import { problem } from '../tasks/trackers.data';
import { GwRunDiff } from './run-diff';
import { GwRunFileList } from './run-file-list';
import { FileDiff } from './task.data';

type FileView =
  | { state: 'loading' | 'refreshing'; file: ChangedFile }
  | { state: 'ready'; file: FileDiff; truncated: boolean; masked: number }
  | { state: 'error'; file: ChangedFile; error: ReturnType<typeof problem>; staleSnapshot: boolean };

// Each masked response is independently limited to 1 MiB by the core.
const MAX_FILE_READS = 8;
const CACHE_LIFETIME_MS = 30_000;

@Component({
  selector: 'section[gwRunChanges]',
  imports: [GwDialog, GwDialogClose, GwIcon, GwRunDiff, GwRunFileList, GwToggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-changes-t' },
  templateUrl: './run-changes.html',
  styleUrl: './run-changes.css',
})
export class GwRunChanges implements OnChanges, OnDestroy {
  readonly run = input.required<Run>();
  readonly diff = input.required<RunDiff>();
  readonly refreshRequested = output<void>();
  private readonly api = inject(DevelopmentApi);
  private readonly dialog = viewChild.required<GwDialog>('fileDialog');
  private readonly reads = new Map<string, Promise<RunFileDiff>>();
  private expiryTimer?: ReturnType<typeof setTimeout>;
  protected readonly view = signal<FileView | null>(null);
  protected readonly repository = computed(() => {
    const run = this.run();
    const repos = run.repositories;
    if (repos && repos.length > 1) return `${repos.length} repositories`;
    return (run.folderDisplay ?? repos?.[0]?.folder ?? '').split(/[\\/]/).pop();
  });

  ngOnChanges(changes: SimpleChanges): void {
    const previous: RunDiff | undefined = changes['diff']?.previousValue;
    if (!previous) return;
    const current = this.diff();
    const sameSnapshot = current.treeSha && current.treeSha === previous.treeSha
      && current.runId === previous.runId && current.baseSha === previous.baseSha;
    if (!sameSnapshot) this.clearCache();
    const view = this.view();
    if (!view || (sameSnapshot && view.state !== 'refreshing')) return;
    const file = current.files.find(candidate => candidate.path === view.file.path);
    if (file && current.runId === previous.runId) {
      void this.readFile(file);
    } else {
      this.view.set(null);
      this.dialog().close();
    }
  }

  ngOnDestroy(): void {
    this.view.set(null);
    this.clearCache();
  }

  protected openFile(file: ChangedFile, opener: HTMLButtonElement): void {
    void this.readFile(file);
    this.dialog().openAfterRender(opener);
  }

  protected async readFile(file: ChangedFile): Promise<void> {
    const pending: FileView = { state: 'loading', file };
    this.view.set(pending);
    try {
      const result = await this.loadPatch(file.path);
      if (this.view() === pending) {
        this.view.set({
          state: 'ready', file: { ...result.file, patch: result.diff },
          truncated: result.truncated, masked: result.masked,
        });
      }
    } catch (e) {
      if (this.view() === pending) {
        const staleSnapshot = e instanceof ApiError && e.status === 409 && e.field === '/treeSha';
        this.view.set({ state: 'error', file, error: problem(e, 'The file diff didn’t load'), staleSnapshot });
      }
    }
  }

  protected refresh(file: ChangedFile): void {
    this.clearCache();
    this.view.set({ state: 'refreshing', file });
    this.refreshRequested.emit();
  }

  private loadPatch(path: string): Promise<RunFileDiff> {
    const { runId, treeSha } = this.diff();
    if (!treeSha) return this.api.runFileDiff(runId, path);
    const cached = this.reads.get(path);
    if (cached) {
      this.reads.delete(path);
      this.reads.set(path, cached);
      return cached;
    }
    if (this.expiryTimer === undefined) {
      this.expiryTimer = setTimeout(() => this.clearCache(), CACHE_LIFETIME_MS);
    }
    if (this.reads.size >= MAX_FILE_READS) this.reads.delete(this.reads.keys().next().value!);
    const request = this.api.runFileDiff(runId, path, treeSha);
    this.reads.set(path, request);
    void request.catch(() => {
      // An expired snapshot or lost access also invalidates its other cached patches.
      if (this.reads.get(path) === request) this.clearCache();
    });
    return request;
  }

  private clearCache(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.reads.clear();
  }
}
