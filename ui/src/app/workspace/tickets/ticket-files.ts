import {
  Component,
  booleanAttribute,
  computed,
  inject,
  input,
  linkedSignal,
  model,
} from '@angular/core';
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
      @if (source() === 'github' && !drafting()) {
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
  /** An AI app reads the files for its draft, so they are of use to a ticket that cannot take them as well. */
  readonly drafting = input(false, { transform: booleanAttribute });
  /** Why a file stays away. Another ticket system can take it. */
  readonly error = linkedSignal({ source: () => this.source(), computation: () => '' });
  protected readonly shown = computed(() =>
    this.files().map(({ id, name, picture }) => ({
      id,
      name,
      picture: picture ? this.pictures.of(id) : undefined,
    })),
  );

  /** The files on their way, and whether all of them got here. */
  private adding?: Promise<boolean>;
  /** Waits for the files that the person has just added. One that stays away has its reason on the page. */
  settled() {
    return this.adding ?? Promise.resolve(true);
  }

  pick() {
    this.add('context.pick');
  }
  /** The desktop has kept the files of the clipboard out of the text. */
  paste(e: ClipboardEvent) {
    if (e.defaultPrevented) this.add('context.paste');
  }
  drag(e: DragEvent) {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  }
  drop(e: DragEvent) {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    this.add('context.drop');
  }
  private add(method: Parameters<typeof takeFiles>[0]) {
    const adding = Promise.all([this.settled(), this.take(method)]).then(
      (all) => !all.includes(false),
    );
    this.adding = adding;
    void adding.then(() => {
      if (this.adding === adding) this.adding = undefined;
    });
  }
  /** The desktop hands files over only while it still is the same event. */
  private async take(method: Parameters<typeof takeFiles>[0]) {
    if (this.disabled()) return true;
    const github = this.source() === 'github';
    if (github && !this.drafting()) {
      this.error.set('GitHub takes files only on its own page.');
      return false;
    }
    const before = this.files();
    const { files, error } = await takeFiles(method, before, !github);
    const fresh = files.filter((file) => !before.some(({ id }) => id === file.id));
    // More can have come or gone in the meantime.
    this.files.update((now) => [
      ...now.map((file) => files.find(({ id }) => id === file.id) ?? file),
      ...fresh,
    ]);
    this.error.set(error);
    return !error;
  }
  protected remove(id: string) {
    this.files.update((files) => files.filter((file) => file.id !== id));
    this.error.set('');
  }
}
