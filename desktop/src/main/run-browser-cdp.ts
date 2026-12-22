// The tools of a task run's browser over the Chrome DevTools Protocol (docs/coding-agents.md §6.8). Main makes one
// `CdpTab` per tab and keeps its debugger attached; no CDP method is reachable by name from the agent. Electron is only
// a type here, so the pure parts (the snapshot, the keys) are tested without it.
//
// - The snapshot is the accessibility tree in Playwright's format, one element per line with a reference. Frames of
//   the page's own process are included; a frame of another site is named, and the agent acts on it by x and y.
// - A reference holds while its element stays in the document; a new document ends all of them (`stale_ref`).
// - A field's value shows, but never a password's, a card's details or a one-time code.
// - x and y are pixels of the tab's latest picture of its viewport at full size (CSS pixels before the first), as the
//   agent saw them. Mouse input goes in the view's own pixels, which differ while the pane shows the page scaled.
// - Acting inside a frame of another site (a click, a key, a field) needs that site allowed, as opening it does; the
//   frame at the point is checked again just before the press.
// - Console lines and requests keep the origin of the page they came from: the agent reads those of the current page,
//   and none from while the person had control.
// - Below 768 CSS pixels wide the page sees a phone: a mobile user agent, touch and two device pixels per CSS pixel.
// - A page's alert, confirm or prompt waits for `handle_dialog`; until then the tools that read the page answer
//   `dialog_open`.
import type { WebContents } from 'electron';
import type { StorageChange } from './browser-storage.ts';
import { localName } from './run-browser-policy.ts';

export class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ── The snapshot (pure) ─────────────────────────────────────────────────────────────────────────────────────────

export interface AXValue { readonly value?: unknown }
export interface AXNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: AXValue;
  readonly name?: AXValue;
  readonly value?: AXValue;
  readonly properties?: readonly { readonly name: string; readonly value: AXValue }[];
  readonly childIds?: readonly string[];
  readonly backendDOMNodeId?: number;
}

/** The frames of a page: an iframe element's backend node id → its document's nodes, or null for another site's. */
export type FrameTrees = ReadonlyMap<number, readonly AXNode[] | null>;

export interface SnapshotOptions {
  /** Controls, links and headings only. */
  readonly interactive?: boolean;
  /** Start at this element (a backend node id) instead of the document. */
  readonly root?: number;
  readonly maxLines?: number;
  readonly maxChars?: number;
  /** Fields (backend node ids) whose value is a card's details or a one-time code: it never shows. */
  readonly secret?: ReadonlySet<number>;
  readonly words?: SnapshotWords;
}

/** What a snapshot says of what it leaves out, in the words of the browser that takes it. */
export interface SnapshotWords {
  /** After a frame of another site. */
  readonly elsewhere: string;
  /** After a page that was cut. */
  readonly more: string;
}

const WORDS: SnapshotWords = { elsewhere: 'another site: act on it by x and y from a picture',
  more: 'The page is longer than this. Use browser_snapshot with a ref or interactive, or browser_find.' };

export const SNAPSHOT_LINES = 1500;
export const SNAPSHOT_CHARS = 48_000;

/** Roles that carry nothing of their own: their children take their place. */
const FLATTEN = new Set(['generic', 'none', 'presentation', 'LabelText', 'Section', 'Div', 'Pre', 'Abbr', 'Ruby',
  'Canvas', 'Unknown', 'RootWebArea', 'WebArea', 'DescriptionList']);
/** Roles that never show. */
const DROP = new Set(['InlineTextBox', 'ListMarker', 'LineBreak']);
const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'listbox', 'treeitem',
  'heading', 'Iframe', 'PopUpButton', 'ToggleButton', 'DisclosureTriangle']);
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'PopUpButton']);
const ROLE_NAMES: Record<string, string> = { Iframe: 'iframe', StaticText: 'text', PopUpButton: 'combobox',
  ToggleButton: 'button', DisclosureTriangle: 'button', image: 'img' };

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const clean = (s: string, max: number): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};
const quoted = (s: string): string => JSON.stringify(s);

/** The element's line without its reference: `button "Save"`. Also what an approval names the element by. */
export function axLabel(node: AXNode): string {
  const role = text(node.role?.value);
  const name = clean(text(node.name?.value), 200);
  return `${ROLE_NAMES[role] ?? role}${name ? ` ${quoted(name)}` : ''}`;
}

function flags(node: AXNode): string {
  let out = '';
  for (const p of node.properties ?? []) {
    const v = p.value.value;
    switch (p.name) {
      case 'checked':
        if (v === 'true' || v === true) out += ' [checked]';
        else if (v === 'mixed') out += ' [checked=mixed]';
        break;
      case 'pressed':
        if (v === 'true' || v === true) out += ' [pressed]';
        break;
      case 'disabled': case 'expanded': case 'selected': case 'required':
        if (v === true) out += ` [${p.name}]`;
        break;
      case 'focused':
        if (v === true) out += ' [active]';
        break;
      case 'level':
        if (typeof v === 'number') out += ` [level=${v}]`;
        break;
      default:
        break;
    }
  }
  return out;
}

const isSecret = (node: AXNode, secret?: ReadonlySet<number>): boolean =>
  node.backendDOMNodeId !== undefined && secret?.has(node.backendDOMNodeId) === true;

/** A field's value, but never a password's (Chromium shows one as bullets) nor a `secret` one's. */
function valueOf(node: AXNode, secret?: ReadonlySet<number>): string {
  const v = clean(text(node.value?.value), 200);
  return /^[•●*]+$/.test(v) || isSecret(node, secret) ? '' : v;
}

/** A field whose inner nodes only hold what it holds: a native field's editor, a secret list's options. */
const holdsOnlyItsValue = (node: AXNode, secret?: ReadonlySet<number>): boolean => isSecret(node, secret)
  || (node.properties ?? []).some((p) => p.name === 'editable' && p.value.value === 'plaintext');

/** Whether a field's attributes (name, value, …) say it holds a card's details or a one-time code. */
export function secretField(attributes: readonly string[]): boolean {
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    if (attributes[i]?.toLowerCase() === 'autocomplete'
      && /(^|\s)(cc-[a-z-]+|one-time-code)(\s|$)/i.test(attributes[i + 1] ?? '')) return true;
  }
  return false;
}

interface Tree { readonly byId: ReadonlyMap<string, AXNode>; readonly root: AXNode | undefined }

function tree(nodes: readonly AXNode[]): Tree {
  return { byId: new Map(nodes.map((n) => [n.nodeId, n])), root: nodes[0] };
}

/**
 * The page as lines, Playwright's way: `- button "Save" [disabled] [ref=e12]`, `- textbox "Email" [ref=e7]: ada@…`.
 * `ref` gives an element its reference.
 */
