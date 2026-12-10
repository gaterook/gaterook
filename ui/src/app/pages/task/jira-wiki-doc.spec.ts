import type { IssueAdfNode } from '../tasks/issue-adf';
import { type WikiDoc, joinSources, wikiDoc } from './jira-wiki-doc';

const text = (value: string, ...marks: string[]): IssueAdfNode =>
  marks.length
    ? { type: 'text', text: value, marks: marks.map((type) => ({ type })) }
    : { type: 'text', text: value };
const br: IssueAdfNode = { type: 'hardBreak' };
const raw = (wiki: string): IssueAdfNode => ({ type: 'jiraRaw', attrs: { wiki } });
const rawBlock = (wiki: string): IssueAdfNode => ({ type: 'jiraRawBlock', attrs: { wiki } });
const p = (...content: IssueAdfNode[]): IssueAdfNode =>
  content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
const heading = (level: number, ...content: IssueAdfNode[]): IssueAdfNode => ({
  type: 'heading',
  attrs: { level },
  content,
});
const quote = (...content: IssueAdfNode[]): IssueAdfNode => ({ type: 'blockquote', content });
const code = (value: string): IssueAdfNode => ({
  type: 'codeBlock',
  content: [{ type: 'text', text: value }],
});
const ul = (...content: IssueAdfNode[]): IssueAdfNode => ({ type: 'bulletList', content });
const ol = (...content: IssueAdfNode[]): IssueAdfNode => ({ type: 'orderedList', content });
const li = (...content: IssueAdfNode[]): IssueAdfNode => ({ type: 'listItem', content });

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** What the editor schema and the core accept. */
function expectEditorDocument({ doc, sources }: WikiDoc): void {
  expect(doc).toMatchObject({ type: 'doc', version: 1 });
  const content = doc.content ?? [];
  expect(content.length).toBeGreaterThan(0);
  expect(sources).toHaveLength(content.length);
  content.forEach((node) => expectBlock(node, true));
}

function expectBlock(node: IssueAdfNode, top = false): void {
  const content = node.content ?? [];
  switch (node.type) {
    case 'heading':
      expect([1, 2, 3, 4, 5, 6]).toContain(node.attrs?.['level']);
      expectInline(content);
      break;
    case 'paragraph':
      expectInline(content);
      break;
    case 'blockquote':
      expect(content.length).toBeGreaterThan(0);
      content.forEach((child) => {
        expect(child.type).toBe('paragraph');
        expectBlock(child);
      });
      break;
    case 'codeBlock':
      expect(content.length).toBeLessThanOrEqual(1);
      content.forEach((child) => {
        expect(Object.keys(child).sort()).toEqual(['text', 'type']);
        expect(child.type).toBe('text');
        expect(child.text).toBeTruthy();
        expect(child.text).not.toMatch(CONTROL);
      });
      break;
    case 'bulletList':
    case 'orderedList':
      expect(content.length).toBeGreaterThan(0);
      content.forEach((entry) => {
        expect(entry.type).toBe('listItem');
        const [first, ...rest] = entry.content ?? [];
        expect(first?.type).toBe('paragraph');
        expectBlock(first);
        rest.forEach((child) => {
          expect(['bulletList', 'orderedList']).toContain(child.type);
          expectBlock(child);
        });
      });
      break;
    case 'jiraRawBlock': {
      expect(top).toBe(true);
      const wiki = node.attrs?.['wiki'];
      expect(typeof wiki).toBe('string');
      expect(String(wiki).length).toBeGreaterThan(0);
      expect(String(wiki).length).toBeLessThanOrEqual(32_000);
      expect(String(wiki)).not.toMatch(CONTROL);
      expect(node.content).toBeUndefined();
      break;
    }
    default:
      throw new Error(`Unexpected block ${node.type}`);
  }
}

function expectInline(nodes: readonly IssueAdfNode[]): void {
  nodes.forEach((node, i) => {
    if (node.type === 'text') {
      const marks = (node.marks ?? []).map((mark) => mark.type);
      expect(node.text).toBeTruthy();
      expect(node.text).not.toMatch(/\n/);
      expect(node.text).not.toMatch(CONTROL);
      marks.forEach((mark) => expect(['strong', 'em', 'code']).toContain(mark));
      expect(new Set(marks).size).toBe(marks.length);
      if (marks.includes('code')) expect(marks).toEqual(['code']);
      const before = nodes[i - 1];
      if (before?.type === 'text')
        expect((before.marks ?? []).map((mark) => mark.type)).not.toEqual(marks);
    } else if (node.type === 'jiraRaw') {
      const wiki = String(node.attrs?.['wiki'] ?? '');
      expect(wiki.length).toBeGreaterThan(0);
      expect(wiki).not.toMatch(/\n/);
      expect(wiki).not.toMatch(CONTROL);
      expect(node.marks).toBeUndefined();
    } else {
      expect(node).toEqual({ type: 'hardBreak' });
    }
  });
}

