import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { WebContents } from 'electron';
import { RunBrowserLoad } from '../src/main/run-browser-load.ts';

function browser() {
  const requests: string[] = [];
  const pending: Array<() => void> = [];
  const contents = Object.assign(new EventEmitter(), {
    isWaitingForResponse: (): boolean => true,
    isLoadingMainFrame: (): boolean => false,
    getURL: (): string => 'https://example.test/unavailable',
    isDestroyed: (): boolean => false,
    stop: () => requests.push('stop'),
    loadURL: (url: string) => {
      requests.push(url);
      return new Promise<void>(resolve => pending.push(resolve));
    },
    reload: () => requests.push('reload'),
    reloadIgnoringCache: () => requests.push('refresh'),
  });
  const load = new RunBrowserLoad(contents as unknown as WebContents);
  return { load, contents, requests, pending };
}

test('a cookie import refreshes the permitted page without reusing a cached response', () => {
  const { load, contents, requests } = browser();
  load.refreshAfterImport(url => url.hostname === 'example.test');
  load.refreshAfterImport(() => false);
  contents.getURL = () => 'about:blank';
  load.refreshAfterImport(() => true);
  contents.getURL = () => 'https://example.test/';
  contents.isDestroyed = () => true;
  load.refreshAfterImport(() => true);
  assert.deepEqual(requests, ['refresh']);
});

test('an import during navigation checks the destination and permission after the page settles', () => {
  const { load, contents, requests } = browser();
  let permitted = true;
  for (const target of ['https://other.test/', 'https://example.test/revoked', 'https://example.test/allowed']) {
    contents.isLoadingMainFrame = () => true;
    contents.getURL = () => 'https://example.test/';
    permitted = true;
    load.refreshAfterImport(url => permitted && url.hostname === 'example.test');
    assert.deepEqual(requests, []);
    contents.getURL = () => target;
    permitted = !target.endsWith('/revoked');
    contents.isLoadingMainFrame = () => false;
    contents.emit('did-stop-loading');
  }
  contents.emit('did-stop-loading');
  assert.deepEqual(requests, ['refresh']);
});

test('overlapping imports while a page is loading need only one refresh and keep all affected sites', () => {
  const { load, contents, requests } = browser();
  contents.isLoadingMainFrame = () => true;
  load.refreshAfterImport(url => url.hostname === 'example.test');
  load.refreshAfterImport(url => url.hostname === 'example.test');
  load.refreshAfterImport(url => url.hostname === 'other.test');
  contents.isLoadingMainFrame = () => false;
  contents.emit('did-stop-loading');
  contents.emit('did-stop-loading');
  assert.deepEqual(requests, ['refresh']);
});

test('the main document HTTP status survives load completion and clears on success', () => {
  const { load, contents } = browser();
  for (const status of [404, 500, 503]) {
    contents.emit('did-navigate', {}, 'https://example.test/', status, 'unused');
    contents.emit('did-finish-load');
    contents.emit('did-stop-loading');
    assert.equal(load.error, status);
  }
  for (const status of [200, 304, -1]) {
    contents.emit('did-navigate', {}, '', status);
    assert.equal(load.error, undefined);
  }
});

test('only a failed main document sets a network error, never a subframe or an aborted navigation', () => {
  const { load, contents } = browser();
  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', '', false);
  contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', '', true);
  assert.equal(load.error, undefined);
  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', '', true);
  contents.emit('did-finish-load');
  contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', '', false);
  assert.deepEqual([load.error, load.reason], [-102, 'ERR_CONNECTION_REFUSED']);
  contents.emit('did-navigate', {}, '', 200);
  assert.deepEqual([load.error, load.reason], [undefined, '']);
  contents.emit('did-fail-load', {}, -7, 'words of a page', '', true);
  assert.equal(load.reason, 'ERR_FAILED');
});

test('until its document is here, a tab has the requested address and tries it again', async () => {
  const { load, contents, requests, pending } = browser();
  const url = 'http://localhost:8012/missing#zero';
  contents.isLoadingMainFrame = () => true;
  const first = load.open(url);
  assert.equal(load.waitingUrl, url);
  load.reload();
  pending[0]!();
  await first;
  assert.deepEqual(requests, [url, 'stop', url]);
  assert.equal(load.waitingUrl, url);
  // The response came, the document did not.
  contents.isWaitingForResponse = () => false;
  assert.equal(load.waitingUrl, url);
  contents.emit('did-navigate', {}, url, 200);
  assert.equal(load.waitingUrl, undefined);
  load.reload();
  assert.equal(requests.at(-1), 'reload');
  pending[1]!();
  await Promise.resolve();
  contents.isWaitingForResponse = () => true;
  assert.equal(load.waitingUrl, undefined);
});

test('a stalled reload of a failed document shows progress and preserves native reload semantics', () => {
  const { load, contents, requests } = browser();
  contents.emit('did-navigate', {}, contents.getURL(), 404);
  contents.isWaitingForResponse = () => false;
  load.reload();
  contents.isWaitingForResponse = () => true;
  assert.equal(load.waitingUrl, contents.getURL());
  load.reload();
  assert.deepEqual(requests, ['reload', 'stop', 'reload']);
  contents.isWaitingForResponse = () => false;
  assert.equal(load.waitingUrl, undefined);
  assert.equal(load.error, 404);
});
