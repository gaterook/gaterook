import { ActionSegment } from '../core/api/approvals.api';

// Bound both scanning work and indentation expansion before rendering untrusted actions.
const MAX_INPUT_LENGTH = 256 * 1024;
const MAX_OUTPUT_LENGTH = 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_TOKENS = 65_536;
const MAX_SEGMENTS = 16_384;

interface SourceRange {
  readonly start: number;
  readonly end: number;
}

interface Annotation extends SourceRange {
  readonly segment: ActionSegment;
}

/**
 * Adds display-only JSON whitespace without rewriting a token or server annotation.
 * The original segments remain the source of truth. Unsupported, incomplete, or
 * excessively large input returns null so callers can keep the original view.
 */
export function prettyJsonSegments(
  segments: readonly ActionSegment[],
): readonly ActionSegment[] | null {
  if (segments.length > MAX_SEGMENTS) return null;
  let inputLength = 0;
  const annotations: Annotation[] = [];
  for (const segment of segments) {
    const start = inputLength;
    inputLength += segment.v.length;
    if (inputLength > MAX_INPUT_LENGTH) return null;
    if (segment.t !== 'text') {
      if (!segment.v.length) return null;
      annotations.push({ start, end: inputLength, segment });
    }
  }

  const scan = scanJson(segments);
  if (!scan) return null;
  const { source, tokens } = scan;

  const result: ActionSegment[] = [];
  let textChunks: string[] = [];
  let outputLength = 0;
  let annotationIndex = 0;
  let depth = 0;

  function appendText(value: string): void {
    outputLength += value.length;
    if (value && outputLength <= MAX_OUTPUT_LENGTH) textChunks.push(value);
  }

  function flushText(): void {
    if (textChunks.length) result.push({ t: 'text', v: textChunks.join('') });
    textChunks = [];
  }

  function appendToken(token: SourceRange): boolean {
    let position = token.start;
    while (annotationIndex < annotations.length && annotations[annotationIndex].start < token.end) {
      const annotation = annotations[annotationIndex];
      // A mark must survive whole. Never discard marked whitespace or split
      // a visible escape across tokens, which could change its meaning/title.
      if (annotation.start < position || annotation.end > token.end) return false;
      appendText(source.slice(position, annotation.start));
      flushText();
      result.push(annotation.segment);
      outputLength += annotation.segment.v.length;
      position = annotation.end;
      annotationIndex++;
    }
    appendText(source.slice(position, token.end));
    return outputLength <= MAX_OUTPUT_LENGTH;
  }

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const symbol = source[token.start];
    if (symbol === '}' || symbol === ']') {
      depth--;
      const previous = source[tokens[index - 1].start];
      if (previous !== '{' && previous !== '[') appendText('\n' + '  '.repeat(depth));
    }
    if (!appendToken(token)) return null;
    if (symbol === '{' || symbol === '[') {
      depth++;
      const next = source[tokens[index + 1].start];
      if (next !== '}' && next !== ']') appendText('\n' + '  '.repeat(depth));
    } else if (symbol === ',') {
      appendText('\n' + '  '.repeat(depth));
    } else if (symbol === ':') {
      appendText(' ');
    }
    if (outputLength > MAX_OUTPUT_LENGTH) return null;
  }
  if (annotationIndex !== annotations.length) return null;
  flushText();
  return result;
}

/**
 * The Pretty view of an action preview: a `json` text whole, or an `http` request with its JSON body formatted and
 * its request line and headers as they are. Null for any other language and wherever the JSON can't be formatted.
 */
export function prettyActionSegments(
  segments: readonly ActionSegment[],
  language: string | null,
): readonly ActionSegment[] | null {
  const part = jsonPart(segments, language);
  if (!part) return null;
  const formatted = prettyJsonSegments(part.json);
  return formatted && [...part.head, ...formatted];
}

/** A key that one JSON object holds more than once. */
export interface RepeatedKey {
  /**
   * The key as the text writes it, quotes included: one spelling, or every distinct one when the same key is written
   * in different ways (`"id"` and `"\u0069d"`). Never the decoded name: an escape may stand for a hidden character.
   */
  readonly spellings: readonly string[];
  /** How many times the object holds it. */
  readonly times: number;
}

/**
 * The keys a JSON action preview (a `json` text, or the JSON body of an `http` request) repeats inside one object, in
 * reading order. A person reads one of the values while the service that receives the text may take another, so the
 * review names them. Keys are compared as a parser reads them, with escapes decoded. Empty where the text is not JSON.
 *
 * The text is read for its keys also where the Pretty view can't format it: a tab or a space at the end of a line
 * between two tokens is shown as an escape, which formatting must not move, and it is whitespace all the same
 * ({@link keyScanText}).
 */
export function repeatedJsonKeys(segments: readonly ActionSegment[], language: string | null): RepeatedKey[] {
  const part = jsonPart(segments, language);
  const scan = part && scanJson(part.json, true);
  if (!scan) return [];
  const { source, tokens } = scan;
  const repeated: { spellings: string[]; times: number }[] = [];
  // One entry per open container: the keys of an object, null for an array.
  const open: (Map<string, { spellings: string[]; times: number }> | null)[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const symbol = source[token.start];
    if (symbol === '{') open.push(new Map());
    else if (symbol === '[') open.push(null);
    else if (symbol === '}' || symbol === ']') open.pop();
    else if (symbol === '"' && index + 1 < tokens.length && source[tokens[index + 1].start] === ':') {
      const keys = open.at(-1);
      if (!keys) continue;
      const spelling = source.slice(token.start, token.end);
      const name = decodeKey(spelling);
      const known = keys.get(name);
      if (!known) {
        keys.set(name, { spellings: [spelling], times: 1 });
        continue;
      }
      if (!known.spellings.includes(spelling)) known.spellings.push(spelling);
      if (++known.times === 2) repeated.push(known);
    }
  }
  return repeated;
}

