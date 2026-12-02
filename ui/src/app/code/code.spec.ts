import { TestBed } from '@angular/core/testing';
import { ActionSegment } from '../core/api/approvals.api';
import { textSegments, toLines } from './code-lines';
import { GwDiff, diffRows } from './diff';
import { highlightLine } from './highlight';
import { confusableTitle, escapeHidden, inspectPlain, invisibleTitle, isHidden, isInvisible, writtenEscape } from './unicode';

const text = (lines: ReturnType<typeof toLines>) => lines.map((l) => l.map((p) => p.text).join('')).join('\n');
const classes = (s: string, lang: string) => highlightLine(s, lang).tokens.map((t) => [t.cls, t.text]);

describe('code: exact action segments (ARCHITECTURE.md §8.3)', () => {
  const segments: ActionSegment[] = [
    { t: 'text', v: "UPDATE orders SET status = 'cancelled'\nWHERE id = 48213" },
    { t: 'invisible', v: '‹U+202E›' },
    { t: 'text', v: ';\n-- note ' },
    { t: 'confusable', v: 'о' },
    { t: 'text', v: 'rders' },
  ];

  it('the painted text is exactly the segments: highlighting changes no character', () => {
    const lines = toLines(segments, 'sql');
    expect(text(lines)).toBe(segments.map((s) => s.v).join(''));
    expect(lines).toHaveLength(3);
  });

  it('boxes invisible and confusable characters with a title naming them', () => {
    const parts = toLines(segments, 'sql').flat();
    const inv = parts.find((p) => p.cls === 'gw-tok-invisible')!;
    expect(inv.text).toBe('‹U+202E›');
    expect(inv.title).toBe('U+202E right-to-left override');
    const conf = parts.find((p) => p.cls === 'gw-tok-confusable')!;
    expect(conf.title).toBe('U+043E Cyrillic small letter o');
  });

  it('keeps highlighting invariant for every language and plain text', () => {
    const samples: [string, string][] = [
      ['sql', "SELECT id, status FROM orders WHERE created_at > now() - interval '1 hour' /* c\nmore */ LIMIT 50"],
      ['json', '{\n  "sql": "UPDATE …",\n  "n": -1.5e3,\n  "ok": true,\n  "secret": "‹masked›"\n}'],
      ['shell', 'kubectl -n app-dev rollout restart deploy/api | tee out && echo "$USER"'],
      ['yaml', 'apiVersion: apps/v1\nkind: Deployment # x\nspec:\n  replicas: 5'],
      ['http', 'POST https://billing.stage.acme.dev/v1/refunds HTTP/1.1\nContent-Type: application/json'],
      ['', 'plain ‹masked› text'],
    ];
    for (const [lang, src] of samples) expect(text(toLines(textSegments(src), lang))).toBe(src);
  });

  it('colours like the kit: SQL keywords, strings, numbers, functions, comments', () => {
    expect(classes("SELECT count(*) FROM t WHERE a = 'x' -- why", 'sql')).toEqual([
      ['keyword', 'SELECT'],
      [null, ' '],
      ['function', 'count'],
      ['punctuation', '(*)'],
      [null, ' '],
      ['keyword', 'FROM'],
      [null, ' t '],
      ['keyword', 'WHERE'],
      [null, ' a '],
      ['punctuation', '='],
      [null, ' '],
      ['string', "'x'"],
      [null, ' '],
      ['comment', '-- why'],
    ]);
  });

  it('carries a SQL block comment across lines', () => {
    const first = highlightLine('SELECT /* start', 'sql');
    const second = highlightLine('still comment */ 1', 'sql', first.state);
    expect(second.tokens[0]).toEqual({ cls: 'comment', text: 'still comment */' });
    expect(second.tokens.at(-1)).toEqual({ cls: 'number', text: '1' });
  });

  it('JSON: keys are properties, masked values are secrets', () => {
    const tokens = highlightLine('"customer_email": "‹masked›",', 'json').tokens;
    expect(tokens[0]).toEqual({ cls: 'property', text: '"customer_email"' });
    expect(tokens).toContainEqual({ cls: 'secret', text: '"‹masked›"' });
  });

  it('JSON: a ‹token› placeholder inside a longer string is the only secret part (manual setup snippets)', () => {
    const tokens = highlightLine('"Authorization": "Bearer ‹token›"', 'json').tokens;
    expect(tokens).toContainEqual({ cls: 'string', text: '"Bearer ' });
    expect(tokens).toContainEqual({ cls: 'secret', text: '‹token›' });
    expect(highlightLine('"token": "‹token›"', 'json').tokens).toContainEqual({ cls: 'secret', text: '"‹token›"' });
    expect(highlightLine('-H "Authorization: Bearer ‹token›"', 'shell').tokens).toContainEqual({ cls: 'secret', text: '‹token›' });
  });

  it('shell: the command word of each pipeline stage is a function', () => {
    const tokens = highlightLine('kubectl get pods | grep api', 'shell').tokens;
    expect(tokens.filter((t) => t.cls === 'function').map((t) => t.text)).toEqual(['kubectl', 'grep']);
  });
});

