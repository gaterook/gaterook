import { ActionSegment } from '../core/api/approvals.api';
import { textSegments } from './code-lines';
import { prettyActionSegments, prettyJsonSegments, repeatedJsonKeys } from './pretty-json';
import { escapeOf } from './unicode';

const format = (source: string) => prettyJsonSegments(textSegments(source));
const text = (segments: readonly ActionSegment[] | null) =>
  segments?.map((segment) => segment.v).join('');

describe('display-only JSON formatting', () => {
  it('indents nested MongoDB actions with two spaces', () => {
    expect(
      text(
        format('{"update":"orders","updates":[{"q":{"id":42},"u":{"$set":{"status":"done"}}}]}'),
      ),
    ).toBe(
      '{\n' +
        '  "update": "orders",\n' +
        '  "updates": [\n' +
        '    {\n' +
        '      "q": {\n' +
        '        "id": 42\n' +
        '      },\n' +
        '      "u": {\n' +
        '        "$set": {\n' +
        '          "status": "done"\n' +
        '        }\n' +
        '      }\n' +
        '    }\n' +
        '  ]\n' +
        '}',
    );
  });

  it('handles root arrays, empty containers, and scalar members', () => {
    expect(text(format('[{},[],true,false,null,"value",0]'))).toBe(
      '[\n  {},\n  [],\n  true,\n  false,\n  null,\n  "value",\n  0\n]',
    );
    expect(text(format(' { } '))).toBe('{}');
    expect(text(format('[ ]'))).toBe('[]');
  });

  it('preserves large integers, negative zero, fractions, and exponent spellings', () => {
    const numbers = [
      '900719925474099312345678901234567890',
      '-0',
      '1.2300',
      '1E-007',
      '1e+300',
      '1e400',
    ];
    expect(text(format(`[${numbers.join(',')}]`))).toBe(`[\n  ${numbers.join(',\n  ')}\n]`);
  });

  it('preserves duplicate keys, numeric key order, and special property names', () => {
    expect(text(format('{"10":1,"2":2,"x":3,"x":4,"__proto__":{"safe":true}}'))).toBe(
      '{\n  "10": 1,\n  "2": 2,\n  "x": 3,\n  "x": 4,\n  "__proto__": {\n    "safe": true\n  }\n}',
    );
  });

  it('preserves every string escape and treats punctuation inside strings as data', () => {
    const source = String.raw`{"\u0061":"\/\\\"\n\r\t\b\f","punctuation":"[{,:}]","space":"  keep  "}`;
    expect(text(format(source))).toBe(
      '{\n' +
        String.raw`  "\u0061": "\/\\\"\n\r\t\b\f",` +
        '\n  "punctuation": "[{,:}]",\n  "space": "  keep  "\n}',
    );
  });

  it('does not mutate the original segments or their CRLF whitespace', () => {
    const source = '\r\n{\r\n\t"value" : 1, "items" : [ ]\r\n}\r\n';
    const segments = Object.freeze([Object.freeze({ t: 'text' as const, v: source })]);
    expect(text(prettyJsonSegments(segments))).toBe('{\n  "value": 1,\n  "items": []\n}');
    expect(segments).toEqual([{ t: 'text', v: source }]);
    expect(text(prettyJsonSegments(format(source)!))).toBe(text(format(source)));
  });

  it('preserves exact invisible and confusable segments inside strings', () => {
    const invisible: ActionSegment = Object.freeze({ t: 'invisible', v: '‹U+202E›' });
    const confusable: ActionSegment = Object.freeze({ t: 'confusable', v: 'о' });
    const segments: readonly ActionSegment[] = Object.freeze([
      { t: 'text', v: '{"name":"' },
      invisible,
      confusable,
      { t: 'text', v: 'rders","masked":"‹masked›"}' },
    ]);
    const formatted = prettyJsonSegments(segments)!;
    expect(text(formatted)).toBe('{\n  "name": "‹U+202E›оrders",\n  "masked": "‹masked›"\n}');
    expect(formatted.filter((segment) => segment.t !== 'text')).toEqual([invisible, confusable]);
    expect(formatted).toContain(invisible);
    expect(formatted).toContain(confusable);
    expect(text(segments)).toBe('{"name":"‹U+202E›оrders","masked":"‹masked›"}');
  });

  it('can format tokens split between arbitrary text segment boundaries', () => {
    const source = String.raw`{"escaped":"a\"b","n":9007199254740993}`;
    const segments: ActionSegment[] = Array.from(source, (v) => ({ t: 'text', v }));
    expect(text(prettyJsonSegments(segments))).toBe(text(format(source)));
  });

  it('keeps annotated whitespace inside a string instead of treating it as layout', () => {
    const segments: ActionSegment[] = [
      { t: 'text', v: '{"name":"a' },
      { t: 'invisible', v: ' ' },
      { t: 'text', v: 'b"}' },
    ];
    const formatted = prettyJsonSegments(segments)!;
    expect(text(formatted)).toBe('{\n  "name": "a b"\n}');
    expect(formatted).toContain(segments[1]);
  });

  it('falls back when formatting would discard or split a server annotation', () => {
    const samples: ActionSegment[][] = [
      [
        { t: 'invisible', v: ' ' },
        { t: 'text', v: '{}' },
      ],
      [
        { t: 'text', v: '{}' },
        { t: 'invisible', v: '\n' },
      ],
      [
        { t: 'text', v: '{' },
        { t: 'invisible', v: '\t' },
        { t: 'text', v: '"a":1}' },
      ],
      [
        { t: 'confusable', v: '{"a"' },
        { t: 'text', v: ':1}' },
      ],
      [
        { t: 'text', v: '{"a":1}' },
        { t: 'invisible', v: '' },
      ],
      [
        { t: 'text', v: '{' },
        { t: 'invisible', v: '‹TAB›' },
        { t: 'text', v: '"a":1}' },
      ],
    ];
    for (const segments of samples) expect(prettyJsonSegments(segments)).toBeNull();
  });

  it('rejects scalars, malformed, truncated, and non-JSON inputs', () => {
    const invalid = [
      '',
      ' ',
      'null',
      'true',
      '42',
      '"text"',
      'UPDATE orders SET done = true;',
      '{',
      '{"a":',
      '{"a":1,}',
      '[1,]',
      '[1 2]',
      '{a:1}',
      '{"a":01}',
      '{"a":NaN}',
      '{"a":undefined}',
      '{"a":1}{}',
      '[}',
      '/* comment */ {}',
      '{"a":"unfinished}',
      '{"a":"trailing\\',
      '{"a":"raw\nline"}',
      String.raw`{"a":"\x20"}`,
      '\uFEFF{}',
      '{"a":1}\u00a0',
    ];
    for (const source of invalid) expect(format(source), source).toBeNull();
  });

  it('bounds input size and segment counts', () => {
    expect(format('{"value":"' + 'x'.repeat(256 * 1024) + '"}')).toBeNull();
    const segments: ActionSegment[] = Array.from({ length: 16_384 }, () => ({ t: 'text', v: '' }));
    segments.push({ t: 'text', v: '{}' });
    expect(prettyJsonSegments(segments)).toBeNull();
  });

  it('bounds nesting before validation while allowing brackets inside strings', () => {
    expect(format('['.repeat(65) + '0' + ']'.repeat(65))).toBeNull();
    expect(format('['.repeat(64) + '0' + ']'.repeat(64))).not.toBeNull();
    const source = '{"value":"' + '['.repeat(100) + '"}';
    expect(text(format(source))).toBe('{\n  "value": "' + '['.repeat(100) + '"\n}');
  });

  it('bounds token count and indentation expansion independently of input size', () => {
    expect(format('[' + Array.from({ length: 32_768 }, () => '0').join(',') + ']')).toBeNull();
    const source =
      '['.repeat(64) + Array.from({ length: 9_000 }, () => '0').join(',') + ']'.repeat(64);
    expect(format(source)).toBeNull();
  });
});

