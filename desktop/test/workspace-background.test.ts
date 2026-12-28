import assert from 'node:assert/strict';
import test from 'node:test';
import { Background, type MenuRow } from '../src/workspace/background.ts';

function setup(battery = false) {
  const said: [readonly MenuRow[] | undefined, string][] = [];
  const awake: boolean[] = [];
  const power = { battery };
  const background = new Background({ menu: (rows, words) => said.push([rows, words]), awake: (on) => awake.push(on), battery: () => power.battery });
  return { background, said, awake, power };
}
const task = { mode: 'assist', status: 'Running' };

test('GateRook goes on without its window only while Assist is on', () => {
  const { background, said } = setup();
  assert.equal(background.stays, false);
  background.settle({ on: true, level: 'autopilot' });
  assert.equal(background.stays, true);
  // The title bar says the same, so the menu bar has nothing to add yet.
  assert.equal(said.length, 0);
  background.hide(true);
  background.follow([task, { mode: 'bypass', status: 'Running' }, { ...task, status: 'In review' }]);
  assert.deepEqual(said.map(([, words]) => words), ['Autopilot is on', 'Autopilot works on 1 task']);
  assert.deepEqual(said.at(-1)![0]!.flatMap(({ act }) => act ?? []), ['open', 'off', 'quit']);
  // Nothing is drawn again without news.
  background.follow([task]);
  assert.equal(said.length, 2);
  background.hide(false);
  assert.equal(said.at(-1)![0], undefined);
  background.settle({ on: false, level: 'autopilot' });
  assert.equal(background.stays, false);
  for (const odd of [undefined, null, 'on', { on: 'yes' }]) {
    background.settle(odd);
    assert.equal(background.stays, false);
  }
});

test('an answer that is no news of Assist changes nothing', () => {
  const { background, awake } = setup();
  background.settle({ on: true, level: 'merge' });
  background.follow([task]);
  // The picture of an idea, for a new ticket.
  background.settle({ id: 'x', name: 'Screenshot.jpg', size: 1200, picture: true });
  assert.equal(background.stays, true);
  assert.deepEqual(awake, [true]);
  background.settle(undefined);
  assert.equal(background.stays, false);
});

test('the computer stays awake while Assist works, and only on mains power', () => {
  const { background, awake, power } = setup();
  background.settle({ on: true, level: 'merge' });
  assert.equal(awake.length, 0);
  background.follow([task]);
  background.follow([task, { mode: 'bypass', status: 'Running', kind: 'release' }]);
  assert.deepEqual(awake, [true]);
  power.battery = true;
  background.follow([task]);
  assert.deepEqual(awake, [true, false]);
  power.battery = false;
  background.follow([task]);
  background.settle({ on: false });
  assert.deepEqual(awake, [true, false, true, false]);
});
