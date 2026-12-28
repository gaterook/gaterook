// The agent's hold on one tab of the run's browser. The page keeps the size and the content that the
// person sees. A frame that is closed to agents stays out of reach, and the person comes first.
import type { WebContents } from 'electron';
import {
  CdpTab,
  fieldRule,
  GUARDED,
  SELECT,
  TEXT,
  TEXT_PAGE,
  ToolError,
  type AXNode,
  type FrameTree,
  type Ref,
} from '../main/run-browser-cdp.ts';
import { loopbackName } from '../main/run-browser-policy.ts';

export type Box = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };
export type SiteTabOptions = {
  /** Whether the agent of the run may use pages of this exact origin. */
  allowed: (origin: string) => boolean;
  /** Turns a capture of the page into the agent's picture, without the hidden parts. */
  draw: (jpeg: Buffer, view: Size, hidden: readonly Box[], part?: Box) => string;
  /** Takes what the page did on its own. */
  note: (text: string) => void;
};
type DomNode = {
  backendNodeId: number;
  localName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
  frameId?: string;
};

/** The site of the pages of GateRook itself. */
export const OWN_SITE = 'app://gw';

/** The origin as the browser compares it. Another port, scheme or name is another site. */
export const originOf = (url: string): string => {
  const parsed = URL.parse(url);
  if (parsed?.protocol === 'app:' && parsed.host === 'gw') return OWN_SITE;
  return parsed && ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : '';
};

