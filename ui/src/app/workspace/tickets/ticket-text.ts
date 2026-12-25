import {
  Component,
  ElementRef,
  booleanAttribute,
  computed,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { formats, formatted, mediaMarkdown, type Format } from './ticket-editor';
import type { Provider, TicketFile } from './tickets-store';

/** The most characters that a description can have. */
export const TEXT_LIMIT = 32000;

/** The description or comment editor of a ticket. New tickets, edits, and comments share this editor. */
@Component({
  selector: 'div[gwTicketText]',
  imports: [FormsModule, GwIcon, GwMenu, GwMenuTrigger],
  templateUrl: './ticket-text.html',
  host: { '[attr.id]': 'hostId()', class: 'gw-stack gw-stack--sm' },
})
export class TicketText {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly editor = viewChild.required<ElementRef<HTMLTextAreaElement>>('editor');

  readonly source = input.required<Provider>();
  readonly text = model.required<string>();
  readonly disabled = input(false);
  readonly existing = input(false, { transform: booleanAttribute });
  /** The Jira description has non-Markdown ADF formatting that this editor does not show. */
  readonly kept = input(false);
  /** Existing attachments on the Jira ticket that can be embedded inline in descriptions or comments. */
  readonly attachments = input<readonly TicketFile[]>([]);
  /** Whether the toolbar shows the Attach files button (disabled in comments where attachments live on the ticket). */
  readonly attachable = input(true);
  readonly hostId = input<string | null>('ticket-editor');
  readonly inputId = input('description');
  readonly inputName = input<string | null>(null);
  readonly rows = input(4);
  readonly maxLength = input(TEXT_LIMIT);
  readonly placeholder = input('Describe the task…');
  readonly toolbarLabel = input('Format description');
  readonly describedBy = input('');
  readonly required = input(false, { transform: booleanAttribute });

  /** The person wants to pick files for the ticket. */
  readonly attach = output<void>();
  /** Forwarded keydown events from the textarea (e.g. Ctrl/Cmd+Enter in comments). */
  readonly editorKeydown = output<KeyboardEvent>();

  /** Both Jira and GitHub offer rich Markdown formatting; Jira also offers Info panels. */
  readonly formats = computed(() =>
    formats.filter(([, kind]) => this.source() === 'jira' || kind !== 'info'),
  );
  readonly error = signal('');
  readonly link = signal(false);
  url = '';

  readonly hint = computed(() => {
    if (!this.attachable()) return '';
    if (this.source() === 'github')
      return this.existing()
        ? 'Add files on GitHub.'
        : 'Add files on GitHub after creating the ticket.';
    return this.kept()
      ? 'Paragraphs that you change lose their formatting. The others keep it.'
      : '';
  });

  readonly ariaDescribedBy = computed(() => {
    const parts: string[] = [];
    if (this.describedBy()) parts.push(this.describedBy());
    if (this.hint()) parts.push('description-hint');
    return parts.join(' ') || null;
  });

  format(kind: Format) {
    if (this.disabled()) return;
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
    if (text.length + value.length - (end - start) > this.maxLength()) {
      this.error.set('The description is too long.');
      return;
    }
    input.setRangeText(value, start, end, 'end');
    this.text.set(input.value);
    this.unlink();
    input.focus();
  }

  insertMedia(fileId: string) {
    if (this.disabled()) return;
    const file = this.attachments().find((f) => f.id === fileId);
    if (!file) return;
    const input = this.editor().nativeElement;
    const { selectionStart: start, selectionEnd: end } = input;
    const text = this.text();
    const snippet = mediaMarkdown(file.id, file.name);
    const before = start > 0 && text[start - 1] !== '\n' ? '\n' : '';
    const after = end < text.length && text[end] !== '\n' ? '\n' : '';
    const value = before + snippet + after;
    if (text.length + value.length - (end - start) > this.maxLength()) {
      this.error.set('The description is too long.');
      return;
    }
    input.setRangeText(value, start, end, 'end');
    this.text.set(input.value);
    this.error.set('');
    input.focus();
  }

  unlink() {
    this.link.set(false);
    this.url = '';
    this.error.set('');
  }

  /** An unfinished link has to be applied or cancelled before the text can be sent. */
  validate() {
    if (this.link()) this.host.querySelector<HTMLInputElement>('input[type=url]')?.focus();
    return !this.link();
  }
}
