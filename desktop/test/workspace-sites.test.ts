import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { WebContents } from 'electron';
import type { RunBrowserLoad } from '../src/main/run-browser-load.ts';
import { SiteAgent, type AgentRun, type AgentTab } from '../src/workspace/site-agent.ts';
import { cover, originOf, shown, type Box } from '../src/workspace/site-tab.ts';
import { SiteDesk, type SiteCommand, type SiteResult } from '../src/workspace/sites.ts';

const [A, B] = ['http://localhost:4200', 'http://localhost:4300'];
const place = { run: 'run', tab: 'tab', origin: A };
type Input = Record<string, unknown>;

/** The core with its grants. It answers `next` only when something has changed. */
function setup() {
  const state = {
    version: 0,
    grants: {} as Record<string, string[]>,
    commands: [] as SiteCommand[],
    running: [] as string[],
    lost: false,
    held: undefined as Promise<void> | undefined,
    calls: [] as string[],
    finished: [] as Input[],
    ended: [] as string[],
    worked: [] as string[],
    perform: async (_command: SiteCommand, _signal: AbortSignal): Promise<SiteResult> => ({ text: 'Done.', origins: [A] }),
  };
  let wake = Promise.withResolvers<void>();
  const change = () => {
    state.version++;
    wake.resolve();
    wake = Promise.withResolvers();
  };
  const reply = (run: string) => ({ version: state.version, origins: [...(state.grants[run] ?? [])] });
  const answers: Record<string, (input: Input) => unknown> = {
    inspect: () => ({ agent: 'codex', connected: true, generation: 'account' }),
    allow({ id, generation, origin }) {
      assert.equal(generation, 'account');
      (state.grants[String(id)] ??= []).push(String(origin));
      change();
      return reply(String(id));
    },
    revoke({ id, origin }) {
      state.grants[String(id)] = (state.grants[String(id)] ?? []).filter((site) => origin && site !== origin);
      change();
      return reply(String(id));
    },
    async next({ version }) {
      while (version === state.version && !state.lost) await wake.promise;
      if (state.lost) throw new Error('UNAVAILABLE');
      const { grants, running } = structuredClone({ grants: state.grants, running: state.running });
      return { version: state.version, grants, running, commands: state.commands.splice(0) };
    },
    finish(input) {
      state.finished.push(input);
      return true;
    },
  };
  const core = {
    async call(method: string, input: unknown) {
      const name = method.replace('private.sites.', '');
      state.calls.push(name);
      await state.held;
      if (state.lost) throw new Error('UNAVAILABLE');
      return answers[name]!(input as Input);
    },
  };
  const desk = new SiteDesk(
    core,
    (command, signal) => {
      state.worked.push(command.id);
      return state.perform(command, signal);
    },
    (run) => state.ended.push(run),
  );
  const allow = async (where = place) => {
    await desk.ask(where);
    await desk.allow(where.origin, () => where);
  };
  const send = (command: Partial<SiteCommand> = {}) => {
    const next = { id: 'command', run: 'run', action: 'text', deadline: Date.now() + 45_000, ...command };
    state.commands.push(next);
    state.running = [next.id];
    change();
  };
  return { state, desk, allow, send, change };
}

test('an approval counts once, for the page that the person was asked about', async () => {
  const { state, desk } = setup();
  await assert.rejects(desk.allow(A, () => place), /STALE/);
  await desk.ask(place);
  await assert.rejects(desk.allow(B, () => place), /STALE/);
  await assert.rejects(desk.allow(A, () => place), /STALE/, 'the question is over');
  for (const now of [undefined, { ...place, run: 'other' }, { ...place, tab: 'other' }, { ...place, origin: B }]) {
    await desk.ask(place);
    await assert.rejects(desk.allow(A, () => now), /STALE/);
  }
  assert(!state.calls.includes('allow'));
  await desk.ask(place);
  await desk.allow(A, () => place);
  assert.deepEqual([desk.of('run'), desk.of('other')], [[A], []]);
  await desk.revoke('run');
});

test('a later question replaces the earlier one, and a revocation ends it', async () => {
  const { state, desk } = setup();
  await desk.ask(place);
  await desk.ask({ ...place, origin: B });
  await assert.rejects(desk.allow(A, () => place), /STALE/);
  await desk.ask(place);
  await desk.revoke('run', A);
  await assert.rejects(desk.allow(A, () => place), /STALE/);
  assert(!state.calls.includes('allow'));
});