export function formatSnapshot(nodes: readonly AXNode[], frames: FrameTrees, ref: (node: number, label: string) => string,
    o: SnapshotOptions = {}): { text: string; truncated: boolean } {
  const maxLines = o.maxLines ?? SNAPSHOT_LINES;
  const maxChars = o.maxChars ?? SNAPSHOT_CHARS;
  const words = o.words ?? WORDS;
  const lines: string[] = [];
  let chars = 0;
  let truncated = false;
  const emit = (line: string): void => {
    if (truncated || lines.length >= maxLines || chars + line.length + 1 > maxChars) {
      truncated = true;
      return;
    }
    lines.push(line);
    chars += line.length + 1;
  };
  const trees = [tree(nodes), ...[...frames.values()].filter((f): f is readonly AXNode[] => f !== null).map(tree)];
  const frameTree = new Map<number, Tree | null>([...frames].map(([k, v]) => [k, v === null ? null : tree(v)]));

  const children = (t: Tree, n: AXNode, depth: number, named: string): void => {
    for (const id of n.childIds ?? []) {
      const c = t.byId.get(id);
      if (c) walk(t, c, depth, named);
    }
  };
  const onlyText = (t: Tree, n: AXNode): string | null => {
    const kids = (n.childIds ?? []).map((id) => t.byId.get(id)).filter((c): c is AXNode => !!c && !c.ignored);
    if (kids.length === 0 || kids.some((c) => text(c.role?.value) !== 'StaticText')) return null;
    return clean(kids.map((c) => text(c.name?.value)).join(' '), 500);
  };
  const walk = (t: Tree, n: AXNode, depth: number, named: string): void => {
    if (truncated) return;
    const role = text(n.role?.value);
    if (DROP.has(role)) return;
    const name = clean(text(n.name?.value), 200);
    if (n.ignored || (FLATTEN.has(role) && !name) || (o.interactive && !INTERACTIVE.has(role) && role !== 'StaticText')) {
      children(t, n, depth, named);
      return;
    }
    const pad = '  '.repeat(depth);
    if (role === 'StaticText') {
      const words = clean(name, 500);
      if (!o.interactive && words && !named.includes(words)) emit(`${pad}- text: ${quoted(words)}`);
      return;
    }
    const label = axLabel(n);
    const reference = n.backendDOMNodeId === undefined ? '' : ` [ref=${ref(n.backendDOMNodeId, label)}]`;
    const field = VALUED.has(role);
    const value = field ? valueOf(n, o.secret) : '';
    const inline = !o.interactive && !name && !field ? onlyText(t, n) : null;
    const frame = role === 'Iframe' && n.backendDOMNodeId !== undefined ? frameTree.get(n.backendDOMNodeId) : undefined;
    const other = frame === null ? ` (${words.elsewhere})` : '';
    const tail = value ? `: ${quoted(value)}` : inline ? `: ${quoted(inline)}` : '';
    emit(`${pad}- ${label}${flags(n)}${reference}${other}${tail}`);
    if (inline || (field && holdsOnlyItsValue(n, o.secret))) return;
    if (frame && frame.root) children(frame, frame.root, depth + 1, '');
    children(t, n, depth + 1, name || named);
  };

  let start: { t: Tree; n: AXNode } | undefined;
  if (o.root !== undefined) {
    for (const t of trees) {
      const n = [...t.byId.values()].find((x) => x.backendDOMNodeId === o.root);
      if (n) start = { t, n };
    }
    if (!start) throw new ToolError('stale_ref', 'That element is gone from the page. Take a new snapshot.');
    walk(start.t, start.n, 0, '');
  } else {
    const main = trees[0];
    if (main?.root) children(main, main.root, 0, '');
  }
  if (truncated) {
    lines.push(`… ${words.more}`);
  }
  return { text: lines.join('\n') || '(The page is empty.)', truncated };
}

/** Up to `max` elements whose role, name or value contains `query`, as snapshot lines. */
export function findElements(nodes: readonly AXNode[], frames: FrameTrees, query: string,
    ref: (node: number, label: string) => string, max = 50, secret?: ReadonlySet<number>): string[] {
  const q = query.toLowerCase();
  const out: string[] = [];
  for (const list of [nodes, ...[...frames.values()].filter((f): f is readonly AXNode[] => f !== null)]) {
    // What a secret field holds (a list's selected option) never matches.
    const t = tree(list);
    const hidden = new Set<string>();
    const hide = (n: AXNode): void => {
      for (const id of n.childIds ?? []) {
        const c = t.byId.get(id);
        if (c && !hidden.has(id)) {
          hidden.add(id);
          hide(c);
        }
      }
    };
    for (const n of list) if (isSecret(n, secret)) hide(n);
    for (const n of list) {
      if (out.length >= max) return out;
      const role = text(n.role?.value);
      if (n.ignored || n.backendDOMNodeId === undefined || hidden.has(n.nodeId) || DROP.has(role) || role === 'StaticText'
        || FLATTEN.has(role)) continue;
      const value = VALUED.has(role) ? valueOf(n, secret) : '';
      const label = axLabel(n);
      if (!`${label} ${value}`.toLowerCase().includes(q)) continue;
      out.push(`- ${label}${flags(n)} [ref=${ref(n.backendDOMNodeId, label)}]${value ? `: ${quoted(value)}` : ''}`);
    }
  }
  return out;
}

// ── Keys (pure) ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface KeyStroke { readonly key: string; readonly code: string; readonly keyCode: number; readonly text?: string }

const MODIFIERS: Record<string, { bit: number; stroke: KeyStroke }> = {
  Alt: { bit: 1, stroke: { key: 'Alt', code: 'AltLeft', keyCode: 18 } },
  Control: { bit: 2, stroke: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
  Meta: { bit: 4, stroke: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  Shift: { bit: 8, stroke: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } },
};
const ALIASES: Record<string, string> = { ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta',
  option: 'Alt', alt: 'Alt', shift: 'Shift', esc: 'Escape', return: 'Enter', del: 'Delete', space: ' ', up: 'ArrowUp',
  down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
const NAMED: Record<string, [string, number, string?]> = {
  Enter: ['Enter', 13, '\r'], Tab: ['Tab', 9], Escape: ['Escape', 27], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
  Insert: ['Insert', 45], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40], ArrowLeft: ['ArrowLeft', 37],
  ArrowRight: ['ArrowRight', 39], Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34],
  ' ': ['Space', 32, ' '],
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = [`F${i}`, 111 + i];

/** `Control+Shift+A` as the modifiers to hold and the key to press; null for a key it doesn't know. */
export function parseKeys(spec: string): { modifiers: number; held: KeyStroke[]; stroke: KeyStroke } | null {
  const parts = spec.endsWith('+') ? [...spec.slice(0, -1).split('+').filter((p) => p !== ''), '+'] : spec.split('+');
  const last = parts.pop();
  if (last === undefined || last === '') return null;
  let modifiers = 0;
  const held: KeyStroke[] = [];
  for (const part of parts) {
    const m = MODIFIERS[ALIASES[part.toLowerCase()] ?? part];
    if (!m) return null;
    modifiers |= m.bit;
    held.push(m.stroke);
  }
  const name = last.length === 1 ? last : (ALIASES[last.toLowerCase()] ?? last);
  const modifier = MODIFIERS[name];
  if (modifier) return { modifiers: modifiers | modifier.bit, held, stroke: modifier.stroke };
  // A shortcut types nothing: Control+A selects, it doesn't write an "a".
  const typing = (modifiers & ~8) === 0;
  const named = NAMED[name];
  if (named) {
    const [code, keyCode, t] = named;
    return { modifiers, held, stroke: { key: name, code, keyCode, ...(t !== undefined && typing ? { text: t } : {}) } };
  }
  if ([...name].length !== 1) return null;
  const upper = name.toUpperCase();
  const code = /^[a-z]$/i.test(name) ? `Key${upper}` : /^\d$/.test(name) ? `Digit${name}` : '';
  const keyCode = code ? upper.charCodeAt(0) : 0;
  return { modifiers, held, stroke: { key: name, code, keyCode, ...(typing ? { text: modifiers & 8 ? upper : name } : {}) } };
}

// ── A tab ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Picture {
  readonly data: string;
  readonly width: number;
  readonly height: number;
  /** Its size at scale 1: the frame of x and y when it is a picture of the viewport. */
  readonly full: { readonly width: number; readonly height: number };
}

/** An element the person picked with Select element: its reference for the agent, its line, and the page. */
export interface Pick { readonly ref: string; readonly label: string; readonly url: string }

export interface CdpTabOptions {
  /** Device pixels to the agent's picture: a JPEG, its longer edge 1280 at most times `scale`, 1 MiB at most. */
  readonly picture: (bytes: Buffer, scale: number) => Picture;
  /** A dialog opened or closed, or Select element went on or off: the task page shows it. */
  readonly changed: () => void;
  /** A response came from this IP address: main checks it against the request's host name. */
  readonly responded?: (url: string, ip: string) => void;
  /** Whether the run may act on content at this address, as on a page it opens. */
  readonly mayUse?: (url: string) => boolean;
  /** Whether the person uses the tab now: what the page logs and loads meanwhile isn't the agent's to read. */
  readonly person?: () => boolean;
  /** The agent presses at this point of the viewport, in CSS pixels. */
  readonly pointed?: (x: number, y: number) => void;
  /** The person picked an element with Select element. */
  readonly picked?: (pick: Pick) => void;
  /**
   * A page of the tab changed the Local Storage of an origin of its own (never a partition's, under another site), or
   * the tab started listening: `replace` then brings what its page's origin has. For the imported sign-ins.
   */
  readonly storage?: (origin: string, change: StorageChange) => void;
  readonly words?: SnapshotWords;
}

