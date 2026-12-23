import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tokenRequest } from '../src/workspace/tracker-token.ts';

const token = 'example-token_1=';
const jira = { id: '', provider: 'jira', host: 'example.atlassian.net', scope: '', email: 'demo@example.org', token };
const github = { id: 'account', provider: 'github', host: 'github.com', scope: 'example/app, example/web', email: '', token };

test('a token goes on with what the page may ask for, and with nothing else', () => {
  const { id: _, ...added } = jira;
  assert.deepEqual(tokenRequest({ ...added, Token: 'another', imported: true }), jira);
  assert.deepEqual(tokenRequest(github), github);
});

test('nothing else gets as far as the core', () => {
  for (const input of [
    {},
    { ...jira, provider: 'example' },
    { ...jira, host: 'example.atlassian.net.example.org' },
    { ...jira, host: 'example.atlassian.net/' },
    { ...jira, host: 'github.com' },
    { ...jira, host: ['example.atlassian.net'] },
    { ...jira, email: 'demo@example.org\nProjects: all' },
    { ...jira, email: undefined },
    { ...jira, id: null },
    { ...jira, token: undefined },
    { ...jira, token: [token] },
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

test('a text that cannot be a token is refused before anybody sees it', () => {
  for (const text of ['', 'two words', 'line\nbreak', 'tab\t', 'токен', 'x'.repeat(8193)])
    assert.throws(() => tokenRequest({ ...jira, token: text }), /^Error: INVALID_INPUT$/, JSON.stringify(text));
});
