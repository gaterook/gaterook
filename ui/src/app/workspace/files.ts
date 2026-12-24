import { Component, booleanAttribute, computed, input, output, signal } from '@angular/core';
import { GwIcon } from '../kit/icons';
import { fileIcon } from './file-view';
import {
  PictureTile,
  PictureViewer,
  type Picture,
  type PictureFile,
  type Viewing,
} from './pictures';

/** A file as the page shows it. */
export interface ShownFile {
  readonly id: string;
  readonly name: string;
  /** Its contents, where the page can show them. */
  readonly picture?: PictureFile;
}

/** The files of a ticket: first its pictures as tiles, then all others by their names. */
@Component({
  selector: 'gw-files',
  imports: [GwIcon, PictureTile, PictureViewer],
  preserveWhitespaces: false,
  template: `<ul class="gw-tag-list" aria-label="Attachments">
      @for (f of rows(); track f.id) {
        @if (f.picture && f.picture.src() !== null) {
          <li>
            <gw-picture [name]="f.name" [file]="f.picture" (view)="view(f)">
              @if (removable()) {
                <button
                  type="button"
                  class="gw-picture__remove"
                  [attr.aria-label]="'Remove ' + f.name"
                  [disabled]="disabled()"
                  (click)="removed.emit(f.id)"
                >
                  <svg lucideIcon="x" class="gw-icon"></svg>
                </button>
              }
            </gw-picture>
          </li>
        } @else {
          <li class="gw-tag">
            <svg [lucideIcon]="fileIcon(f.name)" class="gw-icon gw-icon--sm"></svg>
            <bdi class="gw-tag__label" [title]="f.name">{{ f.name }}</bdi>
            @if (removable()) {
              <button
                type="button"
                class="gw-tag__remove"
                [attr.aria-label]="'Remove ' + f.name"
                [disabled]="disabled()"
                (click)="removed.emit(f.id)"
              >
                <svg lucideIcon="x" class="gw-icon gw-icon--sm"></svg>
              </button>
            }
          </li>
        }
      }
    </ul>
    @if (viewing(); as v) {
      <gw-picture-viewer
        [pictures]="v.pictures"
        [start]="v.start"
        (closed)="viewing.set(undefined)"
      />
    }`,
})
export class Files {
  readonly files = input.required<readonly ShownFile[]>();
  readonly removable = input(false, { transform: booleanAttribute });
  readonly disabled = input(false);
  readonly removed = output<string>();

  protected readonly rows = computed(() => {
    const files = this.files();
    return [...files.filter((f) => f.picture), ...files.filter((f) => !f.picture)];
  });
  protected readonly fileIcon = fileIcon;
  protected readonly viewing = signal<Viewing | undefined>(undefined);

  protected view(file: ShownFile) {
    const shown = this.rows().filter((f): f is ShownFile & { picture: PictureFile } => !!f.picture);
    const pictures = shown.map((f): Picture => ({ name: f.name, file: f.picture }));
    this.viewing.set({ pictures, start: shown.findIndex((f) => f.id === file.id) });
  }
}