test('a page that changes while the core answers gets no access', async () => {
  const { state, desk } = setup();
  let now = place;
  const held = Promise.withResolvers<void>();
  await desk.ask(place);
  state.held = held.promise;
  const allowing = desk.allow(A, () => now);
  await delay(1);
  now = { ...place, origin: B };
  held.resolve();
  await assert.rejects(allowing, /STALE/);
  assert.deepEqual([desk.of('run'), state.grants['run']], [[], []]);
});

test('no account means no approval', async () => {
  const { state, desk } = setup();
  const core = { call: async () => ({ agent: 'codex', connected: false }) };
  const signedOut = new SiteDesk(core, state.perform, () => undefined);
  assert.deepEqual(await signedOut.ask(place), { agent: 'codex', connected: false });
  await assert.rejects(signedOut.allow(A, () => place), /STALE/);
  assert.deepEqual(desk.of('run'), []);
});

test('revoked access ends at once and no late answer brings it back', async () => {
  const { state, desk, allow, change } = setup();
  await allow();
  await allow({ ...place, origin: B });
  const held = Promise.withResolvers<void>();
  state.held = held.promise;
  const revoking = desk.revoke('run', A);
  assert.deepEqual(desk.of('run'), [B], 'before the core knows');
  assert.deepEqual(state.ended, ['run']);
  change();
  await delay(5);
  assert.deepEqual(desk.of('run'), [B]);
  held.resolve();
  await revoking;
  assert.deepEqual([desk.of('run'), state.grants['run']], [[B], [B]]);
  await allow();
  assert.deepEqual(desk.of('run'), [B, A], 'the person can allow it again');
  await desk.revoke('run');
  assert.deepEqual([desk.of('run'), state.grants['run']], [[], []]);
});

test('access ends when the core drops it', async () => {
  const { state, desk, allow, change } = setup();
  await allow();
  state.grants = {};
  change();
  await delay(5);
  assert.deepEqual([desk.of('run'), state.ended], [[], ['run']]);
});

test('without the core nobody keeps access', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => {
    for (let n = 0; n < 40; n++) {
      await new Promise(setImmediate);
      t.mock.timers.tick(100);
    }
  };
  const { state, desk, allow, send, change } = setup();
  await allow();
  let reason: unknown;
  state.perform = (_command, signal) =>
    new Promise((done) =>
      signal.addEventListener('abort', () => {
        reason = signal.reason;
        done({ error: 'Stopped.', origins: [] });
      }),
    );
  send();
  await settle();
  state.lost = true;
  change();
  await settle();
  assert.deepEqual([desk.of('run'), state.ended], [[], ['run']]);
  assert.equal(reason, 'Access to this site ended.');
});

test('a command runs once and its answer names the run', async () => {
  const { state, desk, allow, send, change } = setup();
  await allow();
  send();
  await delay(5);
  change();
  await delay(5);
  assert.deepEqual(state.worked, ['command']);
  assert.deepEqual(state.finished, [{ id: 'run', command: 'command', text: 'Done.', origins: [A] }]);
  state.perform = async () => {
    throw new Error('/private/path');
  };
  send({ id: 'second' });
  await delay(5);
  assert.match(JSON.stringify(state.finished), /could not do this/);
  assert.doesNotMatch(JSON.stringify(state.finished), /private/);
  await desk.revoke('run');
});

test('a command stops when nobody waits for it and before its time is over', async () => {
  const { state, desk, allow, send, change } = setup();
  await allow();
  const reasons: unknown[] = [];
  state.perform = (_command, signal) =>
    new Promise((done) =>
      signal.addEventListener('abort', () => {
        reasons.push(signal.reason);
        done({ error: 'Stopped.', origins: [] });
      }),
    );
  send();
  await delay(5);
  state.running = [];
  change();
  await delay(5);
  send({ id: 'late', deadline: Date.now() + 2010 });
  await delay(40);
  assert.match(String(reasons[0]), /cancelled/);
  assert.match(String(reasons[1]), /did not answer in time/);
  await desk.revoke('run');
});

