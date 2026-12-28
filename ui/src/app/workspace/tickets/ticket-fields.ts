import { Component, booleanAttribute, computed, input, output } from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { LabelMenu } from './label-menu';
import type { Metadata, Picks } from './ticket-edit';
import { typeIcons } from './ticket-icons';
import type { Option, Provider } from './tickets-store';

const priorities: Record<string, string> = {
  Highest: 'chevrons-up',
  High: 'chevron-up',
  Medium: 'equal',
  Low: 'chevron-down',
  Lowest: 'chevrons-down',
};

export interface Property {
  key: keyof Picks;
  label: string;
  icon: string;
  options: (Option & { hint?: string })[];
  multi: boolean;
  /** The glyph of each value, for fields whose values have one. */
  icons?: Record<string, string>;
}

/** The menus beside the text of a ticket. A new ticket and an edit of one share them. */
@Component({
  selector: 'section[gwTicketFields]',
  imports: [GwIcon, GwMenu, GwMenuTrigger, LabelMenu],
  templateUrl: './ticket-fields.html',
  host: { id: 'ticket-properties', 'aria-label': 'Ticket details' },
})
export class TicketFields {
  readonly source = input.required<Provider>();
  readonly metadata = input<Metadata>();
  readonly values = input.required<Picks>();
  /** Values that somebody else saved in the meantime. */
  readonly theirs = input<Partial<Picks>>({});
  readonly disabled = input(false);
  /** Leaves a value out where the tracker has a default for new tickets. */
  readonly creating = input(false, { transform: booleanAttribute });
  readonly changed = output<Partial<Picks>>();

  readonly properties = computed(() => {
    const m = this.metadata();
    if (!m) return [];
    const list: Property[] = [];
    const add = (
      key: Property['key'],
      label: string,
      icon: string,
      values: Property['options'] | undefined,
      { none = '', multi = false, icons }: { none?: string } & Partial<Property> = {},
    ) => {
      if (values?.length || key === 'sprint' || (key === 'labels' && m.newLabels))
        list.push({
          key,
          label,
          icon,
          multi,
          icons,
          options: [...(none ? [{ id: '', name: none }] : []), ...(values ?? [])],
        });
    };
    const people = (hint: string) => m.assignees?.map((o) => (o.id === m.me ? { ...o, hint } : o));
    if (this.source() === 'github') {
      add('labels', 'Labels', 'tags', m.labels, { multi: true });
      add('assignees', 'Assignees', 'users-round', people('You'), { multi: true });
      add('milestone', 'Milestone', 'milestone', m.milestones, { none: 'No milestone' });
      return list;
    }
    const creating = this.creating();
    add('type', 'Type', 'square-check', m.types, { icons: typeIcons });
    add('assignees', 'Assignee', 'user-round', people('Assign to me'), {
      none: creating ? 'Automatic' : '',
    });
    if (m.sprints) {
      const next = m.sprints.find((s) => s.state === 'future');
      const sprints = m.sprints.map((s) => ({
        id: String(s.id),
        name: s.name,
        hint: s.state === 'active' ? 'Current' : s === next ? 'Next' : '',
      }));
      add('sprint', 'Sprint', 'calendar-days', sprints, { none: 'Backlog' });
    }
    const usual = m.priorities?.some((o) => o.name === 'Medium');
    add('priority', 'Priority', 'equal', m.priorities, {
      none: creating && !usual ? 'Default' : '',
      icons: priorities,
    });
    add('labels', 'Labels', 'tags', m.labels, { multi: true });
    add('components', 'Components', 'component', m.components, { multi: true });
    add('versions', 'Fix versions', 'tag', m.versions, { multi: true });
    return list;
  });

  chosen(p: Property, id: string, from: Partial<Picks> = this.values()) {
    const value = from[p.key] ?? '';
    return typeof value === 'string'
      ? value === id
      : p.multi
        ? value.includes(id)
        : (value[0] ?? '') === id;
  }
  label(p: Property, from = this.values() as Partial<Picks>) {
    const names = p.options.filter((o) => this.chosen(p, o.id, from)).map((o) => o.name);
    // The list does not have a label that is new.
    if (p.key === 'labels') names.push(...(from.labels ?? []).filter((id) => !p.options.some((o) => o.id === id)));
    return names.join(', ') || 'None';
  }
  glyph(p: Property, name = this.label(p)) {
    return p.icons?.[name] ?? p.icon;
  }
  pick(p: Property, id: string) {
    if (this.disabled() || !p.options.some((o) => o.id === id)) return;
    const value = this.values()[p.key];
    if (typeof value === 'string') this.changed.emit({ [p.key]: id });
    else if (!p.multi) this.changed.emit({ [p.key]: id ? [id] : [] });
    else
      this.changed.emit({
        [p.key]: value.includes(id) ? value.filter((v) => v !== id) : [...value, id],
      });
  }
}