export interface Viewport { readonly width: number; readonly height: number; readonly mobile: boolean }

export interface Ref { readonly node: number; readonly label: string }
/** A console line or a request, with the origin of the page it came from and whether the person had control then. */
interface LogLine { readonly level: string; readonly text: string; readonly origin: string; readonly person: boolean }
interface Request {
  method: string; url: string; type: string; status?: number; size?: number; failed?: string;
  readonly origin: string; readonly person: boolean;
}
export interface FrameTree { readonly frame: { readonly id: string; readonly url: string }; readonly childFrames?: readonly FrameTree[] }

export const COMMAND_MS = 10_000;
const LOG_LINES = 500;
const REQUESTS = 500;
export const TEXT_PAGE = 40_000;
const BODY_BYTES = 256 * 1024;
const RESULT_BYTES = 64 * 1024;
/** Select element turns itself off after this long without a pick. */
const SELECT_MS = 60_000;
const HIGHLIGHT = { showInfo: true, contentColor: { r: 37, g: 99, b: 235, a: 0.2 }, borderColor: { r: 37, g: 99, b: 235, a: 0.9 } };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The origin of a DOMStorage event's area when it is Local Storage of a first-party origin; null otherwise. */
export function storageOrigin(raw: unknown): string | null {
  const id = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const origin = id['securityOrigin'];
  // A partitioned area (a frame under another site) has the top site in its key too.
  return id['isLocalStorage'] === true && typeof origin === 'string' && id['storageKey'] === `${origin}/` ? origin : null;
}

/** A DOMStorage event as a change of Local Storage, or null. */
export function storageEvent(method: string, p: Record<string, unknown>): { origin: string; change: StorageChange } | null {
  const origin = storageOrigin(p['storageId']);
  if (!origin) return null;
  const key = p['key'];
  const value = p['newValue'];
  switch (method) {
    case 'DOMStorage.domStorageItemsCleared': return { origin, change: { kind: 'clear' } };
    case 'DOMStorage.domStorageItemRemoved': return typeof key === 'string' ? { origin, change: { kind: 'remove', key } } : null;
    case 'DOMStorage.domStorageItemAdded':
    case 'DOMStorage.domStorageItemUpdated':
      return typeof key === 'string' && typeof value === 'string' ? { origin, change: { kind: 'set', key, value } } : null;
    default: return null;
  }
}

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

/** What a function run on an element answers: whether it is a password field, and its document's address. */
/** A document's address; one at about:blank or about:srcdoc is its creator's, so its origin stands for it. */
const DOC_URL = `(d) => (/^about:/i.test(d.URL) && d.defaultView && d.defaultView.origin !== 'null' ? d.defaultView.origin : d.URL)`;
const FIELD = `function() { return { password: this.type === "password", url: this.ownerDocument ? (${DOC_URL})(this.ownerDocument) : "" }; }`;
/** The same for the focused element, through the page's own frames; null when it sits in a frame of another site. */
const FOCUSED = `(() => { let d = document; let e = d.activeElement;
  while (e && (e.tagName === 'IFRAME' || e.tagName === 'FRAME')) {
    let inner = null; try { inner = e.contentDocument; } catch (x) { inner = null; }
    if (!inner) return null; d = inner; e = inner.activeElement;
  }
  return { password: !!e && e.type === 'password', url: (${DOC_URL})(d) }; })()`;
/** The focused element through the page's own frames: the frame element when the focus is in another origin's. */
export const FOCUSED_ELEMENT = `(() => { let e = document.activeElement;
  while (e && (e.tagName === 'IFRAME' || e.tagName === 'FRAME')) {
    let inner = null; try { inner = e.contentDocument; } catch (x) { inner = null; }
    if (!inner || !inner.activeElement) return e; e = inner.activeElement;
  }
  return e || document.body; })()`;
/** An element's text, or the page's main content (its one article, else its one main) unless `whole`. */
export const TEXT = `function(offset, size, whole) {
  let root = this && this.nodeType === 1 ? this : null; let from = '';
  if (!root && !whole) {
    const articles = document.querySelectorAll('article');
    const mains = document.querySelectorAll('main, [role="main"]');
    if (articles.length === 1) { root = articles[0]; from = 'article'; } else if (mains.length === 1) { root = mains[0]; from = 'main'; }
    if (root && !(root.innerText || '').trim()) { root = null; from = ''; }
  }
  const t = ((root || document.body || {}).innerText) || '';
  return { total: t.length, part: t.slice(offset, offset + size), from }; }`;
/** Whether the point lands on this element (or what it sits in, or what sits in it); else what covers it. */
const HIT = `function(x, y) {
  if (window.top !== window) return '';
  let e = document.elementFromPoint(x, y);
  while (e && e.shadowRoot) { const inner = e.shadowRoot.elementFromPoint(x, y); if (!inner || inner === e) break; e = inner; }
  if (!e || e === this || this.contains(e) || e.contains(this)) return '';
  return e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.getAttribute('aria-label') ? ' "' + e.getAttribute('aria-label') + '"' : '');
}`;
const SELECT_ALL = 'function() { this.focus(); if (typeof this.select === "function") this.select(); else document.execCommand("selectAll"); }';
const KIND = `function() { const role = this.getAttribute('role') || '';
  if (this.tagName === 'SELECT') return 'select';
  if (this.type === 'checkbox' || this.type === 'radio' || role === 'checkbox' || role === 'radio' || role === 'switch') return 'check';
  if (this.type === 'file') return 'file';
  return 'text'; }`;
const CHECKED = 'function() { return "checked" in this && this.type !== undefined && (this.type === "checkbox" || this.type === "radio") ? this.checked : this.getAttribute("aria-checked") === "true"; }';
/** Picks an option by value or label through the prototype's setter, so a framework's own value tracking sees it. */
export const SELECT = `function(v) {
  const options = Array.from(this.options);
  const o = options.find((x) => x.value === v) || options.find((x) => x.label === v || x.text.trim() === v);
  if (!o) return false;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(this, o.value);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true; }`;

export class CdpTab {
  readonly contents: WebContents;
  protected readonly options: CdpTabOptions;
  protected refs = new Map<string, Ref>();
  protected refOf = new Map<number, string>();
  private nextRef = 1;
  protected mainFrame = '';
  private readonly logs: LogLine[] = [];
  private readonly requests = new Map<string, Request>();
  /** Commands in flight, told when a dialog opens. */
  private readonly waiters = new Set<() => void>();
  /** The page's alert, confirm or prompt that waits for an answer. */
  dialog: { type: string; message: string } | null = null;
  /** Console errors seen so far, for "what changed". */
  errors = 0;
  /** The HTTP status of the tab's document. */
  status: number | null = null;
  /** A host a navigation of this tab went to and the rules refused, until the next navigation. */
  refusedHost: string | null = null;
  viewport: Viewport = { width: 1280, height: 800, mobile: false };
  /** The size of the latest picture of the viewport: the agent gives x and y in its pixels. */
  private frame: { readonly width: number; readonly height: number } | null = null;
  /** The page's light or dark preference, once the agent set one. */
  private colorScheme = '';
  /** View pixels per CSS pixel: the pane's fit while it shows the tab, else 1. */
  scale = 1;
  /** CDP mouse input in flight: the view's filter of the person's input lets it through. */
  injecting = 0;
  /** Select element is on: the person's pointer picks an element instead of using the page. */
  selecting = false;
  private selectTimer: NodeJS.Timeout | null = null;
  /** The origin of the page now: console lines and requests keep the one they came from. */
  private origin = '';
  /** Frames of other processes (other sites) by frame id: the debugger session that reads each one's address. */
  protected readonly frames = new Map<string, string>();

