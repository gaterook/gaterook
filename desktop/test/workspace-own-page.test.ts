import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentTab } from '../src/workspace/site-agent.ts';
import { OwnPage } from '../src/workspace/own-page.ts';
import { rendererMethods } from '../src/workspace/renderer-methods.ts';

type Input = Record<string, unknown>;

/** The page of a run whose agent has just done something on it. */
function setup() {
  const state = {
    allowed: true,
    calls: [] as [string, Input][],
    /** What the core says about each question, one answer after the other. */
    answers: [] as string[],
    opened: [] as string[],
    person: false,
    reply: (method: string, _input: Input): unknown => ({ from: method }),
  };
  const core = {
    async call(method: string, input: object) {
      state.calls.push([method, input as Input]);
      if (method === 'private.page.ask') return { change: 'question' };
      if (method === 'private.page.wait') return { answer: state.answers.shift() ?? 'denied' };
      return state.reply(method, input as Input);
    },
  };
  const page = new OwnPage({
    core,
    run: 'run',
    allowed: () => state.allowed,
    open: async (_tab, address) => {
      if (state.person) state.opened.push(address);
      return state.person;
    },
  });
  const tab = { id: 'tab', notes: [], led: Date.now() } as unknown as AgentTab;
  const names = () => state.calls.map(([method]) => method);
  return { state, tab, names, answer: (method: string, input: unknown = {}) => page.answer(tab, method, input) };
}

const open = [
  'agent.list', 'agent.models', 'assist.get', 'context.picture', 'integration.scopes', 'integration.status', 'issue.fields', 'issue.get', 'issue.list',
  'issue.picture', 'issue.resolve', 'issue.stages', 'memory.list', 'memory.read', 'preferences.get', 'pull.read', 'repository.branches', 'repository.folders', 'repository.origins',
  'repository.search', 'review.diff', 'run.delete.preview', 'run.items', 'run.picture', 'services.refresh', 'services.status', 'workspace.snapshot',
];
const asked = ['comment.create', 'comment.edit', 'issue.create', 'issue.edit', 'issue.transition'];
const kept = ['draft.save', 'preferences.save', 'usage.refresh'];

test('an agent only reads on the page of GateRook, and everything else is refused', async () => {
  for (const method of rendererMethods) {
    const { answer, names, tab } = setup();
    const reply = await answer(method, { id: 'x' });
    if (open.includes(method)) assert.deepEqual([reply, names()], [{ value: { from: method } }, [method]], method);
    else if (asked.includes(method)) assert.deepEqual(names(), ['private.page.ask', 'private.page.wait'], method);
    else {
      assert.deepEqual(names(), [], method + ' reached the core');
      if (!kept.includes(method)) assert.deepEqual(reply, { error: 'AGENT_PAGE' }, method);
    }
    const quiet = [...open, ...kept, 'issue.draft.cancel', 'issue.draft.prepare', 'issue.stages.map', 'workspace.welcome'].includes(method);
    assert.equal(tab.notes.length > 0, !quiet, method + ': ' + tab.notes.join());
  }
  // What the page of the window has beside the methods is refused as well, and so is a method that nobody knows.
  for (const method of ['issue.download', 'private.issue.download', 'private.sites.allow', 'toString', '']) {
    const { answer, names } = setup();
    assert.deepEqual([await answer(method), names()], [{ error: 'AGENT_PAGE' }, []], method);
  }
});

