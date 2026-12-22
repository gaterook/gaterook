// The agent's hold on one tab of the run's browser. The page keeps the size and the content that the
// person sees. A frame of a site that is not allowed stays out of reach, and the person comes first.
import type { WebContents } from 'electron';
import {
  CdpTab,
  FOCUSED_ELEMENT,
  SELECT,
  TEXT,
  TEXT_PAGE,
  ToolError,
  type AXNode,
  type FrameTree,
  type Ref,
} from '../main/run-browser-cdp.ts';

export type Box = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };
export type SiteTabOptions = {
  /** Whether the developer allowed this exact origin for the run. */
  allowed: (origin: string) => boolean;
  /** Turns a capture of the page into the agent's picture, without the hidden parts. */
  draw: (jpeg: Buffer, view: Size, hidden: readonly Box[], part?: Box) => string;
};

/** The origin as the browser compares it. Another port, scheme or name is another site. */
export const originOf = (url: string): string => {
  const parsed = URL.parse(url);
  return parsed && ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : '';
};

/**
 * An address for the agent. A query or a fragment can carry the key to a session, so a value that looks like one
 * stays out.
 */
export function shown(address: string): string {
  const url = URL.parse(address);
  if (!url) return '';
  const rest = (url.search + url.hash).replace(/([^?#&=]*)=([^&#]*)/g, (pair, name: string, value: string) =>
    value.length > 24 || (value.length > 6 && /token|secret|pass|code|key|auth|sig|session|jwt/i.test(name))
      ? name + '=…'
      : pair,
  );
  return (url.origin + url.pathname + rest).slice(0, 2000);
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
  if (this.disabled || this.readOnly) return 'locked';
  if (!/^(color|date|datetime-local|month|range|time|week)$/.test(this.type)) return null;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const probe = this.cloneNode();
  set.call(probe, value);
  if (probe.value !== value) return this.type;
  set.call(this, value);
  for (const name of ['input', 'change']) this.dispatchEvent(new Event(name, { bubbles: true }));
  return '';
}`;
/** Fields that hold the details of a card or a one-time code. */
const SECRETS = `[...document.querySelectorAll('[autocomplete*="cc-" i], [autocomplete*="one-time-code" i]')]
  .filter((field) => field.value).map((field) => {
    const { x, y, width, height } = field.getBoundingClientRect();
    return [x, y, width, height];
  })`;
const PICKERS = ['color', 'date', 'datetime-local', 'month', 'time', 'week'];
const quoted = (value: string) => JSON.stringify(value.replace(/\s+/g, ' ').trim().slice(0, 200));

export class SiteTab extends CdpTab {
  /** What the page did on its own, for the result of the current action. */
  readonly notes: string[] = [];
  /** Documents that the tab has shown. */
  pages = 0;
  private readonly site: SiteTabOptions;
  /** The frame of every element that got a reference. */
  private readonly home = new Map<number, string>();
  private signal?: AbortSignal;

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
    if (this.contents.isDestroyed()) return;
    this.contents.debugger.off('message', this.hear);
    try {
      this.contents.debugger.detach();
    } catch {
      // The page ended the session itself.
    }
  }

  override url(): string {
    return shown(super.url());
  }

  /** Runs one action. Nothing more reaches the page after the signal, except the release of a button or key. */
  async during<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    this.signal = signal;
    this.notes.length = 0;
    return action();
  }

  protected override send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    ms?: number,
    session?: string,
  ): Promise<T> {
    const release =
      ['mouseReleased', 'keyUp'].includes(String(params['type'])) ||
      (method === 'Page.setInterceptFileChooserDialog' && !params['enabled']);
    if (this.signal?.aborted && !release)
      return Promise.reject(new ToolError('cancelled', String(this.signal.reason)));
    return super.send<T>(method, params, ms, session);
  }

  protected override event(method: string, params: Record<string, unknown>, session?: string): void {
    if (session) return;
    if (method === 'Page.javascriptDialogOpening') {
      this.notes.push(
        `The page showed a dialog: ${quoted(String(params['message']))}. It was dismissed, because dialogs are off in this browser.`,
      );
    } else if (method === 'Page.fileChooserOpened') {
      this.notes.push('The page asked for a file. Ask the developer to choose it.');
    } else if (method === 'Target.attachedToTarget') {
      const target = params['targetInfo'] as { targetId: string; type: string };
      if (target.type === 'iframe') this.frames.set(target.targetId, String(params['sessionId']));
    } else if (method === 'Target.detachedFromTarget' || method === 'Page.frameNavigated') {
      super.event(method, params);
      if (this.refs.size === 0) this.home.clear();
      if (method === 'Page.frameNavigated' && !(params['frame'] as { parentId?: string }).parentId) this.pages++;
    }
  }

  /**
   * The frames of an allowed site, and the outermost frames of the others. A frame in another process always
   * counts as another site.
   */
  private async reach(): Promise<{ open: Set<string>; closed: string[] }> {
    const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree');
    const open = new Set<string>();
    const closed = new Set(this.frames.keys());
    const walk = async ({ frame, childFrames = [] }: FrameTree): Promise<void> => {
      if (open.size + closed.size < 60 && (await this.shows(frame.id))) {
        open.add(frame.id);
        for (const child of childFrames) await walk(child);
      } else closed.add(frame.id);
    };
    await walk(frameTree);
    return { open, closed: [...closed].sort() };
  }

  /** Reads a value in a world of its own, where the page cannot change the answer. */
  private async read<T>(frameId: string, expression: string): Promise<T> {
    const { executionContextId: contextId } = await this.send<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      { frameId, worldName: 'gaterook-site' },
    );
    const { result } = await this.send<{ result: { value: T } }>('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
    });
    return result.value;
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
      ignorePointerEventsNone: true,
    });
    const { node } = await this.send<{ node: { frameId?: string } }>('DOM.describeNode', {
      backendNodeId: hit.backendNodeId,
    });
    return this.frameUrl(node.frameId ?? hit.frameId);
  }

  protected override async trees(): Promise<{ nodes: AXNode[]; frames: Map<number, AXNode[] | null> }> {
    const { open } = await this.reach();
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

  /** The element of a reference, while its part of the page shows an allowed site. */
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
    const focused = await this.evaluate<string>(`(${KIND}).call(${FOCUSED_ELEMENT})`);
    // These keys would open a menu or a picker of the system on the person's screen.
    if ((focused === 'select' || PICKERS.includes(focused)) && !/Tab$|^Escape$/.test(key))
      throw new ToolError('not_found', `The focused field is a ${focused} field. Use select or type for it.`);
    return this.acting(() => this.pressKey({ key: key === 'Space' ? ' ' : key }).then(() => `Pressed ${key}.`));
  }

  async activate(ref: string): Promise<string> {
    const { node, label } = await this.own(ref);
    const kind = await this.callOn<string>(node, KIND);
    if (kind === 'select') throw new ToolError('not_found', `${label} is a list. Use select for it.`);
    if (PICKERS.includes(kind)) throw new ToolError('not_found', `${label} is a ${kind} field. Use type for it.`);
    return this.acting(() => this.click({ ref }));
  }

  async fill(ref: string, value: string): Promise<string> {
    const { node, label } = await this.own(ref);
    const kind = await this.callOn<string>(node, KIND);
    if (kind === 'select') throw new ToolError('not_found', `${label} is a list. Use select for it.`);
    if (kind === 'checkbox' || kind === 'radio') throw new ToolError('not_found', `Use click for ${label}.`);
    if (kind === 'file') throw new ToolError('not_found', 'Ask the developer to choose the file.');
    const answer = kind !== 'password' ? await this.callOn<string | null>(node, SET, [value]) : null;
    if (answer === 'locked') throw new ToolError('not_found', `${label} cannot be edited now.`);
    if (answer) throw new ToolError('not_found', `This text does not fit a ${answer} field. Nothing changed.`);
    if (answer === '') return `Set ${label}.`;
    return this.type({ ref, text: value, clear: true });
  }

  async choose(ref: string, option: string): Promise<string> {
    const { node, label } = await this.own(ref);
    if ((await this.callOn<string>(node, KIND)) !== 'select')
      throw new ToolError('not_found', `${label} is not a native list. Click it, then click an option.`);
    if (!(await this.callOn<boolean>(node, SELECT, [option])))
      throw new ToolError('not_found', `${label} has no option ${quoted(option)}.`);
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

  /** Where a frame is drawn. Chromium has no box for one that is not displayed. */
  private async place(frameId: string): Promise<Box | undefined> {
    const { backendNodeId } = await this.send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId });
    return this.box(backendNodeId).catch((error: unknown) => {
      if (error instanceof ToolError && error.code === 'not_found') return undefined;
      throw error;
    });
  }

  /** What the page shows, and where. Nothing is left out only because it cannot be placed. */
  private async layout(target?: Ref): Promise<{ view: Size; hidden: Box[]; part?: Box }> {
    const { open, closed } = await this.reach();
    const hidden: Box[] = [];
    for (const frame of closed) {
      const box = await this.place(frame);
      if (box) hidden.push(box);
    }
    // A snapshot leaves these values out too.
    for (const frame of open) {
      const at = frame === this.mainFrame ? { x: 0, y: 0 } : await this.place(frame);
      for (const [x, y, width, height] of at ? await this.read<number[][]>(frame, SECRETS) : [])
        hidden.push({ x: at!.x + x!, y: at!.y + y!, width: width!, height: height! });
    }
    return { view: await this.measure(), hidden, part: target && (await this.box(target.node)) };
  }

  async capture(ref?: string): Promise<{ text: string; jpeg: string }> {
    const target = ref ? await this.own(ref) : undefined;
    if (target) await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.node });
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.layout(target);
      const { data } = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
      const { view, hidden, part } = await this.layout(target);
      // A frame that moved in between could be anywhere in the picture.
      if (JSON.stringify(before) !== JSON.stringify({ view, hidden, part })) continue;
      const jpeg = this.site.draw(Buffer.from(data, 'base64'), view, hidden, part);
      const text = `A picture of ${target?.label ?? 'the visible part of the page'}.`;
      return { jpeg, text: hidden.length ? text + ' Gray areas are private or belong to other sites.' : text };
    }
    throw new ToolError('not_found', 'The page keeps moving. Try again, or use snapshot.');
  }
}
