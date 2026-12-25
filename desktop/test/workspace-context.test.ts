import assert from 'node:assert/strict';
import test from 'node:test';
import { addDropped, addFolders, addPasted, FileDrop, FilePaste, SENT_FOLDERS } from '../src/workspace/context.ts';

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
    addDropped(paths, [], false, () => false, core),
    /^Error: DENIED$/,
  );
  for (const bad of [undefined, {}, '/work/notes.md', [], [''], ['/work/notes.md', ''], [7], [paths]])
    await assert.rejects(
      addDropped(bad, [], false, () => true, core),
      /^Error: DENIED$/,
      JSON.stringify(bad),
    );
  assert.deepEqual(calls, []);
  await addDropped(paths, ['earlier'], undefined, () => true, core);
  // Only the word of the page itself says that the files are for a ticket.
  await addDropped(paths, [], 'true', () => true, core);
  await addDropped(paths, [], true, () => true, core);
  assert.deepEqual(calls, [
    ['context.pick', { paths, files: ['earlier'], ticket: false }],
    ['context.pick', { paths, files: [], ticket: false }],
    ['context.pick', { paths, files: [], ticket: true }],
  ]);
});

/** Names that begin with a slash are files on this computer. */
function pasted(names: readonly string[], change: Partial<ClipboardEvent> & { text?: string; into?: string } = {}) {
  const { text = '', into = 'textarea#prompt', ...rest } = change;
  let prevented = 0;
  const event = {
    isTrusted: true,
    eventPhase: Event.CAPTURING_PHASE,
    target: { matches: (selector: string) => selector.split(', ').includes(into) },
    clipboardData: {
      files: names.map((name) => new File(['data'], name)),
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
    preventDefault: () => prevented++,
    ...rest,
  } as unknown as ClipboardEvent;
  return { event, prevented: () => prevented };
}
const fromDisk = (file: File) => (file.name.startsWith('/') ? file.name : '');

test('the page takes the files of a genuine paste into a message or a ticket once', () => {
  const pastes = new FilePaste(fromDisk);
  const take = () => {
    const { paths, pictures } = pastes.take();
    return [paths, pictures.map((picture) => picture.name)];
  };
  assert.deepEqual(take(), [[], []]);
  // A file manager adds the names as text.
  const files = pasted(['/work/notes.md', 'image.png'], { text: 'notes.md' });
  pastes.capture(files.event);
  assert.equal(files.prevented(), 1);
  assert.deepEqual(take(), [['/work/notes.md'], ['image.png']]);
  assert.deepEqual(take(), [[], []]);
  for (const into of ['textarea#ticket-request', 'input#summary', 'textarea#description']) {
    pastes.capture(pasted(['image.png'], { into }).event);
    assert.deepEqual(take(), [[], ['image.png']], into);
  }

  for (const change of [
    { isTrusted: false },
    { clipboardData: null },
    { into: 'input#search' },
    { target: null },
    // A spreadsheet adds a picture of the cells.
    { text: 'Total\t12' },
  ]) {
    pastes.capture(pasted(['/work/notes.md']).event);
    const other = pasted(['image.png'], change);
    pastes.capture(other.event);
    assert.equal(other.prevented(), 0, JSON.stringify(change));
    assert.deepEqual(take(), [[], []], JSON.stringify(change));
  }
  pastes.capture(pasted([], { text: 'words' }).event);
  assert.deepEqual(take(), [[], []]);
  pastes.capture(pasted(['image.png'], { eventPhase: Event.NONE }).event);
  assert.deepEqual(take(), [[], []]);
  pastes.capture(pasted(Array.from({ length: 5000 }, (_, i) => '/' + i)).event);
  assert.equal((take()[0] as string[]).length, 11);
});

test('a pasted picture reaches the core in parts, before the message gets it', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const core = {
    call: async (method: string, input: object) => {
      calls.push([method, input as Record<string, unknown>]);
      return method === 'context.pick' ? { files: [], refused: [] } : 'grant ' + calls.length;
    },
  };
  const picture = (size: number) => Uint8Array.from({ length: size }, (_, i) => i % 251).buffer;
  const yes = () => true;
  const refused: [unknown, unknown, unknown, () => boolean][] = [
    [['/work/notes.md'], [], [], () => false],
    [[], [], [], yes],
    [undefined, [picture(3)], [], yes],
    [[], undefined, [], yes],
    [[], [picture(3)], undefined, yes],
    [[''], [picture(3)], [], yes],
    [[7], [], [], yes],
    [[], [picture(0)], [], yes],
    [[], ['data'], [], yes],
    [[], [picture(3), {}], [], yes],
  ];
  for (const [paths, pictures, files, valid] of refused)
    await assert.rejects(addPasted(paths, pictures, files, false, valid, core), /^Error: DENIED$/);
  const ten = Array.from({ length: 10 }, () => 'earlier');
  await assert.rejects(addPasted([], [picture(3)], ten, false, yes, core), /^Error: LIMIT$/);
  await assert.rejects(addPasted([], [picture((5 << 20) + 1)], [], false, yes, core), /^Error: LIMIT$/);
  assert.equal(calls.length, 0);

  const large = picture((512 << 10) * 2 + 5);
  await addPasted(['/work/notes.md'], [large, picture(3)], ['earlier'], true, yes, core);
  assert.deepEqual(
    calls.map(([method, { id, last }]) => [method, id, last]),
    [
      ['private.context.paste', '', false],
      ['private.context.paste', 'grant 1', false],
      ['private.context.paste', 'grant 2', true],
      ['private.context.paste', '', true],
      ['context.pick', undefined, undefined],
    ],
  );
  const parts = calls.slice(0, 3).map(([, { data }]) => Buffer.from(String(data), 'base64'));
  assert.deepEqual(Buffer.concat(parts), Buffer.from(large));
  assert.deepEqual(calls[4]?.[1], {
    paths: ['/work/notes.md'],
    files: ['earlier', 'grant 3', 'grant 4'],
    ticket: true,
  });
});