const SECRET = /token|secret|pass|code|key(?!word)|auth(?!ors?\b)|\bsig\b|signature|session|jwt|otp/i;
/** The ids that databases give to their records. They are long, and an agent needs them to find its way. */
const RECORD = /^(?:[\da-f]{24}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;
/** A very long number, or a long part made mostly of letters mixed with digits. A title in an address is neither. */
function random(part: string): boolean {
  let text = part;
  try {
    text = decodeURIComponent(part);
  } catch {
    // It is no text, so it is judged as it stands.
  }
  if (RECORD.test(text)) return false;
  const mixed = text.split(/[^\p{L}\p{N}]+/u).filter((word) => /\d/.test(word) && /\p{L}/u.test(word));
  return /\d{20}/.test(text) || (text.length > 19 && mixed.join('').length * 3 > text.length * 2);
}
/**
 * An address for the agent. It can carry the key to a session or to an account, so what looks like one stays out.
 */
export function shown(address: string): string {
  const url = URL.parse(address.slice(0, 4000));
  if (!url) return '';
  // Pages of GateRook have no secrets in their address, and an agent finds its way by it.
  if (originOf(address) === OWN_SITE) return (OWN_SITE + url.pathname + url.hash).slice(0, 2000);
  const rest = (url.pathname + url.search + url.hash)
    .replace(/([^/?#&=]*)=([^&#]*)/g, (pair, name: string, value: string) =>
      value.length > 24 || (value.length > 3 && SECRET.test(name)) ? name + '=…' : pair,
    )
    .replace(/[^/?#&=]+/g, (part) => (random(part) ? '…' : part));
  // Only the web has origins. A script can also come from an address of its bundler.
  const from = url.origin !== 'null' ? url.origin : address.includes('://') ? `${url.protocol}//${url.host}` : url.protocol;
  return (from + rest).slice(0, 2000);
}

/** Paints over parts of a picture of four bytes a pixel. A box is in pixels and can end outside. */
export function cover(pixels: Buffer, { width, height }: Size, boxes: readonly Box[]): void {
  const inside = (value: number, max: number) => Math.min(max, Math.max(0, value));
  for (const box of boxes) {
    const left = inside(Math.floor(box.x) - 1, width);
    const right = inside(Math.ceil(box.x + box.width) + 1, width);
    const bottom = inside(Math.ceil(box.y + box.height) + 1, height);
    for (let y = inside(Math.floor(box.y) - 1, height); y < bottom; y++)
      pixels.fill('808080ff', (y * width + left) * 4, (y * width + right) * 4, 'hex');
  }
}

const KIND = `function() {
  return this.localName === 'select' ? 'select' : this.localName === 'input' ? this.type : '';
}`;
/** Sets a field that takes no typed text. Answers its type if the value does not fit. */
const SET = `function(value) {
  if (this.matches(':disabled') || this.readOnly) return 'locked';
  if (!/^(color|date|datetime-local|month|range|time|week)$/.test(this.type)) return null;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const probe = this.cloneNode();
  set.call(probe, value);
  if (probe.value !== value) return this.type;
  set.call(this, value);
  for (const name of ['input', 'change']) this.dispatchEvent(new Event(name, { bubbles: true }));
  return '';
}`;
/**
 * Puts text into a field in place of what it holds. Answers why not, or how many characters the field holds then. The
 * checks and the text are one step in the document of the field, so the text never lands anywhere else. The page is
 * asked first, as for typed text: an editor takes it over itself, and a field for digits refuses a letter.
 */
const WRITE = `function(text, secrets) {
  const plain = /^(input|textarea)$/.test(this.localName);
  const typed = plain
    ? this.localName === 'textarea' || /^(text|search|url|tel|email|password|number)$/.test(this.type)
    : this.isContentEditable && !this.parentElement?.isContentEditable;
  if (!typed) return 'fixed';
  if (this.matches(':disabled') || this.readOnly) return 'locked';
  const wrong = () => {
    if (this.getRootNode().activeElement !== this) return 'moved';
    if (secrets) return '';
    return this.type === 'password' || ${GUARDED}.test(this.getAttribute('autocomplete') ?? '') ? 'secret' : '';
  };
  this.focus();
  if (wrong()) return wrong();
  if (plain) this.select();
  else document.execCommand('selectAll');
  const [inputType, data] = text ? ['insertText', text] : ['deleteContentBackward', null];
  const init = { inputType, data, bubbles: true, cancelable: true, composed: true };
  const free = this.dispatchEvent(new InputEvent('beforeinput', init));
  if (wrong()) return wrong();
  if (free) document.execCommand(text ? 'insertText' : 'delete', false, text);
  return plain ? [...this.value].length : null;
}`;
/** The element that has the keyboard, as far as this document knows. */
const ACTIVE = `(() => {
  let at = document.activeElement;
  while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  return at ?? document.documentElement;
})()`;
/** Whether a field shows what it holds. A password field shows dots. */
const READABLE = `function() { return this.type !== 'password' && !!this.value; }`;
/** What the page has loaded: address, kind, status, milliseconds and bytes. Another site can keep its status to itself. */
const LOADED = `[...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')].map((r) =>
  [r.name, r.initiatorType, r.responseStatus || 0, Math.round(r.duration), r.transferSize || r.encodedBodySize || 0])`;
type Timing = Record<'answered' | 'first' | 'largest' | 'loaded' | 'blocked' | 'long' | 'moved', number>;
/** How the page loaded, in milliseconds. A page that nobody has drawn has no paint. */
const TIMING = `(async () => {
  const seen = (type) => new Promise((done) => {
    const list = [];
    try {
      const watch = new PerformanceObserver((news) => list.push(...news.getEntries()));
      watch.observe({ type, buffered: true });
      setTimeout(() => { list.push(...watch.takeRecords()); watch.disconnect(); done(list); }, 150);
    } catch { done(list); }
  });
  const [largest, shifts, long] = await Promise.all(['largest-contentful-paint', 'layout-shift', 'longtask'].map(seen));
  const [nav] = performance.getEntriesByType('navigation');
  const sum = (list, one) => list.reduce((all, entry) => all + one(entry), 0);
  return {
    answered: nav?.responseStart ?? 0,
    first: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0,
    largest: largest.at(-1)?.startTime ?? 0,
    loaded: nav?.loadEventEnd ?? 0,
    blocked: sum(long, (entry) => Math.max(0, entry.duration - 50)),
    long: long.length,
    moved: sum(shifts.filter((entry) => !entry.hadRecentInput), (entry) => entry.value),
  };
})()`;
/** The sizes at which an agent can look at a page. A page that is too wide for one keeps its scale, so the agent sees that. */
const SIZES: Readonly<Record<string, Size>> = {
  phone: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  desktop: { width: 1440, height: 900 },
};
const [CONSOLE_LINES, REQUEST_LINES] = [60, 40];
const seconds = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1000)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);
/** One line of the console. An address in it can carry the key to a session, and so can a header that a page writes out. */
const said = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000)
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s"'<>)\]]+/gi, (address) => shown(address) || '…')
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, '$1 …')
    .replace(/\bey[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, '…')
    .slice(0, 500);
/** Where a line of the console comes from, as the browser tells it. */
interface Trace {
  readonly callFrames?: readonly { readonly url?: string }[];
}
const FIELDS = ['input', 'select', 'textarea'];
/** Page objects that an action uses. They go when it ends. */
const objectGroup = 'gaterook-site';
const PICKERS = ['color', 'date', 'datetime-local', 'month', 'time', 'week'];
const quoted = (value: string) => JSON.stringify(value.replace(/\s+/g, ' ').trim().slice(0, 200));

export class SiteTab extends CdpTab {
  /** Documents that the tab has shown. */
  pages = 0;
  private readonly site: SiteTabOptions;
  /** The frame of every element that got a reference. */
  private readonly home = new Map<number, string>();
  /** Fields that were a password once. A page can show what they hold as plain text. */
  private readonly passwords = new Set<number>();
  private signal?: AbortSignal;
  private resting = false;
  /** The size that the agent has given the page. The person sees that of the window again while the agent rests. */
  private sized?: string;

  constructor(contents: WebContents, site: SiteTabOptions) {
    super(contents, {
      picture: () => {
        throw new ToolError('not_found', 'Use screenshot.');
      },
      changed: () => {},
      mayUse: (url) => site.allowed(originOf(url)),
      words: {
        elsewhere: 'another site, which is not available here',
        more: 'The page is longer than this. Take a snapshot of one element with ref, or use find.',
      },
    });
    this.site = site;
  }

  private readonly hear = (_event: unknown, method: string, params: Record<string, unknown>, session?: string) =>
    this.event(method, params, session);

  /** Unlike the driver's own start, this changes neither the size of the page nor what it says of the device. */
  override async attach(): Promise<void> {
    const { debugger: target } = this.contents;
    target.attach('1.3');
    target.on('message', this.hear);
    await Promise.all([this.send('Page.enable'), this.send('DOM.enable')]);
    const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree');
    this.mainFrame = frameTree.frame.id;
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  }

  detach(): void {
    this.refs.clear();
    this.home.clear();
    this.passwords.clear();
    if (this.contents.isDestroyed()) return;
    this.contents.debugger.off('message', this.hear);
    try {
      this.contents.debugger.detach();
    } catch {
      // The page ended the session itself.
    }
  }

  /**
   * A page that believes to have the focus is drawn all the time, also where nobody sees it. So it gives the focus back
   * while the agent does nothing there. The agent keeps its hold and the references.
   */
  rest(): void {
    if (this.resting || this.contents.isDestroyed()) return;
    this.resting = true;
    void super.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
    if (this.sized) void super.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  }
  async wake(): Promise<void> {
    if (!this.resting) return;
    await super.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (this.sized) await this.resizeTo(this.sized);
    this.resting = false;
  }

  override url(): string {
    return shown(super.url());
  }

  /** Runs one action. Nothing more of it reaches the page after the signal. */
  async during<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    this.signal = signal;
    try {
      return await action();
    } finally {
      if (!this.contents.isDestroyed())
        void super.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  protected override send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    ms?: number,
    session?: string,
  ): Promise<T> {
    if (this.signal?.aborted) {
      const { type } = params;
      // A button or a modifier must not stay pressed. Its release completes nothing: the button goes up outside of the
      // page, and a space, which presses a button when it goes up, stays down.
      if (type === 'mouseReleased') params = { ...params, x: -1, y: -1 };
      else if (type === 'keyUp' ? params['key'] === ' ' : method !== 'Page.setInterceptFileChooserDialog' || params['enabled'])
        return Promise.reject(new ToolError('cancelled', String(this.signal.reason)));
    }
    return super.send<T>(method, params, ms, session);
  }

  protected override event(method: string, params: Record<string, unknown>, session?: string): void {
    if (session) return;
    if (method === 'Page.javascriptDialogOpening') {
      // A frame of another site can open one too. Its words stay out, like the rest of it.
      const own = this.site.allowed(originOf(String(params['url'])));
      const words = own ? `: ${quoted(String(params['message']))}` : '';
      this.site.note(`The page showed a dialog${words}. It was dismissed, because dialogs are off in this browser.`);
    } else if (method === 'Page.fileChooserOpened') {
      this.site.note('The page asked for a file. Ask the developer to choose it.');
    } else if (method === 'Target.attachedToTarget') {
      const target = params['targetInfo'] as { targetId: string; type: string };
      if (target.type === 'iframe') this.frames.set(target.targetId, String(params['sessionId']));
    } else if (method === 'Target.detachedFromTarget' || method === 'Page.frameNavigated') {
      super.event(method, params);
      if (method !== 'Page.frameNavigated' || (params['frame'] as { parentId?: string }).parentId) return;
      this.home.clear();
      this.passwords.clear();
      this.pages++;
    }
  }

  /**
   * The frames that the agent may use with the document that each one shows, and the outermost ones of the others. A
   * frame in another process always counts as another site.
   */
  private async reach(): Promise<{ open: Map<string, string>; closed: string[] }> {
    const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree');
    const open = new Map<string, string>();
    const closed = new Set(this.frames.keys());
    const walk = async ({ frame, childFrames = [] }: FrameTree): Promise<void> => {
      if (open.size + closed.size < 60 && (await this.shows(frame.id))) {
        open.set(frame.id, frame.loaderId ?? '');
        for (const child of childFrames) await walk(child);
      } else closed.add(frame.id);
    };
    await walk(frameTree);
    return { open, closed: [...closed].sort() };
  }

  /** A world beside the scripts of a frame. The page cannot change what our functions see there. */
  private async world(frameId: string): Promise<number> {
    const { executionContextId } = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId,
      worldName: 'gaterook-site',
    });
    return executionContextId;
  }

  private async read<T>(frame: string, expression: string): Promise<T> {
    return super.evaluate<T>(expression, await this.world(frame));
  }

  protected override evaluate<T>(expression: string): Promise<T> {
    return this.read<T>(this.mainFrame, expression);
  }

  protected override async resolve(node: number): Promise<string> {
    const executionContextId = await this.world(this.home.get(node) ?? this.mainFrame);
    return super.resolve(node, { executionContextId, objectGroup });
  }

  private async shows(frame: string): Promise<boolean> {
    try {
      const [origin, url] = await this.read<[string, string]>(frame, '[self.origin, location.href]');
      if (origin !== 'null') return this.site.allowed(origin);
      // A sandboxed page belongs to its address. A document without one was written by the page around it.
      return /^(about|data):/.test(url) ? frame !== this.mainFrame : this.site.allowed(originOf(url));
    } catch (error) {
      if (error instanceof ToolError && ['cancelled', 'timeout'].includes(error.code)) throw error;
      return false;
    }
  }

  protected override async frameUrl(frame: string): Promise<string> {
    return (await this.reach()).open.has(frame) ? this.url() : 'closed';
  }

  /** What a click at this point would reach. The frame comes from the hit test, never from the page. */
  protected override async contentAt(x: number, y: number): Promise<string> {
    const { cssVisualViewport: at } = await this.send<{ cssVisualViewport: { pageX: number; pageY: number } }>(
      'Page.getLayoutMetrics',
    );
    const hit = await this.send<{ backendNodeId: number; frameId: string }>('DOM.getNodeForLocation', {
      x: Math.round(x + at.pageX),
      y: Math.round(y + at.pageY),
      includeUserAgentShadowDOM: true,
    });
    const { node } = await this.send<{ node: { frameId?: string } }>('DOM.describeNode', {
      backendNodeId: hit.backendNodeId,
    });
    return this.frameUrl(node.frameId ?? hit.frameId);
  }

  protected override async trees(): Promise<{ nodes: AXNode[]; frames: Map<number, AXNode[] | null> }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.fields();
      const { open } = await this.reach();
      const trees = await this.open(open);
      // A frame can go to another site while its content is on the way.
      if (JSON.stringify([...open]) === JSON.stringify([...(await this.reach()).open])) return trees;
    }
    throw new ToolError('not_found', 'Parts of the page keep changing. Try again, or read one element with text.');
  }

  private async open(open: ReadonlyMap<string, string>) {
    const frames = new Map<number, AXNode[] | null>();
    const walk = async (frame: string): Promise<AXNode[]> => {
      if (!open.has(frame)) throw new ToolError('not_granted', '');
      const { nodes } = await this.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', { frameId: frame });
      for (const { backendDOMNodeId: id, role } of nodes) {
        if (id === undefined) continue;
        this.home.set(id, frame);
        if (role?.value !== 'Iframe') continue;
        const inner = await this.send<{ node: { frameId?: string } }>('DOM.describeNode', { backendNodeId: id })
          .then(({ node }) => node.frameId ?? '')
          .catch(() => '');
        frames.set(id, open.has(inner) ? await walk(inner) : null);
      }
      return nodes;
    };
    return { nodes: await walk(this.mainFrame), frames };
  }

  /**
   * The fields that only the person fills in, and those whose value never shows. They come from the whole document, so
   * neither their number nor a component around them hides one.
   */
  private async fields(): Promise<{ guarded: Set<number>; secret: Set<number> }> {
    const { result } = await this.send<{ result: { objectId: string } }>('Runtime.evaluate', {
      expression: 'document',
      contextId: await this.world(this.mainFrame),
      objectGroup,
    });
    const { node } = await this.send<{ node: DomNode }>('DOM.describeNode', {
      objectId: result.objectId,
      depth: -1,
      pierce: true,
    });
    const [guarded, secret] = [new Set<number>(), new Set<number>()];
    const left: [DomNode, string][] = [[node, this.mainFrame]];
    for (let next = left.pop(); next; next = left.pop()) {
      const [at, frame] = next;
      for (const child of at.children ?? []) left.push([child, frame]);
      for (const root of at.shadowRoots ?? []) left.push([root, frame]);
      if (at.contentDocument) left.push([at.contentDocument, at.frameId ?? '']);
      if (!FIELDS.includes(at.localName)) continue;
      const id = at.backendNodeId;
      const rule = fieldRule(at.attributes ?? []);
      if (rule.password) this.passwords.add(id);
      if (rule.guarded || this.passwords.has(id)) guarded.add(id);
      if (!rule.secret && !guarded.has(id)) continue;
      secret.add(id);
      this.home.set(id, frame);
    }
    return { guarded, secret };
  }

  protected override async secrets(): Promise<ReadonlySet<number>> {
    return (await this.fields()).secret;
  }

  /** A development preview on this computer can get test passwords. Everywhere else they are for the person. */
  private async mayFill(node: number): Promise<boolean> {
    const origin = await this.read<string>(this.home.get(node) ?? this.mainFrame, 'self.origin');
    return loopbackName(URL.parse(origin)?.hostname ?? '');
  }

  private async guard(node: number): Promise<void> {
    if ((await this.fields()).guarded.has(node) && !(await this.mayFill(node))) throw new ToolError('secure_field', '');
  }

  /** The element that gets the next key, if the agent may use its part of the page. */
  private async focused(): Promise<number> {
    const { open } = await this.reach();
    for (let frame = this.mainFrame; open.has(frame); ) {
      const contextId = await this.world(frame);
      const { result } = await this.send<{ result: { objectId?: string } }>('Runtime.evaluate', {
        expression: ACTIVE,
        contextId,
        objectGroup,
      });
      if (!result.objectId) break;
      const { node } = await this.send<{ node: DomNode }>('DOM.describeNode', { objectId: result.objectId });
      this.home.set(node.backendNodeId, frame);
      if (!node.frameId) return node.backendNodeId;
      frame = node.frameId;
    }
    throw new ToolError('not_granted', '');
  }

  /** The element of a reference, while the agent may use its part of the page. */
  private async own(ref: string): Promise<Ref> {
    const element = this.refNode(ref);
    const frame = this.home.get(element.node);
    if (!frame || !(await this.reach()).open.has(frame)) throw new ToolError('not_granted', '');
    return element;
  }

  /** The size of the page as the person has it, with its scroll bars. */
  private async measure(): Promise<Size> {
    const [width, height, zoom] = await this.read<[number, number, number]>(
      this.mainFrame,
      '[innerWidth, innerHeight, visualViewport.scale]',
    );
    if (zoom !== 1) throw new ToolError('not_found', 'The developer zoomed into the page. Use snapshot or text.');
    this.viewport = { width, height, mobile: false };
    return { width, height };
  }

  /** Gives the element that the person selected the reference from their message. */
  async adopt(token: string, label: string): Promise<void> {
    if (this.refs.has(token)) return;
    const worlds: number[] = [];
    const listen = (_event: unknown, method: string, params: Record<string, unknown>) => {
      const context = params['context'] as { id: number; auxData?: { type?: string; frameId?: string } } | undefined;
      if (method !== 'Runtime.executionContextCreated' || context?.auxData?.type !== 'isolated') return;
      if (context.auxData.frameId === this.mainFrame) worlds.push(context.id);
    };
    this.contents.debugger.on('message', listen);
    try {
      await this.send('Runtime.enable');
      for (const contextId of worlds) {
        const { result } = await this.send<{ result: { objectId?: string } }>('Runtime.evaluate', {
          contextId,
          expression: `globalThis.gaterookSelected?.token === ${JSON.stringify(token)} ? gaterookSelected.element : null`,
        });
        if (!result.objectId) continue;
        const { node } = await this.send<{ node: { backendNodeId: number } }>('DOM.describeNode', {
          objectId: result.objectId,
        });
        this.refs.set(token, { node: node.backendNodeId, label });
        this.home.set(node.backendNodeId, this.mainFrame);
      }
    } finally {
      this.contents.debugger.off('message', listen);
      await this.send('Runtime.disable').catch(() => undefined);
    }
  }

  /** A button can ask for a file. The system's dialog would only confuse the person. */
  private async acting(action: () => Promise<string>): Promise<string> {
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
    try {
      return await action();
    } finally {
      await this.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
    }
  }

  async press(key: string): Promise<string> {
    return this.acting(async () => {
      // A key can show a password as plain text. The field is known as one from here on.
      const { guarded } = await this.fields();
      const node = await this.focused();
      const kind = await this.callOn<string>(node, KIND);
      if (!/Tab$|^Escape$/.test(key)) {
        // These keys would open a menu or a picker of the system on the person's screen.
        if (kind === 'select' || PICKERS.includes(kind))
          throw new ToolError('not_found', `The focused field is a ${kind} field. Use select or type for it.`);
        if (key !== 'Enter' && guarded.has(node) && !(await this.mayFill(node))) throw new ToolError('secure_field', '');
      }
      await this.keys(key === 'Space' ? ' ' : key);
      return `Pressed ${key}.`;
    });
  }

  async activate(ref: string): Promise<string> {
    const { node, label } = await this.own(ref);
    const kind = await this.callOn<string>(node, KIND);
    if (kind === 'select') throw new ToolError('not_found', `${label} is a list. Use select for it.`);
    if (PICKERS.includes(kind)) throw new ToolError('not_found', `${label} is a ${kind} field. Use type for it.`);
    await this.fields(); // As for a key.
    return this.acting(() => this.click({ ref }));
  }

  async fill(ref: string, value: string): Promise<string> {
    const { node, label } = await this.own(ref);
    const kind = await this.callOn<string>(node, KIND);
    if (kind === 'select') throw new ToolError('not_found', `${label} is a list. Use select for it.`);
    if (kind === 'checkbox' || kind === 'radio') throw new ToolError('not_found', `Use click for ${label}.`);
    if (kind === 'file') throw new ToolError('not_found', 'Ask the developer to choose the file.');
    await this.guard(node);
    // Chromium lets a page keep unsaved changes only after something that a user did there.
    const set = await this.callOn<string | null>(node, SET, [value], true);
    if (set === '') return `Set ${label}.`;
    if (set && set !== 'locked') throw new ToolError('not_found', `This text does not fit a ${set} field. Nothing changed.`);
    const answer = set ?? (await this.callOn<string | number | null>(node, WRITE, [value, await this.mayFill(node)], true));
    if (answer === 'secret') throw new ToolError('secure_field', '');
    if (answer === 'locked') throw new ToolError('not_found', `${label} cannot be edited now.`);
    if (answer === 'fixed') throw new ToolError('not_found', `${label} takes no text. Nothing changed.`);
    if (answer === 'moved')
      throw new ToolError('not_found', `The page moved the keyboard away from ${label}. Take a new snapshot and use the field that has it.`);
    const { length } = [...value];
    const held = answer === null || answer === length ? '' : ` The field holds ${answer} now.`;
    return `Typed ${length} characters into ${label}.${held}`;
  }

  async choose(ref: string, option: string): Promise<string> {
    const { node, label } = await this.own(ref);
    if ((await this.callOn<string>(node, KIND)) !== 'select')
      throw new ToolError('not_found', `${label} is not a native list. Click it, then click an option.`);
    await this.guard(node);
    const answer = await this.callOn<string>(node, SELECT, [option], true);
    if (answer === 'locked') throw new ToolError('not_found', `${label} cannot be changed now.`);
    if (answer === 'off') throw new ToolError('not_found', `The option ${quoted(option)} of ${label} is disabled.`);
    if (answer) throw new ToolError('not_found', `${label} has no option ${quoted(option)}.`);
    return `Chose ${quoted(option)} in ${label}.`;
  }

  async move(direction: string, ref?: string): Promise<string> {
    const view = await this.measure();
    if (ref) await this.own(ref);
    const at = ref ? await this.point({ ref }) : { x: view.width / 2, y: view.height / 2 };
    await this.mouse('mouseMoved', at.x, at.y);
    await this.usable(await this.contentAt(at.x, at.y), 'this place');
    const amount = Math.round(0.8 * (direction === 'left' || direction === 'right' ? view.width : view.height));
    return this.scroll({ direction, amount, ref });
  }

  async words(ref?: string): Promise<string> {
    const { total, part } = ref
      ? await this.callOn<{ total: number; part: string }>((await this.own(ref)).node, TEXT, [0, TEXT_PAGE, true])
      : await this.evaluate<{ total: number; part: string }>(`(${TEXT}).call(null, 0, ${TEXT_PAGE}, true)`);
    const rest = total - part.length;
    return part + (rest > 0 ? `\n… ${rest} more characters. Use a ref to read one part of the page.` : '');
  }

  /** Errors and messages since the page loaded. The browser keeps them, so nothing has to listen all the time. */
  async console(words = ''): Promise<string> {
    const { open } = await this.reach();
    const frames = new Map<number, string>();
    const lines: { at: number; level: string; text: string }[] = [];
    const add = (at: unknown, level: string, text: string) => {
      const line = said(text);
      // Electron writes a warning of its own into every page of a development build.
      if (line && !line.startsWith('Electron Security Warning')) lines.push({ at: Number(at) || 0, level, text: line });
    };
    const here = originOf(super.url());
    // A frame of another site stays out here as well. Of one that is gone, only its scripts tell the site.
    const own = (context: unknown, trace?: Trace) => {
      const frame = frames.get(Number(context));
      return frame ? open.has(frame) : !!here && originOf(trace?.callFrames?.[0]?.url ?? '') === here;
    };
    // The browser does not say which frame it means, so a site that is closed to agents stays out altogether.
    const free = (address: string) => {
      const site = originOf(address.replace(/^ws/i, 'http'));
      return !site || this.site.allowed(site);
    };
    const listen = (_event: unknown, method: string, params: Record<string, unknown>, session?: string) => {
      if (session) return;
      if (method === 'Runtime.executionContextCreated') {
        const { id, auxData } = params['context'] as { id: number; auxData?: { frameId?: string } };
        frames.set(id, auxData?.frameId ?? '');
      } else if (method === 'Runtime.consoleAPICalled' && own(params['executionContextId'], params['stackTrace'] as Trace)) {
        const args = params['args'] as { value?: unknown; description?: string }[];
        const level = { error: 'error', assert: 'error', warning: 'warning' }[String(params['type'])] ?? 'info';
        const text = args.map(({ value, description }) => (typeof value === 'string' ? value : (description ?? JSON.stringify(value) ?? '')));
        add(params['timestamp'], level, text.join(' '));
      } else if (method === 'Runtime.exceptionThrown') {
        const { text, url, exception, executionContextId, stackTrace } = params['exceptionDetails'] as {
          text: string;
          url?: string;
          exception?: { description?: string };
          executionContextId?: number;
          stackTrace?: Trace;
        };
        const trace = stackTrace?.callFrames?.length ? stackTrace : { callFrames: [{ url }] };
        if (own(executionContextId, trace as Trace)) add(params['timestamp'], 'error', exception?.description ?? text);
      } else if (method === 'Log.entryAdded') {
        const { level, text, url = '', timestamp } = params['entry'] as { level: string; text: string; url?: string; timestamp: number };
        const named = text.match(/[a-z][a-z\d+.-]*:\/\/[^\s"'<>)\]]+/gi) ?? [];
        if ([url, ...named].every(free)) add(timestamp, level === 'verbose' ? 'info' : level, url && !text.includes(url) ? `${text} ${url}` : text);
      }
    };
    this.contents.debugger.on('message', listen);
    try {
      await Promise.all([this.send('Runtime.enable'), this.send('Log.enable')]);
    } finally {
      this.contents.debugger.off('message', listen);
      await Promise.allSettled([super.send('Runtime.disable'), super.send('Log.disable')]);
    }
    const seen = new Map<string, number>();
    for (const { level, text } of lines.sort((a, b) => a.at - b.at)) {
      const line = `[${level}] ${text}`;
      if (line.toLowerCase().includes(words.toLowerCase())) seen.set(line, (seen.get(line) ?? 0) + 1);
    }
    if (!seen.size) return words ? 'No line of the console has these words.' : 'The console is empty since the page loaded.';
    const all = [...seen].map(([line, times]) => (times > 1 ? `${line} (${times} times)` : line));
    const left = all.length - CONSOLE_LINES;
    return [...(left > 0 ? [`${left} earlier lines are left out. Narrow them with text.`] : []), ...all.slice(-CONSOLE_LINES)].join('\n');
  }

  /** What the page has loaded. What failed comes first, then what took longest. */
  async loaded(words = ''): Promise<string> {
    const [origin, rows] = await Promise.all([
      this.evaluate<string>('self.origin'),
      this.evaluate<[string, string, number, number, number][]>(LOADED),
    ]);
    const all = rows.map(([address, kind, status, ms, bytes]) => ({
      address: shown(address) || address.slice(0, 40),
      kind,
      // Another site need not tell. Without an answer from the own one, the request failed.
      status: status ? String(status) : originOf(address) === origin ? 'failed' : '?',
      ms,
      bytes,
    }));
    const failed = all.filter(({ status }) => status === 'failed' || Number(status) >= 400);
    const wanted = all.filter(({ address }) => address.toLowerCase().includes(words.toLowerCase()));
    if (words && !wanted.length) return 'No request of the page has these words in its address.';
    const bytes = all.reduce((sum, row) => sum + row.bytes, 0);
    const listed = wanted
      .sort((a, b) => Number(failed.includes(b)) - Number(failed.includes(a)) || b.ms - a.ms)
      .slice(0, REQUEST_LINES)
      .map((row) => `${row.status} ${row.kind} ${seconds(row.ms)} ${size(row.bytes)} ${row.address}`);
    return [`${all.length} requests, ${failed.length} failed, ${size(bytes)} in all. Status, kind, time, size and address:`, ...listed].join('\n');
  }

  async timing(): Promise<string> {
    const { result } = await this.send<{ result: { value: Timing } }>('Runtime.evaluate', {
      expression: TIMING,
      contextId: await this.world(this.mainFrame),
      awaitPromise: true,
      returnByValue: true,
    });
    const { answered, first, largest, loaded, blocked, long, moved } = result.value;
    const facts = [
      `The server answered after ${seconds(answered)}.`,
      first ? `The page showed something after ${seconds(first)}` + (largest ? ` and its largest part after ${seconds(largest)}.` : '.') : 'Nobody has drawn the page, so it has no time for its first content.',
      loaded ? `It was loaded after ${seconds(loaded)}.` : 'It is still loading.',
      long ? `Scripts blocked it for ${seconds(blocked)} in ${long} long ${long === 1 ? 'task' : 'tasks'}.` : 'No script blocked it for long.',
      moved >= 0.01 ? `Its layout moved by ${moved.toFixed(2)}.` : '',
    ];
    return [facts.filter(Boolean).join(' '), await this.loaded()].join('\n');
  }

  async resizeTo(name: string): Promise<string> {
    const target = SIZES[name];
    if (!target) {
      this.sized = undefined;
      await super.send('Emulation.clearDeviceMetricsOverride');
      return 'The page has the size of the window again.';
    }
    await super.send('Emulation.setDeviceMetricsOverride', { ...target, deviceScaleFactor: 0, mobile: false });
    this.sized = name;
    return `The page is ${target.width} by ${target.height} pixels now, as on a ${name}. Use size window when you are done.`;
  }

  /** Where an element is drawn, with its border. Chromium has no box for one that is not displayed. */
  private async outline(node: number): Promise<Box | undefined> {
    try {
      const { model } = await this.send<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId: node });
      const xs = model.border.filter((_, i) => i % 2 === 0);
      const ys = model.border.filter((_, i) => i % 2 === 1);
      const [x, y] = [Math.min(...xs), Math.min(...ys)];
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
    } catch (error) {
      if (error instanceof ToolError && /^Could not compute box model/.test(error.message)) return;
      throw error;
    }
  }

  /** What the page shows, and where. Nothing is left out only because it cannot be placed. */
  private async layout(target?: Ref): Promise<{ view: Size; hidden: Box[]; part?: Box }> {
    const { open, closed } = await this.reach();
    const { secret } = await this.fields();
    const places: number[] = [];
    for (const frameId of closed)
      places.push((await this.send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId })).backendNodeId);
    // A snapshot leaves these values out too.
    for (const node of secret)
      if (open.has(this.home.get(node) ?? '') && (await this.callOn<boolean>(node, READABLE))) places.push(node);
    const hidden: Box[] = [];
    for (const node of places) {
      const box = await this.outline(node);
      if (box) hidden.push(box);
    }
    const part = target && (await this.outline(target.node));
    if (target && !part) throw new ToolError('not_found', `${target.label} is not visible on the page.`);
    return { view: await this.measure(), hidden, part };
  }

  async capture(ref?: string): Promise<{ text: string; jpeg: string }> {
    const target = ref ? await this.own(ref) : undefined;
    if (target) await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.node });
    // An element that is gone changes the picture, as one that moved does.
    const look = () =>
      this.layout(target).catch((error: unknown) => {
        if (error instanceof ToolError && error.code === 'stale_ref') return undefined;
        throw error;
      });
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await look();
      const { data } = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
      const after = await look();
      // A frame that moved in between could be anywhere in the picture.
      if (!after || JSON.stringify(before) !== JSON.stringify(after)) continue;
      const { view, hidden, part } = after;
      const jpeg = this.site.draw(Buffer.from(data, 'base64'), view, hidden, part);
      const text = `A picture of ${target?.label ?? 'the visible part of the page'}.`;
      return { jpeg, text: hidden.length ? text + ' Gray areas are private or belong to other sites.' : text };
    }
    throw new ToolError('not_found', 'The page keeps moving. Try again, or use snapshot.');
  }
}