test('a site is an exact origin of a web page', () => {
  assert.equal(originOf('http://LOCALHOST:4200/a?b#c'), A);
  assert.equal(originOf('https://shop.example:443/'), 'https://shop.example');
  assert.notEqual(originOf('https://localhost:4200'), A);
  for (const other of ['', 'about:blank', 'file:///etc/hosts', 'data:text/html,x', 'javascript:0', 'blob:' + A + '/x'])
    assert.equal(originOf(other), '', other);
});

test('an address for the agent leaves out what could open a session', () => {
  assert.equal(shown(A + '/orders?page=2&status=open#top'), A + '/orders?page=2&status=open#top');
  assert.equal(shown(A + '/cb?code=verysecret&state=1#access_token=abcdefgh'), A + '/cb?code=…&state=1#access_token=…');
  assert.equal(shown(A + '/x?q=' + 'a'.repeat(25)), A + '/x?q=…');
  assert.equal(shown('http://user:word@localhost:4200/'), A + '/');
  assert.equal(shown('nonsense'), '');
});

test('hidden parts of a picture are painted over, also at its edges', () => {
  const pixels = Buffer.alloc(6 * 4 * 4, 1);
  cover(pixels, { width: 6, height: 4 }, [{ x: 3, y: 1, width: 1, height: 1 }, { x: -5, y: 3.5, width: 5, height: 9 }]);
  const gray = Array.from({ length: 24 }, (_, i) => (pixels.readUInt32BE(i * 4) === 0x808080ff ? '#' : '.')).join('');
  assert.equal(gray.match(/.{6}/g)!.join('\n'), '..###.\n..###.\n#.###.\n#.....');
});

/**
 * A page as the debugger shows it: a button, a field with a card number, a frame of the same site and one of another
 * site. `under` is what a click would reach.
 */
function fakePage(first = A + '/orders') {
  const target = new EventEmitter();
  const page = {
    url: first,
    sent: [] as string[],
    under: { backendNodeId: 1, frameId: 'main' },
    box: { x: 10, y: 20 },
    kind: 'button',
    /** Holds this command until the promise ends. */
    hold: undefined as { method: string; until: Promise<unknown> } | undefined,
    /** Runs before this command is answered. */
    before: undefined as { method: string; run: () => void } | undefined,
    history: [first] as string[],
    index: 0,
  };
  const frames: Record<string, { origin: () => string; url: () => string }> = {
    main: { origin: () => originOf(page.url), url: () => page.url },
    own: { origin: () => originOf(page.url), url: () => 'about:srcdoc' },
    other: { origin: () => B, url: () => B + '/ad' },
  };
  const tree = {
    frame: { id: 'main', url: first },
    childFrames: [{ frame: { id: 'own', url: '' } }, { frame: { id: 'other', url: B } }],
  };
  const line = (id: number, role: string, name: string, childIds: string[] = []) => ({
    nodeId: String(id),
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    childIds,
  });
  const nodes: Record<string, unknown[]> = {
    main: [line(9, 'RootWebArea', '', ['1', '2', '3']), line(1, 'button', 'Save'), line(2, 'Iframe', ''), line(3, 'Iframe', '')],
    own: [line(19, 'RootWebArea', '', ['11']), line(11, 'button', 'Inner')],
    other: [line(29, 'RootWebArea', '', ['21']), line(21, 'button', 'Secret')],
  };
  const inFrame: Record<number, string> = { 2: 'own', 3: 'other' };
  const call = (script: string) => {
    if (script.includes('this.localName')) return page.kind;
    if (script.includes('elementFromPoint')) return '';
    if (script.includes('probe')) return null;
    if (script.includes('password: this.type')) return { password: page.kind === 'password', url: page.url };
    if (script.includes('innerText')) return { total: 5, part: 'Words', from: '' };
    return undefined;
  };
  const evaluate = (script: string, frame?: string) => {
    if (script.startsWith('[self.origin')) return [frames[frame!]!.origin(), frames[frame!]!.url()];
    if (script.startsWith('[innerWidth')) return [800, 600, 1];
    if (script.includes('cc-')) return frame === 'main' ? [[5, 6, 70, 8]] : [];
    return call(script);
  };
  const answer = (method: string, p: Input): unknown => {
    const node = Number(p['backendNodeId']);
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: tree };
      case 'Page.createIsolatedWorld':
        return { executionContextId: p['frameId'] };
      case 'Runtime.evaluate':
        if (String(p['expression']).includes('gaterookSelected'))
          return { result: String(p['expression']).includes('"chosen"') ? { objectId: 'node 1' } : {} };
        return { result: { value: evaluate(String(p['expression']), p['contextId'] as string) } };
      case 'Runtime.enable':
        target.emit('message', {}, 'Runtime.executionContextCreated', {
          context: { id: 'main', auxData: { type: 'isolated', frameId: 'main' } },
        });
        return {};
      case 'Accessibility.getFullAXTree':
        return { nodes: nodes[String(p['frameId'])] };
      case 'DOM.describeNode':
        return { node: { backendNodeId: 1, attributes: [], frameId: inFrame[node] } };
      case 'DOM.getFrameOwner':
        return { backendNodeId: p['frameId'] === 'own' ? 2 : 3 };
      case 'DOM.getContentQuads': {
        const { x, y } = node === 1 ? page.box : { x: 100 * node, y: 50 };
        return { quads: [[x, y, x + 60, y, x + 60, y + 30, x, y + 30]] };
      }
      case 'DOM.resolveNode':
        return { object: { objectId: 'node ' + node } };
      case 'Runtime.callFunctionOn':
        return { result: { value: call(String(p['functionDeclaration'])) } };
      case 'Page.getLayoutMetrics':
        return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      case 'DOM.getNodeForLocation':
        return page.under;
      case 'Page.captureScreenshot':
        return { data: Buffer.from('picture').toString('base64') };
    }
    return {};
  };
  const contents = {
    debugger: Object.assign(target, {
      attach: () => undefined,
      detach: () => target.emit('detach'),
      async sendCommand(method: string, params: Input) {
        page.sent.push(method + (params['type'] ? ' ' + String(params['type']) : ''));
        if (page.before?.method === method) page.before.run();
        if (page.hold?.method === method) await page.hold.until;
        return answer(method, params);
      },
    }),
    navigationHistory: {
      getActiveIndex: () => page.index,
      getEntryAtIndex: (at: number) => (page.history[at] ? { url: page.history[at] } : null),
      goToOffset: (step: number) => (page.url = page.history[(page.index += step)]!),
    },
    getURL: () => page.url,
    getTitle: () => 'Orders',
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    setBackgroundThrottling: () => undefined,
  };
  return { page, contents: contents as unknown as WebContents };
}