describe('display-only formatting of an HTTP request', () => {
  const head = 'POST https://billing.example.test/v1/refunds\nContent-Type: application/json\nAuthorization: ‹masked›\n\n';
  const formatHttp = (source: string) => prettyActionSegments(textSegments(source), 'http');

  it('formats the JSON body and leaves the request line and headers as they are', () => {
    expect(text(formatHttp(head + '{"order_id":48213,"items":[1,2]}'))).toBe(
      head + '{\n  "order_id": 48213,\n  "items": [\n    1,\n    2\n  ]\n}',
    );
    expect(text(formatHttp(head.replaceAll('\n', '\r\n') + '[{"id":1}]'))).toBe(
      head.replaceAll('\n', '\r\n') + '[\n  {\n    "id": 1\n  }\n]',
    );
  });

  it('keeps the marks of the headers and of the body, whole and in place', () => {
    const segments: ActionSegment[] = [
      { t: 'text', v: 'POST https://billing.example.test/v1/' },
      { t: 'confusable', v: 'а' },
      { t: 'text', v: 'pi\nContent-Type: application/json\n\n{"note":"a' },
      { t: 'invisible', v: '‹U+202E›' },
      { t: 'text', v: 'b"}' },
    ];
    const formatted = prettyActionSegments(segments, 'http')!;
    expect(text(formatted)).toBe(
      'POST https://billing.example.test/v1/аpi\nContent-Type: application/json\n\n{\n  "note": "a‹U+202E›b"\n}',
    );
    expect(formatted.filter((segment) => segment.t !== 'text')).toEqual([segments[1], segments[3]]);
    expect(formatted).toContain(segments[1]);
    expect(formatted).toContain(segments[3]);
  });

  it('offers nothing without a body, for a body that is not one JSON object or array, or for another language', () => {
    for (const source of [
      'GET https://billing.example.test/v1/refunds\nAccept: application/json',
      head,
      head + 'amount=10&currency=EUR',
      head + '{"index":{}}\n{"field":1}\n',
      head + '"text"',
    ]) {
      expect(formatHttp(source), source).toBeNull();
    }
    expect(prettyActionSegments(textSegments('{"a":1}'), 'yaml')).toBeNull();
    expect(prettyActionSegments(textSegments('{"a":1}'), null)).toBeNull();
    expect(text(prettyActionSegments(textSegments('{"a":1}'), 'JSON'))).toBe('{\n  "a": 1\n}');
  });

  it('falls back when the blank line before the body is inside a mark', () => {
    const segments: ActionSegment[] = [
      { t: 'text', v: 'POST https://billing.example.test/v1/refunds' },
      { t: 'invisible', v: '\n\n{' },
      { t: 'text', v: '"a":1}' },
    ];
    expect(prettyActionSegments(segments, 'http')).toBeNull();
  });
});

