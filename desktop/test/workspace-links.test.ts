import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openLink, TOKEN_PAGE } from '../src/workspace/links.ts';

test('only the page for Atlassian API tokens opens in the browser of the system', async () => {
  const opened: string[] = [];
  const follow = openLink(async (address) => opened.push(address));
  for (const url of [
    'https://example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'x-apple.systempreferences:',
    'http://id.atlassian.com/manage-profile/security/api-tokens',
    'https://id.atlassian.com.example.com/manage-profile/security/api-tokens',
    'https://user@id.atlassian.com/manage-profile/security/api-tokens',
    TOKEN_PAGE + '/',
    TOKEN_PAGE + '?next=https://example.com',
    TOKEN_PAGE + '#ticket',
    TOKEN_PAGE.toUpperCase(),
    ' ' + TOKEN_PAGE,
    '',
  ]) {
    assert.deepEqual(follow({ url }), { action: 'deny' }, url);
    assert.deepEqual(opened, [], url);
  }
  // The page never gets a window for it either.
  assert.deepEqual(follow({ url: TOKEN_PAGE }), { action: 'deny' });
  assert.deepEqual(opened, [TOKEN_PAGE]);
});

test('a computer without a browser does not stop the workspace', async () => {
  const follow = openLink(() => Promise.reject(new Error('No application')));
  assert.deepEqual(follow({ url: TOKEN_PAGE }), { action: 'deny' });
  await new Promise((resolve) => setImmediate(resolve));
});

test('the form for a Jira token links to exactly this page', () => {
  const form = new URL('../../ui/src/app/workspace/tickets/ticket-settings.html', import.meta.url);
  const links = [...readFileSync(form, 'utf8').matchAll(/href="(https?:[^"]+)"/g)].map(([, url]) => url);
  assert.deepEqual(links, [TOKEN_PAGE]);
});