function browser() {
  const allowed = new Set([A]);
  const pages: Record<string, ReturnType<typeof fakePage>['page']> = {};
  const tabs = new Map<string, AgentTab>();
  const run: AgentRun = { tabs, current: 'one' };
  const drawn: { hidden: readonly Box[]; part: Box | undefined }[] = [];
  const closed: string[] = [];
  /** How the next address loads. */
  const loads = { open: async (page: { url: string }, url: string) => void (page.url = url) };
  const add = (id: string, url?: string) => {
    const { page, contents } = fakePage(url);
    pages[id] = page;
    const load = { error: undefined, open: (url: string) => loads.open(page, url), reload: () => undefined };
    const tab: AgentTab = { id, view: { webContents: contents }, load: load as unknown as RunBrowserLoad, failed: false };
    tabs.set(id, tab);
    return tab;
  };
  const agent = new SiteAgent({
    run: (id) => (id === 'run' ? run : undefined),
    allowed: (id) => (id === 'run' ? [...allowed] : []),
    add: () => (tabs.size < 8 ? add('new' + tabs.size, 'about:blank') : undefined),
    close: (_run, tab) => {
      closed.push(tab.id);
      tabs.delete(tab.id);
    },
    place: () => undefined,
    draw: (_jpeg, _view, hidden, part) => {
      drawn.push({ hidden, part });
      return 'jpeg';
    },
  });
  const stop = new AbortController();
  const act = (action: string, input: Partial<SiteCommand> = {}) =>
    agent.perform({ id: 'command', run: 'run', deadline: 0, action, ...input }, stop.signal);
  const ref = async (name: string) =>
    new RegExp(`"${name}" \\[ref=(\\w+)\\]`).exec((await act('snapshot')).text ?? '')?.[1] ?? '';
  add('one');
  return { agent, act, ref, add, run, tabs, pages, allowed, drawn, closed, loads, stop };
}

