import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  openExternalLink,
  openLink,
  safeDownloadName,
  TOKEN_PAGE,
  validateExternalUrl,
} from '../src/workspace/links.ts';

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

test('validated external http and https links open safely while unsafe URLs are rejected', async () => {
  const opened: string[] = [];
  const open = openExternalLink(async (address) => opened.push(address));
  for (const bad of [
    '',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,hi',
    'x-apple.systempreferences:',
    'https://user:pass@example.org/',
    'https://user@example.org/',
    'ftp://example.org/file',
    '/relative/path',
    'https://example.org/' + 'a'.repeat(32768),
    123,
  ]) {
    assert.equal(validateExternalUrl(bad), null, String(bad));
    await assert.rejects(() => open(bad), /INVALID_INPUT/);
  }
  assert.deepEqual(opened, []);
  const safe = await open('https://example.atlassian.net/browse/PAY-42');
  assert.equal(safe, 'https://example.atlassian.net/browse/PAY-42');
  // The address of a search can be thousands of signs long.
  const search = 'https://example.org/lab?query=' + '%22a%20OR%20b%22'.repeat(500);
  assert.equal(await open(search), search);
  assert.deepEqual(opened, ['https://example.atlassian.net/browse/PAY-42', search]);
});

test('download filenames strip directory traversal and control characters', () => {
  assert.equal(safeDownloadName('../../etc/passwd'), 'passwd');
  assert.equal(safeDownloadName('report:2026?.pdf'), 'report_2026_.pdf');
  assert.equal(safeDownloadName('...'), 'attachment');
  assert.equal(safeDownloadName(''), 'attachment');
});
