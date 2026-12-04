import { describe, expect, it } from 'vitest';
import { issueKind, priorityMark, statusTone } from './issues.data';

describe('statusTone', () => {
  it('follows the ticket system’s category of the status', () => {
    expect(statusTone({ status: 'Ready for QA', statusCategory: 'done' })).toBe('success');
    expect(statusTone({ status: 'Waiting', statusCategory: 'indeterminate' })).toBe('info');
    expect(statusTone({ status: 'Triage', statusCategory: 'new' })).toBe('neutral');
  });

  it('goes by the usual names when there is no category', () => {
    expect(statusTone({ status: 'Done', statusCategory: null })).toBe('success');
    expect(statusTone({ status: 'To Do' })).toBe('neutral');
    expect(statusTone({ status: 'In review' })).toBe('info');
  });
});

describe('issueKind', () => {
  it('names the project and the type, as the kit does', () => {
    expect(issueKind({ projectKey: 'PAY', projectName: 'Payments', type: 'Bug' })).toBe('Payments · Bug');
    expect(issueKind({ projectKey: 'acme/api', projectName: null, type: null })).toBe('acme/api');
    expect(issueKind({})).toBe('');
  });
});

describe('priorityMark', () => {
  it('marks the five Jira priorities with the kit’s chevrons', () => {
    expect(['Highest', 'High', 'Medium', 'Low', 'Lowest'].map((p) => priorityMark(p)?.icon)).toEqual([
      'chevrons-up',
      'chevron-up',
      'equal',
      'chevron-down',
      'chevrons-down',
    ]);
    expect(priorityMark('P2')).toBeNull();
  });
});