test('the agent sees the tabs of allowed sites and only learns that there are others', async () => {
  const { act, add } = browser();
  add('two', B + '/secret');
  const { text, origins } = await act('tabs');
  assert.match(text!, /- one \(the developer sees this one\): "Orders" http:\/\/localhost:4200\/orders\n1 more/);
  assert.doesNotMatch(text!, /two|secret|4300/);
  assert.deepEqual(origins, [A]);
  assert.match((await act('tabs', { run: 'other' })).error!, /browser of this run is closed/);
});

test('an action never reaches a tab of another site', async () => {
  const { act, add, pages, allowed, run } = browser();
  add('two', B + '/secret');
  run.used = 'two';
  for (const action of ['snapshot', 'text', 'screenshot', 'reload']) {
    const refused = await act(action, { tab: 'two' });
    assert.match(refused.error!, /shows another site/);
    assert.deepEqual(refused.origins, []);
  }
  assert.match((await act('text', { tab: 'three' })).error!, /no such tab/);
  assert.equal((await act('text')).text, 'Words', 'it takes the allowed tab instead');
  assert.deepEqual(pages['two']!.sent, []);
  allowed.clear();
  assert.match((await act('text')).error!, /No tab shows an allowed site/);
});

test('a snapshot leaves out a frame of another site', async () => {
  const { text } = await browser().act('snapshot');
  assert.match(text!, /button "Save"/);
  assert.match(text!, /button "Inner"/);
  assert.match(text!, /another site, which is not available here/);
  assert.doesNotMatch(text!, /Secret/);
});

test('a click is refused where a frame of another site lies on top', async () => {
  const { act, ref, pages } = browser();
  const save = await ref('Save');
  assert.match((await act('click', { ref: save })).text!, /^Clicked button "Save"\./);
  const page = pages['one']!;
  page.under = { backendNodeId: 21, frameId: 'other' };
  page.sent = [];
  assert.match((await act('click', { ref: save })).error!, /belongs to a site that is not allowed/);
  assert(!page.sent.includes('Input.dispatchMouseEvent mousePressed'));
  assert.match((await act('click', { ref: 'e99' })).error!, /no element "e99"/);
});

test('a password goes only to a page of this computer', async () => {
  const { act, ref, add, allowed, pages, run } = browser();
  const site = 'https://shop.example';
  allowed.add(site);
  add('shop', site + '/login');
  for (const tab of ['one', 'shop']) {
    run.used = tab;
    const save = await ref('Save');
    pages[tab]!.kind = 'password';
    const { error } = await act('type', { ref: save, text: 'word' });
    assert.equal(error, tab === 'one' ? undefined : 'This is a password field, or a field that cannot be checked. Ask the developer to fill it in.');
    assert.equal(pages[tab]!.sent.includes('Input.insertText'), tab === 'one');
  }
});

test('nothing leaves a page that moved to another site during the action', async () => {
  const { act, pages } = browser();
  const page = pages['one']!;
  for (const [action, method] of [['snapshot', 'Accessibility.getFullAXTree'], ['screenshot', 'Page.captureScreenshot']]) {
    page.url = A + '/orders';
    page.before = { method: method!, run: () => (page.url = B + '/secret') };
    const { text, jpeg, error } = await act(action!);
    assert.deepEqual([text, jpeg], [undefined, undefined]);
    assert.match(error!, /not allowed|another site/);
  }
});

test('the person ends an action at once, and nothing more of it reaches the page', async () => {
  const { act, ref, tabs, pages } = browser();
  const save = await ref('Save');
  const held = Promise.withResolvers<void>();
  const page = pages['one']!;
  page.hold = { method: 'DOM.scrollIntoViewIfNeeded', until: held.promise };
  const clicking = act('click', { ref: save });
  await delay(5);
  tabs.get('one')!.interrupt!('The developer used the page just now.');
  assert.equal((await clicking).error, 'The developer used the page just now.');
  page.sent = [];
  held.resolve();
  await delay(5);
  assert(!page.sent.some((sent) => /mouse(Moved|Pressed)/.test(sent)), page.sent.join());
  page.hold = undefined;
  assert.match((await act('click', { ref: save })).text!, /^Clicked/, 'the next action works again');
});