describe('code: unicode names and escapes', () => {
  it('names escapes the way the server writes them', () => {
    expect(invisibleTitle('‹U+200B›')).toBe('U+200B zero width space');
    expect(invisibleTitle('‹U+0007›')).toBe('U+0007 control character');
    expect(confusableTitle('Α')).toBe('U+0391 Greek capital letter ALPHA');
  });

  it('names an escape the action wrote itself by the character it stands for', () => {
    // The server passes such an escape on as written (a JSON, HTTP or YAML action), flagged like the character.
    expect(writtenEscape('\\u202e')).toBe(0x202e);
    expect(writtenEscape('\\ud83d\\ude00')).toBe(0x1f600);
    expect(writtenEscape('\\U0001F600')).toBe(0x1f600);
    expect(writtenEscape('\\x85')).toBe(0x85);
    for (const other of ['\\n', '\\u20', '‹U+202E›', '\\U00110000', 'a', '']) expect(writtenEscape(other)).toBeNull();
    expect(invisibleTitle('\\u202e')).toBe('U+202E right-to-left override');
    expect(invisibleTitle('\\U000E0041')).toBe('U+E0041 tag character A');
    expect(invisibleTitle('\\ud83d')).toBe('U+D83D unpaired surrogate');
    expect(confusableTitle('\\u043e')).toBe('U+043E Cyrillic small letter o');
    expect(confusableTitle('\\u0391')).toBe('U+0391 Greek capital letter ALPHA');

    // In a line the escape stays the text the action has: six characters of a JSON string, boxed and named.
    const written: ActionSegment[] = [
      { t: 'text', v: '{"note":"refund' },
      { t: 'invisible', v: '\\u202e' },
      { t: 'text', v: 'dnufer","to":"' },
      { t: 'confusable', v: '\\u043e' },
      { t: 'text', v: 'ps"}' },
    ];
    const parts = toLines(written, 'json').flat();
    expect(parts.map((part) => part.text).join('')).toBe(written.map((segment) => segment.v).join(''));
    expect(parts.find((part) => part.cls === 'gw-tok-invisible')).toMatchObject({ text: '\\u202e', title: 'U+202E right-to-left override' });
    expect(parts.find((part) => part.cls === 'gw-tok-confusable')).toMatchObject({ text: '\\u043e', title: 'U+043E Cyrillic small letter o' });
    // The string around it is still one string to the highlighter: the brace after it closes the object.
    expect(parts.at(-1)).toMatchObject({ text: '}' });
  });

  it('escapes what a diff line hides: bidi, zero width, tabs, trailing spaces', () => {
    expect(inspectPlain('a\u202Eb\tc  ')).toEqual([
      { t: 'text', v: 'a' },
      { t: 'invisible', v: '‹U+202E›' },
      { t: 'text', v: 'b' },
      { t: 'invisible', v: '‹U+0009›' },
      { t: 'text', v: 'c' },
      { t: 'invisible', v: '‹U+0020›' },
      { t: 'invisible', v: '‹U+0020›' },
    ]);
    expect(inspectPlain('plain text')).toEqual([{ t: 'text', v: 'plain text' }]);
  });

  it('flags what ActionInspector.invisible() flags: tag characters, Hangul fillers, non-ASCII spaces', () => {
    // U+E0041 hides an "A" (ASCII smuggling), U+3164 is a letter by category but blank, U+00A0 / U+202F look like
    // spaces but are not U+0020.
    expect(inspectPlain('x\u{E0041}y')).toEqual([
      { t: 'text', v: 'x' },
      { t: 'invisible', v: '‹U+E0041›' },
      { t: 'text', v: 'y' },
    ]);
    expect(inspectPlain('a\u3164b').map((p) => p.t)).toEqual(['text', 'invisible', 'text']);
    expect(inspectPlain('rm\u00A0-rf').filter((p) => p.t === 'invisible')).toEqual([{ t: 'invisible', v: '‹U+00A0›' }]);
    expect(inspectPlain('1\u202F000')).toContainEqual({ t: 'invisible', v: '‹U+202F›' });
    expect(invisibleTitle('‹U+E0041›')).toBe('U+E0041 tag character A');
    expect(invisibleTitle('‹U+3164›')).toBe('U+3164 Hangul filler');
    expect(invisibleTitle('‹U+202F›')).toBe('U+202F narrow no-break space');
    for (const cp of [0x0, 0x7, 0x9, 0x7f, 0x85, 0xad, 0x61c, 0x115f, 0x1160, 0x180e, 0x2000, 0x200b, 0x2028, 0x2029,
      0x202e, 0x2060, 0x2064, 0x2066, 0x3000, 0x3164, 0xfeff, 0xffa0, 0xe0001, 0xe007f])
      expect(isInvisible(cp), cp.toString(16)).toBe(true);
    for (const cp of [0x0a, 0x20, 0x41, 0x430, 0x2010, 0x4e00]) expect(isInvisible(cp), cp.toString(16)).toBe(false);
  });

  it('flags every code point the server calls hidden: default-ignorable, unassigned, private-use, the blank braille pattern', () => {
    // The blank braille pattern draws nothing, a variation selector changes nothing that is seen, the combining
    // grapheme joiner joins nothing: each used to pass through as ordinary text.
    for (const cp of [0x034f, 0x17b4, 0x180b, 0x180f, 0x2065, 0x206f, 0x2800, 0xfe00, 0xfe0f, 0xfff0, 0xfff8, 0x1bca0, 0x1d173,
      0xe0000, 0xe0100, 0xe01ef, 0xe0fff, 0x0378, 0xfdd0, 0xffff, 0xe000, 0xf8ff, 0xf0000, 0x10fffd, 0xd800, 0xdfff])
      expect(isInvisible(cp), cp.toString(16)).toBe(true);
    // A braille pattern with a dot, a combining mark by itself and a symbol are seen.
    for (const cp of [0x2801, 0x0301, 0x2764, 0xfffd]) expect(isInvisible(cp), cp.toString(16)).toBe(false);
    // Unicode's own list of what is drawn as nothing, as the server walks it (4,174 code points in Unicode 16).
    const ignorable = /\p{Default_Ignorable_Code_Point}/u;
    let checked = 0;
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (!ignorable.test(String.fromCodePoint(cp))) continue;
      checked++;
      if (!isInvisible(cp)) expect.fail(`U+${cp.toString(16).toUpperCase()} is default-ignorable and not flagged`);
    }
    expect(checked).toBeGreaterThan(4000);
    expect(inspectPlain('act\uFE00ive')).toEqual([{ t: 'text', v: 'act' }, { t: 'invisible', v: '‹U+FE00›' }, { t: 'text', v: 'ive' }]);
    expect(inspectPlain('echo \u2800')).toEqual([{ t: 'text', v: 'echo ' }, { t: 'invisible', v: '‹U+2800›' }]);
    expect(inspectPlain('a\u034Fb').map((p) => p.v)).toEqual(['a', '‹U+034F›', 'b']);
    expect(inspectPlain('x\u{E0100}y').map((p) => p.v)).toEqual(['x', '‹U+E0100›', 'y']);
    expect(invisibleTitle('‹U+2800›')).toBe('U+2800 braille pattern blank');
    expect(invisibleTitle('‹U+034F›')).toBe('U+034F combining grapheme joiner');
    expect(invisibleTitle('‹U+FE0F›')).toBe('U+FE0F variation selector-16');
    expect(invisibleTitle('‹U+E0100›')).toBe('U+E0100 variation selector-17');
    expect(invisibleTitle('‹U+E000›')).toBe('U+E000 private-use character');
  });

  it('escapes a combining mark that has no letter or digit to sit on, as the server does', () => {
    expect(inspectPlain('echo ok \u0301# done').map((p) => p.v)).toEqual(['echo ok ', '‹U+0301›', '# done']);
    expect(inspectPlain('\u0301x').map((p) => p.v)).toEqual(['‹U+0301›', 'x']);
    expect(invisibleTitle('‹U+0301›')).toBe('U+0301 combining mark');
    // On a letter or a digit the mark is part of what is read; a presentation selector belongs to its symbol.
    expect(inspectPlain('Jose\u0301 2\u20E3')).toEqual([{ t: 'text', v: 'Jose\u0301 2\u20E3' }]);
    expect(inspectPlain('ok \u2764\uFE0F')).toEqual([{ t: 'text', v: 'ok \u2764\uFE0F' }]);
    expect(inspectPlain('ok\uFE0F').map((p) => p.v)).toEqual(['ok', '‹U+FE0F›']);
    expect(isHidden(0x0301, 0x65)).toBe(false);
    expect(isHidden(0x0301, 0x20)).toBe(true);
    expect(isHidden(0xfe0f, 0x2764)).toBe(false);
    expect(isHidden(0xfe0f, -1)).toBe(true);
  });

  it('reads a run of spaces as trailing only before a line break or the end', () => {
    expect(inspectPlain('a  b   \n  c ').map((p) => p.v)).toEqual(['a  b', '‹U+0020›', '‹U+0020›', '‹U+0020›', '\n  c', '‹U+0020›']);
    expect(inspectPlain('a  \r\nb \rc').map((p) => p.v)).toEqual(['a', '‹U+0020›', '‹U+0020›', '\r\nb', '‹U+0020›', '‹U+000D›', 'c']);
  });

  it('escapes only what cannot be seen in a text that is data: tabs, spaces and letters stay', () => {
    expect(escapeHidden('a\u202Eb\tc  \nd ')).toEqual([
      { t: 'text', v: 'a' },
      { t: 'invisible', v: '‹U+202E›' },
      { t: 'text', v: 'b\tc  \nd ' },
    ]);
    expect(escapeHidden('имя: Ёжик\u200B, 東京')).toEqual([
      { t: 'text', v: 'имя: Ёжик' },
      { t: 'invisible', v: '‹U+200B›' },
      { t: 'text', v: ', 東京' },
    ]);
    expect(escapeHidden('x\u{E0041}\u00A0y\u001B[31m\r\nz\rw').map((p) => p.v)).toEqual([
      'x', '‹U+E0041›', '‹U+00A0›', 'y', '‹U+001B›', '[31m\r\nz', '‹U+000D›', 'w',
    ]);
    expect(escapeHidden('plain text')).toEqual([{ t: 'text', v: 'plain text' }]);
    expect(escapeHidden('')).toEqual([]);
  });

  it('boxes every non-ASCII letter of text the server did not segment', () => {
    expect(inspectPlain('registry.acme.dev/\u0430pi:1.43.0')).toEqual([
      { t: 'text', v: 'registry.acme.dev/' },
      { t: 'confusable', v: '\u0430' },
      { t: 'text', v: 'pi:1.43.0' },
    ]);
    expect(confusableTitle('\u0430')).toBe('U+0430 Cyrillic small letter a');
    // A line break is never escaped, \r\n included; a lone \r is.
    expect(inspectPlain('a\r\nb\rc').map((p) => p.v)).toEqual(['a\r\nb', '‹U+000D›', 'c']);
  });
});

