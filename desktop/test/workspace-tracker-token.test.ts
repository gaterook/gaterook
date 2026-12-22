import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tokenRequest } from '../src/workspace/tracker-token.ts';

const jira = { provider: 'jira', host: 'example.atlassian.net', scope: '', email: 'demo@example.org' };
const github = { provider: 'github', host: 'github.com', scope: 'example/app, example/web', email: '' };

test('a question for a token names the account and only what the page may ask for', () => {
  assert.deepEqual(tokenRequest({ ...jira, method: 'token', token: 'from the page' }), {
    input: jira,
    question: 'Enter a token to verify example.atlassian.net demo@example.org',
  });
  assert.deepEqual(tokenRequest(github), {
    input: github,
    question: 'Enter a token to verify github.com\nRepositories: example/app, example/web',
  });
});

test('nothing else gets as far as the question', () => {
  for (const input of [
    {},
    { ...jira, provider: 'example' },
    { ...jira, host: 'example.atlassian.net.example.org' },
    { ...jira, host: 'example.atlassian.net/' },
    { ...jira, host: 'github.com' },
    { ...jira, host: ['example.atlassian.net'] },
    { ...jira, email: 'demo@example.org\nProjects: all' },
    { ...jira, email: undefined },
    // Projects come from the list that the token opens.
    { ...jira, scope: 'APP' },
    { ...jira, scope: ' ' },
    { ...jira, scope: undefined },
    { ...github, scope: '' },
    { ...github, scope: 'example/app\nexample/web' },
    { ...github, scope: 'x'.repeat(513) },
    { ...github, host: 'example.atlassian.net' },
  ])
    assert.throws(() => tokenRequest(input), /^Error: DENIED$/, JSON.stringify(input));
});
