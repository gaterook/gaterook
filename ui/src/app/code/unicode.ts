import { ActionSegment } from '../core/api/approvals.api';

/**
 * Names for the `title` of `gw-tok-invisible` / `gw-tok-confusable` ("U+202E right-to-left override",
 * "U+043E Cyrillic small letter o"). Where the server segmented a text (approvals.ActionInspector) it decides what is
 * invisible or confusable and the UI only names it; `inspectPlain` below applies the same rules to text it did not.
 */
const NAMES: Record<number, string> = {
  0x0009: 'tab',
  0x000d: 'carriage return',
  0x0020: 'trailing space',
  0x00a0: 'no-break space',
  0x00ad: 'soft hyphen',
  0x034f: 'combining grapheme joiner',
  0x061c: 'Arabic letter mark',
  0x115f: 'Hangul choseong filler',
  0x1160: 'Hangul jungseong filler',
  0x1680: 'Ogham space mark',
  0x180e: 'Mongolian vowel separator',
  0x2000: 'en quad',
  0x2001: 'em quad',
  0x2002: 'en space',
  0x2003: 'em space',
  0x2004: 'three-per-em space',
  0x2005: 'four-per-em space',
  0x2006: 'six-per-em space',
  0x2007: 'figure space',
  0x2008: 'punctuation space',
  0x2009: 'thin space',
  0x200a: 'hair space',
  0x200b: 'zero width space',
  0x200c: 'zero width non-joiner',
  0x200d: 'zero width joiner',
  0x200e: 'left-to-right mark',
  0x200f: 'right-to-left mark',
  0x2028: 'line separator',
  0x2029: 'paragraph separator',
  0x202a: 'left-to-right embedding',
  0x202b: 'right-to-left embedding',
  0x202c: 'pop directional formatting',
  0x202d: 'left-to-right override',
  0x202e: 'right-to-left override',
  0x202f: 'narrow no-break space',
  0x205f: 'medium mathematical space',
  0x2060: 'word joiner',
  0x2061: 'function application',
  0x2062: 'invisible times',
  0x2063: 'invisible separator',
  0x2064: 'invisible plus',
  0x2066: 'left-to-right isolate',
  0x2067: 'right-to-left isolate',
  0x2068: 'first strong isolate',
  0x2069: 'pop directional isolate',
  0x2800: 'braille pattern blank',
  0x3000: 'ideographic space',
  0x3164: 'Hangul filler',
  0xfeff: 'zero width no-break space',
  0xffa0: 'halfwidth Hangul filler',
  0xe0001: 'language tag',
  0xe007f: 'cancel tag',
};

/** Latin look-alikes of other scripts: the letter is boxed as itself, the title says what it really is. */
const CONFUSABLE_SCRIPTS: readonly [number, number, string][] = [
  [0x0370, 0x03ff, 'Greek'],
  [0x0400, 0x04ff, 'Cyrillic'],
  [0x0500, 0x052f, 'Cyrillic'],
  [0x0530, 0x058f, 'Armenian'],
  [0xff00, 0xffef, 'Fullwidth'],
];

/**
 * The code point of an escape an action wrote itself, which the server passes on as written instead of the character
 * it stands for (`ActionInspector`, JSON, HTTP and YAML actions): `\u202e`, a surrogate pair `\ud83d\ude00`, and
 * in YAML `\U0001F600` and `\x85`. Null when `text` is none of these.
 */
export function writtenEscape(text: string): number | null {
  const pair = /^\\u([Dd][89ABab][0-9A-Fa-f]{2})\\u([Dd][C-Fc-f][0-9A-Fa-f]{2})$/.exec(text);
  if (pair) return (parseInt(pair[1], 16) - 0xd800) * 0x400 + (parseInt(pair[2], 16) - 0xdc00) + 0x10000;
  const one = /^\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|x([0-9A-Fa-f]{2}))$/.exec(text);
  if (!one) return null;
  const cp = parseInt(one[1] ?? one[2] ?? one[3], 16);
  return cp <= 0x10ffff ? cp : null;
}

/**
 * "U+202E right-to-left override" for an escape `‹U+202E›` (as the server writes it), and for an escape the action
 * wrote itself (`\u202e`).
 */
export function invisibleTitle(escape: string): string {
  const written = writtenEscape(escape);
  if (written !== null) return `U+${written.toString(16).toUpperCase().padStart(4, '0')} ${invisibleName(written)}`;
  const m = /U\+([0-9A-Fa-f]{4,6})/.exec(escape);
  if (!m) return escape;
  const cp = parseInt(m[1], 16);
  return `U+${m[1].toUpperCase()} ${invisibleName(cp)}`;
}

