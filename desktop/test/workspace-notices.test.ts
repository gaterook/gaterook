import assert from 'node:assert/strict';
import test from 'node:test';
import { noticeOf, Notices, type Notice } from '../src/workspace/notices.ts';

const hasRun = (id: string) => ['r1', 'r2'].includes(id);

test('a notice names a run that exists, with one line for its task and one for the news', () => {
  const news = { run: 'r1', title: 'PAY-318 · Show the refund reason', body: 'Codex has finished' };
  assert.deepEqual(noticeOf(news, hasRun), news);
  // The question of an agent can have any text.
  const long = noticeOf({ ...news, body: 'Codex asks:\n\n\u202eHow \u0000many  retries? ' + 'x'.repeat(300) }, hasRun);
  assert.match(long!.body, /^Codex asks: How many retries\? x+…$/);
  assert.equal(long!.body.length, 200);
  for (const input of [
    null,
    'r1',
    {},
    { ...news, run: 'gone' },
    { ...news, run: ['r1'] },
    { ...news, title: ' \n ' },
    { ...news, body: { toString: () => 'Codex has finished' } },
  ])
    assert.equal(noticeOf(input, hasRun), undefined);
});

function setup() {
  const state = { focused: false, on: [] as string[], opened: [] as string[], badges: [] as number[] };
  const presses = new Map<string, () => void>();
  const notices = new Notices(
    {
      focused: () => state.focused,
      show: ({ run, body }: Notice, pressed) => {
        const name = run + ': ' + body;
        state.on.push(name);
        presses.set(run, pressed);
        return { close: () => (state.on = state.on.filter((other) => other !== name)) };
      },
      open: (run) => state.opened.push(run),
      badge: (count) => state.badges.push(count),
    },
    hasRun,
  );
  return { state, notices, press: (run: string) => presses.get(run)!() };
}
const news = (run: string, body: string) => ({ run, title: 'A task', body });

test('a run has one notice, and none while the window is in front', () => {
  const { state, notices } = setup();
  notices.show(news('r1', 'Codex asks'));
  notices.show(news('r2', 'Codex has finished'));
  notices.show(news('r1', 'Codex has finished'));
  assert.deepEqual(state.on, ['r2: Codex has finished', 'r1: Codex has finished']);
  // The person comes back, and the window says all of it.
  notices.clear();
  assert.deepEqual(state.on, []);
  state.focused = true;
  notices.show(news('r1', 'Codex asks'));
  assert.deepEqual(state.on, []);
});

test('a press leads to the run', () => {
  const { state, notices, press } = setup();
  notices.show(news('r2', 'Codex has finished'));
  press('r2');
  assert.deepEqual(state.opened, ['r2']);
});

test('the icon takes only a number of waiting work', () => {
  const { state, notices } = setup();
  for (const count of [3, 0, -1, 1.5, '4', NaN, null]) notices.count(count);
  assert.deepEqual(state.badges, [3, 0]);
});
