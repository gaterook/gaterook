import assert from 'node:assert/strict';
import test from 'node:test';
import { addDropped, addFolders, FileDrop, SENT_FOLDERS } from '../src/workspace/context.ts';

function dropped(names: readonly string[], change: Partial<DragEvent> = {}) {
  const files = names.map((name) => new File(['text'], name));
  return {
    isTrusted: true,
    eventPhase: Event.CAPTURING_PHASE,
    dataTransfer: { files },
    ...change,
  } as DragEvent;
}

test('the page takes the files of a genuine drop once, and only while it handles that drop', () => {
  const drops = new FileDrop();
  const names = () => drops.take().map((file) => file.name);
  assert.deepEqual(names(), []);
  drops.capture(dropped(['notes.md', 'trace.log']));
  assert.deepEqual(names(), ['notes.md', 'trace.log']);
  assert.deepEqual(names(), []);
  for (const change of [
    { isTrusted: false },
    { eventPhase: Event.NONE },
    { dataTransfer: null },
    { dataTransfer: { files: [] } as unknown as DataTransfer },
  ]) {
    drops.capture(dropped(['notes.md'], change));
    assert.deepEqual(names(), [], JSON.stringify(change));
  }
  // A later drop without files does not leave the earlier one behind.
  drops.capture(dropped(['notes.md']));
  drops.capture(dropped([]));
  assert.deepEqual(names(), []);
});

test('a large drop reaches the core with one file too many, which refuses it', () => {
  const drops = new FileDrop();
  drops.capture(dropped(Array.from({ length: 5000 }, (_, i) => i + '.txt')));
  assert.equal(drops.take().length, 11);
  drops.capture(dropped(Array.from({ length: 5000 }, (_, i) => 'folder' + i)));
  assert.equal(drops.take(SENT_FOLDERS).length, 17);
});

test('dropped folders need the current page, and one that cannot be used refuses the drop', async () => {
  const calls: string[] = [];
  const add = async (path: string) => {
    if (path.endsWith('.txt')) throw new Error('DENIED');
    calls.push(path);
    return { id: 'id of ' + path };
  };
  await assert.rejects(
    addFolders(['/work/api'], () => false, add),
    /^Error: DENIED$/,
  );
  for (const bad of [undefined, {}, '/work/api', [], [''], ['/work/api', ''], [7]])
    await assert.rejects(
      addFolders(bad, () => true, add),
      /^Error: DENIED$/,
      JSON.stringify(bad),
    );
  assert.deepEqual(calls, []);
  assert.deepEqual(await addFolders(['/work/api', '/work/web'], () => true, add), [
    { id: 'id of /work/api' },
    { id: 'id of /work/web' },
  ]);
  await assert.rejects(
    addFolders(['/work/docs', '/work/notes.txt', '/work/later'], () => true, add),
    /^Error: DENIED$/,
  );
  assert.deepEqual(calls, ['/work/api', '/work/web', '/work/docs']);
});

test('dropped files need the current page and a file on this computer', async () => {
  const calls: [string, object][] = [];
  const core = {
    call: async (method: string, input: object) => {
      calls.push([method, input]);
      return { files: [], refused: [] };
    },
  };
  const paths = ['/work/notes.md'];
  await assert.rejects(
    addDropped(paths, [], () => false, core),
    /^Error: DENIED$/,
  );
  for (const bad of [undefined, {}, '/work/notes.md', [], [''], ['/work/notes.md', ''], [7], [paths]])
    await assert.rejects(
      addDropped(bad, [], () => true, core),
      /^Error: DENIED$/,
      JSON.stringify(bad),
    );
  assert.deepEqual(calls, []);
  await addDropped(paths, ['earlier'], () => true, core);
  assert.deepEqual(calls, [['context.pick', { paths, files: ['earlier'] }]]);
});