function invisibleName(cp: number): string {
  const known = NAMES[cp];
  if (known) return known;
  // Tag characters spell ASCII nobody sees ("ASCII smuggling"): the title says which letter each one hides.
  if (cp >= 0xe0020 && cp <= 0xe007e) return `tag character ${cp === 0xe0020 ? 'space' : String.fromCodePoint(cp - 0xe0000)}`;
  // Variation selectors 1–16 and 17–256 only pick how the character before them is drawn.
  if (cp >= 0xfe00 && cp <= 0xfe0f) return `variation selector-${cp - 0xfe00 + 1}`;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return `variation selector-${cp - 0xe0100 + 17}`;
  const ch = String.fromCodePoint(cp);
  if (/\p{Cc}/u.test(ch)) return 'control character';
  if (/\p{Zs}/u.test(ch)) return 'space';
  if (/\p{Cf}/u.test(ch)) return 'format character';
  if (MARK.test(ch)) return 'combining mark';
  if (/\p{Co}/u.test(ch)) return 'private-use character';
  if (/\p{Cs}/u.test(ch)) return 'unpaired surrogate';
  if (/\p{Cn}/u.test(ch)) return 'unassigned code point';
  return 'invisible character';
}

/**
 * "U+043E Cyrillic small letter o" (best effort: script and case; the code point is always right). `ch` is the letter,
 * or the escape the action wrote it as (`\u043e`).
 */
export function confusableTitle(ch: string): string {
  const written = writtenEscape(ch);
  if (written !== null) ch = String.fromCodePoint(written);
  const cp = ch.codePointAt(0) ?? 0;
  const hex = cp.toString(16).toUpperCase().padStart(4, '0');
  const script = CONFUSABLE_SCRIPTS.find(([from, to]) => cp >= from && cp <= to)?.[2] ?? 'Non-ASCII';
  const lower = ch.toLowerCase() === ch && ch.toUpperCase() !== ch;
  const latin = LATIN_LOOKALIKE[cp];
  return `U+${hex} ${script} ${lower ? 'small' : 'capital'} letter${latin ? ` ${latin}` : ''}`.trim();
}

/** The Latin letter a common confusable passes for (Cyrillic and Greek). */
const LATIN_LOOKALIKE: Record<number, string> = {
  0x0430: 'a', 0x0435: 'ie', 0x043e: 'o', 0x0440: 'er', 0x0441: 'es', 0x0443: 'u', 0x0445: 'ha', 0x0456: 'i',
  0x0410: 'A', 0x0412: 'VE', 0x0415: 'IE', 0x041a: 'KA', 0x041c: 'EM', 0x041d: 'EN', 0x041e: 'O', 0x0420: 'ER',
  0x0421: 'ES', 0x0422: 'TE', 0x0425: 'HA', 0x03bf: 'omicron', 0x039f: 'OMICRON', 0x03b1: 'alpha', 0x0391: 'ALPHA',
};

/** `‹U+202E›`, as `ActionInspector` writes an escape (`%04X`: at least four hex digits, six for a tag character). */
export function escapeOf(cp: number): string {
  return `‹U+${cp.toString(16).toUpperCase().padStart(4, '0')}›`;
}

// The general categories the server reads with `Character.getType`: control, format, line and paragraph separator,
// unassigned, private use and surrogate. Which code points are assigned follows the Unicode version of each runtime.
const INVISIBLE_CATEGORY = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cn}\p{Co}\p{Cs}]/u;
const SPACE_SEPARATOR = /\p{Zs}/u;
const LETTER = /\p{L}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;
const MARK = /\p{M}/u;
const OTHER_SYMBOL = /\p{So}/u;

/** Unicode's Default_Ignorable_Code_Point, drawn as nothing: the ranges of `ActionInspector.defaultIgnorable()`. */
function defaultIgnorable(cp: number): boolean {
  return (
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    (cp >= 0x115f && cp <= 0x1160) ||
    (cp >= 0x17b4 && cp <= 0x17b5) ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff0 && cp <= 0xfff8) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe0fff)
  );
}

/**
 * Whether a person can't see `cp`: the mirror of the server's `ActionInspector.invisible(cp)` — control, format, line
 * and paragraph separator characters (tab, bidi controls, zero-width, BOM), every space but U+0020 (no-break and
 * narrow spaces), unassigned, private-use and surrogate code points, every default-ignorable code point (the soft
 * hyphen, the combining grapheme joiner, variation selectors, tag characters, the Hangul fillers) and the blank
 * braille pattern. Only `\n` is a line break, never escaped.
 */
export function isInvisible(cp: number): boolean {
  if (cp === 0x0a) return false;
  const ch = String.fromCodePoint(cp);
  return INVISIBLE_CATEGORY.test(ch) || (SPACE_SEPARATOR.test(ch) && cp !== 0x20) || defaultIgnorable(cp) || cp === 0x2800;
}

