import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { PagePictures, type Look } from '../src/workspace/page-pictures.ts';
import { readIcon, siteIcon } from '../src/workspace/site-icon.ts';

/** A page that looks different in each picture, unless it is at rest. */
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const state = { taken: 0, still: false, told: [] as string[], hold: undefined as Promise<void> | undefined };
  const pictures = new PagePictures({
    take: async (run) => {
      state.taken++;
      const picture = run + ' ' + (state.still ? 'same' : state.taken);
      await state.hold;
      return picture;
    },
    tell: (run, picture) => void state.told.push(run + ': ' + picture),
  });
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 100) {
      t.mock.timers.tick(100);
      for (let n = 0; n < 5; n++) await Promise.resolve();
    }
  };
  const watch = (look: Partial<Look> = {}) => pictures.watch({ run: 'a', live: true, rest: 1000, ...look });
  return { state, pictures, pass, watch };
}

test('a card in sight gets a picture a second while its page changes, and none at rest', async (t) => {
  const { state, pictures, pass, watch } = setup(t);
  watch();
  await pass(100);
  assert.deepEqual(state.told, ['a: a 1']);
  await pass(3000);
  assert.equal(state.taken, 1, 'nothing has changed');
  for (let n = 0; n < 10; n++) {
    pictures.change('a');
    await pass(100);
  }
  assert.equal(state.taken, 2, 'many steps within a second need one picture');
  // What a step has started can show later.
  await pass(4000);
  assert.equal(state.taken, 6);
  await pass(2000);
  const { taken } = state;
  await pass(20_000);
  assert.equal(state.taken, taken, 'a page at rest is left alone');
  watch({ rest: 2000 });
  pictures.change('a');
  await pass(3900);
  assert(state.taken - taken <= 2, 'little motion needs few pictures');
});

test('nobody takes a picture for a card that is out of sight', async (t) => {
  const { state, pictures, pass, watch } = setup(t);
  pictures.change('a');
  await pass(3000);
  assert.equal(state.taken, 0);
  watch();
  await pass(100);
  pictures.change('a');
  pictures.away();
  await pass(5000);
  assert.equal(state.taken, 1);
  // The card comes back with the last picture at once, and with one of the page as it is now.
  watch();
  assert.deepEqual(state.told.slice(1), ['a: a 1']);
  await pass(1100);
  assert.deepEqual(state.told.slice(2), ['a: a 2']);
  // A picture that is on its way when the person looks elsewhere goes nowhere.
  const held = Promise.withResolvers<void>();
  state.hold = held.promise;
  pictures.change('a');
  await pass(1000);
  assert.equal(state.taken, 3);
  pictures.away();
  held.resolve();
  await pass(100);
  assert.equal(state.told.length, 3);
});

test('the pictures end at once with the run and with the access', async (t) => {
  for (const end of ['run', 'access']) {
    const { state, pictures, pass, watch } = setup(t);
    watch();
    await pass(1100);
    const held = Promise.withResolvers<void>();
    state.hold = held.promise;
    pictures.change('a');
    await pass(100);
    assert.equal(state.taken, 2);
    if (end === 'run') watch({ live: false });
    else pictures.still('a');
    held.resolve();
    await pass(8000);
    assert.equal(state.taken, 2, end);
    assert.deepEqual(state.told, ['a: a 1'], end);
    t.mock.timers.reset();
  }
});

test('a run that went on out of sight shows its page once as it is now', async (t) => {
  const { state, pictures, pass, watch } = setup(t);
  watch();
  await pass(100);
  pictures.away();
  pictures.change('a');
  watch({ live: false });
  await pass(9000);
  assert.deepEqual(state.told, ['a: a 1', 'a: a 1', 'a: a 2']);
  // Nothing has changed since, so the card needs no other one.
  pictures.away();
  watch({ live: false });
  await pass(3000);
  assert.equal(state.taken, 2);
  // Without the access there is no new picture at all.
  pictures.away();
  pictures.change('a');
  pictures.still('a');
  watch({ live: false });
  await pass(3000);
  assert.equal(state.taken, 2);
});

test('each conversation gets the pictures of its own page, and the same one only once', async (t) => {
  const { state, pictures, pass, watch } = setup(t);
  state.still = true;
  watch();
  await pass(100);
  pictures.change('b');
  pictures.change('a');
  await pass(3000);
  assert(state.taken > 1);
  assert.deepEqual(state.told, ['a: a same']);
  pictures.keep('b', 'left');
  assert.equal(state.told.length, 1);
  watch({ run: 'b' });
  assert.deepEqual(state.told, ['a: a same', 'b: left']);
  // A page that is gone leaves no picture behind for the next one.
  pictures.away();
  pictures.forget('b');
  state.still = false;
  watch({ run: 'b' });
  assert.equal(state.told.length, 2);
  await pass(1100);
  assert.match(state.told.at(-1)!, /^b: b \d+$/);
});

test('a page gives its icon as the pixels of a small picture and nothing else', async () => {
  const small = 'data:image/png;base64,iVBORw0KGgo=';
  const redraw = (picture: string) => ({ width: picture === small ? 32 : 64, height: 32, picture: 'new ' + picture.length });
  assert.equal(readIcon(small, redraw), 'new ' + small.length);
  for (const answer of [
    'data:image/png;base64,AAAA',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,iVBORw0KGgo=" onerror="x',
    'https://example.org/icon.png',
    small + 'A'.repeat(20_000),
    '',
    7,
    null,
    { toString: () => small },
  ])
    assert.equal(readIcon(answer, redraw), '', JSON.stringify(answer)?.slice(0, 60));

  const tried: string[] = [];
  const page = (answers: Record<string, unknown>) => ({
    executeJavaScriptInIsolatedWorld: async (_world: number, [source]: { code: string }[]) => {
      const address = JSON.parse(/image\.src = (".*");/.exec(source!.code)![1]!) as string;
      tried.push(address);
      if (answers[address] === undefined) throw new Error('The page is gone.');
      return answers[address];
    },
  });
  const site = 'https://example.org/';
  assert.equal(await siteIcon(page({ [site + 'b"']: small }), ['app://gw/x', 'file:///etc/x', site + 'a', site + 'b"'], redraw), 'new ' + small.length);
  assert.deepEqual(tried, [site + 'a', site + 'b"'], 'only addresses of the web, up to the first that loads');
  assert.equal(await siteIcon(page({}), Array.from({ length: 50 }, (_, n) => site + n), redraw), '');
  assert.equal(tried.length, 6);
});
