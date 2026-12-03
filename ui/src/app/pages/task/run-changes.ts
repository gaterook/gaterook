import { ChangeDetectionStrategy, Component, computed, inject, input, signal, viewChild } from '@angular/core';
import { ChangedFile, DevelopmentApi, Run, RunDiff } from '../../core/api/development.api';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwToggle } from '../../kit/disclosure';
import { GwIcon } from '../../kit/icons';
import { problem } from '../tasks/trackers.data';
import { GwRunDiff } from './run-diff';
import { GwRunFileList } from './run-file-list';
import { FileDiff } from './task.data';

type FileView =
  | { state: 'loading'; file: ChangedFile }
  | { state: 'ready'; file: FileDiff; truncated: boolean; masked: number }
  | { state: 'error'; file: ChangedFile; error: ReturnType<typeof problem> };

@Component({
  selector: 'section[gwRunChanges]',
  imports: [GwDialog, GwDialogClose, GwIcon, GwRunDiff, GwRunFileList, GwToggle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-card', 'aria-labelledby': 'tk-changes-t' },
  templateUrl: './run-changes.html',
  styleUrl: './run-changes.css',
})
export class GwRunChanges {
  readonly run = input.required<Run>();
  readonly diff = input.required<RunDiff>();
  private readonly api = inject(DevelopmentApi);
  private readonly dialog = viewChild.required<GwDialog>('fileDialog');
  protected readonly view = signal<FileView | null>(null);
  protected readonly repository = computed(() => {
    const run = this.run();
    const repos = run.repositories;
    if (repos && repos.length > 1) return `${repos.length} repositories`;
    return (run.folderDisplay ?? repos?.[0]?.folder ?? '').split(/[\\/]/).pop();
  });

  protected openFile(file: ChangedFile, opener: HTMLButtonElement): void {
    void this.readFile(file);
    this.dialog().openAfterRender(opener);
  }

  protected async readFile(file: ChangedFile): Promise<void> {
    const runId = this.run().id;
    const pending: FileView = { state: 'loading', file };
    this.view.set(pending);
    try {
      const result = await this.api.runFileDiff(runId, file.path);
      if (this.view() === pending && this.run().id === runId) {
        this.view.set({
          state: 'ready', file: { ...result.file, patch: result.diff },
          truncated: result.truncated, masked: result.masked,
        });
      }
    } catch (e) {
      if (this.view() === pending && this.run().id === runId)
        this.view.set({ state: 'error', file, error: problem(e, 'The file diff didn’t load') });
    }
  }
}
