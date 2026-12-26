/** The longest address of a link. No text in Jira has room for a longer one. */
const LONGEST = 32768;

/** Accepts only absolute HTTP or HTTPS URLs without credentials. */
export function safeWebHref(raw = ''): string | null {
  const address = raw.trim();
  if (address.length > LONGEST || !/^https?:\/\//i.test(address) || !URL.canParse(address))
    return null;
  const { href, hostname, username, password } = new URL(address);
  return hostname && !username && !password ? href : null;
}

/** A part of a text: some of its words, or an address between them. */
export interface TextPart {
  readonly text: string;
  readonly href?: string;
}

// White space, quotes, the brackets of a tag and invisible signs end an address, and so does a backslash, as in a log.
const ADDRESS =
  /(?:(?<![\w/])https?:\/\/|(?<![\w/.@-])www\.(?=[^\s./]+\.[\p{L}\p{N}]))[^\s\p{C}<>"'`\\]+/giu;
// The signs after an address that belong to its sentence. An underscore can end the name of a video or a document.
const LOOSE = /[.,:;!?*~|([{]|[^\P{P}\x20-\x7e]/u;

/** Takes the end of the sentence away from an address, also a bracket that opens before the address. */
function trimmed(address: string) {
  const count = (sign: string) => address.split(sign).length - 1;
  const extra = new Map(
    ['()', '[]', '{}'].map(([open, close]) => [close, count(close) - count(open)]),
  );
  let end = address.length;
  for (; end; end--) {
    const sign = address[end - 1];
    const left = extra.get(sign);
    if (left === undefined ? !LOOSE.test(sign) : left < 1) break;
    if (left) extra.set(sign, left - 1);
  }
  return address.slice(0, end);
}

/** Finds the addresses in a text. Together the parts are the same text. */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let from = 0;
  for (const { 0: found, index } of text.matchAll(ADDRESS)) {
    const address = trimmed(found);
    const href = safeWebHref(/^www/i.test(address) ? 'http://' + address : address);
    if (!href) continue;
    if (index > from) parts.push({ text: text.slice(from, index) });
    parts.push({ text: address, href });
    from = index + address.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

/** Whether the words of a link are only an address. The link then shows where it really leads. */
export const isAddress = (words: string) => /^\s*(?:https?:\/\/|www\.)\S*\s*$/i.test(words);

/** A part of an address. What a link leaves out is still in the page, so a copied text has the whole address. */
export interface AddressPart {
  readonly text: string;
  /** Left out. A sign stands for what was cut, and none for what says nothing. */
  readonly out?: 'cut' | 'quiet';
}

/** An address up to this length shows whole. */
const WHOLE = 60;
/** The most of its last part, which is often a title. */
const PAGE = 40;
/** The most that can follow the page without a cut, like the line of a file. */
const REST = 12;

/** Letters of other alphabets show as such. The other codes stay, or the address would lead elsewhere. */
const readable = (href: string) =>
  href.replace(/(?:%[89a-f][\da-f])+/gi, (code) => {
    try {
      const text = decodeURIComponent(code);
      return /^[\p{L}\p{M}\p{N}]+$/u.test(text) ? text : code;
    } catch {
      return code;
    }
  });

/**
 * What a link shows of its address: the site and the page. The site is always whole, so none can pass for another one.
 * `key` names the ticket that the address leads to and says more than both.
 */
export function addressParts(href: string, key = ''): AddressPart[] {
  const address = readable(href);
  const parts: AddressPart[] = [];
  let at = 0;
  const upTo = (end: number, out?: AddressPart['out']) => {
    if (end <= at) return;
    parts.push({ text: address.slice(at, end), out });
    at = end;
  };
  const ticket = key ? address.indexOf(key) : -1;
  if (ticket >= 0) {
    upTo(ticket, 'quiet');
    upTo(ticket + key.length);
    upTo(address.length, 'quiet');
    return parts;
  }

  const start = /^https?:\/\/(?:www\.)?/i.exec(address)?.[0].length ?? 0;
  upTo(start, 'quiet');
  const bare = address.endsWith('/') ? address.length - 1 : address.length;
  if (bare - start <= WHOLE) {
    upTo(bare);
    upTo(address.length, 'quiet');
    return parts;
  }
  const place = address.split(/\/?(?:[?#]|$)/, 1)[0];
  const site = address.indexOf('/', start);
  const page = place.lastIndexOf('/');
  const end = page < start ? place.length : Math.min(place.length, page + 1 + PAGE);
  if (end - start > WHOLE && site < page) {
    // As many folders as fit stay before the page.
    upTo(Math.max(site, place.lastIndexOf('/', start + WHOLE - (end - page) - 2)) + 1);
    upTo(page, 'cut');
  }
  upTo(end);
  const few = end === place.length && address.length - end <= REST;
  upTo(address.length, few ? undefined : 'cut');
  return parts;
}
