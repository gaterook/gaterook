import { Component, computed, inject, input, linkedSignal, model } from '@angular/core';
import { takeFiles } from '../attachments';
import { Files } from '../files';
import type { Attachment } from '../model';
import { Pictures } from '../pictures';
import type { Provider } from './tickets-store';

/** Collects the files that a ticket gets once it is saved. Its form hands over what the person pastes and drops there. */
@Component({
  selector: 'gw-ticket-files',
  exportAs: 'gwTicketFiles',
  imports: [Files],
  host: { class: 'gw-stack gw-stack--sm', '[hidden]': '!files().length && !error()' },
  template: `@if (files().length) {
      <gw-files removable [files]="shown()" [disabled]="disabled()" (removed)="remove($event)" />
      @if (source() === 'github') {
        <p class="gw-field__hint">
          GitHub takes files only on its own page. These stay in the workspace.
        </p>
      }
    }
    @if (error()) {
      <p role="alert" class="gw-field__error">{{ error() }}</p>
    }`,
})
export class TicketFiles {
  private readonly pictures = inject(Pictures);

  readonly files = model.required<readonly Attachment[]>();
  readonly source = input.required<Provider>();
  readonly disabled = input(false);
  /** Why a file stays away. Another ticket system can take it. */
  readonly error = linkedSignal({ source: () => this.source(), computation: () => '' });
  protected readonly shown = computed(() =>
    this.files().map(({ id, name, picture }) => ({
      id,
      name,
      picture: picture ? this.pictures.of(id) : undefined,
    })),
  );

  pick() {
    void this.add('context.pick');
  }
  /** The desktop has kept the files of the clipboard out of the text. */
  paste(e: ClipboardEvent) {
    if (e.defaultPrevented) void this.add('context.paste');
  }
  drag(e: DragEvent) {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  }
  drop(e: DragEvent) {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    void this.add('context.drop');
  }
  /** The desktop hands files over only while it still is the same event. */
  private async add(method: 'context.pick' | 'context.drop' | 'context.paste') {
    if (this.disabled()) return;
    if (this.source() === 'github') {
      this.error.set('GitHub takes files only on its own page.');
      return;
    }
    const before = this.files();
    const { files, error } = await takeFiles(method, before, true);
    const fresh = files.filter((file) => !before.some(({ id }) => id === file.id));
    // More can have come or gone in the meantime.
    this.files.update((now) => [
      ...now.map((file) => files.find(({ id }) => id === file.id) ?? file),
      ...fresh,
    ]);
    this.error.set(error);
  }
  protected remove(id: string) {
    this.files.update((files) => files.filter((file) => file.id !== id));
    this.error.set('');
  }
}
