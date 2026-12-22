import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fieldRule, findElements, formatSnapshot, parseKeys, storageEvent, ToolError, type AXNode, type FrameTrees,
} from '../src/main/run-browser-cdp.ts';

const node = (nodeId: string, role: string, name?: string, extra: Partial<AXNode> = {}): AXNode =>
  ({ nodeId, role: { value: role }, ...(name === undefined ? {} : { name: { value: name } }), ...extra });
const prop = (name: string, value: unknown) => ({ name, value: { value } });

/** References in the order the snapshot asks for them, the same element always the same one. */
function refs(): (id: number) => string {
  const given = new Map<number, string>();
  return (id) => {
    if (!given.has(id)) given.set(id, `e${given.size + 1}`);
    return given.get(id) as string;
  };
}

const PAGE: AXNode[] = [
  node('1', 'RootWebArea', 'Shop', { childIds: ['2', '3', '4', '5', '6', '8', '9', '11'], backendDOMNodeId: 1 }),
  node('2', 'heading', 'Cart', { childIds: ['2t'], backendDOMNodeId: 10, properties: [prop('level', 2)] }),
  node('2t', 'StaticText', 'Cart', { childIds: ['2i'] }),
  node('2i', 'InlineTextBox', 'Cart'),
  node('3', 'button', 'Save', { backendDOMNodeId: 11, properties: [prop('disabled', true)] }),
  node('4', 'textbox', 'Email', { backendDOMNodeId: 12, value: { value: 'ada@example.com' }, properties: [prop('focused', true)] }),
  node('5', 'textbox', 'Password', { backendDOMNodeId: 13, value: { value: '••••••••' } }),
  node('6', 'generic', undefined, { childIds: ['7'] }),
  node('7', 'StaticText', 'Total:   3 items'),
  node('8', 'paragraph', undefined, { childIds: ['8a', '8b'], backendDOMNodeId: 14 }),
  node('8a', 'StaticText', 'Hello'),
  node('8b', 'StaticText', 'world'),
  node('9', 'Iframe', '', { backendDOMNodeId: 20 }),
  node('11', 'Iframe', '', { backendDOMNodeId: 21 }),
];
const INNER: AXNode[] = [
  node('f1', 'RootWebArea', 'Inner', { childIds: ['f2'] }),
  node('f2', 'checkbox', 'Agree', { backendDOMNodeId: 30, properties: [prop('checked', 'true')] }),
];
const FRAMES: FrameTrees = new Map<number, readonly AXNode[] | null>([[20, INNER], [21, null]]);

test('the snapshot is one line per element with its reference, flags and value', () => {
  const { text, truncated } = formatSnapshot(PAGE, FRAMES, refs());
  assert.equal(truncated, false);
  assert.equal(text, [
    '- heading "Cart" [level=2] [ref=e1]',
    '- button "Save" [disabled] [ref=e2]',
    '- textbox "Email" [active] [ref=e3]: "ada@example.com"',
    '- textbox "Password" [ref=e4]',
    '- text: "Total: 3 items"',
    '- paragraph [ref=e5]: "Hello world"',
    '- iframe [ref=e6]',
    '  - checkbox "Agree" [checked] [ref=e7]',
    '- iframe [ref=e8] (another site: act on it by x and y from a picture)',
  ].join('\n'));
});

test('a password field never shows its value', () => {
  assert.doesNotMatch(formatSnapshot(PAGE, FRAMES, refs()).text, /•/);
  assert.deepEqual(findElements(PAGE, FRAMES, 'password', refs()), ['- textbox "Password" [ref=e1]']);
});

test('nor does a card\'s number or a one-time code, by the field\'s autocomplete tokens', () => {
  const kinds = (...attributes: string[]) => {
    const rule = fieldRule(attributes);
    return (['password', 'guarded', 'secret'] as const).filter((kind) => rule[kind]).join(' ');
  };
  assert.equal(kinds('type', 'text', 'autocomplete', 'billing cc-number'), 'guarded secret');
  assert.equal(kinds('AUTOCOMPLETE', 'one-time-code'), 'guarded secret');
  assert.equal(kinds('autocomplete', 'cc-exp-month'), 'guarded secret');
  assert.equal(kinds('type', 'text', 'autocomplete', 'current-password'), 'guarded secret', 'also as plain text');
  assert.equal(kinds('TYPE', 'Password'), 'password guarded secret');
  assert.equal(kinds('type', 'text', 'name', 'user[passwd]'), 'secret', 'its value stays out, but the agent may write it');
  assert.equal(kinds('autocomplete', 'email', 'name', 'cc-number'), '');
  assert.equal(kinds('autocomplete', 'acc-number'), '');
  assert.equal(kinds('autocomplete'), '');
  assert.equal(kinds('class', 'password', 'value', 'password'), '');
  const secret = new Set([12]);
  const text = formatSnapshot(PAGE, FRAMES, refs(), { secret }).text;
  assert.match(text, /^- textbox "Email" \[active\] \[ref=e3\]$/m);
  assert.doesNotMatch(text, /ada@example\.com/);
  assert.deepEqual(findElements(PAGE, FRAMES, 'ada@', refs(), 50, secret), []);
  assert.deepEqual(findElements(PAGE, FRAMES, 'ada@', refs()), ['- textbox "Email" [active] [ref=e1]: "ada@example.com"']);
});

