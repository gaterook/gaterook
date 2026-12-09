import { describe, expect, it } from 'vitest';
import type { CreateMeta } from '../../core/api/development.api';
import { issueFieldsFromPrompt, issueKind, preferredTaskType, priorityMark, statusGroup, statusTone } from './issues.data';

describe('issueFieldsFromPrompt', () => {
  it('preserves an unbroken title at the GitHub limit and shortens it safely for Jira', () => {
    const prompt = 'A'.repeat(253) + '🚀Z';
    expect(issueFieldsFromPrompt(prompt, true)).toEqual({ summary: prompt, description: '' });
    expect(issueFieldsFromPrompt(prompt, false)).toEqual({ summary: 'A'.repeat(253) + '…', description: prompt });
  });
});

describe('preferredTaskType', () => {
  const type = (name: string, hierarchyLevel?: number) => ({ id: name, name, fields: [], hierarchyLevel });
  const pick = (...types: CreateMeta['types']) => preferredTaskType({ scope: 'ORD', types, assignees: [], sprints: [] });

  it('prefers ordinary tasks or issues regardless of the order supplied by the tracker', () => {
    expect(pick(type('Epic', 1), type('Story', 0), type('Task', 0))?.name).toBe('Task');
    expect(pick(type('Epic'), type('Bug'), type('Issue'))?.name).toBe('Issue');
    expect(pick(type('Feature', 1), type('Work item', 0))?.name).toBe('Work item');
  });

  it('leaves exceptional and unrecognized legacy types for an explicit choice', () => {
    expect(pick(type('Task', 1), type('Subtask', -1), type('Initiative'))).toBeUndefined();
    expect(pick(type('Epic'), type('Story'))?.name).toBe('Story');
    expect(pick()).toBeUndefined();
  });
});

describe('statusGroup', () => {
  it('groups a status by its category, with review and QA statuses in review', () => {
    expect(statusGroup({ status: 'To Do', statusCategory: 'new' })).toBe('todo');
    expect(statusGroup({ status: 'In Progress', statusCategory: 'indeterminate' })).toBe('progress');
    expect(statusGroup({ status: 'In Review', statusCategory: 'indeterminate' })).toBe('review');
    expect(statusGroup({ status: 'Code review', statusCategory: 'indeterminate' })).toBe('review');
    expect(statusGroup({ status: 'Ready for QA', statusCategory: 'indeterminate' })).toBe('review');
    expect(statusGroup({ status: 'Quality check', statusCategory: 'indeterminate' })).toBe('progress');
    expect(statusGroup({ status: 'Ready for QA', statusCategory: 'done' })).toBe('done');
    // GitHub: open is to do, closed is done; without a category, the usual names.
    expect(statusGroup({ status: 'Open', statusCategory: 'new' })).toBe('todo');
    expect(statusGroup({ status: 'Closed', statusCategory: 'done' })).toBe('done');
    expect(statusGroup({ status: 'Resolved' })).toBe('done');
  });
});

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
