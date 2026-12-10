import type { IssueAdfNode } from '../tasks/issue-adf';

/** An editor document read from Jira wiki markup, with the markup each of its top-level nodes came from. */
export interface WikiDoc {
  /** { type: 'doc', version: 1, content } for the editor. */
  readonly doc: IssueAdfNode;
  /** The original markup of each top-level node of doc.content, in order (same length). */
  readonly sources: string[];
}

type Part =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'raw'; wiki: string }
  | { kind: 'break' }
  | { kind: 'mark'; mark: 'strong' | 'em'; parts: Part[] };
/** An open phrase marker on a line: where it starts, where its content starts, and what it holds so far. */
interface Frame {
  readonly mark: string;
  readonly start: number;
  readonly from: number;
  readonly parts: Part[];
}
interface Block {
  readonly node: IssueAdfNode;
  readonly source: string;
}
/** Blocks read from the lines, and the index of the first line after them. */
interface Read {
  readonly blocks: Block[];
  readonly end: number;
}
interface WikiList {
  readonly marker: '#' | '*';
  readonly items: { texts: string[]; children: WikiList[] }[];
}

/** The most markup one block atom may hold. */
const MAX_BLOCK_WIKI = 32_000;
const ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&#92;': '\\',
  '&#123;': '{',
  '&#125;': '}',
};
const decode = (text: string) =>
  text.replace(/&(?:amp|lt|gt|#92|#123|#125);/g, (match) => ENTITIES[match]);
/** The document can't hold control characters other than tab and newline. The sources keep the original text. */
const clean = (text: string) =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '\ufffd');
/** The editor's schema puts em before strong. */
const MARK_ORDER = ['em', 'strong', 'code'];
/** Escapes, monospace, images, bracket links, macros and phrase markers, tried in this order at each position. */
const INLINE =
  /\\[\\*_+^~{}[\]!|?#-]|\{\{(.+?)\}\}|![^\s!][^!]*!|\[(?:\\.|[^\\[\]])+\]|\{([a-zA-Z][\w-]*)(?::[^{}]*)?\}|\?\?|[*_+^~-]/g;
const ITEM = /^([#*]{1,16}|-)[ \t]+(.*)$/s;
const ROW = /^\s*\|/;

/**
 * Jira wiki markup (a description as Jira's v2 API gives it) as a document for the issue editor. Nothing is lost:
 * markup the editor can't show stays as `jiraRaw` and `jiraRawBlock` atoms holding it as written, and each top-level
 * node keeps the exact lines it came from, so the blocks left alone can be written back unchanged.
 */
export function wikiDoc(text: string | null | undefined): WikiDoc {
  const read = blocks((text ?? '').split(/\r\n|\r|\n/));
  // An empty description is one empty paragraph to type into.
  const parts = read.length ? read : [{ node: node('paragraph', []), source: '' }];
  const doc: IssueAdfNode & { readonly version: number } = {
    type: 'doc',
    version: 1,
    content: parts.map((part) => part.node),
  };
  return { doc, sources: parts.map((part) => part.source) };
}

/** The markup of the whole document as the sources give it, joined by blank lines (top-level lists and paragraphs alike). */
export function joinSources(sources: readonly string[]): string {
  return sources.join('\n\n');
}

/** Blank lines separate blocks and belong to none; consecutive plain lines form one paragraph. */
function blocks(lines: readonly string[]): Block[] {
  const out: Block[] = [];
  let paragraph: { from: number; texts: string[] } | undefined;
  const flush = (to: number) => {
    if (paragraph)
      out.push({
        node: paragraphNode(paragraph.texts),
        source: lines.slice(paragraph.from, to).join('\n'),
      });
    paragraph = undefined;
  };
  let i = 0;
  while (i < lines.length) {
    const special = lines[i].trim() ? block(lines, i) : undefined;
    if (!lines[i].trim() || special) {
      flush(i);
      out.push(...(special?.blocks ?? []));
      i = special?.end ?? i + 1;
      continue;
    }
    const read = continued(lines, i);
    paragraph ??= { from: i, texts: [] };
    paragraph.texts.push(...read.texts);
    i = read.end;
  }
  flush(i);
  return out;
}

/** The block a line starts other than a paragraph: heading, quote, code, macro, table, rule or list. */
function block(lines: readonly string[], i: number): Read | undefined {
  const line = lines[i];
  const single = (node: IssueAdfNode): Read => ({ blocks: [{ node, source: line }], end: i + 1 });
  const heading = /^h([1-6])\. +(.*)$/s.exec(line);
  if (heading)
    return single(
      node('heading', inlineContent(ownLine(heading[2])), { level: Number(heading[1]) }),
    );
  const quoted = /^bq\. +(.*)$/s.exec(line);
  if (quoted) return single(node('blockquote', [paragraphNode(ownLine(quoted[1]))]));
  const macro = /^\s*\{([a-zA-Z][\w-]*)(:[^{}]*)?\}/.exec(line);
  const read = macro && macroBlock(lines, i, macro);
  if (read) return read;
  if (ROW.test(line)) {
    // A row whose last cell isn't closed with "|" carries on to the next line, as a cell of several lines.
    let j = i + 1;
    while (
      j < lines.length &&
      lines[j].trim() &&
      (ROW.test(lines[j]) || !lines[j - 1].trimEnd().endsWith('|'))
    )
      j++;
    return { blocks: rawBlocks(lines.slice(i, j).join('\n')), end: j };
  }
  if (line.trim() === '----') return { blocks: rawBlocks(line), end: i + 1 };
  return ITEM.test(line) ? listRun(lines, i) : undefined;
}

/**
 * A macro opening the line and closed by its tag on this or a later line. {code} without parameters becomes a code
 * block, and {quote} a quote, when nothing follows the closing tag. A {code} with a language and {noformat} stay
 * markup, as GateRook writes an edited code block back as a plain {code}; so does any other macro spanning lines. An
 * unclosed macro, or another one closed on its opening line, stays in a paragraph as text and inline atoms.
 */
function macroBlock(lines: readonly string[], i: number, open: RegExpExecArray): Read | undefined {
  const line = lines[i];
  const closing = '{' + open[1] + '}';
  let j = i;
  let at = line.indexOf(closing, open[0].length);
  while (at < 0 && ++j < lines.length) at = lines[j].indexOf(closing);
  if (at < 0) return undefined;
  const source = lines.slice(i, j + 1).join('\n');
  const end = j + 1;
  const name = open[1].toLowerCase();
  const whole = !lines[j].slice(at + closing.length).trim();
  // Jira writes the body on the tags' own lines ({quote}text{quote}); a tag alone on its line adds no line.
  const body = (): string[] => {
    if (j === i) return [line.slice(open[0].length, at)];
    const first = line.slice(open[0].length);
    const last = lines[j].slice(0, at);
    return [
      ...(first.trim() ? [first] : []),
      ...lines.slice(i + 1, j),
      ...(last.trim() ? [last] : []),
    ];
  };
  if (whole && name === 'code' && !open[2]) {
    const code = body().join('\n');
    return {
      blocks: [
        { node: node('codeBlock', code ? [{ type: 'text', text: clean(code) }] : []), source },
      ],
      end,
    };
  }
  if (whole && name === 'quote' && !open[2]) return { blocks: quote(body(), source), end };
  return j > i ? { blocks: rawBlocks(source), end } : undefined;
}

/** A quote of plain paragraphs; a list, heading, code or anything else in it keeps the whole quote as markup. */
function quote(lines: readonly string[], source: string): Block[] {
  const inner = blocks(lines);
  if (!inner.every((part) => part.node.type === 'paragraph')) return rawBlocks(source);
  return [
    {
      node: node(
        'blockquote',
        inner.length ? inner.map((part) => part.node) : [node('paragraph', [])],
      ),
      source,
    },
  ];
}

/**
 * List lines up to a blank line. A line without a marker carries on the item above it, as Jira reads it, so a list is
 * never split where Jira sees one. A top-level marker of the other kind starts a new list, as in Jira. A path that
 * doesn't fit the open lists, or a heading, table, quote or macro inside a list keeps the whole run as markup.
 */
function listRun(lines: readonly string[], i: number): Read {
  const roots: WikiList[] = [];
  const ranges: { from: number; to: number }[] = [];
  const open: WikiList[] = [];
  let fits = true;
  let j = i;
  while (j < lines.length && lines[j].trim()) {
    const item = ITEM.exec(lines[j]);
    const special = item ? undefined : block(lines, j);
    if (item) {
      const read = continued(lines, j, item[2]);
      const count = roots.length;
      if (!appendItem(roots, open, item[1], read.texts)) fits = false;
      else if (roots.length > count) ranges.push({ from: j, to: j });
      j = read.end;
    } else if (special) {
      fits = false;
      j = special.end;
    } else {
      const read = continued(lines, j);
      open
        .at(-1)
        ?.items.at(-1)
        ?.texts.push(...read.texts);
      j = read.end;
    }
    if (ranges.length) ranges[ranges.length - 1].to = j;
  }
  if (!fits) return { blocks: rawBlocks(lines.slice(i, j).join('\n')), end: j };
  return {
    blocks: roots.map((list, k) => ({
      node: listNode(list),
      source: lines.slice(ranges[k].from, ranges[k].to).join('\n'),
    })),
    end: j,
  };
}

/** Jira spells out the list type at every level, e.g. "#*" is a bullet under a numbered item. */
function appendItem(roots: WikiList[], lists: WikiList[], path: string, texts: string[]): boolean {
  const depth = path.length - 1;
  if (
    depth > lists.length ||
    [...path.slice(0, depth)].some((marker, i) => marker !== lists[i].marker)
  ) {
    return false;
  }
  const marker = path[depth] === '#' ? '#' : '*';
  let list = lists[depth];
  lists.length = depth;
  if (list?.marker !== marker) {
    list = { marker, items: [] };
    const siblings = depth === 0 ? roots : lists[depth - 1].items.at(-1)!.children;
    siblings.push(list);
  }
  lists.push(list);
  list.items.push({ texts, children: [] });
  return true;
}

function listNode(list: WikiList): IssueAdfNode {
  return node(
    list.marker === '#' ? 'orderedList' : 'bulletList',
    list.items.map((item) =>
      node('listItem', [paragraphNode(item.texts), ...item.children.map(listNode)]),
    ),
  );
}

/**
 * A line and the lines a trailing \\ (Jira's line break) carries it on to, without the \\. A break before a blank line
 * or the end ends the block with a hard break.
 */
function continued(
  lines: readonly string[],
  i: number,
  first = lines[i],
): { texts: string[]; end: number } {
  const texts = [first];
  while (texts.at(-1)!.endsWith('\\\\')) {
    texts.push(texts.pop()!.slice(0, -2));
    if (i + 1 < lines.length && lines[i + 1].trim()) {
      texts.push(lines[++i]);
    } else {
      texts.push('');
      break;
    }
  }
  return { texts, end: i + 1 };
}

/** The text of a block of one line: a heading or a bq. line. */
const ownLine = (text: string) => (text.endsWith('\\\\') ? [text.slice(0, -2), ''] : [text]);

/** Markup the editor can't show, kept as written in atoms of at most MAX_BLOCK_WIKI characters each. */
function rawBlocks(wiki: string): Block[] {
  const out: Block[] = [];
  let rest = wiki;
  while (rest.length > MAX_BLOCK_WIKI) {
    // Cut at a line end where there is one, and never inside a surrogate pair.
    const lineEnd = rest.lastIndexOf('\n', MAX_BLOCK_WIKI);
    const cut =
      lineEnd > 0
        ? lineEnd
        : MAX_BLOCK_WIKI - (/[\ud800-\udbff]/.test(rest[MAX_BLOCK_WIKI - 1]) ? 1 : 0);
    out.push(rawBlock(rest.slice(0, cut)));
    rest = rest.slice(lineEnd > 0 ? cut + 1 : cut);
  }
  if (rest) out.push(rawBlock(rest));
  return out;
}

const rawBlock = (wiki: string): Block => ({
  node: { type: 'jiraRawBlock', attrs: { wiki: clean(wiki) } },
  source: wiki,
});

function node(
  type: string,
  content: IssueAdfNode[],
  attrs?: Record<string, unknown>,
): IssueAdfNode {
  return { type, ...(attrs ? { attrs } : {}), ...(content.length ? { content } : {}) };
}

const paragraphNode = (texts: readonly string[]) => node('paragraph', inlineContent(texts));

/** The lines of a paragraph, heading or list item, joined by hard breaks. */
function inlineContent(texts: readonly string[]): IssueAdfNode[] {
  const out: IssueAdfNode[] = [];
  texts.forEach((text, i) => {
    if (i) out.push({ type: 'hardBreak' });
    inlineNodes(inlineParts(text), [], out);
  });
  return out;
}

/**
 * One line of inline markup, with the opening and closing rules of Jira's phrase markers: an opening marker follows
 * the start or a character other than a letter or digit and precedes a non-space; a closing one follows a non-space
 * and precedes the end or a character other than a letter or digit. Unmatched markers stay text.
 */
function inlineParts(line: string): Part[] {
  const stack: Frame[] = [{ mark: '', start: 0, from: 0, parts: [] }];
  const add = (part: Part) => stack.at(-1)!.parts.push(part);
  const text = (value: string) => {
    if (value) add({ kind: 'text', text: decode(value) });
  };
  let end = 0;
  for (const match of line.matchAll(INLINE)) {
    const at = match.index;
    if (at < end) continue; // inside a macro already taken whole
    const token = match[0];
    text(line.slice(end, at));
    end = at + token.length;
    const frame = stack.at(-1)!;
    // \\ inside a line is Jira's line break; a backslash before another special character makes it text.
    if (token === '\\\\') add({ kind: 'break' });
    else if (token[0] === '\\') add({ kind: 'text', text: token[1] });
    else if (match[1] !== undefined) add({ kind: 'code', text: decode(match[1]) });
    else if (match[2] !== undefined) {
      // {color:red}…{color} and other macros closed on the same line stay one atom with their body.
      const close = line.indexOf('{' + match[2] + '}', end);
      if (close >= 0) end = close + match[2].length + 2;
      add({ kind: 'raw', wiki: line.slice(at, end) });
    } else if (token[0] === '!' || token[0] === '[') add({ kind: 'raw', wiki: token });
    else {
      const before = line[at - 1] ?? '';
      const after = line[end] ?? '';
      if (
        frame.mark === token &&
        at > frame.from &&
        /\S/.test(before) &&
        !/[\p{L}\p{N}]/u.test(after)
      ) {
        stack.pop();
        add(closed(frame, line.slice(frame.start, end)));
      } else if (
        !/[\p{L}\p{N}]/u.test(before) &&
        /\S/.test(after) &&
        !stack.some((open) => open.mark === token)
      ) {
        stack.push({ mark: token, start: at, from: end, parts: [] });
      } else add({ kind: 'text', text: token });
    }
  }
  text(line.slice(end));
  while (stack.length > 1) {
    const open = stack.pop()!;
    add({ kind: 'text', text: open.mark });
    stack.at(-1)!.parts.push(...open.parts);
  }
  return stack[0].parts;
}

/** A closed phrase: *bold* and _italic_ format their content; -strike-, +insert+, ^sup^, ~sub~ and ??cite?? stay markup. */
function closed(frame: Frame, wiki: string): Part {
  if (frame.mark !== '*' && frame.mark !== '_') return { kind: 'raw', wiki };
  // An atom carries no marks and code takes no other, so bold or italic around nothing but them stays markup.
  const atoms =
    frame.parts.some((part) => part.kind === 'raw' || part.kind === 'code') &&
    frame.parts.every(
      (part) => part.kind === 'raw' || part.kind === 'code' || (part.kind === 'text' && !part.text.trim()),
    );
  return atoms
    ? { kind: 'raw', wiki }
    : { kind: 'mark', mark: frame.mark === '*' ? 'strong' : 'em', parts: frame.parts };
}

function inlineNodes(parts: readonly Part[], marks: readonly string[], out: IssueAdfNode[]): void {
  for (const part of parts) {
    if (part.kind === 'mark') inlineNodes(part.parts, [...marks, part.mark], out);
    else if (part.kind === 'raw') out.push({ type: 'jiraRaw', attrs: { wiki: clean(part.wiki) } });
    else if (part.kind === 'break') out.push({ type: 'hardBreak' });
    // The code mark excludes every other mark in the editor.
    else pushText(out, clean(part.text), part.kind === 'code' ? ['code'] : marks);
  }
}

/** Adds text, merged into the text before it when both have the same marks. */
function pushText(out: IssueAdfNode[], text: string, marks: readonly string[]): void {
  if (!text) return;
  const types = [...marks].sort((a, b) => MARK_ORDER.indexOf(a) - MARK_ORDER.indexOf(b));
  const last = out.at(-1);
  if (
    last?.type === 'text' &&
    (last.marks ?? []).map((mark) => mark.type).join() === types.join()
  ) {
    out[out.length - 1] = { ...last, text: (last.text ?? '') + text };
  } else {
    out.push({
      type: 'text',
      text,
      ...(types.length ? { marks: types.map((type) => ({ type })) } : {}),
    });
  }
}