/** Fields as Chromium gives them: a native field's editor repeats its text, a list holds its options. */
const FORM: AXNode[] = [
  node('1', 'RootWebArea', 'Pay', { childIds: ['2', '5', '8'] }),
  node('2', 'textbox', 'Card number', { backendDOMNodeId: 40, value: { value: '4111111111111111' },
    properties: [prop('editable', 'plaintext')], childIds: ['3'] }),
  node('3', 'generic', undefined, { childIds: ['4'] }),
  node('4', 'StaticText', '4111111111111111'),
  node('5', 'textbox', 'Email', { backendDOMNodeId: 41, value: { value: 'ada@example.com' },
    properties: [prop('editable', 'plaintext')], childIds: ['6'] }),
  node('6', 'generic', undefined, { childIds: ['7'] }),
  node('7', 'StaticText', 'ada@example.com'),
  node('8', 'combobox', 'Month', { backendDOMNodeId: 42, value: { value: '07' }, childIds: ['9'] }),
  node('9', 'MenuListPopup', undefined, { childIds: ['10', '11'] }),
  node('10', 'option', '06', { backendDOMNodeId: 43 }),
  node('11', 'option', '07', { backendDOMNodeId: 44, properties: [prop('selected', true)] }),
];

test('a field\'s editor never repeats its value, and nothing under a secret field shows', () => {
  assert.equal(formatSnapshot(FORM, new Map(), refs()).text, [
    '- textbox "Card number" [ref=e1]: "4111111111111111"',
    '- textbox "Email" [ref=e2]: "ada@example.com"',
    '- combobox "Month" [ref=e3]: "07"',
    '  - MenuListPopup',
    '    - option "06" [ref=e4]',
    '    - option "07" [selected] [ref=e5]',
  ].join('\n'));
  const secret = new Set([40, 42]);
  assert.equal(formatSnapshot(FORM, new Map(), refs(), { secret }).text, [
    '- textbox "Card number" [ref=e1]',
    '- textbox "Email" [ref=e2]: "ada@example.com"',
    '- combobox "Month" [ref=e3]',
  ].join('\n'));
  assert.deepEqual(findElements(FORM, new Map(), '4111', refs(), 50, secret), []);
  assert.deepEqual(findElements(FORM, new Map(), '07', refs(), 50, secret), []);
  assert.deepEqual(findElements(FORM, new Map(), '07', refs()), ['- combobox "Month" [ref=e1]: "07"', '- option "07" [selected] [ref=e2]']);
});

test('interactive leaves out text and keeps controls, headings and frames', () => {
  const { text } = formatSnapshot(PAGE, FRAMES, refs(), { interactive: true });
  assert.doesNotMatch(text, /text:|paragraph|Hello/);
  assert.match(text, /- button "Save" \[disabled\] \[ref=e2\]/);
  assert.match(text, /- checkbox "Agree" \[checked\]/);
});

test('a reference stays with its element across snapshots', () => {
  const ref = refs();
  const first = formatSnapshot(PAGE, FRAMES, ref).text;
  assert.equal(formatSnapshot(PAGE, FRAMES, ref).text, first);
  assert.match(formatSnapshot(PAGE, FRAMES, ref, { root: 11 }).text, /^- button "Save" \[disabled\] \[ref=e2\]$/);
});

test('a snapshot from an element starts there, and a gone element is stale', () => {
  assert.equal(formatSnapshot(PAGE, FRAMES, refs(), { root: 30 }).text, '- checkbox "Agree" [checked] [ref=e1]');
  assert.throws(() => formatSnapshot(PAGE, FRAMES, refs(), { root: 999 }),
    (e: unknown) => e instanceof ToolError && e.code === 'stale_ref');
});

test('a long page is cut with a note on how to see the rest', () => {
  const cut = formatSnapshot(PAGE, FRAMES, refs(), { maxLines: 2 });
  assert.equal(cut.truncated, true);
  const lines = cut.text.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[2] ?? '', /longer than this/);
  assert.equal(formatSnapshot(PAGE, FRAMES, refs(), { maxChars: 40 }).truncated, true);
});

test('an empty page says so', () => {
  assert.equal(formatSnapshot([node('1', 'RootWebArea', '')], new Map(), refs()).text, '(The page is empty.)');
});

