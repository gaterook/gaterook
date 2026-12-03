import assert from 'node:assert/strict';
import test from 'node:test';
import { editorIconPaths } from './prepare-editor.mjs';

const path = '<path fill="currentcolor" d="M0 0h8v8z"/>';
const element = (tag, attrs) => ({ tag, attrs });

test('the editor icons use accessible parent SVGs with only trusted path attributes', () => {
  const evenodd = '<path fill="currentcolor" fill-rule="evenodd" d="M3 4h1z" clip-rule="evenodd"/>';
  const paths = editorIconPaths(path + evenodd, element);
  assert.equal(paths.length, 2);
  assert.equal(paths[0].tag, 'path');
  assert.equal(paths[0].attrs.fill, 'currentColor');
  assert.equal(paths[1].attrs.d, 'M3 4h1z');
  assert.equal(paths[1].attrs.fillRule, 'evenodd');
  assert.equal(paths[1].attrs.clipRule, 'evenodd');
});

test('the icon renderer rejects unsupported elements, attributes, drawing data and trailing markup', () => {
  for (const value of [
    '<image/>', '<path fill="currentcolor" href="other" d="M0 0"/>',
    '<path fill="red" d="M0 0"/>', '<path fill="currentcolor" d="not a path"/>',
    path + '<a/>', path.repeat(256), null,
  ]) {
    assert.equal(editorIconPaths(value, element), null);
  }
});
