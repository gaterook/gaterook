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
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ticketIcons } from './ticket-icons';
import { formats, formatted, Format } from './ticket-editor';
import { request } from '../client';
import { Binding, Issue, Option, Provider, TicketsStore, failure, hasError } from './tickets-store';

interface Metadata {
  types?: Option[];
  priorities?: Option[];
  assignees?: Option[];
  labels?: Option[];
  milestones?: Option[];
  versions?: Option[];
  components?: Option[];
  sprints?: Option[];
}
const blankFields = () => ({
  type: '',
  priority: '',
  milestone: '',
  sprint: '',
  labels: [] as string[],
  assignees: [] as string[],
  components: [] as string[],
  versions: [] as string[],
});

interface Property {
  key: keyof ReturnType<typeof blankFields>;
  label: string;
  icon: string;
  options: Option[];
  multi: boolean;
}
@Component({
  selector: 'gw-new-ticket',
  imports: [FormsModule, GwDialog, GwIcon, GwMenu, GwMenuTrigger],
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
  readonly formats = formats;
  readonly properties = computed(() => {
    const m = this.metadata();
    if (!m) return [];
    const list: Property[] = [];
    function add(
      key: Property['key'],
      label: string,
      icon: string,
      values: Option[] | undefined,
      multi = false,
      initial?: string,
    ) {
      if (values?.length || initial)
        list.push({
          key,
          label,
          icon,
          multi,
          options: [...(initial ? [{ id: '', name: initial }] : []), ...(values ?? [])],
        });
    }
    if (this.selected() === 'jira') {
      add('type', 'Type', 'square-check', m.types);
      add('assignees', 'Assignee', 'user-round', m.assignees, false, 'Automatic');
      if (this.simulated()) add('sprint', 'Sprint', 'calendar-days', m.sprints, false, 'Backlog');
      add('priority', 'Priority', 'equal', m.priorities, false, 'Default');
      add('components', 'Components', 'component', m.components, true);
      add('versions', 'Fix versions', 'tag', m.versions, true);
    } else {
      add('labels', 'Labels', 'tags', m.labels, true);
      add('assignees', 'Assignees', 'users-round', m.assignees, true);
      add('milestone', 'Milestone', 'milestone', m.milestones, false, 'No milestone');
    }
    return list;
  });
  url = '';
  link = false;
  isSelected(p: Property, id: string) {
    const field = this.fields[p.key];
    return typeof field === 'string'
      ? field === id
      : p.multi
        ? field.includes(id)
        : (field[0] ?? '') === id;
  }
  label(p: Property) {
    return (
      p.options
        .filter((o) => this.isSelected(p, o.id))
        .map((o) => o.name)
        .join(', ') || 'None'
    );
  }
  marker(p: Property) {
    const value = this.label(p);
    if (p.key === 'type' && value === 'Bug') return 'bug';
    if (p.key === 'type' && value === 'Story') return 'bookmark';
    return p.icon;
  }
  pick(p: Property, id: string) {
    if (this.saving() || !p.options.some((o) => o.id === id)) return;
    const key = p.key;
    if (key === 'type' || key === 'priority' || key === 'milestone' || key === 'sprint')
      this.fields[key] = id;
    else if (!p.multi) this.fields[key] = id ? [id] : [];
    else
      this.fields[key] = this.fields[key].includes(id)
        ? this.fields[key].filter((v) => v !== id)
        : [...this.fields[key], id];
  }
  format(input: HTMLTextAreaElement, kind: Format) {
    if (this.saving() || (this.selected() !== 'github' && !this.simulated())) return;
    if (kind === 'link' && !this.link) {
      this.link = true;
      setTimeout(() =>
        this.dialog().element.querySelector<HTMLInputElement>('input[type=url]')?.focus(),
      );
      return;
    }
    const start = input.selectionStart,
      end = input.selectionEnd;
    const value = formatted(kind, this.body.slice(start, end), this.url);
    if (!value || (start === end && kind !== 'link')) {
      this.error.set(
        kind === 'link'
          ? 'Enter an absolute HTTP or HTTPS link without credentials.'
          : 'Select text to format.',
      );
      return;
    }
    if (this.body.length + value.length - (end - start) > 32000) {
      this.error.set('The description is too long.');
      return;
    }
    input.setRangeText(value, start, end, 'end');
    this.body = input.value;
    this.link = false;
    this.url = '';
    this.error.set('');
    input.focus();
  }
  // The isolated visual preview can count screenshot placeholders. It never loads,
  // stores or transfers image contents, local paths or clipboard text.
  readonly screenshots = signal(0);
  previewImage(event?: DragEvent | ClipboardEvent) {
    if (!this.simulated() || this.selected() !== 'jira' || this.saving()) return;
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
  private revision = 0;
  scope = '';
  fields = blankFields();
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
    this.screenshots.set(0);
    this.link = false;
    this.url = '';
    void this.destination(provider.scopes[0]);
  }
  async destination(scope: string) {
    this.scope = scope;
    const rev = ++this.revision;
    this.loading.set(true);
    this.error.set('');
    this.metadata.set(undefined);
    this.fields = blankFields();
    try {
      const meta = await request<Metadata>('issue.fields', { id: this.binding()?.id, scope });
      if (rev !== this.revision) return;
      this.fields.type =
        meta.types?.find((t) => t.name === 'Task')?.id ?? meta.types?.[0]?.id ?? '';
      this.fields.priority = meta.priorities?.find((t) => t.name === 'Medium')?.id ?? '';
      this.metadata.set(meta);
    } catch (e) {
      if (rev === this.revision) this.error.set(failure(e));
    } finally {
      if (rev === this.revision) this.loading.set(false);
    }
  }
  async create() {
    if (this.link || !this.metadata() || this.saving() || this.uncertain()) return;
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
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const { sprint, ...fields } = this.fields;
      const preview =
        this.simulated() && this.selected() === 'jira'
          ? { preview: { sprint, screenshots: this.screenshots() } }
          : {};
      const issue = await request<Issue>('issue.create', {
        id: this.binding()?.id,
        scope: this.scope,
        title: this.summary.trim(),
        description: this.body,
        ...fields,
        ...preview,
      });
      this.store.changed();
      if (this.another) {
        this.notice.set('Created ' + issue.key);
        this.summary = '';
        this.body = '';
        this.screenshots.set(0);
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