describe('code: diff rows from server hunks', () => {
  it('numbers both sides from the hunk header', () => {
    const rows = diffRows([
      {
        header: '@@ -4,3 +4,4 @@',
        lines: [
          { t: 'context', v: 'a' },
          { t: 'del', v: 'b' },
          { t: 'add', v: 'B' },
          { t: 'add', v: 'C' },
          { t: 'context', v: 'd' },
        ],
      },
    ]);
    expect(rows.map((r) => [r.kind, r.oldNo, r.newNo])).toEqual([
      ['hunk', null, null],
      ['context', 4, 4],
      ['del', 5, null],
      ['add', null, 5],
      ['add', null, 6],
      ['context', 6, 7],
    ]);
  });

  it('escapes invisible characters in diff lines', () => {
    const rows = diffRows([{ header: '@@ spec @@', lines: [{ t: 'add', v: 'replicas: 5\u200B' }] }]);
    expect(rows[1].parts.some((p) => p.cls === 'gw-tok-invisible' && p.v === '‹U+200B›')).toBe(true);
    expect(rows[1].oldNo).toBeNull();
    expect(rows[1].newNo).toBe(1);
  });

  it('boxes a look-alike letter and a tag character in a + line without server segments', () => {
    const rows = diffRows([
      { header: '@@ -1 +1 @@', lines: [{ t: 'add', v: 'image: registry.acme.dev/\u0430pi:1.43.0\u{E0041}' }] },
    ]);
    expect(rows[1].parts.filter((p) => p.cls).map((p) => [p.cls, p.v, p.title])).toEqual([
      ['gw-tok-confusable', '\u0430', 'U+0430 Cyrillic small letter a'],
      ['gw-tok-invisible', '‹U+E0041›', 'U+E0041 tag character A'],
    ]);
  });

  // The server's ApprovalDtos.diff cut of a k8s_apply action, and ActionInspector's segments of the same text.
  const hunks = [
    {
      header: '@@ -21,2 +21,2 @@ spec:',
      lines: [
        { t: 'context' as const, v: '        - name: api' },
        { t: 'del' as const, v: '          image: registry.acme.dev/api:1.42.0' },
        { t: 'add' as const, v: '          image: registry.acme.dev/\u0430pi:1.43.0' },
        { t: 'add' as const, v: '          note: "привет"' },
      ],
    },
  ];
  const serverSegments: ActionSegment[] = [
    { t: 'text', v: '--- a/deploy.yaml\n+++ b/deploy.yaml\n@@ -21,2 +21,2 @@ spec:\n         - name: api\n-          image: registry.acme.dev/api:1.42.0\n+          image: registry.acme.dev/' },
    { t: 'confusable', v: '\u0430' },
    { t: 'text', v: 'pi:1.43.0\n+          note: "привет"\n' },
  ];

  it('lays the server segments onto the lines: its marks, no more and no fewer', () => {
    const rows = diffRows(hunks, serverSegments);
    expect(rows.map((r) => [r.kind, r.oldNo, r.newNo])).toEqual([
      ['hunk', null, null],
      ['context', 21, 21],
      ['del', 22, null],
      ['add', null, 22],
      ['add', null, 23],
    ]);
    const marks = rows.flatMap((r) => r.parts.filter((p) => p.cls));
    expect(marks).toEqual([{ cls: 'gw-tok-confusable', v: '\u0430', title: 'U+0430 Cyrillic small letter a' }]);
    // The letters inside the quoted Unicode example are a string literal for the server: not boxed, as the warning doesn't count them.
    expect(rows[4].parts).toEqual([{ cls: null, v: '          note: "привет"', title: null }]);
    expect(serverSegments.filter((s) => s.t !== 'text')).toHaveLength(marks.length);
  });

  it('shows a file header only when the server flagged a character in it', () => {
    const flagged: ActionSegment[] = [
      { t: 'text', v: '--- a/deploy.yaml' },
      { t: 'invisible', v: '‹U+202E›' },
      { t: 'text', v: '\n' },
      ...serverSegments.map((s, i) => (i === 0 ? { t: 'text' as const, v: s.v.slice(s.v.indexOf('+++')) } : s)),
    ];
    const rows = diffRows(hunks, flagged);
    expect(rows[0].kind).toBe('meta');
    expect(rows[0].parts.map((p) => p.v)).toEqual(['--- a/deploy.yaml', '‹U+202E›']);
    expect(rows.filter((r) => r.kind === 'meta')).toHaveLength(1);
  });

  it('inspects each line itself when the segments do not spell the hunks', () => {
    const rows = diffRows(hunks, [{ t: 'text', v: 'something else' }]);
    expect(rows).toEqual(diffRows(hunks));
    // Without the whole text there's no literal: every non-ASCII letter is boxed.
    expect(rows[4].parts.filter((p) => p.cls === 'gw-tok-confusable')).toHaveLength(6);
  });
});

describe('code: <gw-diff> paints the marks', () => {
  afterEach(() => (document.body.innerHTML = ''));

  it('boxes a look-alike letter of a + line with its name, next to escaped invisible characters', async () => {
    const fixture = TestBed.createComponent(GwDiff);
    fixture.componentRef.setInput('diff', {
      added: 1,
      removed: 0,
      hunks: [{ header: '@@ -1 +1 @@', lines: [{ t: 'add', v: 'image: registry.acme.dev/\u0430pi:1.43.0\u3164' }] }],
    });
    fixture.componentRef.setInput('describedBy', 'w1');
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const conf = el.querySelector('.gw-diff__line--add .gw-tok-confusable')!;
    expect(conf.textContent).toBe('\u0430');
    expect(conf.getAttribute('title')).toBe('U+0430 Cyrillic small letter a');
    expect(el.querySelector('.gw-diff__line--add .gw-tok-invisible')!.textContent).toBe('‹U+3164›');
    expect(el.querySelector('.gw-diff__line--add')!.textContent).not.toMatch(/\u3164/);
    expect(el.querySelector('.gw-diff__body')!.getAttribute('aria-describedby')).toBe('w1');
  });
});
