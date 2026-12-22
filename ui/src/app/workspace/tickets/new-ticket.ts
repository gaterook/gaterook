import {
  Component,
  afterNextRender,
  computed,
  effect,
  untracked,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { request } from '../client';
import { noPicks, type Metadata, type Picks } from './ticket-edit';
import { TicketFields } from './ticket-fields';
import { ticketIcons } from './ticket-icons';
import { TicketText } from './ticket-text';
import { Binding, Issue, Provider, TicketsStore, failure, hasError } from './tickets-store';

@Component({
  selector: 'gw-new-ticket',
  imports: [FormsModule, GwDialog, GwIcon, TicketFields, TicketText],
  providers: [ticketIcons],
  templateUrl: './new-ticket.html',
})
export class NewTicket {
  readonly store = inject(TicketsStore);
  readonly openTicket = output<string>();
  readonly settings = output<void>();
  readonly dismiss = output<void>();
  readonly simulated = input(false);
  readonly title = input('');
  readonly description = input('');
  readonly dialog = viewChild.required(GwDialog);
  readonly editor = viewChild(TicketText);
  readonly selected = signal<Provider>('jira');
  readonly binding = computed(() =>
    this.store.bindings().find((b) => b.provider === this.selected()),
  );
  readonly error = signal('');
  readonly notice = signal('');
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly uncertain = signal(false);
  readonly metadata = signal<Metadata | undefined>(undefined);
  readonly fields = signal(noPicks());
  private revision = 0;
  scope = '';
  summary = '';
  body = '';
  another = false;
  constructor() {
    effect(() => {
      const options = this.store.bindings();
      const chosen = options.find((b) => b.provider === this.store.preferred()) ?? options[0];
      if (chosen) untracked(() => this.switchProvider(chosen));
    });
    afterNextRender(() => {
      this.summary = this.title();
      this.body = this.description();
      this.dialog().open();
      if (!this.store.ready()) void this.store.refresh();
    });
  }
  switchProvider(provider: Binding) {
    this.selected.set(provider.provider);
    this.editor()?.screenshots.set(0);
    this.editor()?.unlink();
    void this.destination(provider.scopes[0]);
  }
  pick(change: Partial<Picks>) {
    this.fields.update((fields) => ({ ...fields, ...change }));
  }
  async destination(scope: string) {
    this.scope = scope;
    const rev = ++this.revision;
    this.loading.set(true);
    this.error.set('');
    this.metadata.set(undefined);
    this.fields.set(noPicks());
    try {
      const meta = await request<Metadata>('issue.fields', { id: this.binding()?.id, scope });
      if (rev !== this.revision) return;
      this.pick({
        type: meta.types?.find((t) => t.name === 'Task')?.id ?? meta.types?.[0]?.id ?? '',
        priority: meta.priorities?.find((t) => t.name === 'Medium')?.id ?? '',
      });
      this.metadata.set(meta);
    } catch (e) {
      if (rev === this.revision) this.error.set(failure(e));
    } finally {
      if (rev === this.revision) this.loading.set(false);
    }
  }
  async create() {
    const editor = this.editor();
    if (!editor || !this.metadata() || this.saving() || this.uncertain()) return;
    if (!this.summary.trim()) {
      this.summary = '';
      const field = this.dialog().element.querySelector<HTMLInputElement>('#summary');
      if (field) {
        field.value = '';
        field.focus();
        field.reportValidity();
      }
      return;
    }
    if (!editor.validate()) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const issue = await request<Issue>('issue.create', {
        id: this.binding()?.id,
        scope: this.scope,
        title: this.summary.trim(),
        description: this.body,
        ...this.fields(),
        ...(editor.pictures() ? { preview: { screenshots: editor.screenshots() } } : {}),
      });
      this.store.changed();
      if (this.another) {
        this.notice.set('Created ' + issue.key);
        this.summary = '';
        this.body = '';
        editor.screenshots.set(0);
        this.dialog().element.querySelector<HTMLInputElement>('#summary')?.focus();
      } else {
        this.dialog().close('created');
        this.openTicket.emit(issue.id);
      }
    } catch (e) {
      this.error.set(failure(e));
      if (hasError(e, 'OUTCOME_UNKNOWN')) this.uncertain.set(true);
    } finally {
      this.saving.set(false);
    }
  }
}
