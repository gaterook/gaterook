import { ChangeDetectionStrategy, Component, ElementRef, computed, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { ChangedFile } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwSearchClearButton } from '../../kit/search';
import { matchingFiles } from './task.data';

const FILES_PER_BATCH = 100;
// A short list reads at a glance; a long one keeps its search.
const SEARCH_ABOVE = 10;

@Component({
  selector: 'gw-run-file-list',
  imports: [GwIcon, GwSearchClearButton],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './run-file-list.html',
  styleUrl: './run-file-list.css',
})
export class GwRunFileList {
  readonly files = input.required<readonly ChangedFile[]>();
  /** In the file dialog, show results while searching and keep the dialog open on selection. */
  readonly picker = input(false);
  readonly picked = output<{ file: ChangedFile; opener: HTMLButtonElement }>();
  protected readonly resultsId = computed(() => this.picker() ? 'tk-file-matches' : 'tk-change-results');
  protected readonly searchable = computed(() => this.picker() || this.files().length > SEARCH_ABOVE);
  protected readonly query = signal('');
  private readonly search = viewChild<ElementRef<HTMLInputElement>>('search');
  private readonly limit = linkedSignal({ source: this.query, computation: () => FILES_PER_BATCH });
  protected readonly matches = computed(() => matchingFiles(this.files(), this.query()));
  protected readonly visible = computed(() => this.matches().slice(0, this.limit()));

  protected showMore(): void {
    this.limit.update(n => n + FILES_PER_BATCH);
  }

  protected choose(file: ChangedFile, opener: HTMLButtonElement): void {
    if (this.picker()) {
      this.query.set('');
      this.search()?.nativeElement.focus();
    }
    this.picked.emit({ file, opener });
  }
}