describe('repeated keys of a JSON action', () => {
  const keys = (source: string, language = 'json') => repeatedJsonKeys(textSegments(source), language);

  it('names a key that one object holds more than once, with how many times, in reading order', () => {
    expect(keys('{"amount":10,"currency":"EUR","amount":900}')).toEqual([{ spellings: ['"amount"'], times: 2 }]);
    expect(keys('{"x":1,"y":{"z":1,"z":2},"x":2,"x":3}')).toEqual([
      { spellings: ['"z"'], times: 2 },
      { spellings: ['"x"'], times: 3 },
    ]);
    expect(keys('[{"id":1,"id":2},{"id":3}]')).toEqual([{ spellings: ['"id"'], times: 2 }]);
  });

  it('does not take the same key in different objects, or a value, for a repeated key', () => {
    expect(keys('{"a":1,"b":{"a":2},"c":[{"a":3},{"a":4}]}')).toEqual([]);
    expect(keys('{"id":1,"ID":2,"name":"id","list":["id","id"]}')).toEqual([]);
    expect(keys('{"__proto__":1,"constructor":2,"toString":3}')).toEqual([]);
  });

  it('compares keys as a parser reads them and gives every spelling as the text writes it', () => {
    expect(keys(String.raw`{"id":1,"\u0069d":2}`)).toEqual([{ spellings: ['"id"', String.raw`"\u0069d"`], times: 2 }]);
    expect(keys(String.raw`{"a\/b":1,"a/b":2,"a\/b":3}`)).toEqual([
      { spellings: [String.raw`"a\/b"`, '"a/b"'], times: 3 },
    ]);
  });

  it('reads the JSON body of an HTTP request, and no other language', () => {
    const request = 'POST https://billing.example.test/v1/refunds\nContent-Type: application/json\n\n{"amount":10,"amount":900}';
    expect(keys(request, 'http')).toEqual([{ spellings: ['"amount"'], times: 2 }]);
    expect(keys('GET https://billing.example.test/v1/refunds\nAccept: application/json', 'http')).toEqual([]);
    expect(keys('{"amount":10,"amount":900}', 'sql')).toEqual([]);
    expect(repeatedJsonKeys(textSegments('{"amount":10,"amount":900}'), null)).toEqual([]);
  });

  it('reads keys across segment boundaries and marks', () => {
    const segments: ActionSegment[] = [
      { t: 'text', v: '{"na' },
      { t: 'confusable', v: 'м' },
      { t: 'text', v: 'e":1,"na' },
      { t: 'confusable', v: 'м' },
      { t: 'text', v: 'e":2,"name":3}' },
    ];
    expect(repeatedJsonKeys(segments, 'json')).toEqual([{ spellings: ['"naмe"'], times: 2 }]);
  });

  describe('with whitespace between the tokens that the review shows as an escape', () => {
    const shown = (v: string): ActionSegment => ({ t: 'text', v });
    const hidden = (cp: number): ActionSegment => ({ t: 'invisible', v: escapeOf(cp) });
    const TAB = 0x09;
    const SPACE = 0x20;
    const CR = 0x0d;

    it('still finds them: a body indented with tabs, a space at the end of a line, a lone carriage return', () => {
      const samples: ActionSegment[][] = [
        [shown('{\n'), hidden(TAB), shown('"amount": 10,\n'), hidden(TAB), shown('"amount": 900\n}')],
        [shown('{"amount":10,'), hidden(SPACE), shown('\n"amount":900}')],
        [shown('{"amount":10,"amount":900}'), hidden(SPACE), hidden(SPACE)],
        [shown('{"amount":10,'), hidden(CR), shown('"amount":900}')],
        [hidden(TAB), shown('{"amount"'), hidden(TAB), shown(':10,"amount":'), hidden(TAB), shown('900}')],
      ];
      for (const segments of samples) {
        // The Pretty view has nothing to offer: formatting would move a mark.
        expect(prettyJsonSegments(segments)).toBeNull();
        expect(repeatedJsonKeys(segments, 'json')).toEqual([{ spellings: ['"amount"'], times: 2 }]);
      }
      const body: ActionSegment[] = [shown('POST https://billing.example.test/v1/refunds\n\n{'), hidden(TAB), shown('"amount":10,"amount":900}')];
      expect(prettyActionSegments(body, 'http')).toBeNull();
      expect(repeatedJsonKeys(body, 'http')).toEqual([{ spellings: ['"amount"'], times: 2 }]);
    });

    it('keeps an escape inside a string as part of the name, where it is no whitespace', () => {
      // The same name with a tab in it, twice; neither "ab" nor "a b" is that name.
      const inKey: ActionSegment[] = [
        shown('{"a'), hidden(TAB), shown('b":1,'), hidden(TAB), shown('"a'), hidden(TAB), shown('b":2,"ab":3,"a b":4}'),
      ];
      expect(repeatedJsonKeys(inKey, 'json')).toEqual([{ spellings: ['"a‹U+0009›b"'], times: 2 }]);
      // A quote after a backslash doesn't end the string: the tab after it is still inside the name.
      const afterQuote: ActionSegment[] = [shown(String.raw`{"k\"`), hidden(TAB), shown(String.raw`":1,"k\" ":2}`)];
      expect(repeatedJsonKeys(afterQuote, 'json')).toEqual([]);
      // A quote after two backslashes does: the tab after it is between two members.
      const afterBackslash: ActionSegment[] = [shown(String.raw`{"k\\":1,`), hidden(TAB), shown(String.raw`"k\\":2}`)];
      expect(repeatedJsonKeys(afterBackslash, 'json')).toEqual([{ spellings: [String.raw`"k\\"`], times: 2 }]);
    });

    it('takes no text for JSON because of it', () => {
      // An escape inside a number or a word leaves no JSON, whatever it stands for.
      expect(repeatedJsonKeys([shown('{"a":1'), hidden(TAB), shown('2,"a":3}')], 'json')).toEqual([]);
      expect(repeatedJsonKeys([shown('{"a":tr'), hidden(TAB), shown('ue,"a":3}')], 'json')).toEqual([]);
      expect(repeatedJsonKeys([shown('{"a":1,'), hidden(TAB), shown('"a":2')], 'json')).toEqual([]);
    });
  });

  it('stays quiet where the text is not JSON', () => {
    for (const source of ['', '"a"', '{"a":1,"a":', '{"a":1,"a":2}{}', '{a:1,a:2}']) {
      expect(keys(source), source).toEqual([]);
    }
    expect(keys('{"a":1,"a":2,"v":"' + 'x'.repeat(256 * 1024) + '"}')).toEqual([]);
    expect(keys('['.repeat(64) + '{"a":1,"a":2}' + ']'.repeat(64))).toEqual([]);
    expect(keys('['.repeat(63) + '{"a":1,"a":2}' + ']'.repeat(63))).toHaveLength(1);
  });
});
