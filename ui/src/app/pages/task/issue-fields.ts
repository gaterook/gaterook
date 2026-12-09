import { IssueField, IssueFieldValue } from '../../core/api/development.api';

const TEXTUAL = new Set(['text', 'markup', 'number', 'date', 'datetime', 'readonly']);

/** Whether the field's value is a text rather than a list of choices. */
export function textual(field: IssueField): boolean {
  return TEXTUAL.has(field.kind);
}

/** The value the field has now, as an edit sends it back for the core to check (`from`). */
export function fieldValue(field: IssueField): IssueFieldValue {
  return textual(field) ? field.text : field.values.map(value => value.id);
}

/** Whether two values of the field are the same: empty text, line ends and the order of choices don't count. */
export function sameValue(field: IssueField, a: IssueFieldValue, b: IssueFieldValue): boolean {
  if (textual(field)) {
    const text = (value: IssueFieldValue) => typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : '';
    return text(a) === text(b);
  }
  const ids = (value: IssueFieldValue) => [...new Set(Array.isArray(value) ? value : [])].sort().join('\n');
  return ids(a) === ids(b);
}

/** A field's labels as the editor's text: separated by spaces, as Jira labels have none of their own. */
export function labelText(field: IssueField): string {
  return field.values.map(value => value.id).join(' ');
}

/** The labels typed, once each, in the order typed. */
export function labelsOf(text: string): string[] {
  return [...new Set(text.split(/\s+/).filter(Boolean))];
}

/** A `datetime-local` value (`2026-12-10T10:00`) in this computer's time zone for an ISO instant. */
export function localInput(iso: string | null): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** The ISO instant of a `datetime-local` value, or null for an empty or unreadable one. */
export function instantOf(local: string): string | null {
  if (!local) return null;
  const at = new Date(local);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** What the issue tab shows for a field: its text or the names of its choices, or what an empty one means. */
export function shownValue(field: IssueField, absolute: (iso: string) => string): string {
  const empty = field.id === 'assignee' ? 'Unassigned' : field.kind === 'sprint' ? 'Backlog' : 'None';
  switch (field.kind) {
    case 'date':
      return field.text ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })
        .format(new Date(field.text + 'T00:00:00Z')) : empty;
    case 'datetime':
      return field.text ? absolute(field.text) : empty;
    case 'text': case 'markup': case 'number': case 'readonly':
      return field.text?.trim() ? field.text : empty;
    default:
      return field.values.map(value => value.name).join(', ') || empty;
  }
}