  constructor(contents: WebContents, options: CdpTabOptions) {
    this.contents = contents;
    this.options = options;
  }

  async attach(): Promise<void> {
    const d = this.contents.debugger;
    d.attach('1.3');
    d.on('message', (_event, method: string, params: Record<string, unknown>, sessionId?: string) => this.event(method, params, sessionId));
    const domains = ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable', 'DOM.enable'];
    if (this.options.storage) domains.push('DOMStorage.enable');
    await Promise.all(domains.map((m) => this.send(m)));
    const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree');
    this.mainFrame = frameTree.frame.id;
    this.origin = originOf(frameTree.frame.url);
    await this.storageNow(this.origin);
    // A frame of another site runs in a process of its own: its address comes through a session of its own.
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined);
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.emulate();
  }

  /**
   * A new window's page may have changed its Local Storage before the tab listened: what its origin has now is where
   * the changes start from.
   */
  private async storageNow(origin: string): Promise<void> {
    const storage = this.options.storage;
    if (!storage || !/^https?:\/\//.test(origin)) return;
    const got = await this.send<{ entries?: unknown }>('DOMStorage.getDOMStorageItems',
      { storageId: { storageKey: `${origin}/`, isLocalStorage: true } }).catch(() => null);
    if (!Array.isArray(got?.entries)) return;
    const entries = (got.entries as unknown[]).filter((pair): pair is [string, string] =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string');
    if (entries.length === got.entries.length) storage(origin, { kind: 'replace', entries });
  }

  /**
   * One command, to the page or to the session of one of its frames. A dialog that opens meanwhile holds the page until
   * it is answered: input counts as done then (the dialog is what it did), anything else answers `dialog_open`.
   */
  protected send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, ms = COMMAND_MS,
      sessionId?: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (end: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(onDialog);
        end();
      };
      const timer = setTimeout(() => finish(() => reject(new ToolError('timeout', 'The page didn\'t answer in time.'))), ms);
      const onDialog = (): void => finish(() => (method.startsWith('Input.') ? resolve(undefined as T)
        : reject(new ToolError('dialog_open', 'The page opened a dialog. Answer it with browser_handle_dialog first.'))));
      if (method !== 'Page.handleJavaScriptDialog') this.waiters.add(onDialog);
      const sent = sessionId === undefined ? this.contents.debugger.sendCommand(method, params)
        : this.contents.debugger.sendCommand(method, params, sessionId);
      (sent as Promise<T>).then((v) => finish(() => resolve(v)), (e: Error) => {
        const stale = /No node|Could not find node|does not belong|Node is detached|Cannot find context/i.test(e.message);
        finish(() => reject(stale ? new ToolError('stale_ref', 'That element is gone from the page. Take a new snapshot.')
          : new ToolError('not_found', e.message.slice(0, 300))));
      });
    });
  }

  protected event(method: string, p: Record<string, unknown>, sessionId?: string): void {
    if (sessionId) {
      // A frame of another site: only where its responses come from, for the same check as the page's own.
      const response = method === 'Network.responseReceived' ? p['response'] as { url?: string; remoteIPAddress?: string } | undefined : undefined;
      if (response?.url && response.remoteIPAddress) this.options.responded?.(response.url, response.remoteIPAddress);
      return;
    }
    if (method.startsWith('DOMStorage.')) {
      const e = this.options.storage ? storageEvent(method, p) : null;
      if (e) this.options.storage!(e.origin, e.change);
      return;
    }
    switch (method) {
      case 'Target.attachedToTarget': {
        const info = p['targetInfo'] as { targetId?: string; type?: string } | undefined;
        const child = text(p['sessionId']);
        if (info?.type === 'iframe' && info.targetId && child) {
          this.frames.set(info.targetId, child);
          void this.send('Network.enable', {}, COMMAND_MS, child).catch(() => undefined);
        }
        break;
      }
      case 'Target.detachedFromTarget':
        for (const [frame, child] of this.frames) if (child === text(p['sessionId'])) this.frames.delete(frame);
        break;
      case 'Overlay.inspectNodeRequested':
        if (typeof p['backendNodeId'] === 'number') void this.pick(p['backendNodeId']).catch(() => undefined);
        break;
      case 'Page.javascriptDialogOpening':
        this.dialog = { type: text(p['type']), message: clean(text(p['message']), 500) };
        for (const waiter of [...this.waiters]) waiter();
        this.options.changed();
        break;
      case 'Page.javascriptDialogClosed':
        this.dialog = null;
        this.options.changed();
        break;
      case 'Page.frameNavigated': {
        const frame = p['frame'] as { id?: string; parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId) {
          this.mainFrame = frame.id ?? '';
          this.origin = originOf(frame.url ?? '');
          this.refs.clear();
          this.refOf.clear();
        }
        break;
      }
      case 'Runtime.consoleAPICalled': {
        const type = text(p['type']);
        const args = (p['args'] as { value?: unknown; description?: string; unserializableValue?: string }[] | undefined) ?? [];
        this.log(type === 'error' || type === 'assert' ? 'error' : type === 'warning' ? 'warning' : type === 'debug' ? 'debug' : 'info',
          args.map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value))
            : a.description ?? a.unserializableValue ?? '')).join(' '));
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p['exceptionDetails'] as { text?: string; exception?: { description?: string } } | undefined;
        this.log('error', d?.exception?.description ?? d?.text ?? 'An error');
        break;
      }
      case 'Log.entryAdded': {
        const e = p['entry'] as { level?: string; text?: string; url?: string } | undefined;
        this.log(e?.level === 'verbose' ? 'debug' : e?.level ?? 'info', `${e?.text ?? ''}${e?.url ? ` (${e.url})` : ''}`);
        break;
      }
      case 'Network.requestWillBeSent': {
        const r = p['request'] as { method?: string; url?: string } | undefined;
        const url = (r?.url ?? '').slice(0, 2000);
        // The tab's navigation belongs to the page it opens.
        const own = p['type'] === 'Document' && p['frameId'] === this.mainFrame;
        this.requests.set(text(p['requestId']), { method: r?.method ?? '', url, type: text(p['type']),
          origin: own ? originOf(url) : this.origin, person: this.options.person?.() === true });
        if (this.requests.size > REQUESTS) this.requests.delete(this.requests.keys().next().value as string);
        break;
      }
      case 'Network.responseReceived': {
        const r = this.requests.get(text(p['requestId']));
        const response = p['response'] as { status?: number; url?: string; remoteIPAddress?: string } | undefined;
        const status = response?.status;
        if (response?.url && response.remoteIPAddress) this.options.responded?.(response.url, response.remoteIPAddress);
        if (r && typeof status === 'number') r.status = status;
        if (p['type'] === 'Document' && p['frameId'] === this.mainFrame && typeof status === 'number') this.status = status;
        break;
      }
      case 'Network.loadingFinished': {
        const r = this.requests.get(text(p['requestId']));
        if (r && typeof p['encodedDataLength'] === 'number') r.size = p['encodedDataLength'];
        break;
      }
      case 'Network.loadingFailed': {
        const r = this.requests.get(text(p['requestId']));
        if (r) r.failed = text(p['blockedReason']) || text(p['errorText']) || 'failed';
        break;
      }
      default:
        break;
    }
  }

  private log(level: string, line: string): void {
    if (level === 'error') this.errors++;
    this.logs.push({ level, text: line.slice(0, 2000), origin: this.origin, person: this.options.person?.() === true });
    if (this.logs.length > LOG_LINES) this.logs.shift();
  }

  /** The emulated viewport, drawn at `scale` into the view. */
  async emulate(): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', { width: this.viewport.width, height: this.viewport.height,
      deviceScaleFactor: this.viewport.mobile ? 2 : 0, mobile: this.viewport.mobile, scale: this.scale });
  }

  /** A phone's user agent and touch, as Chrome's device mode gives them; or the profile's own agent and no touch. */
  private async device(mobile: boolean): Promise<void> {
    const major = (process.versions.chrome ?? '').split('.')[0] || '140';
    await this.send('Emulation.setUserAgentOverride', mobile ? {
      userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
      platform: 'Linux armv8l',
      userAgentMetadata: { brands: [{ brand: 'Chromium', version: major }, { brand: 'Not=A?Brand', version: '24' }],
        platform: 'Android', platformVersion: '14', architecture: '', model: 'Pixel 8', mobile: true },
    } : { userAgent: this.contents.session.getUserAgent() });
    await this.send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  }

  url(): string {
    return this.contents.isDestroyed() ? '' : this.contents.getURL();
  }

  title(): string {
    return this.contents.isDestroyed() ? '' : this.contents.getTitle();
  }

  private noDialog(): void {
    if (this.dialog) {
      throw new ToolError('dialog_open', `The page shows a ${this.dialog.type}: ${quoted(this.dialog.message)}. Answer it `
        + 'with browser_handle_dialog first.');
    }
  }

  protected refNode(ref: unknown): Ref {
    const r = typeof ref === 'string' ? this.refs.get(ref) : undefined;
    if (!r) throw new ToolError('stale_ref', `There is no element ${quoted(text(ref))} on this page now. Take a new snapshot.`);
    return r;
  }

  protected remember(node: number, label: string): string {
    let ref = this.refOf.get(node);
    if (!ref) {
      ref = `e${this.nextRef++}`;
      this.refOf.set(node, ref);
    }
    this.refs.set(ref, { node, label });
    return ref;
  }

  /** The page's accessibility tree, with the trees of the frames that run in its process. */
  protected async trees(): Promise<{ nodes: AXNode[]; frames: Map<number, AXNode[] | null> }> {
    const { nodes } = await this.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree');
    const frames = new Map<number, AXNode[] | null>();
    for (const n of nodes) {
      if (n.role?.value !== 'Iframe' || n.backendDOMNodeId === undefined || frames.size >= 20) continue;
      try {
        const { node } = await this.send<{ node: { frameId?: string } }>('DOM.describeNode', { backendNodeId: n.backendDOMNodeId });
        frames.set(n.backendDOMNodeId, node.frameId
          ? (await this.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', { frameId: node.frameId })).nodes : null);
      } catch {
        // A frame of another site runs in its own process: the page names it, and the agent uses x and y there.
        frames.set(n.backendDOMNodeId, null);
      }
    }
    return { nodes, frames };
  }

  /** The fields with a value that their autocomplete attribute says is a card's details or a one-time code. */
  private async secrets(nodes: readonly AXNode[], frames: ReadonlyMap<number, readonly AXNode[] | null>): Promise<Set<number>> {
    const out = new Set<number>();
    const fields = [...nodes, ...[...frames.values()].flatMap((f) => f ?? [])]
      .filter((n) => n.backendDOMNodeId !== undefined && VALUED.has(text(n.role?.value)) && text(n.value?.value) !== '');
    for (const n of fields.slice(0, 100)) {
      const described = await this.send<{ node: { attributes?: string[] } }>('DOM.describeNode', { backendNodeId: n.backendDOMNodeId })
        .catch(() => null);
      if (secretField(described?.node.attributes ?? [])) out.add(n.backendDOMNodeId as number);
    }
    return out;
  }

  async snapshot(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const { nodes, frames } = await this.trees();
    const root = a['ref'] === undefined ? undefined : this.refNode(a['ref']).node;
    const head = `${this.url()}\nTitle: ${this.title()}\n`;
    return head + formatSnapshot(nodes, frames, (node, label) => this.remember(node, label),
      { interactive: a['interactive'] === true, secret: await this.secrets(nodes, frames),
        ...(this.options.words ? { words: this.options.words } : {}), ...(root === undefined ? {} : { root }) }).text;
  }

  async find(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const { nodes, frames } = await this.trees();
    const lines = findElements(nodes, frames, text(a['query']), (node, label) => this.remember(node, label), 50,
      await this.secrets(nodes, frames));
    return lines.length ? lines.join('\n') : `Nothing on the page matches ${quoted(text(a['query']))}.`;
  }

  /** What an approval names: each reference's element, and the page. */
  describe(refs: unknown): { labels: string[]; url: string } {
    const labels = (Array.isArray(refs) ? refs : []).slice(0, 30).map((r) => (typeof r === 'string' ? this.refs.get(r)?.label ?? '' : ''));
    return { labels, url: this.url() };
  }

  async getText(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const offset = typeof a['offset'] === 'number' ? Math.max(0, Math.floor(a['offset'])) : 0;
    type Text = { total: number; part: string; from: string };
    const answer = a['ref'] === undefined
      ? await this.evaluate<Text>(`(${TEXT}).call(null, ${offset}, ${TEXT_PAGE}, ${a['whole'] === true})`)
      : await this.callOn<Text>(this.refNode(a['ref']).node, TEXT, [offset, TEXT_PAGE, false]);
    const end = offset + answer.part.length;
    return (answer.from ? `The page's main content, its <${answer.from}>; whole: true reads the whole page.\n\n` : '')
      + answer.part + (end < answer.total ? `\n… ${answer.total - end} more characters: call again with offset ${end}.` : '');
  }

  async screenshot(a: Record<string, unknown>): Promise<{ text: string; picture: Picture }> {
    this.noDialog();
    const metrics = await this.send<{ cssVisualViewport: { pageX: number; pageY: number }; cssContentSize: { width: number; height: number } }>(
      'Page.getLayoutMetrics');
    const { pageX, pageY } = metrics.cssVisualViewport;
    let clip: { x: number; y: number; width: number; height: number } | null = null;
    let what = `the viewport (${this.viewport.width}x${this.viewport.height} CSS pixels)`;
    if (a['ref'] !== undefined) {
      const r = this.refNode(a['ref']);
      await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: r.node });
      const box = await this.box(r.node);
      const after = await this.send<{ cssVisualViewport: { pageX: number; pageY: number } }>('Page.getLayoutMetrics');
      clip = { x: box.x + after.cssVisualViewport.pageX, y: box.y + after.cssVisualViewport.pageY, width: box.width, height: box.height };
      what = r.label;
    } else if (typeof a['region'] === 'object' && a['region'] !== null) {
      const g = a['region'] as Record<string, number>;
      const [kx, ky] = this.ratio();
      clip = { x: (g['x'] ?? 0) * kx + pageX, y: (g['y'] ?? 0) * ky + pageY, width: (g['width'] ?? 1) * kx,
        height: (g['height'] ?? 1) * ky };
      what = 'a region of the viewport';
    } else if (a['fullPage'] === true) {
      clip = { x: 0, y: 0, width: metrics.cssContentSize.width, height: Math.min(metrics.cssContentSize.height, 10_000) };
      what = 'the whole page';
    }
    // An element or a region comes enlarged, its longer side up to 1280 pixels (4 times at most), so details show.
    const zoom = clip && a['fullPage'] !== true ? Math.min(4, Math.max(1, 1280 / Math.max(clip.width, clip.height, 1))) : 1;
    const shot = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 90,
      ...(clip ? { clip: { ...clip, scale: zoom }, captureBeyondViewport: a['fullPage'] === true } : {}) }, 10_000)
      .catch((e: unknown) => {
        if (e instanceof ToolError && e.code === 'timeout') {
          throw new ToolError('timeout', 'The picture wasn\'t ready in 10 seconds. Use browser_snapshot instead.');
        }
        throw e;
      });
    const scale = typeof a['scale'] === 'number' ? Math.min(1, Math.max(0.1, a['scale'])) : 1;
    const picture = this.options.picture(Buffer.from(shot.data, 'base64'), scale);
    const size = `${picture.width}x${picture.height} pixels`;
    if (clip !== null) {
      return { picture, text: `A picture of ${what}${zoom > 1 ? ', enlarged' : ''}, ${size}. x and y stay in the pixels `
        + 'of the latest picture of the whole viewport.' };
    }
    this.frame = picture.full;
    return { picture, text: scale < 1
      ? `A picture of ${what} at ${Math.round(scale * 100)}%, ${size}. Give x and y in the pixels of its full size, `
        + `${picture.full.width}x${picture.full.height}.`
      : `A picture of ${what}, ${size}. Give x and y in its pixels.` };
  }

  /** CSS pixels per pixel of the latest picture of the viewport, across and down; 1 before the first. */
  private ratio(): [number, number] {
    return this.frame ? [this.viewport.width / this.frame.width, this.viewport.height / this.frame.height] : [1, 1];
  }

  // ── Input ─────────────────────────────────────────────────────────────────────────────────────────────────────

  protected async box(node: number): Promise<{ x: number; y: number; width: number; height: number }> {
    const { quads } = await this.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId: node });
    const q = quads[0];
    if (!q || q.length < 8) throw new ToolError('not_found', 'The element has no box on the page: it may be hidden.');
    const xs = [q[0], q[2], q[4], q[6]] as number[];
    const ys = [q[1], q[3], q[5], q[7]] as number[];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }

  /** The point to act on, in CSS pixels: the middle of an element that nothing covers, or the agent's x and y. */
  protected async point(a: Record<string, unknown>, refKey = 'ref', xKey = 'x', yKey = 'y'): Promise<{ x: number; y: number; label: string }> {
    if (a[refKey] !== undefined) {
      const r = this.refNode(a[refKey]);
      await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: r.node });
      const b = await this.box(r.node);
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      const cover = await this.callOn<string>(r.node, HIT, [x, y]);
      if (cover) throw new ToolError('obscured', `Another element covers ${r.label} at its middle: ${cover}. Close it first.`);
      return { x, y, label: r.label };
    }
    if (typeof a[xKey] !== 'number' || typeof a[yKey] !== 'number') {
      throw new ToolError('not_found', 'Give a ref, or x and y.');
    }
    const px = a[xKey] as number;
    const py = a[yKey] as number;
    const [kx, ky] = this.ratio();
    const x = px * kx;
    const y = py * ky;
    if (x > this.viewport.width || y > this.viewport.height) {
      throw new ToolError('not_found', `The point (${px}, ${py}) is outside the ${this.frame
        ? `${this.frame.width}x${this.frame.height} picture` : `${this.viewport.width}x${this.viewport.height} viewport`}.`);
    }
    return { x, y, label: `the point (${Math.round(px)}, ${Math.round(py)})` };
  }

  protected async mouse(type: string, x: number, y: number, extra: Record<string, unknown> = {}): Promise<void> {
    this.injecting++;
    try {
      await this.send('Input.dispatchMouseEvent', { type, x: x * this.scale, y: y * this.scale, ...extra });
    } finally {
      this.injecting--;
    }
  }

  /** The address of what is at a point of the viewport (CSS pixels): a frame of another site there included. */
  protected async contentAt(x: number, y: number): Promise<string> {
    const m = await this.send<{ cssVisualViewport: { pageX: number; pageY: number } }>('Page.getLayoutMetrics');
    // The point in the document's coordinates, as the hit test takes it.
    const hit = await this.send<{ backendNodeId: number }>('DOM.getNodeForLocation', { x: Math.round(x + m.cssVisualViewport.pageX),
      y: Math.round(y + m.cssVisualViewport.pageY), includeUserAgentShadowDOM: true, ignorePointerEventsNone: true });
    return this.contentOf(hit.backendNodeId);
  }

  /** The address of what an element shows: an embedded frame's or object's own, else its document's. */
  private async contentOf(node: number): Promise<string> {
    const { node: d } = await this.send<{ node: { nodeName?: string; frameId?: string } }>('DOM.describeNode', { backendNodeId: node });
    const name = (d.nodeName ?? '').toUpperCase();
    if ((name === 'IFRAME' || name === 'FRAME') && d.frameId) {
      const url = await this.frameUrl(d.frameId).catch(() => null);
      if (url) return url;
    }
    if (name === 'IFRAME' || name === 'FRAME' || name === 'EMBED' || name === 'OBJECT') {
      // A plugin's content, or a frame not known yet: its address as the page wrote it.
      return this.callOn<string>(node, `function() { const u = this.getAttribute(this.tagName === 'OBJECT' ? 'data' : 'src') || '';
        try { return u ? new URL(u, document.baseURI).href : 'about:blank'; } catch (e) { return 'about:blank'; } }`);
    }
    return this.callOn<string>(node, `function() { return (${DOC_URL})(this.ownerDocument || document); }`);
  }

  /** A frame's address: one of the page's own process from the page's frame tree, another from its own session. */
  protected async frameUrl(frameId: string): Promise<string | null> {
    const child = this.frames.get(frameId);
    const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree', {}, COMMAND_MS, child);
    if (child) return frameTree.frame.url;
    const find = (t: FrameTree): string | null => (t.frame.id === frameId ? t.frame.url
      : (t.childFrames ?? []).map(find).find((u) => u !== null) ?? null);
    return find(frameTree);
  }

  /** What has the focus: its document's address, or the address of the frame of another site it is in. */
  private async focusedContent(): Promise<string> {
    const { result } = await this.send<{ result: { objectId?: string } }>('Runtime.evaluate', { expression: FOCUSED_ELEMENT });
    if (!result.objectId) return this.url();
    try {
      const { node } = await this.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId: result.objectId });
      return await this.contentOf(node.backendNodeId);
    } finally {
      void this.send('Runtime.releaseObject', { objectId: result.objectId }).catch(() => undefined);
    }
  }

  /** Refuses to act on content of a site the run may not use: a frame of another site, as a page there would be. */
  protected async usable(url: string, what: string): Promise<void> {
    const mayUse = this.options.mayUse;
    if (!mayUse || mayUse(url)) return;
    let host = url.slice(0, 200);
    try {
      host = new URL(url).host || host;
    } catch {
      // The address as it is.
    }
    throw new ToolError('not_granted', `${what.charAt(0).toUpperCase()}${what.slice(1)} is in a frame of ${host}, which this `
      + 'run may not use. Ask for it with browser_request_access, then try again.');
  }

  private static modifiers(a: Record<string, unknown>): number {
    const bits: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
    return (Array.isArray(a['modifiers']) ? a['modifiers'] : []).reduce((m: number, k) => m | (bits[text(k)] ?? 0), 0);
  }

  async click(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const p = await this.point(a);
    const button = a['button'] === 'right' || a['button'] === 'middle' ? a['button'] : 'left';
    const modifiers = CdpTab.modifiers(a);
    const clicks = a['tripleClick'] === true ? 3 : a['doubleClick'] === true ? 2 : 1;
    await this.mouse('mouseMoved', p.x, p.y, { modifiers });
    // What is under the pointer now, after the move: a frame that came there meanwhile is checked too.
    await this.usable(await this.contentAt(p.x, p.y), p.label);
    this.options.pointed?.(p.x, p.y);
    for (let count = 1; count <= clicks; count++) {
      await this.mouse('mousePressed', p.x, p.y, { button, clickCount: count, modifiers });
      await this.mouse('mouseReleased', p.x, p.y, { button, clickCount: count, modifiers });
    }
    return `${['Clicked', 'Double-clicked', 'Triple-clicked'][clicks - 1]} ${p.label}.`;
  }

  async hover(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const p = await this.point(a);
    await this.mouse('mouseMoved', p.x, p.y);
    return `The mouse is over ${p.label}.`;
  }

  async drag(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const from = await this.point(a, 'sourceRef');
    const to = await this.point(a, 'targetRef', 'targetX', 'targetY');
    await this.usable(await this.contentAt(to.x, to.y), to.label);
    await this.mouse('mouseMoved', from.x, from.y);
    await this.usable(await this.contentAt(from.x, from.y), from.label);
    this.options.pointed?.(from.x, from.y);
    await this.mouse('mousePressed', from.x, from.y, { button: 'left', clickCount: 1 });
    for (let i = 1; i <= 5; i++) {
      await this.mouse('mouseMoved', from.x + ((to.x - from.x) * i) / 5, from.y + ((to.y - from.y) * i) / 5, { button: 'left', buttons: 1 });
    }
    await this.mouse('mouseReleased', to.x, to.y, { button: 'left', clickCount: 1 });
    return `Dragged ${from.label} to ${to.label}.`;
  }

  async scroll(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    if (a['intoView'] === true) {
      await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: this.refNode(a['ref']).node });
    } else {
      const p = a['ref'] !== undefined || typeof a['x'] === 'number'
        ? await this.point(a) : { x: this.viewport.width / 2, y: this.viewport.height / 2 };
      const direction = text(a['direction']) || 'down';
      const across = direction === 'left' || direction === 'right';
      const amount = typeof a['amount'] === 'number' ? a['amount'] : across ? this.viewport.width : this.viewport.height;
      const sign = direction === 'up' || direction === 'left' ? -1 : 1;
      await this.mouse('mouseWheel', p.x, p.y, { deltaX: across ? sign * amount : 0, deltaY: across ? 0 : sign * amount });
      await sleep(150);
    }
    const at = await this.evaluate<string>('`${Math.round(scrollX)}, ${Math.round(scrollY)} of ${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`');
    return `The page is scrolled to ${at} CSS pixels.`;
  }

  /** Refuses a password field on a site of another computer (the person signs in there, not the agent). */
  private static secure(field: { password: boolean; url: string } | null): void {
    let host = '';
    try {
      host = field ? new URL(field.url).hostname : '';
    } catch {
      host = '';
    }
    if (field === null || (field.password && !localName(host))) {
      throw new ToolError('secure_field', field === null
        ? 'The focused field is in a frame of another site. Hand the page to the person with browser_request_takeover.'
        : 'This is a password field of a site on another computer. Hand the page to the person with browser_request_takeover.');
    }
  }

  private async keys(spec: string): Promise<void> {
    const k = parseKeys(spec);
    if (!k) throw new ToolError('not_found', `${quoted(spec)} isn't a key GateRook knows. Use names such as Enter, Tab or Control+A.`);
    let held = 0;
    const bits: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
    for (const m of k.held) {
      held |= bits[m.key] ?? 0;
      await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: held });
    }
    const s = k.stroke;
    await this.send('Input.dispatchKeyEvent', { type: s.text ? 'keyDown' : 'rawKeyDown', key: s.key, code: s.code,
      windowsVirtualKeyCode: s.keyCode, modifiers: k.modifiers, ...(s.text ? { text: s.text, unmodifiedText: s.text } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: s.key, code: s.code, windowsVirtualKeyCode: s.keyCode, modifiers: k.modifiers });
    for (const m of [...k.held].reverse()) {
      held &= ~(bits[m.key] ?? 0);
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: held });
    }
  }

  async pressKey(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const key = text(a['key']);
    const repeat = typeof a['repeat'] === 'number' ? Math.min(100, Math.max(1, Math.floor(a['repeat']))) : 1;
    await this.usable(await this.focusedContent(), 'the focused element');
    for (let i = 0; i < repeat; i++) await this.keys(key);
    return `Pressed ${key}${repeat > 1 ? ` ${repeat} times` : ''}.`;
  }

  /** Focuses a field, after the password check; `clear` selects its text so that what comes next replaces it. */
  private async focusField(ref: unknown, clear: boolean): Promise<string> {
    if (ref === undefined) {
      const focused = await this.evaluate<{ password: boolean; url: string } | null>(FOCUSED);
      CdpTab.secure(focused);
      await this.usable(focused?.url ?? '', 'the focused element');
      if (clear) await this.evaluate('document.activeElement && document.activeElement.select ? document.activeElement.select() : document.execCommand("selectAll")');
      return 'the focused element';
    }
    const r = this.refNode(ref);
    const field = await this.callOn<{ password: boolean; url: string }>(r.node, FIELD);
    CdpTab.secure(field);
    await this.usable(field.url, r.label);
    await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: r.node });
    await this.send('DOM.focus', { backendNodeId: r.node });
    if (clear) await this.callOn(r.node, SELECT_ALL);
    return r.label;
  }

  async type(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const value = text(a['text']);
    const label = await this.focusField(a['ref'], a['clear'] === true);
    if (a['clear'] === true && value === '') await this.keys('Backspace');
    if (a['slowly'] === true) {
      for (const ch of value) {
        if (ch === '\n') await this.keys('Enter');
        else await this.keys(ch === ' ' ? ' ' : ch);
      }
    } else if (value !== '') {
      await this.send('Input.insertText', { text: value });
    }
    if (a['submit'] === true) await this.keys('Enter');
    return `Typed ${[...value].length} characters into ${label}${a['submit'] === true ? ' and pressed Enter' : ''}.`;
  }

  async fillForm(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const out: string[] = [];
    for (const f of (Array.isArray(a['fields']) ? a['fields'] : []) as { ref?: unknown; value?: unknown }[]) {
      const value = text(f.value);
      try {
        const r = this.refNode(f.ref);
        const kind = await this.callOn<string>(r.node, KIND);
        if (kind === 'select') {
          await this.usable(await this.contentOf(r.node), r.label);
          if (!(await this.callOn<boolean>(r.node, SELECT, [value]))) throw new ToolError('not_found', `no option ${quoted(value)}`);
          out.push(`- ${r.label}: chose ${quoted(value)}`);
        } else if (kind === 'check') {
          const want = value === 'true';
          if ((await this.callOn<boolean>(r.node, CHECKED)) !== want) await this.click({ ref: f.ref });
          out.push(`- ${r.label}: ${want ? 'checked' : 'not checked'}`);
        } else if (kind === 'file') {
          throw new ToolError('not_found', 'a file input: use browser_file_upload');
        } else {
          await this.focusField(f.ref, true);
          if (value === '') await this.keys('Backspace');
          else await this.send('Input.insertText', { text: value });
          out.push(`- ${r.label}: filled`);
        }
      } catch (e) {
        if (e instanceof ToolError && e.code === 'secure_field') throw e;
        out.push(`- ${text(f.ref)}: ${e instanceof ToolError ? `${e.code}: ${e.message}` : 'failed'}`);
      }
    }
    return out.join('\n');
  }

  async waitFor(a: Record<string, unknown>): Promise<string> {
    const seconds = Math.min(20, typeof a['seconds'] === 'number' ? a['seconds'] : 20);
    const appear = text(a['text']);
    const gone = text(a['textGone']);
    if (!appear && !gone) {
      await sleep(seconds * 1000);
      return `Waited ${seconds} seconds.`;
    }
    const until = Date.now() + seconds * 1000;
    for (;;) {
      this.noDialog();
      const page = await this.evaluate<string>('document.body ? document.body.innerText : ""');
      if ((!appear || page.includes(appear)) && (!gone || !page.includes(gone))) {
        return appear ? `${quoted(appear)} is on the page.` : `${quoted(gone)} is gone from the page.`;
      }
      if (Date.now() >= until) {
        return `After ${seconds} seconds, ${appear ? `${quoted(appear)} isn't on the page` : `${quoted(gone)} is still on the page`}.`;
      }
      await sleep(250);
    }
  }

  async handleDialog(a: Record<string, unknown>): Promise<string> {
    const d = this.dialog;
    if (!d) throw new ToolError('not_found', 'No dialog is open.');
    await this.send('Page.handleJavaScriptDialog', { accept: a['accept'] === true,
      ...(typeof a['promptText'] === 'string' ? { promptText: a['promptText'] } : {}) });
    this.dialog = null;
    return `${a['accept'] === true ? 'Accepted' : 'Dismissed'} the ${d.type}: ${quoted(d.message)}.`;
  }

  async fileUpload(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const files = (Array.isArray(a['paths']) ? a['paths'] : []).filter((p): p is string => typeof p === 'string');
    let target: Record<string, number>;
    if (a['ref'] !== undefined) {
      const r = this.refNode(a['ref']);
      if ((await this.callOn<string>(r.node, KIND)) !== 'file') {
        throw new ToolError('not_found', `${r.label} isn't a file input. Give the reference of the input itself.`);
      }
      await this.usable(await this.contentOf(r.node), r.label);
      target = { backendNodeId: r.node };
    } else {
      const { root } = await this.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 });
      const { nodeId } = await this.send<{ nodeId: number }>('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
      if (!nodeId) throw new ToolError('not_found', 'The page has no file input. Give the reference of one.');
      target = { nodeId };
    }
    await this.send('DOM.setFileInputFiles', { files, ...target });
    return `Chose ${files.length} file${files.length === 1 ? '' : 's'}.`;
  }

  async run(a: Record<string, unknown>): Promise<string> {
    this.noDialog();
    const fn = text(a['function']);
    if (a['ref'] !== undefined) {
      const r = this.refNode(a['ref']);
      await this.usable(await this.contentOf(r.node), r.label);
    }
    const answer = a['ref'] === undefined
      ? await this.send<{ result: { value?: unknown; description?: string }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
        'Runtime.evaluate', { expression: `(${fn})()`, returnByValue: true, awaitPromise: true, userGesture: true }, 20_000)
      : await this.resolve(this.refNode(a['ref']).node).then((objectId) => this.send<{ result: { value?: unknown; description?: string };
        exceptionDetails?: { exception?: { description?: string }; text?: string } }>('Runtime.callFunctionOn', { objectId,
        functionDeclaration: fn, arguments: [{ objectId }], returnByValue: true, awaitPromise: true, userGesture: true }, 20_000));
    if (answer.exceptionDetails) {
      return `The function threw: ${clean(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? '', 2000)}`;
    }
    const json = answer.result.value === undefined ? (answer.result.description ?? 'undefined') : JSON.stringify(answer.result.value);
    return json.length > RESULT_BYTES ? `${json.slice(0, RESULT_BYTES)}\n… cut at ${RESULT_BYTES} characters.` : json;
  }

  /** Whether a console line or a request is the agent's to read: of the current page's origin, not the person's. */
  private readable(entry: { readonly origin: string; readonly person: boolean }): boolean {
    return !entry.person && entry.origin === originOf(this.url());
  }

  consoleMessages(a: Record<string, unknown>): string {
    const level = text(a['level']) || 'all';
    const pattern = text(a['pattern']).toLowerCase();
    const limit = typeof a['limit'] === 'number' ? a['limit'] : 50;
    const lines = this.logs.filter((l) => this.readable(l) && (level === 'all' || l.level === level)
      && (!pattern || l.text.toLowerCase().includes(pattern))).slice(-limit).map((l) => `[${l.level}] ${l.text}`);
    return lines.length ? lines.join('\n') : `No console messages from ${originOf(this.url())}.`;
  }

  async networkRequests(a: Record<string, unknown>): Promise<string> {
    if (typeof a['requestId'] === 'string') {
      const r = this.requests.get(a['requestId']);
      if (!r || !this.readable(r)) throw new ToolError('not_found', 'No such request of this page in the tab\'s newest 500.');
      const { body, base64Encoded } = await this.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: a['requestId'] });
      const bytes = base64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');
      const textual = !base64Encoded || !bytes.subarray(0, 1024).includes(0);
      if (!textual) return `${r.method} ${r.url}: a binary body of ${bytes.length} bytes.`;
      const out = bytes.subarray(0, BODY_BYTES).toString('utf8');
      return `${r.method} ${r.url}\n\n${out}${bytes.length > BODY_BYTES ? `\n… cut at ${BODY_BYTES} bytes of ${bytes.length}.` : ''}`;
    }
    const pattern = text(a['urlPattern']).toLowerCase();
    const limit = typeof a['limit'] === 'number' ? a['limit'] : 100;
    const lines = [...this.requests].filter(([, r]) => this.readable(r) && (!pattern || r.url.toLowerCase().includes(pattern)))
      .slice(-limit)
      .map(([id, r]) => `[${id}] ${r.method} ${r.failed ? `failed (${r.failed})` : r.status ?? '…'} ${r.type}${r.size !== undefined ? ` ${r.size} B` : ''} ${r.url}`);
    return lines.length ? lines.join('\n') : `No requests of ${originOf(this.url())}.`;
  }

  /** Select element on or off. While on, the person's pointer picks an element instead of using the page. */
  async inspect(on: boolean): Promise<void> {
    if (this.selectTimer) clearTimeout(this.selectTimer);
    this.selectTimer = null;
    if (on) {
      await this.send('Overlay.enable');
      await this.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig: HIGHLIGHT });
      this.selectTimer = setTimeout(() => void this.inspect(false).catch(() => undefined), SELECT_MS);
    } else if (this.selecting && !this.contents.isDestroyed()) {
      await this.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: HIGHLIGHT }).catch(() => undefined);
    }
    if (this.selecting !== on) {
      this.selecting = on;
      this.options.changed();
    }
  }

  /** The person picked an element: the agent can act on it by its reference, which the person's message names. */
  private async pick(node: number): Promise<void> {
    await this.inspect(false);
    const { nodes } = await this.send<{ nodes: AXNode[] }>('Accessibility.getPartialAXTree', { backendNodeId: node,
      fetchRelatives: false }).catch(() => ({ nodes: [] as AXNode[] }));
    const ax = nodes.find((n) => n.backendDOMNodeId === node && !n.ignored);
    let label = ax ? axLabel(ax) : '';
    if (!label || FLATTEN.has(label)) {
      // An element without a role or a name of its own: its tag, id and first class, as a style sheet names it.
      const { node: d } = await this.send<{ node: { localName?: string; attributes?: string[] } }>('DOM.describeNode', { backendNodeId: node });
      const attr = (name: string): string => {
        const at = (d.attributes ?? []).indexOf(name);
        return at >= 0 && at % 2 === 0 ? d.attributes?.[at + 1] ?? '' : '';
      };
      const id = attr('id');
      const cls = attr('class').trim().split(/\s+/)[0] ?? '';
      label = clean(`${d.localName || 'element'}${id ? `#${id}` : ''}${cls ? `.${cls}` : ''}`, 120);
    }
    this.options.picked?.({ ref: this.remember(node, label), label, url: this.url() });
  }

  /** The viewport (Chrome's device mode: a phone below 768 pixels wide) and the light or dark preference. */
  async resize(a: Record<string, unknown>): Promise<string> {
    const presets: Record<string, readonly [number, number]> = { mobile: [375, 812], tablet: [768, 1024], desktop: [1280, 800] };
    const preset = presets[text(a['preset'])];
    const width = preset?.[0] ?? (typeof a['width'] === 'number' ? a['width'] : this.viewport.width);
    const height = preset?.[1] ?? (typeof a['height'] === 'number' ? a['height'] : this.viewport.height);
    const mobile = width < 768;
    const was = this.viewport.mobile;
    if (width !== this.viewport.width || height !== this.viewport.height || mobile !== was) this.frame = null;
    this.viewport = { width, height, mobile };
    await this.emulate();
    if (mobile !== was) await this.device(mobile);
    const scheme = text(a['colorScheme']);
    if (scheme === 'light' || scheme === 'dark') {
      await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      this.colorScheme = scheme;
    }
    return `The viewport is ${width}x${height} CSS pixels${mobile ? ', a phone with touch' : ''}${this.colorScheme
      ? `, in ${this.colorScheme} mode` : ''}.`;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected async evaluate<T>(expression: string): Promise<T> {
    const answer = await this.send<{ result: { value?: T }; exceptionDetails?: { text?: string } }>('Runtime.evaluate',
      { expression, returnByValue: true });
    if (answer.exceptionDetails) throw new ToolError('not_found', clean(answer.exceptionDetails.text ?? 'The page refused.', 300));
    return answer.result.value as T;
  }

  private async resolve(node: number): Promise<string> {
    const { object } = await this.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: node });
    if (!object.objectId) throw new ToolError('stale_ref', 'That element is gone from the page. Take a new snapshot.');
    return object.objectId;
  }

  protected async callOn<T>(node: number, fn: string, args: unknown[] = []): Promise<T> {
    const objectId = await this.resolve(node);
    const answer = await this.send<{ result: { value?: T }; exceptionDetails?: { text?: string } }>('Runtime.callFunctionOn',
      { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true });
    if (answer.exceptionDetails) throw new ToolError('not_found', clean(answer.exceptionDetails.text ?? 'The page refused.', 300));
    return answer.result.value as T;
  }
}
