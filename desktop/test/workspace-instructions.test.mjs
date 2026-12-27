import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { RunnerClick } from '../src/workspace/runner-click.ts';

test('a repository Save click covers only the displayed destination, revision and text, once', (t) => {
  const { window } = new JSDOM(`<dialog open>
    <textarea id="repo-instructions">Test first</textarea>
    <button data-instructions="api" data-run-id="run" data-scope="shared" data-revision="v1">Save</button>
  </dialog>`);
  t.after(() => window.close());
  for (const name of ['Element', 'HTMLButtonElement', 'HTMLAnchorElement', 'document', 'navigator']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name] });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  window.document.hasFocus = () => true;
  window.navigator.userActivation = { isActive: true };
  const event = {
    isTrusted: true, button: 0, detail: 1, eventPhase: Event.AT_TARGET,
    target: window.document.querySelector('button'),
  };
  const input = { id: 'api', run: 'run', scope: 'shared', revision: 'v1', text: 'Test first' };
  const clicks = new RunnerClick();
  const save = (args = input) => clicks.take('instructions.save', args);
  for (const key of Object.keys(input)) {
    clicks.capture(event);
    assert.equal(save({ ...input, [key]: 'another' }), false, key);
    assert.equal(save(), false);
  }
  clicks.capture({ ...event, isTrusted: false });
  assert.equal(save(), false);
  clicks.capture(event);
  assert.equal(save(), true);
  assert.equal(save(), false);
  event.target.dataset.runId = '';
  clicks.capture(event);
  assert.equal(save({ ...input, run: '' }), true);
  window.document.querySelector('dialog').open = false;
  clicks.capture(event);
  assert.equal(save({ ...input, run: '' }), false);
});
