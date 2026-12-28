import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../../kit/icons';
import { noPicks, type Metadata, type Picks, type TicketEdit } from './ticket-edit';
import { TicketFields } from './ticket-fields';
import { TicketFiles } from './ticket-files';
import { ticketIcons } from './ticket-icons';
import { TEXT_LIMIT, TicketText } from './ticket-text';
import { TicketsStore, type Issue } from './tickets-store';

/** Edits a ticket in the place where it is read. The buttons are in the header of the page. */
@Component({
  selector: 'div[gwTicketForm]',
  exportAs: 'gwTicketForm',
  imports: [FormsModule, NgTemplateOutlet, GwIcon, TicketFields, TicketFiles, TicketText],
  providers: [ticketIcons],
  templateUrl: './ticket-form.html',
  host: { class: 'studio-form' },
})
export class TicketForm {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly editor = viewChild.required(TicketText);
  protected readonly store = inject(TicketsStore);

  readonly edit = input.required<TicketEdit>();
  readonly disabled = input(false);
  readonly ready = output<void>();

  protected readonly issue = computed(() => this.edit().original());
  protected readonly tracker = computed(() => (this.issue().source === 'jira' ? 'Jira' : 'GitHub'));
  protected readonly place = computed(() => {
    const i = this.issue();
    const name = this.store.scopeName(i);
    return i.source === 'jira' && name !== i.scope ? i.scope + ' · ' + name : i.scope;
  });
  /** The names that the ticket shows stand in for the options until the tracker has sent them. */
  protected readonly fields = computed(() => {
    const metadata = this.edit().metadata();
    return metadata ? { metadata, values: this.edit().values() } : this.named(this.issue());
  });

  constructor() {
    afterNextRender(() => this.ready.emit());
  }

  private named(i: Issue): { metadata: Metadata; values: Picks } {
    const options = (names: string[]) => names.map((name) => ({ id: name, name }));
    const people = (i.assignees ?? []).map((name) => this.store.person(i, name).replace(/^@/, ''));
    if (i.source === 'jira' && !people.length) people.push('Unassigned');
    const sprint =
      i.sprints?.find((s) => s.state === 'active') ?? i.sprints?.find((s) => s.state === 'future');
    const { type, priority = '', milestone = '', labels = [], components = [] } = i;
    const versions = i.fixVersions ?? [];
    return {
      metadata: {
        types: options([type]),
        priorities: options(priority ? [priority] : []),
        milestones: options(milestone ? [milestone] : []),
        sprints: sprint ? [sprint] : [],
        assignees: options(people),
        labels: options(labels),
        newLabels: i.source === 'jira',
        components: options(components),
        versions: options(versions),
      },
      values: {
        ...noPicks(),
        type,
        priority,
        milestone,
        sprint: sprint ? String(sprint.id) : '',
        assignees: people,
        labels,
        components,
        versions,
      },
    };
  }

  /** Points at the first value that cannot be saved. */
  validate() {
    const title = this.host.querySelector<HTMLInputElement>('#summary')!;
    title.value = title.value.trim();
    this.edit().set({ title: title.value });
    title.setCustomValidity(
      title.value.length > title.maxLength ? `Use at most ${title.maxLength} characters.` : '',
    );
    if (!title.reportValidity() || !this.editor().validate()) return false;
    const description = this.edit().changes()?.description;
    if (typeof description !== 'string' || description.length <= TEXT_LIMIT) return true;
    this.editor().error.set('The description is too long.');
    this.host.querySelector<HTMLElement>('#description')?.focus();
    return false;
  }
}