test('the core ends an action, and access that ended takes the tab away', async () => {
  const { act, agent, tabs, pages, stop, allowed } = browser();
  const held = Promise.withResolvers<void>();
  pages['one']!.hold = { method: 'Accessibility.getFullAXTree', until: held.promise };
  const reading = act('snapshot');
  await delay(5);
  allowed.clear();
  agent.release(tabs.get('one')!, 'Access to this site ended.');
  assert.equal((await reading).error, 'Access to this site ended.');
  assert.equal(tabs.get('one')!.site, undefined);
  allowed.add(A);
  const again = act('snapshot');
  await delay(5);
  stop.abort('The action was cancelled.');
  assert.equal((await again).error, 'The action was cancelled.');
  held.resolve();
});

test('while the person selects an element the agent only reads', async () => {
  const { act, ref, tabs } = browser();
  const save = await ref('Save');
  tabs.get('one')!.selection = 'token';
  assert.match((await act('click', { ref: save })).error!, /selecting an element/);
  assert.equal((await act('text')).text, 'Words');
});

test('the reference of a selected element works while its page is open', async () => {
  const { act, tabs } = browser();
  tabs.get('one')!.selected = { token: 'chosen', label: 'button Save' };
  assert.match((await act('click', { ref: 'chosen' })).text!, /^Clicked button Save\./);
  const { act: later, tabs: others } = browser();
  others.get('one')!.selected = { token: 'gone', label: 'button Save' };
  assert.match((await later('click', { ref: 'gone' })).error!, /no element "gone"/);
});

test('open stays on allowed sites and keeps no new tab that did not load', async () => {
  const { act, add, tabs, closed, loads, pages } = browser();
  assert.match((await act('open', { url: B + '/' })).error!, /another site/);
  assert.match((await act('open', { url: 'https://localhost:4200/' })).error!, /another site/, 'another scheme');
  assert.equal(tabs.size, 1);
  assert.match((await act('open', { url: A + '/new' })).text!, /^Opened the page\.\nThe tab new1 shows "Orders" http:\/\/localhost:4200\/new$/);
  loads.open = async (page) => void (page.url = B + '/login');
  const moved = await act('open', { url: A + '/leaves' });
  assert.match(moved.error!, /now shows another site/);
  loads.open = async () => {
    throw Object.assign(new Error('refused'), { code: 'ERR_CONNECTION_REFUSED' });
  };
  assert.match((await act('open', { url: A + '/down' })).error!, /did not load: ERR_CONNECTION_REFUSED/);
  assert.equal(closed.length, 2);
  await act('open', { url: A + '/down', tab: 'one' });
  assert(tabs.has('one'), 'a tab of the person stays');
  assert.equal(pages['one']!.url, A + '/orders');
  while (tabs.size < 8) add('more' + tabs.size);
  assert.match((await act('open', { url: A + '/' })).error!, /most tabs/);
});

test('the history leads only to allowed sites', async () => {
  const { act, pages } = browser();
  const page = pages['one']!;
  Object.assign(page, { history: [B + '/login', A + '/orders', A + '/next'], index: 1 });
  assert.match((await act('back')).error!, /on another site/);
  assert.match((await act('forward')).text!, /Went forward\.\n.*\/next/);
  assert.match((await act('forward')).error!, /no page to go forward to/);
});

test('a crashed page can only be loaded again', async () => {
  const { act, tabs, pages } = browser();
  tabs.get('one')!.failed = true;
  assert.match((await act('text')).error!, /crashed/);
  assert.deepEqual(pages['one']!.sent, []);
  assert.match((await act('reload')).text!, /Reloaded/);
  assert.equal((await act('text')).text, 'Words');
});

test('a picture hides card details and other sites, or there is none', async () => {
  const { act, ref, drawn, pages } = browser();
  const { text, jpeg } = await act('screenshot');
  assert.deepEqual([jpeg, /Gray areas/.test(text!)], ['jpeg', true]);
  assert.deepEqual(drawn[0]!.hidden, [{ x: 300, y: 50, width: 60, height: 30 }, { x: 5, y: 6, width: 70, height: 8 }]);
  const save = await ref('Save');
  await act('screenshot', { ref: save });
  assert.deepEqual(drawn[1]!.part, { x: 10, y: 20, width: 60, height: 30 });
  const page = pages['one']!;
  page.before = { method: 'Page.captureScreenshot', run: () => page.box.x++ };
  assert.match((await act('screenshot', { ref: save })).error!, /keeps moving/);
  assert.equal(drawn.length, 2);
});
