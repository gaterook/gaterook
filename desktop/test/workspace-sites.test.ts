import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { WebContents } from 'electron';
import type { RunBrowserLoad } from '../src/main/run-browser-load.ts';
import { leads, note, SiteAgent, touch, type AgentRun, type AgentTab } from '../src/workspace/site-agent.ts';
import { cover, originOf, OWN_SITE, shown, type Box } from '../src/workspace/site-tab.ts';
import { closed, hostOf, SiteDesk, type SiteCommand, type SiteResult } from '../src/workspace/sites.ts';

const [A, B] = ['http://localhost:4200', 'http://localhost:4300'];
type Input = Record<string, unknown>;

/** The core with its list and its consents. It answers `next` only when something has changed. */
function setup() {
  const state = {
    version: 1,
    blocked: [] as string[],
    pages: [] as string[],
    commands: [] as SiteCommand[],
    running: [] as string[],
    /** The port of GRAI's page. */
    grai: 4999,
    lost: false,
    /** Requests that fail. */
    fails: [] as string[],
    held: undefined as Promise<void> | undefined,
    calls: [] as string[],
    finished: [] as Input[],
    changes: 0,
    worked: [] as string[],
    /** Whether the window offered a page of GateRook each time it asked. */
    offers: [] as unknown[],
    perform: async (_command: SiteCommand, _signal: AbortSignal): Promise<SiteResult> => ({ text: 'Done.', origins: [A] }),
  };
  let wake = Promise.withResolvers<void>();
  const change = () => {
    state.version++;
    wake.resolve();
    wake = Promise.withResolvers();
  };
  const list = () => ({ version: state.version, blocked: [...state.blocked] });
  const answers: Record<string, (input: Input) => unknown> = {
    'private.sites.settings': list,
    'private.sites.save': ({ block, unblock }) => {
      state.blocked = state.blocked.filter((domain) => domain !== unblock).concat(block ? [String(block)] : []);
      change();
      return list();
    },
    'private.sites.revoke': ({ id }) => {
      state.pages = state.pages.filter((run) => run !== id);
      change();
      return { version: state.version };
    },
    'private.sites.next': async ({ version, page }) => {
      state.offers.push(page);
      while (version === state.version && !state.lost) await wake.promise;
      if (state.lost) throw new Error('UNAVAILABLE');
      const { pages, running } = state;
      return { ...list(), pages: [...pages], running: [...running], commands: state.commands.splice(0) };
    },
    'private.sites.finish': (input) => {
      state.finished.push(input);
      return true;
    },
    'private.computer.page': ({ port }) => ({ own: port === state.grai }),
  };
  const core = {
    async call(method: string, input: unknown) {
      const name = method.split('.').at(-1)!;
      state.calls.push(name);
      await state.held;
      if (state.lost || state.fails.includes(name)) throw new Error('UNAVAILABLE');
      return answers[method]!(input as Input);
    },
  };
  const desk = new SiteDesk(
    core,
    (command, signal) => {
      state.worked.push(command.id);
      return state.perform(command, signal);
    },
    () => state.changes++,
  );
  /** The core says that the person has allowed the page of GateRook. */
  const consent = (...pages: string[]) => {
    state.pages = pages;
    change();
    return delay(5);
  };
  const send = (command: Partial<SiteCommand> = {}) => {
    const next = { id: 'command', run: 'run', action: 'text', deadline: Date.now() + 45_000, ...command };
    state.commands.push(next);
    state.running = [next.id];
    change();
  };
  /** The window is there. The list has arrived with the first answer. */
  const begin = async (page = () => true) => {
    const stop = desk.open(page);
    await delay(5);
    return stop;
  };
  return { state, desk, consent, send, change, begin };
}

test('every site is open to agents until the person blocks its domain', async () => {
  const { state, desk, begin } = setup();
  const stop = await begin();
  for (const origin of [A, B, 'https://bank.example', 'https://shop.example:8443'])
    assert.equal(desk.bars('run', origin), '', origin);
  assert.equal(desk.bars('run', ''), closed.empty);
  assert.deepEqual(await desk.save({ block: 'bank.example' }), ['bank.example']);
  assert.equal(state.changes, 1, 'the browser hears of it at once');
  for (const [origin, why] of [
    ['https://bank.example', closed.blocked],
    ['http://login.bank.example:8080', closed.blocked],
    ['https://a.b.bank.example.', closed.blocked],
    ['https://notbank.example', ''],
    ['https://bank.example.org', ''],
  ]) {
    assert.equal(desk.bars('run', origin!), why, origin);
    assert.equal(desk.bars('other', origin!), why, 'in every run');
  }
  await desk.save({ block: '10.0.0.1' });
  assert.deepEqual([desk.covering('10.0.0.1'), desk.covering('110.0.0.1'), desk.covering('LOGIN.bank.example.')], ['10.0.0.1', '', 'bank.example']);
  assert.deepEqual(await desk.save({ unblock: 'bank.example' }), ['10.0.0.1']);
  assert.equal(desk.bars('run', 'https://bank.example'), '');
  // A change in another window, and the end of the list with the core.
  state.blocked = ['shop.example'];
  assert.deepEqual(await desk.list(), ['shop.example']);
  stop();
});

test('an older answer never opens a site again', async () => {
  const { state, desk } = setup();
  const held = Promise.withResolvers<void>();
  const before = desk.list();
  await before;
  state.held = held.promise;
  const late = desk.save({ block: 'bank.example' });
  held.resolve();
  await late;
  state.version -= 1;
  state.blocked = [];
  await desk.list();
  assert.equal(desk.covering('bank.example'), 'bank.example');
});

test('a person means the host of an address, and a word alone is a slip', () => {
  for (const [typed, host] of [
    ['bank.example', 'bank.example'],
    [' https://Bank.Example:8443/login?from=home ', 'bank.example'],
    ['bank.example./', 'bank.example'],
    ['www.bücher.example', 'www.xn--bcher-kva.example'],
    ['localhost:4200', 'localhost'],
    ['http://wiki/start', 'wiki'],
    ['http://[2001:DB8::1]:80/', '[2001:db8::1]'],
    ['my_app.example', 'my_app.example'],
  ])
    assert.equal(hostOf(typed!), host, typed);
  for (const typed of ['', 'com', 'bank', 'two words.example', 'ftp://bank.example', 'https://', 'app://gw/', 'javascript:alert(1)', '*'])
    assert.equal(hostOf(typed), '', typed);
});

