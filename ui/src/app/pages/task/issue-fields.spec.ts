import { IssueField } from '../../core/api/development.api';
import { fieldValue, instantOf, labelText, labelsOf, localInput, sameValue, shownValue } from './issue-fields';

const field = (more: Partial<IssueField>): IssueField => ({
  id: 'f', name: 'Field', kind: 'text', required: false, text: null, values: [], options: [], maxLength: null, ...more,
});

describe('Issue field values', () => {
  it('sends back the value read: text for a textual field, ids for choices', () => {
    expect(fieldValue(field({ kind: 'markup', text: 'h2. Why' }))).toBe('h2. Why');
    expect(fieldValue(field({ kind: 'multi', values: [{ id: '10', name: 'API' }, { id: '11', name: 'Web' }] })))
      .toEqual(['10', '11']);
  });

  it('treats line ends, empty text and the order of choices as the same value', () => {
    const description = field({ kind: 'markup' });
    const components = field({ kind: 'multi' });
    expect(sameValue(description, 'a\r\nb', 'a\nb')).toBe(true);
    expect(sameValue(description, null, '')).toBe(true);
    expect(sameValue(description, 'a', 'b')).toBe(false);
    expect(sameValue(components, ['1', '2'], ['2', '1'])).toBe(true);
    expect(sameValue(components, ['1'], [])).toBe(false);
  });

  it('reads labels from words separated by spaces, once each', () => {
    expect(labelsOf('  backend ui\tbackend\nrefunds ')).toEqual(['backend', 'ui', 'refunds']);
    expect(labelText(field({ kind: 'labels', values: [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }] }))).toBe('a b');
  });

  it('turns an instant into this computer’s local time for the input and back', () => {
    const iso = '2026-12-10T09:30:00.000Z';
    expect(instantOf(localInput(iso))).toBe(iso);
    expect(localInput(null)).toBe('');
    expect(instantOf('')).toBeNull();
    expect(instantOf('not a time')).toBeNull();
  });

  it('shows what an empty field means and the names of the choices', () => {
    const absolute = (iso: string) => 'at ' + iso;
    expect(shownValue(field({ id: 'assignee', kind: 'user' }), absolute)).toBe('Unassigned');
    expect(shownValue(field({ kind: 'sprint' }), absolute)).toBe('Backlog');
    expect(shownValue(field({ kind: 'select' }), absolute)).toBe('None');
    expect(shownValue(field({ kind: 'users', values: [{ id: '1', name: 'Ada' }, { id: '2', name: 'Grace' }] }),
      absolute)).toBe('Ada, Grace');
    expect(shownValue(field({ kind: 'datetime', text: '2026-12-10T09:00:00Z' }), absolute))
      .toBe('at 2026-12-10T09:00:00Z');
    expect(shownValue(field({ kind: 'date', text: '2026-12-31' }), absolute)).toContain('2026');
    expect(shownValue(field({ kind: 'number', text: '3' }), absolute)).toBe('3');
  });
});