/** The name a parser reads from a key's spelling; the spelling itself if it can't be read. */
function decodeKey(spelling: string): string {
  try {
    const name: unknown = JSON.parse(spelling);
    return typeof name === 'string' ? name : spelling;
  } catch {
    return spelling;
  }
}

/** The JSON of an action preview and what precedes it. */
interface JsonPart {
  /** An HTTP request's line and headers with the blank line that ends them, kept as they are; empty for JSON. */
  readonly head: readonly ActionSegment[];
  readonly json: readonly ActionSegment[];
}

/**
 * Where the JSON of a preview is: all of a `json` text; for `http`, what follows the first blank line (the body, as
 * every connector writes a request). Null for other languages and for a request without a body.
 */
function jsonPart(segments: readonly ActionSegment[], language: string | null): JsonPart | null {
  const lang = (language ?? '').toLowerCase();
  if (lang === 'json') return { head: [], json: segments };
  if (lang !== 'http' || segments.length > MAX_SEGMENTS) return null;
  let length = 0;
  for (const segment of segments) {
    length += segment.v.length;
    if (length > MAX_INPUT_LENGTH) return null;
  }
  const blank = /\r?\n\r?\n/.exec(segments.map((segment) => segment.v).join(''));
  if (!blank) return null;
  const cut = blank.index + blank[0].length;
  const head: ActionSegment[] = [];
  const json: ActionSegment[] = [];
  let start = 0;
  for (const segment of segments) {
    const end = start + segment.v.length;
    if (end <= cut) head.push(segment);
    else if (start >= cut) json.push(segment);
    // A mark is never cut in two.
    else if (segment.t !== 'text') return null;
    else {
      head.push({ t: 'text', v: segment.v.slice(0, cut - start) });
      json.push({ t: 'text', v: segment.v.slice(cut - start) });
    }
    start = end;
  }
  return { head, json };
}

/**
 * The text of `segments` and its tokens when it is one JSON object or array within the bounds, else null.
 * `forKeys`: the text is read for its keys only, as {@link keyScanText} gives it.
 */
function scanJson(
  segments: readonly ActionSegment[],
  forKeys = false,
): { readonly source: string; readonly tokens: SourceRange[] } | null {
  if (segments.length > MAX_SEGMENTS) return null;
  let length = 0;
  for (const segment of segments) {
    length += segment.v.length;
    if (length > MAX_INPUT_LENGTH) return null;
  }
  const source = forKeys ? keyScanText(segments) : segments.map((segment) => segment.v).join('');
  const tokens = scanTokens(source);
  if (!tokens?.length || !'{['.includes(source[tokens[0].start])) return null;
  try {
    // Validate only: serializing a parsed value would lose number precision,
    // duplicate keys, key order, negative zero, and original escape spellings.
    JSON.parse(source);
  } catch {
    return null;
  }
  return { source, tokens };
}

/**
 * The text of `segments` for reading its keys. The review shows a character nobody sees as an escape. Between two
 * tokens that is a tab or a space at the end of a line far more often than anything else, and there it must not turn
 * the text into something other than JSON: one such space would be enough to keep a repeated key from being found.
 * So outside a string an escape reads as a space. Inside a string it stays as the review shows it: part of a name or
 * of a value.
 */
function keyScanText(segments: readonly ActionSegment[]): string {
  const pieces: string[] = [];
  let inString = false;
  // After a backslash inside a string: the next character is not a quote that ends it.
  let escaped = false;
  for (const segment of segments) {
    if (segment.t === 'invisible') {
      // One character to a parser, whatever it is.
      escaped = false;
      pieces.push(inString ? segment.v : ' ');
      continue;
    }
    for (let index = 0; index < segment.v.length; index++) {
      const char = segment.v[index];
      if (escaped) escaped = false;
      else if (char === '\\') escaped = inString;
      else if (char === '"') inString = !inString;
    }
    pieces.push(segment.v);
  }
  return pieces.join('');
}

/** Locate source tokens before validation, limiting nesting without recursion. */
function scanTokens(source: string): SourceRange[] | null {
  const tokens: SourceRange[] = [];
  let position = 0;
  let depth = 0;
  while (position < source.length) {
    const char = source[position];
    if (isWhitespace(char)) {
      position++;
      continue;
    }
    const start = position++;
    if (char === '"') {
      let closed = false;
      while (position < source.length) {
        const next = source[position++];
        if (next === '\\') position++;
        else if (next === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) return null;
    } else if ('{}[],:'.includes(char)) {
      if (char === '{' || char === '[') {
        if (++depth > MAX_DEPTH) return null;
      } else if (char === '}' || char === ']') {
        if (--depth < 0) return null;
      }
    } else {
      while (
        position < source.length &&
        !isWhitespace(source[position]) &&
        !'{}[],:"'.includes(source[position])
      ) {
        position++;
      }
    }
    if (tokens.length >= MAX_TOKENS) return null;
    tokens.push({ start, end: position });
  }
  return depth === 0 ? tokens : null;
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}