test('a page on which the person decides about agents stays closed to them, whoever opens it', async () => {
  const { state, desk } = setup();
  const page = 'http://127.0.0.1:4999';
  assert.equal(desk.bars('run', page), '', 'who serves it shows only when it is on its way');
  assert.equal(desk.refusal('run', page), closed.unsure);
  assert.equal(await desk.check(page + '/approvals'), closed.decides);
  assert.equal(desk.refusal('run', page), closed.decides);
  assert.deepEqual([desk.decides(page), desk.decides(A)], [true, false]);
  assert.equal(await desk.check('http://alias.example:4999/'), closed.decides, 'a name can lead to this computer');
  // Another program has the port now, and later GRAI again.
  state.grai = 5000;
  assert.equal(await desk.check(page), '');
  assert.equal(desk.refusal('run', page), '');
  state.grai = 4999;
  assert.equal(await desk.check(page), closed.decides);
  assert.equal(state.changes, 1, 'an agent that is there has to leave');
  state.fails = ['page'];
  assert.equal(await desk.check(A), closed.unsure);
  assert.equal(desk.refusal('run', A), closed.unsure);
  // Ports that GRAI cannot take need no question.
  const { length } = state.calls;
  for (const url of ['https://shop.example/', 'http://localhost/', 'http://localhost:1023/', 'about:blank']) assert.equal(await desk.check(url), '');
  assert.equal(state.calls.length, length);
  assert.equal(desk.refusal('run', 'https://shop.example'), '');
});

test('an agent waits until it is known who serves the pages on their way', async () => {
  const { state, desk } = setup();
  const held = Promise.withResolvers<void>();
  state.held = held.promise;
  const checks = [desk.check(A), desk.check(A + '/frame'), desk.check('http://localhost:4999/')];
  let over = false;
  const known = desk.known().then(() => (over = true));
  await delay(5);
  assert.deepEqual([over, state.calls], [false, ['page', 'page']], 'one question for each port');
  held.resolve();
  await known;
  assert.deepEqual(await Promise.all(checks), ['', '', closed.decides]);
  assert.equal(desk.refusal('run', A), '');
});

test('the page of GateRook ends at once, and no late answer brings it back', async () => {
  const { state, desk, consent, begin, change } = setup();
  const stop = await begin();
  assert.equal(desk.bars('run', OWN_SITE), closed.own);
  await consent('run', 'other');
  assert.deepEqual([desk.bars('run', OWN_SITE), desk.bars('third', OWN_SITE)], ['', closed.own]);
  const held = Promise.withResolvers<void>();
  state.held = held.promise;
  const { changes } = state;
  desk.revoke('run');
  assert.equal(desk.bars('run', OWN_SITE), closed.own, 'before the core knows');
  assert.equal(state.changes, changes + 1);
  change();
  await delay(5);
  assert.equal(desk.bars('run', OWN_SITE), closed.own);
  held.resolve();
  await delay(5);
  assert.deepEqual([state.pages, desk.bars('other', OWN_SITE)], [['other'], '']);
  // The person can allow it again in the conversation.
  await consent('run', 'other');
  assert.equal(desk.bars('run', OWN_SITE), '');
  // The core takes it back with the account.
  await consent();
  assert.equal(desk.bars('run', OWN_SITE), closed.own);
  stop();
});

test('a revocation that did not reach the core is repeated until it does', async (t) => {
  const { state, desk, consent, begin } = setup();
  const stop = await begin();
  await consent('run');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wait = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let n = 0; n < 20; n++) await new Promise(setImmediate);
  };
  const told = () => state.calls.filter((name) => name === 'revoke').length;
  state.fails = ['revoke'];
  desk.revoke('run');
  desk.revoke('run');
  desk.revoke('unknown');
  await wait(0);
  assert.deepEqual([desk.bars('run', OWN_SITE), state.pages, told()], [closed.own, ['run'], 1]);
  await wait(300);
  await wait(300);
  assert.equal(told(), 2, 'it waits longer each time');
  state.fails = [];
  await wait(300);
  assert.deepEqual([state.pages, told()], [[], 3]);
  await wait(60_000);
  assert.equal(told(), 3);
  stop();
});

test('without the core nobody goes on with an action or with the page of GateRook', async (t) => {
  const { state, desk, consent, begin, send, change } = setup();
  const stop = await begin();
  await consent('run');
  let reason: unknown;
  state.perform = (_command, signal) =>
    new Promise((done) =>
      signal.addEventListener('abort', () => {
        reason = signal.reason;
        done({ error: 'Stopped.', origins: [] });
      }),
    );
  send();
  await delay(5);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  state.lost = true;
  change();
  for (let n = 0; n < 40; n++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(100);
  }
  assert.equal(desk.bars('run', OWN_SITE), closed.own);
  assert.equal(reason, 'The action was cancelled.');
  stop();
});

test('a command runs once and its answer names the run', async () => {
  const { state, send, change, begin } = setup();
  const stop = await begin();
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
  stop();
});

test('an answer that the core does not accept still ends the command', async () => {
  const { state, send, begin } = setup();
  const stop = await begin();
  state.fails = ['finish'];
  send();
  await delay(5);
  assert.equal(state.calls.filter((name) => name === 'finish').length, 2, 'the second one only says that it failed');
  stop();
});

test('a command stops when nobody waits for it and before its time is over', async () => {
  const { state, send, change, begin } = setup();
  const stop = await begin();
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
  stop();
});

test('the core hears whether GateRook offers its page, and nobody asks after the end of the window', async () => {
  const { state, change, begin } = setup();
  let on = true;
  const stop = await begin(() => on);
  on = false;
  change();
  await delay(5);
  assert.deepEqual(state.offers, [true, true, false]);
  stop();
  change();
  await delay(5);
  const { length } = state.calls;
  change();
  await delay(5);
  assert.equal(state.calls.length, length);
});

