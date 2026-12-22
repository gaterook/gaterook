import {
  Component,
  ElementRef,
  booleanAttribute,
  computed,
  inject,
  input,
  model,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../../kit/icons';
import { formats, formatted, type Format } from './ticket-editor';
import type { Provider } from './tickets-store';

/** The most characters that a description can have. */
export const TEXT_LIMIT = 32000;

/** The description of a ticket. A new ticket and an edit of one share this editor. */
@Component({
  selector: 'div[gwTicketText]',
  imports: [FormsModule, GwIcon],
  templateUrl: './ticket-text.html',
  host: { id: 'ticket-editor', class: 'gw-stack gw-stack--sm' },
})
export class TicketText {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly editor = viewChild.required<ElementRef<HTMLTextAreaElement>>('editor');

  readonly source = input.required<Provider>();
  readonly text = model.required<string>();
  readonly disabled = input(false);
  readonly simulated = input(false);
  readonly existing = input(false, { transform: booleanAttribute });
  /** The Jira description has formatting that this editor does not show. */
  readonly kept = input(false);

  readonly limit = TEXT_LIMIT;
  readonly formats = formats;
  readonly error = signal('');
  readonly link = signal(false);
  url = '';

  readonly hint = computed(() => {
    if (this.source() === 'github')
      return this.existing()
        ? 'Add screenshots on GitHub.'
        : 'Add screenshots on GitHub after creating the ticket.';
    if (this.simulated()) return 'Paste or drop screenshots into the description.';
    return this.kept()
      ? 'Paragraphs that you change lose their formatting. The others keep it.'
      : 'Enter plain text. Only lists keep their formatting in Jira.';
  });

  /** Jira gets plain text in which only lists have a form of their own. */
  offers(kind: Format) {
    return (
      this.source() === 'github' || this.simulated() || kind === 'list' || kind === 'list-ordered'
    );
  }
  format(kind: Format) {
    if (this.disabled() || !this.offers(kind)) return;
    if (kind === 'link' && !this.link()) {
      this.link.set(true);
      setTimeout(() => this.host.querySelector<HTMLInputElement>('input[type=url]')?.focus());
      return;
    }
    const input = this.editor().nativeElement;
    const { selectionStart: start, selectionEnd: end } = input;
    const text = this.text();
    const value = formatted(kind, text.slice(start, end), this.url);
    if (!value || (start === end && kind !== 'link')) {
      this.error.set(
        kind === 'link'
          ? 'Enter an absolute HTTP or HTTPS link without credentials.'
          : 'Select text to format.',
      );
      return;
    }
    if (text.length + value.length - (end - start) > TEXT_LIMIT) {
      this.error.set('The description is too long.');
      return;
    }
    input.setRangeText(value, start, end, 'end');
    this.text.set(input.value);
    this.unlink();
    input.focus();
  }
  unlink() {
    this.link.set(false);
    this.url = '';
    this.error.set('');
  }

  // The isolated visual preview can count screenshot placeholders. It never loads,
  // stores or transfers image contents, local paths or clipboard text.
  readonly screenshots = signal(0);
  readonly pictures = computed(() => this.simulated() && this.source() === 'jira');
  previewImage(event?: DragEvent | ClipboardEvent) {
    if (!this.pictures() || this.disabled()) return;
    let n = 1;
    if (event) {
      const transfer = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
      if (!transfer?.types.includes('Files')) return;
      event.preventDefault();
      n = Array.from(transfer.items).filter((f) =>
        /^image\/(png|jpeg|gif|webp)$/.test(f.type),
      ).length;
    }
    if (n < 1) {
      this.error.set('Choose a PNG, JPEG, GIF or WebP image.');
      return;
    }
    this.error.set('');
    this.screenshots.update((current) => current + n);
  }

  /** An unfinished link has to be applied or cancelled before the text can be sent. */
  validate() {
    if (this.link()) this.host.querySelector<HTMLInputElement>('input[type=url]')?.focus();
    return !this.link();
  }
}