/** Every non-blank line of the markup is in exactly one source, unchanged and in order. */
function expectLinesKept(markup: string, sources: readonly string[]): void {
  const lines = markup.split(/\r\n|\r|\n/);
  let at = 0;
  for (const source of sources) {
    if (!source) continue;
    const own = source.split('\n');
    while (at < lines.length && !lines[at].trim()) at++;
    expect(lines.slice(at, at + own.length)).toEqual(own);
    at += own.length;
  }
  expect(lines.slice(at).filter((line) => line.trim())).toEqual([]);
}

/** The document read from the markup, checked against the editor's rules and the markup's lines. */
function read(markup: string): { content: readonly IssueAdfNode[]; sources: readonly string[] } {
  const result = wikiDoc(markup);
  expectEditorDocument(result);
  expectLinesKept(markup, result.sources);
  return { content: result.doc.content ?? [], sources: result.sources };
}

/** A small seeded generator, so a failure repeats. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Jira wiki markup in the issue editor', () => {
  it('gives one empty paragraph for an empty description', () => {
    for (const markup of ['', null, undefined, ' \n\t\r\n']) {
      expect(wikiDoc(markup)).toEqual({
        doc: { type: 'doc', version: 1, content: [{ type: 'paragraph' }] },
        sources: [''],
      });
    }
  });

  it('joins the lines of a paragraph with hard breaks and starts another after a blank line', () => {
    const { content, sources } = read('First line\r\nsecond *line*\n\n\nThird');
    expect(content).toEqual([
      p(text('First line'), br, text('second '), text('line', 'strong')),
      p(text('Third')),
    ]);
    expect(sources).toEqual(['First line\nsecond *line*', 'Third']);
  });

  it('reads \\\\ inside a line as a hard break', () => {
    expect(read('a\\\\b \\*c').content).toEqual([p(text('a'), br, text('b *c'))]);
  });

  it('reads a \\\\ at the end of a line as a hard break that carries the line on', () => {
    const { content, sources } = read('one\\\\\ntwo\nthree\\\\\n\nfour');
    expect(content).toEqual([
      p(text('one'), br, text('two'), br, text('three'), br),
      p(text('four')),
    ]);
    expect(sources).toEqual(['one\\\\\ntwo\nthree\\\\', 'four']);
  });

  it('reads headings, which end the paragraph before them', () => {
    const { content, sources } = read('Before\nh1. Title\nh3. A *bold* word');
    expect(content).toEqual([
      p(text('Before')),
      heading(1, text('Title')),
      heading(3, text('A '), text('bold', 'strong'), text(' word')),
    ]);
    expect(sources).toEqual(['Before', 'h1. Title', 'h3. A *bold* word']);
  });

  it('formats bold, italic and monospace, and reads escapes and entities as text', () => {
    const { content } = read(
      '*bold* _italic_ *_both_* {{x *y* &lt;}} \\*plain\\* a &amp; b &#123;c&#125; 2 * 3',
    );
    expect(content).toEqual([
      p(
        text('bold', 'strong'),
        text(' '),
        text('italic', 'em'),
        text(' '),
        text('both', 'em', 'strong'),
        text(' '),
        text('x *y* <', 'code'),
        text(' *plain* a & b {c} 2 * 3'),
      ),
    ]);
  });

  it('keeps code free of other marks and leaves unmatched markers as text', () => {
    const { content } = read('*see {{cmd}} now* and *open _ended, a ** b');
    expect(content).toEqual([
      p(
        text('see ', 'strong'),
        text('cmd', 'code'),
        text(' now', 'strong'),
        text(' and *open _ended, a ** b'),
      ),
    ]);
  });

  it('keeps pictures, links, mentions and attachments as atoms with their markup', () => {
    const { content } = read(
      'See !screenshot-1.png|thumbnail! and [text|https://example.com], [~accountid:123] or [^log.txt].',
    );
    expect(content).toEqual([
      p(
        text('See '),
        raw('!screenshot-1.png|thumbnail!'),
        text(' and '),
        raw('[text|https://example.com]'),
        text(', '),
        raw('[~accountid:123]'),
        text(' or '),
        raw('[^log.txt]'),
        text('.'),
      ),
    ]);
  });

  it('keeps strike, insert, superscript, subscript and citation as atoms, but not hyphens or signs inside words', () => {
    const { content } = read('-gone- +added+ ^up^ ~down~ ??cite?? well-known 1-2 C++ x^2 a -- b');
    expect(content).toEqual([
      p(
        raw('-gone-'),
        text(' '),
        raw('+added+'),
        text(' '),
        raw('^up^'),
        text(' '),
        raw('~down~'),
        text(' '),
        raw('??cite??'),
        text(' well-known 1-2 C++ x^2 a -- b'),
      ),
    ]);
  });

  it('keeps bold or italic around nothing but monospace as written, since code takes no other mark', () => {
    expect(read('*{{cmd}}* and _{{x}}_ but *run {{cmd}}*').content).toEqual([
      p(raw('*{{cmd}}*'), text(' and '), raw('_{{x}}_'), text(' but '), text('run ', 'strong'), text('cmd', 'code')),
    ]);
  });

  it('keeps macros of one line as atoms and a bold link whole, and formats the text around them', () => {
    const { content } = read(
      'Note {color:red}red *text*{color} here {anchor:top}, *[docs|https://example.com]* and *see [x|https://y.z] too*',
    );
    expect(content).toEqual([
      p(
        text('Note '),
        raw('{color:red}red *text*{color}'),
        text(' here '),
        raw('{anchor:top}'),
        text(', '),
        raw('*[docs|https://example.com]*'),
        text(' and '),
        text('see ', 'strong'),
        raw('[x|https://y.z]'),
        text(' too', 'strong'),
      ),
    ]);
  });

  it('keeps tables, panels and rules as block atoms with their exact lines', () => {
    const table = '||Head||Other||\n|a|b|\n|multi\nline|c|';
    const panel = '{panel:title=Notes}\nSome *text*\n\nMore\n{panel}';
    const { content, sources } = read(`${table}\n\n${panel}\n----\nAfter`);
    expect(content).toEqual([rawBlock(table), rawBlock(panel), rawBlock('----'), p(text('After'))]);
    expect(sources).toEqual([table, panel, '----', 'After']);
  });

  it("reads {code} as a code block, also when Jira writes the code on the tags' lines, and keeps others as written", () => {
    const blocks = [
      '{code}\nint a = *b*; // {{x}}\n{code}',
      '{code}SELECT 1\nFROM t{code}',
      '{code:java}\nint a;\n{code}',
      '{noformat}\n  keep   spacing\n{noformat}',
    ];
    const { content, sources } = read(`${blocks.join('\n\n')}\n{code}{code}`);
    // GateRook writes an edited code block as a plain {code}: a language or {noformat} would change, so they stay markup.
    expect(content).toEqual([
      code('int a = *b*; // {{x}}'),
      code('SELECT 1\nFROM t'),
      rawBlock(blocks[2]),
      rawBlock(blocks[3]),
      { type: 'codeBlock' },
    ]);
    expect(sources).toEqual([...blocks, '{code}{code}']);
  });

  it('reads a quote of paragraphs and bq., and keeps a quote holding a list as markup', () => {
    const blocks = [
      '{quote}\nFirst *quoted*\nline\n\nSecond\n{quote}',
      '{quote}\n* not\n* plain\n{quote}',
      'bq. Short _one_',
      '{quote}As Jira writes it{quote}',
    ];
    const { content, sources } = read(blocks.join('\n\n'));
    expect(content).toEqual([
      quote(p(text('First '), text('quoted', 'strong'), br, text('line')), p(text('Second'))),
      rawBlock(blocks[1]),
      quote(p(text('Short '), text('one', 'em'))),
      quote(p(text('As Jira writes it'))),
    ]);
    expect(sources).toEqual(blocks);
  });

  it('nests lists by the type Jira spells at every level and starts a new list when the top-level type changes', () => {
    const { content, sources } = read('# one\n#* bullet\n#*# deep\n# two\n* other\n- dash');
    expect(content).toEqual([
      ol(
        li(p(text('one')), ul(li(p(text('bullet')), ol(li(p(text('deep'))))))),
        li(p(text('two'))),
      ),
      ul(li(p(text('other'))), li(p(text('dash')))),
    ]);
    expect(sources).toEqual(['# one\n#* bullet\n#*# deep\n# two', '* other\n- dash']);
  });

  it('carries a list item on over a line without a marker, which is how Jira writes a line break in an item', () => {
    const { content, sources } = read('* first\ncarried on\n* second\\\\\n* still second\n\nAfter');
    expect(content).toEqual([
      ul(
        li(p(text('first'), br, text('carried on'))),
        li(p(text('second'), br, text('* still second'))),
      ),
      p(text('After')),
    ]);
    expect(sources).toEqual(['* first\ncarried on\n* second\\\\\n* still second', 'After']);
  });

  it('keeps a list as markup when a path skips a level or an item holds a block', () => {
    const blocks = ['* a\n## b\n* c', '# step\n{code}\nmake\n\ninstall\n{code}\n# next'];
    const { content, sources } = read(blocks.join('\n\n'));
    expect(content).toEqual(blocks.map(rawBlock));
    expect(sources).toEqual(blocks);
  });

  it('reads an unclosed {code} or {quote} as text', () => {
    const { content, sources } = read('{code}\nfoo(*bar*)\n\n{quote}');
    expect(content).toEqual([
      p(raw('{code}'), br, text('foo('), text('bar', 'strong'), text(')')),
      p(raw('{quote}')),
    ]);
    expect(sources).toEqual(['{code}\nfoo(*bar*)', '{quote}']);
  });

  it('reads the description GateRook writes and gives it back from the sources', () => {
    const markup = 'Line one.\n\n!screenshot-1.png|thumbnail!\n\n* a\n* b';
    const { content, sources } = read(markup);
    expect(content).toEqual([
      p(text('Line one.')),
      p(raw('!screenshot-1.png|thumbnail!')),
      ul(li(p(text('a'))), li(p(text('b')))),
    ]);
    expect(sources).toEqual(['Line one.', '!screenshot-1.png|thumbnail!', '* a\n* b']);
    expect(joinSources(sources)).toBe(markup);
  });

  it('replaces control characters in the document and keeps them in the sources', () => {
    const { content, sources } = read('a\u0007b\tc\n\n{code}\nx\u0000y\n{code}');
    expect(content).toEqual([p(text('a\ufffdb\tc')), code('x\ufffdy')]);
    expect(sources).toEqual(['a\u0007b\tc', '{code}\nx\u0000y\n{code}']);
  });

  it('splits markup longer than one atom may hold into atoms of at most 32,000 characters', () => {
    const table = Array.from({ length: 3000 }, (_, i) => `|row ${i}|value|`).join('\n');
    const panel = '{panel}\na' + '\u{1F600}'.repeat(20_000) + '\n{panel}';
    const { doc, sources } = wikiDoc(`${table}\n\n${panel}`);
    const wikis = (doc.content ?? []).map((node) => String(node.attrs?.['wiki']));
    expect((doc.content ?? []).map((node) => node.type)).toEqual(
      Array(wikis.length).fill('jiraRawBlock'),
    );
    expect(wikis.length).toBeGreaterThan(3);
    for (const wiki of wikis) {
      expect(wiki.length).toBeGreaterThan(0);
      expect(wiki.length).toBeLessThanOrEqual(32_000);
      expect(wiki).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
    }
    expect(sources).toEqual(wikis);
    expect(sources.join('').replace(/\n/g, '')).toBe((table + panel).replace(/\n/g, ''));
  });

  it('keeps every line of unusual markup in exactly one source', () => {
    const corpus = [
      '*unclosed _both',
      '-----',
      '__init__',
      '{{}}',
      '{{a}b}}',
      '[]',
      '[a[b]',
      '!!!',
      'Hi!there!',
      '{',
      '}',
      '{x',
      '\\',
      'a\\\\',
      'h1.',
      'h1. ',
      'h7. no',
      'bq.',
      'bq. ',
      '{quote}\n{quote}',
      '{quote}{quote}',
      '{code}{code}',
      '{panel}x{panel}\ntext',
      '{color:red}\na\n{color}',
      '||a||\n|b',
      '|x|\ny',
      '* ',
      '** deep first',
      '#*# x',
      '* a\n\n* b',
      '# a\n|t|',
      'x\\\\\n\ny',
      '{code}\n\n{code}',
      '{quote}\nh1. x\n{quote}',
      'p\n{code}x{code} tail\nq',
      '{toc}\n{toc}',
      '\u0000\n\u000c\n\u001b[31mred',
      'line separated',
      '* a\\\\',
      '{code:x}a\n\nb{code}',
      'text\n# item\ntext',
      '{quote}\n\n{quote}',
      '{Code}\nx\n{Code}',
    ];
    for (const markup of corpus) read(markup);
  });

  it('keeps generated markup valid for the editor', () => {
    const pieces = [
      'word',
      ' ',
      'x',
      '*',
      '_',
      '-',
      '+',
      '^',
      '~',
      '??',
      '{{',
      '}}',
      '{code}',
      '{code:java}',
      '{noformat}',
      '{quote}',
      '{panel}',
      '{color:red}',
      '{color}',
      '{anchor:a}',
      '[',
      ']',
      '|',
      '||',
      '!',
      'a.png',
      '\\',
      '\\\\',
      '&amp;',
      '&#123;',
      '\t',
      '\u0001',
      '\u{1F600}',
      'h2. ',
      'bq. ',
      '# ',
      '* ',
      '#* ',
      '** ',
      '- ',
      '----',
      '',
    ];
    const next = random(36);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
    for (let n = 0; n < 200; n++) {
      const lines = Array.from({ length: 1 + Math.floor(next() * 12) }, () =>
        Array.from({ length: Math.floor(next() * 6) }, () => pick(pieces)).join(''),
      );
      read(lines.join(pick(['\n', '\r\n'])));
    }
  });
});
