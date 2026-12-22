import assert from 'node:assert/strict';
import test from 'node:test';
import { runOnPage } from '../src/workspace/run-route.ts';

const page = (hash: string) => 'app://gaterook/workspace.html' + hash;

test('a chat and the open run of a task name the conversation on screen', () => {
  assert.equal(runOnPage(page('#chat/run-1')), 'run-1');
  assert.equal(runOnPage(page('#task/jira.PAY-318/run-1')), 'run-1');
  assert.equal(runOnPage(page('#task/github.acme%2Fweb%2312/run-1')), 'run-1');
});

test('no other page can stand for a conversation', () => {
  for (const hash of [
    '',
    '#home',
    '#run-1',
    '#chat/',
    '#chat/run-1/extra',
    '#task/run-1',
    '#task//run-1',
    '#task/jira.PAY-318/run-1/extra',
    '#project/jira.PAY-318/run-1',
    '#settings/browser',
  ])
    assert.equal(runOnPage(page(hash)), '', hash);
  assert.equal(runOnPage('not an address'), '');
});

test('the ticket and the run that is still being prepared are not runs', () => {
  // The browser also asks the core for the run, and it has no run with such an ID.
  assert.equal(runOnPage(page('#task/jira.PAY-318/issue')), 'issue');
  assert.equal(runOnPage(page('#task/jira.PAY-318/new')), 'new');
});
