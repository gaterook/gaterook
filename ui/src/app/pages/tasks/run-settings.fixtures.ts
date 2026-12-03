import { RunSettings } from '../../core/api/development.api';

/*
 * Test data only (imported by the specs, never by the page): the settings for runs of the two connections of the demo
 * world, in the shape the admin API answers.
 */

const AFTER =
  '\n\nWork in the repository {repository}. The hand-off branch is {branch}. Run the tests before you finish, then summarize ' +
  'what you changed and why.';

export const JIRA_SETTINGS: RunSettings = {
  connectionId: 'tc_1',
  kind: 'jira',
  parts: [
    {
      id: 'acceptanceCriteria',
      label: 'Acceptance criteria',
      placeholder: 'acceptance criteria',
      on: true,
    },
    { id: 'comments', label: 'Comments, the 5 newest', placeholder: 'comments', on: true },
    { id: 'images', label: 'Images, such as pasted screenshots', placeholder: null, on: true },
    { id: 'linked', label: 'Titles of linked issues', placeholder: 'linked issues', on: false },
  ],
  template: `You are working on Jira issue {key}: {summary}.\n\n{description}\n\n{acceptance criteria}\n\n{comments}${AFTER}`,
  defaultTemplate: `You are working on Jira issue {key}: {summary}.\n\n{description}\n\n{acceptance criteria}\n\n{comments}${AFTER}`,
  placeholders: [
    'key',
    'summary',
    'description',
    'acceptance criteria',
    'comments',
    'linked issues',
  ],
  offers: { statuses: true, worklog: true, fixes: false },
  startStatus: 'In Progress',
  handOffComment: true,
  handOffStatus: 'In Review',
  worklog: false,
  fixes: false,
  statuses: ['To Do', 'In Progress', 'In Review', 'Done'],
};

export const GITHUB_SETTINGS: RunSettings = {
  connectionId: 'tc_2',
  kind: 'github',
  parts: [
    { id: 'comments', label: 'Comments, the 5 newest', placeholder: 'comments', on: true },
    { id: 'labels', label: 'Labels', placeholder: 'labels', on: true },
    {
      id: 'linked',
      label: 'Titles of linked issues and pull requests',
      placeholder: 'linked issues',
      on: false,
    },
  ],
  template: `You are working on GitHub issue {key}: {title}.\n\n{description}\n\n{labels}\n\n{comments}${AFTER}`,
  defaultTemplate: `You are working on GitHub issue {key}: {title}.\n\n{description}\n\n{labels}\n\n{comments}${AFTER}`,
  placeholders: ['key', 'title', 'description', 'labels', 'comments', 'linked issues'],
  offers: { statuses: false, worklog: false, fixes: true },
  startStatus: null,
  handOffComment: true,
  handOffStatus: null,
  worklog: false,
  fixes: true,
  statuses: [],
};