test('the person agrees to each change of a ticket, but not to those of one that the agent has created', async () => {
  const { state, answer, names, tab } = setup();
  const assist = { on: true, level: 'merge' };
  state.reply = (method) =>
    method === 'assist.get' ? assist : method === 'issue.create' ? { id: 'j.1.2.3', key: 'GR-3' } : { id: 'changed' };
  const ticket = { id: 'j', scope: 'GR', title: 'Check links' };
  state.answers = ['', '', 'approved'];
  assert.deepEqual(await answer('issue.create', ticket), { value: { id: 'j.1.2.3', key: 'GR-3' } });
  assert.deepEqual(names(), ['private.page.ask', 'private.page.wait', 'private.page.wait', 'private.page.wait', 'issue.create']);
  assert.deepEqual(state.calls[0], ['private.page.ask', { id: 'run', method: 'issue.create', input: ticket }]);
  assert.equal(state.calls.at(-1)![1], ticket, 'the ticket system gets what the person has seen');
  assert.match(tab.notes.join(), /Your next action waits/);

  for (const method of ['issue.edit', 'issue.transition', 'comment.create', 'comment.edit']) {
    state.calls.length = 0;
    assert.deepEqual(await answer(method, { id: 'j.1.2.3' }), { value: { id: 'changed' } });
    assert.deepEqual(names(), ['assist.get', method], 'its own ticket');
    // Autopilot would begin with what the agent has made of its ticket.
    state.calls.length = 0;
    assist.level = 'autopilot';
    assert.deepEqual(await answer(method, { id: 'j.1.2.3' }), { error: 'CANCELLED' });
    assert.deepEqual(names(), ['assist.get', 'private.page.ask', 'private.page.wait'], 'its own ticket, while Autopilot takes tickets');
    assist.level = 'merge';
    state.calls.length = 0;
    assert.deepEqual(await answer(method, { id: 'j.1.2.4' }), { error: 'CANCELLED' });
    assert.deepEqual(names(), ['private.page.ask', 'private.page.wait'], 'the ticket of somebody else');
  }
  assert.match(tab.notes.join(), /did not agree/);
  state.calls.length = 0;
  assert.deepEqual(await answer('issue.create', ticket), { error: 'CANCELLED' }, 'every new ticket is a new question');
});

test('nothing happens after the access has ended', async () => {
  const { state, answer, names } = setup();
  state.allowed = false;
  assert.deepEqual([await answer('workspace.snapshot'), names()], [{ error: 'DENIED' }, []]);
  state.allowed = true;
  state.reply = () => {
    state.allowed = false;
    return 'private';
  };
  assert.deepEqual(await answer('run.items', { id: 'x' }), { error: 'DENIED' }, 'an answer that comes too late');

  const late = setup();
  late.state.answers = ['approved'];
  const { shift } = late.state.answers;
  late.state.answers.shift = function () {
    late.state.allowed = false;
    return shift.call(this) as string;
  };
  assert.deepEqual(await late.answer('issue.create', { id: 'j' }), { error: 'DENIED' });
  assert(!late.names().includes('issue.create'));
});

test('the view of the page and what is typed there stay out of the window of the person', async () => {
  const { state, answer, names } = setup();
  state.reply = () => 'of the person';
  assert.deepEqual(await answer('preferences.get', { id: 'filters' }), { value: 'of the person' });
  assert.deepEqual(await answer('preferences.save', { id: 'filters', value: [1] }), { value: true });
  assert.deepEqual(await answer('preferences.get', { id: 'filters' }), { value: [1] });
  assert.deepEqual(await answer('preferences.get', { id: 'recent' }), { value: 'of the person' });
  assert.deepEqual(await answer('draft.save', { id: 'launch', draft: { text: 'Hello', revision: 4 } }), { value: 5 });
  assert.deepEqual(await answer('usage.refresh'), { value: false });
  assert.deepEqual(names(), ['preferences.get', 'preferences.get']);
});

test('a link to a ticket opens in the page, and the agent gets the address of any other', async () => {
  const { state, answer, tab } = setup();
  state.reply = () => ({ id: 'j.1.2.3' });
  assert.deepEqual(await answer('link.open', { url: 'https://example.atlassian.net/browse/GR-3' }), { value: { ticket: 'j.1.2.3' } });
  state.reply = () => {
    throw new Error('DENIED');
  };
  assert.deepEqual(await answer('link.open', { url: 'https://example.org/a?b=1' }), { value: { opened: true } });
  assert.match(tab.notes.join(), /open https:\/\/example\.org\/a\?b=1\. GateRook did not open it for you/);
  assert.deepEqual(state.opened, []);
  state.person = true;
  await answer('link.open', { url: 'https://example.org/' });
  assert.deepEqual(state.opened, ['https://example.org/']);
  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'https://user:word@example.org/', 7, undefined])
    assert.deepEqual(await answer('link.open', { url }), { error: 'INVALID_INPUT' });
  for (const input of [undefined, null, 'text', []]) assert.deepEqual(await answer('link.open', input), { error: 'INVALID_INPUT' });
});