test('find matches role, name and value, frames included', () => {
  assert.deepEqual(findElements(PAGE, FRAMES, 'ADA@', refs()), ['- textbox "Email" [active] [ref=e1]: "ada@example.com"']);
  assert.deepEqual(findElements(PAGE, FRAMES, 'agree', refs()), ['- checkbox "Agree" [checked] [ref=e1]']);
  assert.equal(findElements(PAGE, FRAMES, 'e', refs(), 2).length, 2);
  assert.deepEqual(findElements(PAGE, FRAMES, 'Hello', refs()), []);
});

test('keys: a named key, a character, and chords', () => {
  assert.deepEqual(parseKeys('Enter'), { modifiers: 0, held: [], stroke: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' } });
  assert.deepEqual(parseKeys('a')?.stroke, { key: 'a', code: 'KeyA', keyCode: 65, text: 'a' });
  assert.deepEqual(parseKeys('Shift+a'), { modifiers: 8, held: [{ key: 'Shift', code: 'ShiftLeft', keyCode: 16 }],
    stroke: { key: 'a', code: 'KeyA', keyCode: 65, text: 'A' } });
  const undo = parseKeys('cmd+shift+z');
  assert.equal(undo?.modifiers, 12);
  assert.deepEqual(undo?.held.map((k) => k.key), ['Meta', 'Shift']);
  assert.equal(undo?.stroke.text, undefined, 'a shortcut types nothing');
  assert.equal(parseKeys('Control+Enter')?.stroke.text, undefined);
  assert.deepEqual(parseKeys('space')?.stroke, { key: ' ', code: 'Space', keyCode: 32, text: ' ' });
  assert.equal(parseKeys('F5')?.stroke.keyCode, 116);
  assert.deepEqual(parseKeys('7')?.stroke, { key: '7', code: 'Digit7', keyCode: 55, text: '7' });
});

test('keys: plus is a key of its own, and a modifier alone presses itself', () => {
  assert.deepEqual(parseKeys('+')?.stroke, { key: '+', code: '', keyCode: 0, text: '+' });
  const zoom = parseKeys('Control++');
  assert.equal(zoom?.modifiers, 2);
  assert.equal(zoom?.stroke.key, '+');
  assert.equal(zoom?.stroke.text, undefined);
  assert.deepEqual(parseKeys('Shift'), { modifiers: 8, held: [], stroke: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } });
});

test('keys it doesn\'t know are refused', () => {
  for (const spec of ['', 'Hyper+A', 'Foo', 'Control+Bar', 'Shift+Hyper+A']) assert.equal(parseKeys(spec), null, spec);
});

test('Local Storage events: a first-party origin\'s changes only; session storage and partitions are not imported sign-ins', () => {
  const own = { securityOrigin: 'https://app.example.com', storageKey: 'https://app.example.com/', isLocalStorage: true };
  assert.deepEqual(storageEvent('DOMStorage.domStorageItemAdded', { storageId: own, key: 'token', newValue: 'v' }),
    { origin: 'https://app.example.com', change: { kind: 'set', key: 'token', value: 'v' } });
  assert.deepEqual(storageEvent('DOMStorage.domStorageItemUpdated', { storageId: own, key: 'token', oldValue: 'v', newValue: 'w' }),
    { origin: 'https://app.example.com', change: { kind: 'set', key: 'token', value: 'w' } });
  assert.deepEqual(storageEvent('DOMStorage.domStorageItemRemoved', { storageId: own, key: 'token' }),
    { origin: 'https://app.example.com', change: { kind: 'remove', key: 'token' } });
  assert.deepEqual(storageEvent('DOMStorage.domStorageItemsCleared', { storageId: own }),
    { origin: 'https://app.example.com', change: { kind: 'clear' } });
  assert.equal(storageEvent('DOMStorage.domStorageItemsCleared', { storageId: { ...own, isLocalStorage: false } }), null);
  assert.equal(storageEvent('DOMStorage.domStorageItemAdded',
    { storageId: { ...own, storageKey: 'https://app.example.com/^0https://other.example' }, key: 'k', newValue: 'v' }), null);
  assert.equal(storageEvent('DOMStorage.domStorageItemAdded', { storageId: { securityOrigin: own.securityOrigin, isLocalStorage: true },
    key: 'k', newValue: 'v' }), null);
  assert.equal(storageEvent('DOMStorage.domStorageItemAdded', { storageId: own, key: 7, newValue: 'v' }), null);
  assert.equal(storageEvent('DOMStorage.domStorageItemAdded', { storageId: own, key: 'k' }), null);
  assert.equal(storageEvent('DOMStorage.somethingElse', { storageId: own, key: 'k', newValue: 'v' }), null);
  assert.equal(storageEvent('DOMStorage.domStorageItemAdded', { key: 'k', newValue: 'v' }), null);
});