test('a site is an exact origin of a web page', () => {
  assert.deepEqual(['app://gw', 'app://gw/#task/1', 'app://other/', 'app:gw'].map(originOf), [OWN_SITE, OWN_SITE, '', '']);
  assert.equal(shown('app://gw/#task/j.1.2.3/UINMS5LEGHF5CDZQRQLSFTZ7V5'), 'app://gw/#task/j.1.2.3/UINMS5LEGHF5CDZQRQLSFTZ7V5');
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
  assert.equal(shown('wss://user:word@live.example/feed?token=verysecret'), 'wss://live.example/feed?token=…');
  assert.equal(shown('about:blank'), 'about:blank');
  assert.equal(shown('nonsense'), '');
  const [hex, web, jwt] = ['9f8e7d6c5b4a39281706f5e4d3c2b1a0', 'q3-Zk_9aLw1Tn4-Vb7xR2', 'eyJhbGciOiJIUzI1NiJ9'];
  for (const [address, wanted] of [
    [`/reset/${hex}/confirm`, '/reset/…/confirm'],
    [`/invite/${web}`, '/invite/…'],
    [`/#${jwt}.${jwt}.abc`, '/#…'],
    [`/?${jwt}==`, '/?…=='],
    [`/#/join/${hex}?otp=123456`, '/#/join/…?otp=…'],
    ['/?code=123456&t=12345678901234567890', '/?code=…&t=…'],
    [`/?to=${encodeURIComponent('/reset/' + hex)}`, '/?to=…'],
  ])
    assert.equal(shown(A + address), A + wanted);
  // Everything that tells the agent where it is stays readable.
  for (const address of [
    '/blog/how-to-write-a-good-commit-message-in-2026',
    '/orders/a09948e4-4709-4f83-8810-77aedb25fa18/edit?author=ada&keyword=blue+shoes',
    '/orders/507f1f77bcf86cd799439011#/lines/12',
    '/catalog/' + encodeURIComponent('красные-кроссовки-42'),
    '/tasks/1f3b9c2e-fix-the-login-form?design=compact&state=open',
    '/phones/iphone15promax-256gb-blue-titanium',
  ])
    assert.equal(shown(A + address), A + address);
  assert.equal(shown(A + '/%ff/' + hex), A + '/%ff/…');
  // A page can give itself an address of two million characters.
  assert.equal(shown(A + '/#' + 'a'.repeat(2e6)).length, 2000);
});

test('hidden parts of a picture are painted over, also at its edges', () => {
  const pixels = Buffer.alloc(6 * 4 * 4, 1);
  cover(pixels, { width: 6, height: 4 }, [{ x: 3, y: 1, width: 1, height: 1 }, { x: -5, y: 3.5, width: 5, height: 9 }]);
  const gray = Array.from({ length: 24 }, (_, i) => (pixels.readUInt32BE(i * 4) === 0x808080ff ? '#' : '.')).join('');
  assert.equal(gray.match(/.{6}/g)!.join('\n'), '..###.\n..###.\n#.###.\n#.....');
});

/**
 * A page as the debugger shows it: a button (1), a frame of the same site (2) with a button (11), one of another site
 * (3) with a button (21), a field for a card number (5) and one for a password (6). `under` is what a click would
 * reach, `focus` what has the keyboard.
 */
