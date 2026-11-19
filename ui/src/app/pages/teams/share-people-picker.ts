import { ChangeDetectionStrategy, Component, ElementRef, computed, input, linkedSignal, model, signal, viewChild } from '@angular/core';
import { OrgPerson } from '../../core/api/teams.api';

/** The name or partial email at the caret. Complete addresses on either side can also be space-separated. */
function recipientRange(text: string, start: number, end: number): { start: number; end: number; query: string } {
  const left = text.slice(0, start).split(/[,;\n]/).at(-1) ?? '';
  const right = text.slice(end).split(/[,;\n]/, 1)[0];
  const before = left.replace(/^.*\S@\S+\s+/, '').trimStart();
  const after = right.replace(/\s+\S*@.*$/, '').trimEnd();
  const from = start - before.length;
  const to = end + after.length;
  return { start: from, end: to, query: text.slice(from, to).trim().toLowerCase() };
}

@Component({
  selector: 'gw-share-people-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: block; }
    .gw-menu { position: static; width: 100%; min-width: 0; max-height: min(12rem, 35vh); margin-block-start: var(--gw-space-1); }
  `],
  template: `
    <textarea #field class="gw-textarea gw-textarea--wrap" id="tm-share-people" rows="2" spellcheck="false"
      autocapitalize="off" autocomplete="off" placeholder="Search members or enter email addresses" [value]="value()"
      aria-autocomplete="list" aria-haspopup="listbox" aria-controls="tm-share-members" [attr.aria-activedescendant]="activeId()"
      [attr.aria-invalid]="invalid() ? 'true' : null" [attr.aria-describedby]="describedBy()"
      (focus)="open(field)" (click)="open(field)" (select)="readCaret(field)" (blur)="close()"
      (input)="value.set(field.value); open(field)" (keyup)="readCaret(field)" (keydown)="keydown($event, field)"></textarea>
    <span class="gw-sr-only" role="status">@if (expanded()) { {{ options().length }} matching {{ options().length === 1 ? 'member' : 'members' }}. Use arrow keys to choose. }</span>
    <div #panel id="tm-share-members" class="gw-menu" role="listbox" aria-label="Matching members" [hidden]="!expanded()">
      @for (person of options(); track person.id; let i = $index) {
        <button type="button" class="gw-menu__item" role="option" tabindex="-1" [id]="'tm-share-member-' + i"
          [class.gw-menu__item--active]="i === active()" [attr.aria-selected]="i === active()"
          (mousedown)="$event.preventDefault()" (click)="choose(person, field)">
          <span class="gw-menu__label">{{ person.name || person.email }}
            @if (person.name && person.name !== person.email) { <span class="gw-fg-muted">{{ person.email }}</span> }
          </span>
        </button>
      }
    </div>
  `,
})
export class SharePeoplePicker {
  readonly value = model.required<string>();
  readonly members = input.required<readonly OrgPerson[]>();
  readonly selected = input.required<readonly string[]>();
  readonly invalid = input(false);
  readonly describedBy = input.required<string>();
  private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
  private readonly requested = signal(false);
  private readonly caret = signal({ start: 0, end: 0 }, { equal: (a, b) => a.start === b.start && a.end === b.end });
  private readonly range = computed(() => recipientRange(this.value(), this.caret().start, this.caret().end));
  protected readonly options = computed(() => {
    const query = this.range().query;
    const selected = new Set(this.selected().map((a) => a.toLowerCase()));
    return this.members().filter((p) => !selected.has(p.email.toLowerCase())
      && (p.name.toLowerCase().includes(query) || p.email.toLowerCase().includes(query)));
  });
  protected readonly active = linkedSignal(() => { this.options(); return -1; });
  protected readonly expanded = computed(() => this.requested() && this.options().length > 0);
  protected readonly activeId = computed(() => this.expanded() && this.active() >= 0 ? 'tm-share-member-' + this.active() : null);

  protected readCaret(field: HTMLTextAreaElement): void {
    this.caret.set({ start: field.selectionStart, end: field.selectionEnd });
  }

  protected open(field: HTMLTextAreaElement): void {
    this.readCaret(field);
    this.requested.set(true);
  }

  protected close(): void {
    this.requested.set(false);
    this.active.set(-1);
  }

  protected choose(person: OrgPerson, field: HTMLTextAreaElement): void {
    if (!this.options().some((p) => p.id === person.id)) return;
    const { start, end } = this.range();
    const tail = field.value.slice(end);
    const inserted = person.email + (tail ? '' : ', ');
    field.setRangeText(inserted, start, end, 'end');
    this.value.set(field.value);
    this.readCaret(field);
    field.focus();
    this.close();
  }

  protected keydown(event: KeyboardEvent, field: HTMLTextAreaElement): void {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape' && this.expanded()) {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    const options = this.options();
    if (!options.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.open(field);
      const i = this.active();
      const next = event.key === 'ArrowDown' ? (i + 1) % options.length : (i <= 0 ? options.length : i) - 1;
      this.active.set(next);
      this.panel()?.nativeElement.querySelectorAll<HTMLElement>('[role="option"]')[next]?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter' && this.requested() && this.active() >= 0) {
      event.preventDefault();
      this.choose(options[this.active()], field);
    }
  }
}
