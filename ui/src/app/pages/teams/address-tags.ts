import { ChangeDetectionStrategy, Component, input, model, signal } from '@angular/core';
import { GwIcon } from '../../kit/icons';

/** What separates addresses as they are typed or pasted: spaces, line breaks, commas and semicolons. */
const SEPARATOR = /[\s,;]+/;

/** The addresses in what a person typed or pasted: separated by spaces, commas or semicolons, once each. */
export function addresses(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(SEPARATOR)) {
    const a = raw.trim().replace(/^<|>$/g, '');
    const key = a.toLowerCase();
    if (a.length > 0 && !seen.has(key)) {
      seen.add(key);
      out.push(a);
    }
  }
  return out;
}

/** The part of an address after `@`, lowercased, or `''`. */
export function domainOf(address: string | null | undefined): string {
  const at = address ? address.lastIndexOf('@') : -1;
  return at >= 0 ? address!.slice(at + 1).toLowerCase() : '';
}

/**
 * Email addresses entered one by one, as removable tags (the kit's searchable-values field, `gw-input-group--picker`):
 * Enter, a comma, a semicolon or a space after an address enters it, and so does leaving the field. A pasted list is
 * entered at once. An address entered twice stays one tag. Backspace in the empty field takes the last tag back into
 * the field, to change it. The field checks nothing itself: the addresses its error names come back as `flagged`.
 */
@Component({
  selector: 'gw-address-tags',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: block; min-width: 0; }
    /* The kit's picker ends in its chevron button; without one, the tags keep the same inset on both sides. */
    .gw-input-group--picker { padding-inline-end: var(--gw-space-3); }
    .gw-input-group--picker:has(.gw-input[aria-invalid="true"]) { border-color: var(--gw-color-danger-fg); }
  `],
  template: `
    <div class="gw-input-group gw-input-group--picker">
      <svg lucideIcon="mail" class="gw-icon gw-icon--sm"></svg>
      <div class="gw-input-group__values">
        <ul class="gw-tag-list" [attr.aria-label]="listLabel()">
          @for (address of addresses(); track address) {
            @let wrong = isFlagged(address);
            <li class="gw-tag" [class.gw-tag--danger]="wrong">@if (wrong) {<svg lucideIcon="circle-alert" class="gw-icon"></svg>}<span class="gw-tag__label">{{ address }}</span><button class="gw-tag__remove" type="button" [attr.aria-label]="'Remove ' + address" [attr.aria-describedby]="wrong ? errorId() || null : null" (click)="remove(address, field)"><svg lucideIcon="x" class="gw-icon"></svg></button></li>
          }
        </ul>
        <input #field class="gw-input" type="text" [id]="fieldId()" autocomplete="off" autocapitalize="none" spellcheck="false"
          enterkeyhint="enter" [attr.autofocus]="autofocus() ? '' : null" [placeholder]="addresses().length ? '' : placeholder()"
          [value]="draft()" [attr.aria-invalid]="invalid() ? 'true' : null" [attr.aria-describedby]="describedBy() || null"
          (input)="typed(field, $event)" (compositionend)="typed(field)" (keydown)="keydown($event, field)" (paste)="paste($event, field)"
          (blur)="enterTyped(field)">
      </div>
    </div>
    <span class="gw-sr-only" role="status">{{ said() }}</span>
  `,
})
export class AddressTags {
  /** The id of the text field, which the field's label names. */
  readonly fieldId = input.required<string>();
  /** The addresses entered, each once, in the order they were entered. */
  readonly addresses = model.required<readonly string[]>();
  /** What is typed after them, not entered yet. */
  readonly draft = model('');
  /** The tags to show as wrong: the addresses the field's error names. */
  readonly flagged = input<readonly string[]>([]);
  /** The id of the error that names the flagged addresses, which their Remove buttons point to. */
  readonly errorId = input('');
  readonly invalid = input(false);
  readonly describedBy = input('');
  readonly placeholder = input('');
  readonly autofocus = input(false);
  /** The accessible name of the list of tags. */
  readonly listLabel = input('Addresses');
  /** What a screen reader hears after a tag was entered or removed. */
  protected readonly said = signal('');

  protected isFlagged(address: string): boolean {
    const key = address.toLowerCase();
    return this.flagged().some((a) => a.toLowerCase() === key);
  }

  /**
   * Enters what is typed before the last separator; what follows it stays in the field. While an input method composes
   * text, a space may be part of it: the field waits until the composition ends.
   */
  protected typed(field: HTMLInputElement, event?: Event): void {
    if ((event as InputEvent | undefined)?.isComposing) {
      this.draft.set(field.value);
      return;
    }
    const pieces = field.value.split(SEPARATOR);
    const rest = pieces.pop() ?? '';
    if (pieces.length > 0) {
      this.enter(pieces.join(' '));
      field.value = rest;
    }
    this.draft.set(rest);
  }

  /** Enters everything typed in the field. */
  protected enterTyped(field: HTMLInputElement): void {
    if (!field.value.trim()) return;
    this.enter(field.value);
    field.value = '';
    this.draft.set('');
  }

  protected keydown(event: KeyboardEvent, field: HTMLInputElement): void {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Enter' && field.value.trim()) {
      // Enter enters the address; only an empty field leaves Enter to the form.
      event.preventDefault();
      this.enterTyped(field);
    } else if (event.key === 'Backspace' && !field.value && this.addresses().length > 0) {
      event.preventDefault();
      const last = this.addresses().at(-1)!;
      this.addresses.update((list) => list.slice(0, -1));
      field.value = last;
      this.draft.set(last);
      this.said.set(`${last} is back in the field.`);
    }
  }

  /** A pasted list is entered at once; a single address is pasted into the field like typing. */
  protected paste(event: ClipboardEvent, field: HTMLInputElement): void {
    const text = event.clipboardData?.getData('text') ?? '';
    if (!SEPARATOR.test(text.trim())) return;
    event.preventDefault();
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    this.enter(field.value.slice(0, start) + text + field.value.slice(end));
    field.value = '';
    this.draft.set('');
  }

  protected remove(address: string, field: HTMLInputElement): void {
    this.addresses.update((list) => list.filter((a) => a !== address));
    this.said.set(`${address} removed.`);
    field.focus();
  }

  private enter(text: string): void {
    const known = new Set(this.addresses().map((a) => a.toLowerCase()));
    const added = addresses(text).filter((a) => !known.has(a.toLowerCase()));
    if (added.length === 0) return;
    this.addresses.update((list) => [...list, ...added]);
    this.said.set(added.length === 1 ? `${added[0]} entered.` : `${added.length} addresses entered.`);
  }
}