function fakePage(first = A + '/orders') {
  const target = new EventEmitter();
  const page = {
    url: first,
    sent: [] as string[],
    under: { backendNodeId: 1, frameId: 'main' },
    focus: 1,
    box: { x: 10, y: 20 },
    kind: 'button',
    /** The type of the password field. A page can show what it holds. */
    password: 'password',
    /** What the page answers to typed text, and the text that it got. */
    write: null as string | number | null,
    written: [] as unknown[],
    set: null as string | null,
    choice: '',
    /** What lies over the element that is clicked. */
    cover: '',
    words: 'Words',
    /** Holds this command until the promise ends. */
    hold: undefined as { method: string; until: Promise<unknown> } | undefined,
    /** Runs before this command is answered. */
    before: undefined as { method: string; run: () => void } | undefined,
    history: [first] as string[],
    index: 0,
    waiting: false,
    other: B,
    inner: undefined as string | undefined,
    /** What the browser has kept of the console, by the event that tells it. */
    kept: [] as [method: string, params: Input][],
  };
  const frames: Record<string, { origin: () => string; url: () => string }> = {
    main: { origin: () => originOf(page.url), url: () => page.url },
    own: { origin: () => originOf(page.inner ?? page.url), url: () => page.inner ?? 'about:srcdoc' },
    other: { origin: () => page.other, url: () => page.other + '/ad' },
  };
  const line = (id: number, role: string, name: string, childIds: string[] = [], value?: string) => ({
    nodeId: String(id),
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    childIds,
    ...(value ? { value: { value } } : {}),
  });
  const nodes: Record<string, () => unknown[]> = {
    main: () => [
      line(9, 'RootWebArea', '', ['1', '5', '6', '2', '3']),
      line(1, 'button', 'Save'),
      line(2, 'Iframe', ''),
      line(3, 'Iframe', ''),
      line(5, 'textbox', 'Card', [], '4111 1111'),
      line(6, 'textbox', 'Password', [], page.password === 'password' ? '••••' : 'hunter2'),
    ],
    own: () => [line(19, 'RootWebArea', '', ['11']), line(11, 'button', page.inner ? 'Elsewhere' : 'Inner')],
    other: () => [line(29, 'RootWebArea', '', ['21']), line(21, 'button', 'Secret')],
  };
  const inFrame: Record<number, string> = { 2: 'own', 3: 'other' };
  const element = (id: number, localName: string, attributes: string[] = [], rest = {}) => ({
    backendNodeId: id,
    localName,
    attributes,
    ...rest,
  });
  const dom = () =>
    element(100, '', [], {
      children: [
        element(1, 'button'),
        element(5, 'input', ['autocomplete', 'cc-number']),
        // A component keeps its field to itself.
        element(4, 'my-field', [], { shadowRoots: [element(40, '', [], { children: [element(6, 'input', ['type', page.password])] })] }),
        element(2, 'iframe', [], { frameId: 'own', contentDocument: element(110, '', [], { children: [element(11, 'button')] }) }),
        element(3, 'iframe', [], { frameId: 'other' }),
      ],
    });
  const call = (script: string, node: number, args: unknown[]) => {
    if (script.includes('elementFromPoint')) return page.cover;
    if (script.includes('probe')) return page.set;
    if (script.includes('execCommand')) {
      if (typeof page.write !== 'string') page.written.push(args);
      return page.write;
    }
    if (script.includes('this.options')) return page.choice;
    if (script.includes('!!this.value')) return node !== 6 || page.password !== 'password';
    if (script.includes('innerText')) return { total: page.words.length, part: page.words, from: '' };
    if (script.includes('this.localName')) return node === 6 ? page.password : node === 5 ? 'text' : page.kind;
    return undefined;
  };
  const evaluate = (script: string, frame: string) => {
    if (script === 'self.origin') return frames[frame]!.origin();
    if (script.startsWith('[self.origin')) return [frames[frame]!.origin(), frames[frame]!.url()];
    if (script.startsWith('[innerWidth')) return [800, 600, 1];
    return call(script, 0, []);
  };
  const numbered = (p: Input) => Number(p['backendNodeId'] ?? String(p['objectId']).replace('node ', ''));
  const quad = (node: number) => {
    const { x, y } = node === 1 ? page.box : { x: 100 * node, y: 50 };
    return [x, y, x + 60, y, x + 60, y + 30, x, y + 30];
  };
  const answer = (method: string, p: Input): unknown => {
    switch (method) {
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame: { id: 'main', url: page.url, loaderId: page.url },
            childFrames: [
              { frame: { id: 'own', url: '', loaderId: page.inner ?? 'first' } },
              { frame: { id: 'other', url: page.other, loaderId: page.other } },
            ],
          },
        };
      case 'Page.createIsolatedWorld':
        return { executionContextId: p['frameId'] };
      case 'Runtime.evaluate': {
        const script = String(p['expression']);
        if (script.includes('gaterookSelected')) return { result: script.includes('"chosen"') ? { objectId: 'node 1' } : {} };
        if (script === 'document') return { result: { objectId: 'document' } };
        if (script.includes('activeElement')) return { result: { objectId: 'node ' + page.focus } };
        return { result: { value: evaluate(script, String(p['contextId'])) } };
      }
      case 'Runtime.enable':
        target.emit('message', {}, 'Runtime.executionContextCreated', {
          context: { id: 'main', auxData: { type: 'isolated', frameId: 'main' } },
        });
        for (const [id, frameId] of [[1, 'main'], [2, 'own'], [3, 'other']])
          target.emit('message', {}, 'Runtime.executionContextCreated', { context: { id, auxData: { type: 'default', frameId } } });
        for (const [method, params] of page.kept) target.emit('message', {}, method, params);
        return {};
      case 'Accessibility.getFullAXTree':
        return { nodes: nodes[String(p['frameId'])]!() };
      case 'DOM.describeNode':
        if (p['objectId'] === 'document') return { node: dom() };
        return { node: { backendNodeId: numbered(p), attributes: [], frameId: inFrame[numbered(p)] } };
      case 'DOM.getFrameOwner':
        return { backendNodeId: p['frameId'] === 'own' ? 2 : 3 };
      case 'DOM.getBoxModel':
        return { model: { border: quad(numbered(p)) } };
      case 'DOM.getContentQuads':
        return { quads: [quad(numbered(p))] };
      case 'DOM.resolveNode':
        return { object: { objectId: 'node ' + numbered(p) } };
      case 'Runtime.callFunctionOn': {
        const args = ((p['arguments'] ?? []) as { value: unknown }[]).map(({ value }) => value);
        return { result: { value: call(String(p['functionDeclaration']), numbered(p), args) } };
      }
      case 'Page.getLayoutMetrics':
        return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      case 'DOM.getNodeForLocation':
        return page.under;
      case 'Page.captureScreenshot':
        return { data: Buffer.from('picture').toString('base64') };
    }
    return {};
  };
  const contents = Object.assign(new EventEmitter(), {
    debugger: Object.assign(target, {
      attach: () => undefined,
      detach: () => target.emit('detach'),
      async sendCommand(method: string, params: Input) {
        page.sent.push(method + (params['type'] ? ' ' + String(params['type']) : '') + (params['userGesture'] ? ' as a user' : ''));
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
    isWaitingForResponse: () => page.waiting,
    stop: () => void page.sent.push('stop'),
    setBackgroundThrottling: () => undefined,
  });
  const frame = (event: string, params: Input) => target.emit('message', {}, event, params, '');
  return { page, contents: contents as unknown as WebContents, frame };
}

function browser() {
  const allowed = new Set([A]);
  const other = 'This one is closed.';
  const rule = (id: string, origin: string) => (id === 'run' && allowed.has(origin) ? '' : other);
  const pages: Record<string, ReturnType<typeof fakePage>['page']> = {};
  const frames: Record<string, ReturnType<typeof fakePage>['frame']> = {};
  const tabs = new Map<string, AgentTab>();
  const run = { tabs, current: 'one' } as { tabs: typeof tabs; current: string; used?: string } satisfies AgentRun;
  const drawn: { hidden: readonly Box[]; part: Box | undefined }[] = [];
  const closed: string[] = [];
  const steps: string[] = [];
  /** How the next address loads. */
  const loads = { open: async (page: { url: string }, url: string) => void (page.url = url) };
  /** Nobody has opened a browser in this run, there is no room for one, or the person has turned them off. */
  const gone = { now: false, full: false, off: false, known: 0 };
  const add = (id: string, url?: string, build?: string) => {
    const { page, contents, frame } = fakePage(url);
    pages[id] = page;
    frames[id] = frame;
    const load = { error: undefined, open: (url: string) => loads.open(page, url), reload: () => undefined };
    const tab: AgentTab = { id, view: { webContents: contents }, load: load as unknown as RunBrowserLoad, failed: false, notes: [], build };
    tabs.set(id, tab);
    return tab;
  };
  const agent = new SiteAgent({
    off: () => gone.off,
    run: (id) => (id === 'run' && !gone.now ? run : undefined),
    async start() {
      if (gone.full) return;
      gone.now = false;
      return run;
    },
    rules: () => ({ bars: rule, refusal: rule, known: async () => void gone.known++ }),
    add: (_run, site) => (tabs.size < 8 ? add('new' + tabs.size, 'about:blank', site === OWN_SITE ? 'cbb59071' : undefined) : undefined),
    close: (_run, tab) => {
      closed.push(tab.id);
      tabs.delete(tab.id);
    },
    place: () => undefined,
    step: (run, tab, state) => void steps.push([run, tab.id, state].join(' ')),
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
  return { agent, act, ref, add, run, tabs, pages, frames, allowed, drawn, closed, steps, loads, stop, gone };
}

test('the console tells nothing of a closed site, and no key to a session', async () => {
  const { act, pages, allowed } = browser();
  allowed.add('https://live.example');
  const [jwt, secret] = ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0NzExIn0.c2lnbmF0dXJl', 'abcdefghijklmnop'];
  const says = (executionContextId: number, value: string, url?: string): [string, Input] => [
    'Runtime.consoleAPICalled',
    { type: 'log', timestamp: 1, executionContextId, args: [{ type: 'string', value }], ...(url ? { stackTrace: { callFrames: [{ url }] } } : {}) },
  ];
  const log = (text: string, url?: string): [string, Input] => ['Log.entryAdded', { entry: { level: 'error', timestamp: 2, text, url } }];
  pages['one']!.kept = [
    says(1, `loads https://api.example/x?access_token=${secret}`),
    says(2, 'a frame of the same site'),
    says(3, 'CLOSED frame'),
    // The frame is gone, and V8 knows only the script.
    says(0, 'CLOSED frame that is gone', B + '/app.js'),
    says(0, 'CLOSED frame of nobody knows whom'),
    says(9, 'an earlier frame of this site', A + '/app.js'),
    says(1, `sends Authorization: Bearer ${secret}`),
    says(1, `has ${jwt} in its hand`),
    says(1, 'webpack-internal:///./src/orders.ts:12 is slow'),
    ['Runtime.exceptionThrown', { timestamp: 1, exceptionDetails: { text: 'CLOSED error', executionContextId: 3 } }],
    ['Runtime.exceptionThrown', { timestamp: 1, exceptionDetails: { text: 'CLOSED error', url: B + '/app.js' } }],
    ['Runtime.exceptionThrown', { timestamp: 1, exceptionDetails: { text: 'an error of the page', executionContextId: 1 } }],
    log(`WebSocket connection to 'wss://live.example/feed?token=${secret}' failed`, A + '/app.js'),
    log('Failed to load resource: 500', B + '/CLOSED/customers/4711'),
    log(`WebSocket connection to 'ws://${new URL(B).host}/CLOSED' failed`, A + '/app.js'),
    log('Failed to load resource: 404', A + '/logo.png'),
  ];
  const { text = '' } = await act('console');
  assert.doesNotMatch(text, new RegExp(`CLOSED|${secret}|${jwt}`));
  for (const line of [
    'loads https://api.example/x?access_token=…',
    'a frame of the same site',
    'an earlier frame of this site',
    'sends Authorization: Bearer …',
    'has … in its hand',
    'webpack-internal:///src/orders.ts:12 is slow',
    'an error of the page',
    "WebSocket connection to 'wss://live.example/feed?token=…' failed",
    `Failed to load resource: 404 ${A}/logo.png`,
  ])
    assert.ok(text.includes(line), line + ' is missing in\n' + text);
});

test('the agent sees the tabs that it can use and only learns that there are others', async () => {
  const { act, add, gone } = browser();
  add('two', B + '/secret');
  add('three', A + '/cart');
  add('blank', 'about:blank');
  const { text, origins } = await act('tabs');
  assert.match(text!, /^Tabs:\n- one \(the developer sees this one\): "Orders" http:\/\/localhost:4200\/orders\n- three: .*\n1 more that you cannot use\.$/);
  assert.doesNotMatch(text!, /two|secret|4300|blank/);
  assert.deepEqual(origins, [A]);
  assert.equal(gone.known, 1, 'after it is known who serves them');
  assert.deepEqual(await act('tabs', { run: 'other' }), { text: 'No page is open for you. Use open with an address.', origins: [] });
});

test('an agent opens its first page without the person, and only a page starts a browser', async () => {
  const { act, gone, tabs } = browser();
  tabs.clear();
  gone.now = true;
  assert.equal((await act('text')).error, 'No page is open in this run. Use open with an address.');
  assert.equal((await act('open', { url: B + '/' })).error, 'This one is closed.');
  assert(gone.now, 'a blocked site starts nothing');
  gone.full = true;
  assert.match((await act('open', { url: A + '/' })).error!, /^Too many browsers are open\./);
  gone.full = false;
  assert.match((await act('open', { url: A + '/docs' })).text!, /^Opened the page\.\nThe tab new0 shows "Orders" http:\/\/localhost:4200\/docs$/);
  gone.off = true;
  for (const action of ['tabs', 'text', 'open'])
    assert.equal((await act(action, { url: A })).error, 'The developer has turned off the browser for agents. Go on without it.');
});

test('the browser hears of each step on a page, and of one that was stopped', async () => {
  const { act, add, steps, stop, pages } = browser();
  add('two', B + '/secret');
  await act('tabs');
  assert.deepEqual(steps, []);
  await act('text');
  assert.deepEqual(steps.splice(0), ['run one begins', 'run one done']);
  // The agent has no access to this one.
  await act('text', { tab: 'two' });
  assert.deepEqual(steps, []);
  const held = Promise.withResolvers<void>();
  pages['one']!.hold = { method: 'Page.getFrameTree', until: held.promise };
  const working = act('snapshot');
  await delay(1);
  stop.abort('The action was cancelled.');
  await working;
  held.resolve();
  assert.deepEqual(steps, ['run one begins', 'run one stopped']);
});

test('an action never reaches a tab of another site', async () => {
  const { act, add, pages, allowed, run } = browser();
  add('two', B + '/secret');
  run.used = 'two';
  for (const action of ['snapshot', 'text', 'screenshot', 'reload']) {
    const refused = await act(action, { tab: 'two' });
    assert.equal(refused.error, 'This one is closed.');
    assert.deepEqual(refused.origins, []);
  }
  assert.match((await act('text', { tab: 'three' })).error!, /no such tab/);
  assert.equal((await act('text')).text, 'Words', 'it takes the open tab instead');
  assert.deepEqual(pages['two']!.sent, []);
  allowed.clear();
  assert.equal((await act('text')).error, 'No page is open for you. Use open with an address.');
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
  assert.match((await act('click', { ref: save })).error!, /belongs to another site/);
  assert(!page.sent.includes('Input.dispatchMouseEvent mousePressed'));
  assert.match((await act('click', { ref: 'e99' })).error!, /no element "e99"/);
});

const secure = 'This field is for a password, card details or a one-time code. Ask the developer to fill it in.';

/** The same page on this computer and on another one, both open to the agent. */
function signIn() {
  const given = browser();
  const site = 'https://shop.example';
  given.allowed.add(site);
  given.add('shop', site + '/login');
  given.run.used = 'shop';
  return { ...given, page: given.pages['shop']!, site };
}

test('a password, a card number and a code go only to a page of this computer', async () => {
  const { act, ref, add, allowed, pages, run } = signIn();
  const near = 'http://192.168.1.20:4200';
  allowed.add(near);
  add('near', near + '/');
  for (const tab of ['one', 'shop', 'near'])
    for (const field of ['Password', 'Card']) {
      run.used = tab;
      const { error } = await act('type', { ref: await ref(field), text: 'word' });
      assert.equal(error, tab === 'one' ? undefined : secure);
      assert.deepEqual(pages[tab]!.written.splice(0), tab === 'one' ? [['word', true]] : []);
    }
  // The page can make it a password at the last moment.
  pages['shop']!.write = 'secret';
  run.used = 'shop';
  assert.equal((await act('type', { ref: await ref('Save'), text: 'word' })).error, secure);
  assert.equal((await act('select', { ref: await ref('Card'), option: '01' })).error, 'textbox "Card" is not a native list. Click it, then click an option.');
});

test('a password that the page shows as plain text stays a password', async () => {
  const { act, ref, page, drawn, run } = signIn();
  const field = await ref('Password');
  page.password = 'text';
  const { text } = await act('snapshot');
  assert.match(text!, /^- textbox "Password" \[ref=\w+\]$/m);
  assert.match(text!, /^- textbox "Card" \[ref=\w+\]$/m);
  assert.match((await act('find', { text: 'hunter2' })).text!, /^Nothing on the page/);
  assert.equal((await act('type', { ref: field, text: 'word' })).error, secure);
  page.focus = 6;
  assert.equal((await act('press', { key: 'Backspace' })).error, secure);
  await act('screenshot');
  assert.deepEqual(drawn[0]!.hidden.map(({ x }) => x), [300, 600, 500], 'the other site, the password and the card');
  // Without a password before, this is an ordinary field.
  run.used = 'one';
  const other = browser();
  other.pages['one']!.password = 'text';
  assert.match((await other.act('snapshot')).text!, /"hunter2"/);
});

test('a key goes to a field that the agent may fill in, on a site that is open to it', async () => {
  const { act, page, pages, run } = signIn();
  const pressed = () => page.sent.splice(0).filter((sent) => sent.startsWith('Input.')).length;
  page.focus = 6;
  for (const key of ['End', 'Space', 'a', 'Control+A']) assert.equal((await act('press', { key })).error, secure);
  assert.equal(pressed(), 0);
  for (const key of ['Tab', 'Shift+Tab', 'Escape', 'Enter']) assert.match((await act('press', { key })).text!, /^Pressed/);
  assert(pressed() > 0);
  // A frame of another site has the keyboard.
  page.focus = 3;
  assert.match((await act('press', { key: 'Enter' })).error!, /belongs to another site/);
  assert.equal(pressed(), 0);
  page.focus = 1;
  page.kind = 'select';
  assert.match((await act('press', { key: 'Space' })).error!, /is a select field/);
  run.used = 'one';
  pages['one']!.focus = 6;
  assert.match((await act('press', { key: 'a' })).text!, /^Pressed a\./);
});

test('the agent hears what became of its text and its choice', async () => {
  const { act, ref, pages } = browser();
  const page = pages['one']!;
  const save = await ref('Save');
  const type = async (write: typeof page.write) => {
    page.write = write;
    const { text, error } = await act('type', { ref: save, text: 'x👍é' });
    return error ?? text!.split('\n')[0];
  };
  page.kind = 'text';
  assert.equal(await type(3), 'Typed 3 characters into button "Save".');
  assert.equal(await type(null), 'Typed 3 characters into button "Save".');
  assert.equal(await type(2), 'Typed 3 characters into button "Save". The field holds 2 now.');
  assert.equal(await type('locked'), 'button "Save" cannot be edited now.');
  assert.equal(await type('fixed'), 'button "Save" takes no text. Nothing changed.');
  assert.match(String(await type('moved')), /^The page moved the keyboard away from button "Save"\./);
  page.set = 'date';
  assert.equal(await type(null), 'This text does not fit a date field. Nothing changed.');
  page.set = '';
  assert.equal(await type(null), 'Set button "Save".');
  page.kind = 'select';
  for (const [choice, expected] of [
    ['', 'Chose "Paid" in button "Save".'],
    ['locked', 'button "Save" cannot be changed now.'],
    ['off', 'The option "Paid" of button "Save" is disabled.'],
    ['missing', 'button "Save" has no option "Paid".'],
  ]) {
    page.choice = choice!;
    const { text, error } = await act('select', { ref: save, option: 'Paid' });
    assert.equal(error ?? text!.split('\n')[0], expected);
  }
  page.kind = 'button';
  page.cover = '\u4e2d'.repeat(1500);
  const { error } = await act('click', { ref: save });
  assert(Buffer.byteLength(error!) <= 2000, 'the core takes no more');
  page.words = 'Half of a smile \ud83d';
  assert.equal((await act('text')).text, 'Half of a smile \ufffd', 'the core refuses half a character');
  page.words = '\u4e2d'.repeat(40_000);
  assert.match((await act('text')).text!, /^\u4e2d+\n… Cut here\.$/);
});

test('a page can keep what the agent typed or chose', async () => {
  const { act, ref, pages } = browser();
  const page = pages['one']!;
  const save = await ref('Save');
  // Without an action of a user, Chromium leaves a page and its unsaved changes at once.
  const asUser = () => page.sent.splice(0).filter((sent) => sent.endsWith(' as a user')).length;
  page.kind = 'text';
  page.set = '';
  await act('type', { ref: save, text: '2026-12-22' });
  assert.equal(asUser(), 1);
  page.set = null;
  await act('type', { ref: save, text: 'Draft' });
  assert(asUser() > 0);
  page.kind = 'select';
  await act('select', { ref: save, option: 'Paid' });
  assert.equal(asUser(), 1);
  await act('text');
  await act('snapshot');
  assert.equal(asUser(), 0);
});

test('a frame that goes to another site while it is read is read again', async () => {
  const { act, pages } = browser();
  const page = pages['one']!;
  page.before = { method: 'Accessibility.getFullAXTree', run: () => (page.inner = B) };
  const { text } = await act('snapshot');
  assert.match(text!, /button "Save"/);
  assert.doesNotMatch(text!, /Inner|Elsewhere/);
  assert.equal(text!.match(/another site, which is not available here/g)!.length, 2);
  let n = 0;
  page.before = { method: 'Accessibility.getFullAXTree', run: () => (page.inner = A + '/' + n++) };
  assert.match((await act('snapshot')).error!, /Parts of the page keep changing/);
});

test('words of a frame of another site never reach the agent', async () => {
  const { act, ref, frames, pages, agent, tabs } = browser();
  const save = await ref('Save');
  const page = pages['one']!;
  const opens = (url: string, message: string) => frames['one']!('Page.javascriptDialogOpening', { url, message });
  page.before = {
    method: 'DOM.scrollIntoViewIfNeeded',
    run: () => {
      opens(B + '/ad', 'balance 4711');
      opens(A + '/orders', 'Really delete?');
    },
  };
  const { text } = await act('click', { ref: save });
  assert.match(text!, /The page showed a dialog\. It was dismissed/);
  assert.match(text!, /The page showed a dialog: "Really delete\?"\. It was dismissed/);
  assert.doesNotMatch(text!, /4711/);
  // What the page does a moment later comes with the next answer, once.
  page.before = undefined;
  opens(A + '/orders', 'Deleted');
  assert.match((await act('text')).text!, /^The page showed a dialog: "Deleted"\..*\nWords$/);
  assert.equal((await act('text')).text, 'Words');
  // Access that ended takes them away.
  await act('click', { ref: save });
  opens(A + '/orders', 'Late');
  agent.release(tabs.get('one')!, 'Access to this site ended.');
  assert.equal((await act('text')).text, 'Words');
});

test('what a page does soon after an action is the agent\'s, unless the person used the page since', () => {
  const tab = browser().tabs.get('one')!;
  assert(!leads(tab));
  note(tab, 'before any action');
  tab.led = Date.now();
  assert(leads(tab));
  for (let n = 0; n < 12; n++) note(tab, 'note ' + Math.floor(n / 2));
  assert.deepEqual(tab.notes, ['note 0', 'note 1', 'note 2', 'note 3', 'note 4', 'note 5']);
  touch(tab, 'The developer used the page just now.');
  assert(!leads(tab));
  tab.touched = undefined;
  tab.led = Date.now() - 5001;
  assert(!leads(tab));
  let reason = '';
  tab.interrupt = (why) => (reason = why);
  assert(leads(tab), 'during an action');
  touch(tab, 'The developer used the page just now.');
  assert.equal(reason, 'The developer used the page just now.');
});

test('nothing leaves a page that moved to another site during the action', async () => {
  const { act, pages } = browser();
  const page = pages['one']!;
  for (const [action, method] of [['snapshot', 'Accessibility.getFullAXTree'], ['screenshot', 'Page.captureScreenshot']]) {
    page.url = A + '/orders';
    page.before = { method: method!, run: () => (page.url = B + '/secret') };
    const { text, jpeg, error } = await act(action!);
    assert.deepEqual([text, jpeg], [undefined, undefined]);
    assert.match(error!, /This one is closed|another site/);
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

test('a page that an ended action was on its way to does not come', async () => {
  for (const [starts, waiting, stops] of [[true, true, 1], [true, false, 0], [false, true, 0]] as const) {
    const { act, ref, tabs, pages } = browser();
    const save = await ref('Save');
    const page = pages['one']!;
    const tab = tabs.get('one')!;
    page.waiting = waiting;
    page.before = {
      method: 'Input.dispatchMouseEvent',
      run: () => {
        page.before = undefined;
        const start = { isMainFrame: true, isSameDocument: !starts };
        (tab.view.webContents as unknown as EventEmitter).emit('did-start-navigation', start);
        touch(tab, 'The developer used the page just now.');
      },
    };
    assert.equal((await act('click', { ref: save })).error, 'The developer used the page just now.');
    assert.equal(page.sent.filter((sent) => sent === 'stop').length, stops);
  }
});

test('an action waits for the last step of the one before it, or until it is cancelled', async () => {
  const { act, ref, tabs, pages, stop } = browser();
  const save = await ref('Save');
  const held = Promise.withResolvers<void>();
  const page = pages['one']!;
  page.hold = { method: 'DOM.scrollIntoViewIfNeeded', until: held.promise };
  const first = act('click', { ref: save });
  await delay(5);
  touch(tabs.get('one')!, 'The developer used the page just now.');
  await first;
  page.sent = [];
  const second = act('click', { ref: save });
  await delay(5);
  assert.equal(page.sent.length, 0);
  stop.abort('The action was cancelled.');
  assert.equal((await second).error, 'The action was cancelled.');
  held.resolve();
  await delay(5);
  assert(!page.sent.includes('Input.dispatchMouseEvent mousePressed'), page.sent.join());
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

test('a page rests between two actions, and the agent goes on with its references', async () => {
  const { act, ref, tabs, pages, stop } = browser();
  const save = await ref('Save');
  const focus = () => pages['one']!.sent.filter((sent) => sent.startsWith('Emulation.setFocusEmulationEnabled'));
  assert.equal(focus().length, 1, 'the hold begins with it');
  await act('text');
  assert.equal(focus().length, 1);
  const { site } = tabs.get('one')!;
  site!.rest();
  site!.rest();
  assert.equal(focus().length, 2);
  pages['one']!.sent = [];
  assert.match((await act('click', { ref: save })).text!, /^Clicked button "Save"\./);
  assert.equal(pages['one']!.sent[0], 'Emulation.setFocusEmulationEnabled', 'it wakes first');
  assert.equal(focus().length, 1);
  // An action that was cancelled does not keep the page awake.
  stop.abort('The action was cancelled.');
  await act('text');
  pages['one']!.sent = [];
  site!.rest();
  assert.equal(focus().length, 1);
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

test('open leads to no closed site and keeps no new tab that did not load', async () => {
  const { act, add, tabs, closed, loads, pages } = browser();
  assert.equal((await act('open', { url: B + '/' })).error, 'This one is closed.');
  assert.equal(tabs.size, 1);
  assert.match((await act('open', { url: A + '/new' })).text!, /^Opened the page\.\nThe tab new1 shows "Orders" http:\/\/localhost:4200\/new$/);
  loads.open = async (page) => void (page.url = B + '/login');
  const moved = await act('open', { url: A + '/leaves' });
  assert.equal(moved.error, 'The tab now shows another page. This one is closed.');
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

test('the agent hears that the person is asked, also when the question takes a moment', async () => {
  const { act, ref, tabs } = browser();
  const tab = tabs.get('one')!;
  const save = await ref('Save');
  const clicked = act('click', { ref: save });
  await delay(20);
  tab.asking = delay(300).then(() => note(tab, 'The developer is asked.'));
  assert.match((await clicked).text!, /The developer is asked\./);
});

test('GateRook itself opens only in a tab of its own, which says what runs', async () => {
  const { act, tabs, allowed, gone, add } = browser();
  assert.equal((await act('open', { url: 'app://gw/' })).error, 'This one is closed.', 'nobody has allowed it');
  allowed.add(OWN_SITE);
  assert.match((await act('open', { url: 'app://gw/#tasks', tab: 'one' })).error!, /never share a tab/);
  tabs.clear();
  gone.now = true;
  const opened = await act('open', { url: 'app://gw/#tasks' });
  assert.match(opened.text!, /^Opened the page\.\nThe tab new0 shows "Orders · cbb59071" app:\/\/gw\/#tasks$/);
  assert.deepEqual(opened.origins, [OWN_SITE]);
  assert.match((await act('open', { url: 'app://gw/#chats' })).text!, /The tab new0 shows .* app:\/\/gw\/#chats$/, 'one page is enough');
  assert.match((await act('open', { url: 'app://gw/#tasks' })).text!, /The tab new0/);
  assert.match((await act('open', { url: A + '/', tab: 'new0' })).error!, /never share a tab/);
  add('two');
  const { text } = await act('tabs');
  assert.match(text!, /- new0: "Orders · cbb59071" app:\/\/gw\/#tasks\n- two: "Orders" http/);
  allowed.delete(OWN_SITE);
  assert.equal((await act('text', { tab: 'new0' })).error, 'This one is closed.');
});

test('a new tab that the person already uses stays, also when the agent\'s page did not come', async () => {
  for (const takes of ['front', 'touch', 'nothing']) {
    const { act, tabs, run, loads } = browser();
    loads.open = async () => {
      if (takes === 'front') run.current = 'new1';
      if (takes === 'touch') tabs.get('new1')!.touched = Date.now();
      throw Object.assign(new Error('refused'), { code: 'ERR_CONNECTION_REFUSED' });
    };
    assert.match((await act('open', { url: A + '/down' })).error!, /did not load: ERR_CONNECTION_REFUSED\./);
    assert.equal(tabs.has('new1'), takes !== 'nothing', takes);
  }
});

test('a page that did not load has nothing to read', async () => {
  const { act, tabs, pages } = browser();
  Object.assign(tabs.get('one')!.load, { error: -102, reason: 'ERR_CONNECTION_REFUSED' });
  for (const action of ['snapshot', 'text', 'screenshot', 'click'])
    assert.equal((await act(action, { ref: 'e1' })).error, 'The page did not load: ERR_CONNECTION_REFUSED. Use open or reload.');
  assert.deepEqual(pages['one']!.sent, []);
  tabs.get('one')!.load.reload = () => void Object.assign(tabs.get('one')!.load, { error: -102 });
  assert.equal((await act('reload')).text, 'Reloaded the page.\nThe page did not load: ERR_CONNECTION_REFUSED.');
  tabs.get('one')!.load.reload = () => undefined;
  assert.match((await act('reload')).text!, /^Reloaded the page\.\nThe tab one shows/);
  assert.equal((await act('text')).text, 'Words');
});

test('the history leads to no closed site', async () => {
  const { act, pages } = browser();
  const page = pages['one']!;
  Object.assign(page, { history: [B + '/login', A + '/orders', A + '/next'], index: 1 });
  assert.equal((await act('back')).error, 'This one is closed.');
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
  assert.deepEqual(drawn[0]!.hidden, [{ x: 300, y: 50, width: 60, height: 30 }, { x: 500, y: 50, width: 60, height: 30 }]);
  const save = await ref('Save');
  await act('screenshot', { ref: save });
  assert.deepEqual(drawn[1]!.part, { x: 10, y: 20, width: 60, height: 30 });
  const page = pages['one']!;
  page.before = { method: 'Page.captureScreenshot', run: () => page.box.x++ };
  assert.match((await act('screenshot', { ref: save })).error!, /keeps moving/);
  assert.equal(drawn.length, 2);
});
