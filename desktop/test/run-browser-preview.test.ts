import assert from 'node:assert/strict';
import test from 'node:test';
import type { NativeImage, ResizeOptions } from 'electron';
import { runBrowserPreviews } from '../src/main/run-browser-preview.ts';

const id = 'dr_123456789abc';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function browser(width = 1280, height = 800) {
  const resized: ResizeOptions[] = [];
  const image = {
    getSize: () => ({ width, height }),
    isEmpty: () => !width || !height,
    resize: (size: ResizeOptions) => { resized.push(size); return image; },
    toJPEG: () => jpeg,
  } as unknown as NativeImage;
  let captures = 0;
  const contents = {
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    getURL: () => 'https://example.test/',
    capturePage: async (): Promise<NativeImage> => { captures++; return image; },
  };
  const tab = { id: 't1', crashed: false, load: { error: undefined as number | undefined }, cdp: { contents } };
  const state = { current: tab as typeof tab | undefined, blocked: false };
  const preview = runBrowserPreviews((runId) => runId === id && !state.blocked ? state.current : undefined);
  return { contents, tab, state, preview, captures: () => captures, resized };
}

test('a run preview is just a bounded JPEG of the current tab in its original proportions', async () => {
  for (const [width, height, w, h] of [[2560, 1600, 640, 400], [720, 1280, 360, 640], [400, 300, 400, 300]] as const) {
    const b = browser(width, height);
    assert.equal(await b.preview(id, 't1'), jpeg.toString('base64'));
    assert.equal(b.captures(), 1);
    assert.deepEqual(b.resized, width === w ? [] : [{ width: w, height: h, quality: 'good' }]);
  }
});

test('missing, inactive and unavailable pages are never captured', async () => {
  const b = browser();
  for (const run of [null, {}, 'dr_000000000000', id + '/other']) assert.equal(await b.preview(run, 't1'), null);
  for (const tab of ['t2', {}, 1, null]) assert.equal(await b.preview(id, tab), null);
  b.state.blocked = true;
  assert.equal(await b.preview(id, 't1'), null);
  b.state.blocked = false;
  b.tab.crashed = true;
  assert.equal(await b.preview(id, 't1'), null);
  b.tab.crashed = false;
  b.tab.load.error = -102;
  assert.equal(await b.preview(id, 't1'), null);
  b.tab.load.error = undefined;
  b.contents.isLoadingMainFrame = () => true;
  assert.equal(await b.preview(id, 't1'), null);
  b.contents.isLoadingMainFrame = () => false;
  b.contents.isDestroyed = () => true;
  assert.equal(await b.preview(id, 't1'), null);
  assert.equal(b.captures(), 0);
});

test('captures do not overlap while a preview is being prepared', async () => {
  const b = browser();
  const capture = b.preview(id, 't1');
  assert.equal(await b.preview(id, 't1'), null);
  assert.equal(b.captures(), 1);
  assert.ok(await capture);
});

test('a preview cannot follow navigation or survive a change of page', async () => {
  for (const change of ['close', 'reopen', 'navigate', 'crash', 'block', 'destroy', 'http-error']) {
    const b = browser();
    const pending = b.preview(id, 't1');
    if (change === 'close') b.state.current = undefined;
    if (change === 'reopen') b.state.current = { ...b.tab };
    if (change === 'navigate') b.contents.getURL = () => 'https://example.test/next';
    if (change === 'crash') b.tab.crashed = true;
    if (change === 'http-error') b.tab.load.error = 404;
    if (change === 'block') b.state.blocked = true;
    if (change === 'destroy') b.contents.isDestroyed = () => true;
    assert.equal(await pending, null, change);
  }
});

test('the next request can retry after a failed capture and empty images are discarded', async () => {
  const b = browser();
  const original = b.contents.capturePage;
  b.contents.capturePage = async () => { throw new Error('No surface'); };
  assert.equal(await b.preview(id, 't1'), null);
  b.contents.capturePage = original;
  assert.ok(await b.preview(id, 't1'));
  assert.equal(await browser(0, 0).preview(id, 't1'), null);
});