/** A combining mark (nonspacing, enclosing or spacing): it is drawn on the character before it. */
function isMark(cp: number): boolean {
  return MARK.test(String.fromCodePoint(cp));
}

/**
 * {@link isInvisible}, and a combining mark with no letter or digit to sit on, as the server's
 * `ActionInspector.invisible(cp, base)` has it: after a space, a quote or `#` it draws next to nothing. A text or
 * emoji presentation selector (U+FE0E, U+FE0F) right after a symbol only picks how the symbol is drawn. `base` is the
 * last code point before `cp` that is not a combining mark, -1 at the start of the text.
 */
export function isHidden(cp: number, base: number): boolean {
  if (cp === 0xfe0e || cp === 0xfe0f) return base < 0 || !OTHER_SYMBOL.test(String.fromCodePoint(base));
  return isInvisible(cp) || (isMark(cp) && (base < 0 || !LETTER_OR_DIGIT.test(String.fromCodePoint(base))));
}

/** A non-ASCII letter (`Character.isLetter(cp) && cp > 0x7f` on the server): it can pass for a Latin one. */
export function isConfusable(cp: number): boolean {
  return cp > 0x7f && LETTER.test(String.fromCodePoint(cp));
}

/**
 * Segments a text the server didn't segment (a diff line of a client config, a request's one-line summary) with the
 * inspector's rules, so nothing hides there either: invisible characters and trailing spaces become `‹U+XXXX›`
 * escapes, every non-ASCII letter is a `confusable`, the rest is text. The server doesn't box a letter inside a string
 * literal; without the whole action the UI can't tell a literal, so it boxes every one — which can only add marks,
 * never hide one. `\r` right before `\n` is part of the line break, as on the server.
 */
export function inspectPlain(text: string): ActionSegment[] {
  return segmented(text, true);
}

/**
 * Segments a whole text that is data rather than an action: a result, a log, an error or a snippet that a code block
 * shows as plain text. What can't be seen at all or reorders the text becomes an escape, by the same list as
 * {@link inspectPlain}: bidi controls, zero-width and tag characters, control characters, spaces other than U+0020,
 * a combining mark with nothing to sit on. What lays such a text out stays as it is — tabs, spaces at the end of a
 * line — and so do letters of every script, which are ordinary there: a text without hidden characters is shown,
 * and copied, exactly as it is.
 */
export function escapeHidden(text: string): ActionSegment[] {
  return segmented(text, false);
}

/**
 * `action`: the text is (part of) an action, where tabs, trailing spaces and non-ASCII letters are marked too.
 *
 * One pass over the text by code point, with the plain runs cut out of it as they are: a code block hands whole
 * results and logs to it, so nothing is built character by character.
 */
function segmented(text: string, action: boolean): ActionSegment[] {
  const out: ActionSegment[] = [];
  // Where the plain text not yet written out starts.
  let run = 0;
  const flush = (end: number): void => {
    if (end > run) out.push({ t: 'text', v: text.slice(run, end) });
  };
  const mark = (t: 'invisible' | 'confusable', v: string, from: number, to: number): void => {
    flush(from);
    out.push({ t, v });
    run = to;
  };
  // The last code point that is not a combining mark: what a mark after it sits on.
  let base = -1;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i) ?? 0;
    const next = i + (cp > 0xffff ? 2 : 1);
    if (cp > 0x20 && cp < 0x7f) {
      // Printable ASCII, most of any text: never hidden, never a mark.
      base = cp;
      i = next;
      continue;
    }
    if (cp === 0x20) {
      // A run of spaces is read once: it is trailing when only a line break or the end follows (the server's rule).
      let end = i;
      while (end < text.length && text.charCodeAt(end) === 0x20) end++;
      const after = end < text.length ? text.charCodeAt(end) : null;
      if (action && (after === null || after === 0x0a || after === 0x0d)) {
        flush(i);
        for (let k = i; k < end; k++) out.push({ t: 'invisible', v: escapeOf(cp) });
        run = end;
      }
      base = cp;
      i = end;
      continue;
    }
    const lineBreak = cp === 0x0a || (cp === 0x0d && text.charCodeAt(next) === 0x0a);
    const layout = lineBreak || (!action && cp === 0x09);
    if (!layout && isHidden(cp, base)) mark('invisible', escapeOf(cp), i, next);
    else if (action && !lineBreak && isConfusable(cp)) mark('confusable', text.slice(i, next), i, next);
    if (!isMark(cp)) base = cp;
    i = next;
  }
  flush(text.length);
  return out;
}
