import { describe, expect, it } from 'vitest';
import { addressParts, isAddress, safeWebHref, textParts } from './address';

describe('Addresses in a text', () => {
  const found = (text: string) => textParts(text).flatMap(({ text, href }) => (href ? text : []));

  it.each([
    ['A link: https://example.org/a.', ['https://example.org/a']],
    [
      '(https://example.org/a), “http://localhost:4200/b?c=1”!',
      ['https://example.org/a', 'http://localhost:4200/b?c=1'],
    ],
    [
      'Watch https://video.example.org/dQw4w9WgXc_, then stop',
      ['https://video.example.org/dQw4w9WgXc_'],
    ],
    // A bracket belongs to the address when it opens there.
    [
      'See https://example.org/Foo_(bar), (https://example.org/b(c)d)',
      ['https://example.org/Foo_(bar)', 'https://example.org/b(c)d'],
    ],
    [
      'https://example.org/lab?q=%22(title:(a%20OR%20b)%20AND%20[c])%22&page=0',
      ['https://example.org/lab?q=%22(title:(a%20OR%20b)%20AND%20[c])%22&page=0'],
    ],
    [
      '[Spec](https://example.org/a) [Spec|https://example.org/b] https://example.org/{id}/c',
      ['https://example.org/a', 'https://example.org/b', 'https://example.org/{id}/c'],
    ],
    [
      `{"url":"https://example.org/a","b":1} 'https://example.org/b','https://example.org/c' \`https://example.org/d\``,
      [
        'https://example.org/a',
        'https://example.org/b',
        'https://example.org/c',
        'https://example.org/d',
      ],
    ],
    [
      'log https://example.org/a\\nnext https://example.org/in/<name>',
      ['https://example.org/a', 'https://example.org/in/'],
    ],
    [
      'Смотри https://ru.example.org/wiki/Ссылка, потом «https://example.org/b»…',
      ['https://ru.example.org/wiki/Ссылка', 'https://example.org/b'],
    ],
    // An invisible sign cannot hide in an address.
    [
      'https://example.org/a\u200b\u202ehttps://example.org/b',
      ['https://example.org/a', 'https://example.org/b'],
    ],
    ['www.example.org/a and WWW.Example.org', ['www.example.org/a', 'WWW.Example.org']],
    ['no www.example, a@www.example.org, xhttps://example.org, https:// or https://...', []],
    ['https://name:secret@example.org/a javascript:alert(1) ftp://example.org', []],
  ])('finds the ones in %j', (text, addresses) => {
    expect(found(text)).toEqual(addresses);
    expect(
      textParts(text)
        .map((part) => part.text)
        .join(''),
    ).toBe(text);
  });

  it('leads to the whole address, also without its scheme and with other letters', () => {
    const hrefs = textParts('www.example.org/a https://example.org/ы').flatMap(
      ({ href }) => href ?? [],
    );
    expect(hrefs).toEqual(['http://www.example.org/a', 'https://example.org/%D1%8B']);
  });

  it('reads a long line of signs at once', () => {
    const start = performance.now();
    for (const sign of [')', '(', '.', 'https://', 'www.'])
      textParts('https://a.b/' + sign.repeat(200_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('accepts only what a browser can open without a password', () => {
    expect(safeWebHref(' HTTPS://Example.org/a ')).toBe('https://example.org/a');
    expect(safeWebHref('https://example.org/?q=' + 'a'.repeat(8000))).toHaveLength(8023);
    for (const address of [
      '',
      '/a',
      'mailto:a@example.org',
      'https://a:b@example.org',
      'https://',
      'https://example.org/' + 'a'.repeat(32768),
    ])
      expect(safeWebHref(address)).toBeNull();
    expect(isAddress(' https://example.org/a ')).toBe(true);
    expect(isAddress('the page https://example.org/a')).toBe(false);
  });
});

describe('The short form of an address', () => {
  const shown = (href: string, key?: string) =>
    addressParts(href, key)
      .map(({ text, out }) => (out === 'cut' ? '…' : out ? '' : text))
      .join('');

  it.each([
    ['https://example.org/', 'example.org'],
    ['http://www.example.org/a/b/', 'example.org/a/b'],
    ['http://localhost:4200/tasks?view=mine', 'localhost:4200/tasks?view=mine'],
    // What follows the page goes first, then the folders before it.
    [
      'https://dev.example.org/lab?query=%22(title:(a%20OR%20b))%22&page=0&tab=949145a3883d88',
      'dev.example.org/lab…',
    ],
    [
      'https://code.example.org/acme/shop/blob/develop/ui/src/app/workspace/tickets/tickets-store.ts',
      'code.example.org/acme/shop/blob/develop/…/tickets-store.ts',
    ],
    [
      'https://code.example.org/acme/shop/blob/develop/ui/src/app/workspace/tickets/tickets-store.ts#L839',
      'code.example.org/acme/shop/blob/develop/…/tickets-store.ts#L839',
    ],
    [
      'https://example.org/news/' + 'a-long-title-'.repeat(8),
      'example.org/news/a-long-title-a-long-title-a-long-title-a…',
    ],
    ['https://example.org/?token=' + 'a'.repeat(80), 'example.org…'],
    [
      'https://ru.example.org/wiki/%D0%A1%D1%81%D1%8B%D0%BB%D0%BA%D0%B0_%2F%20',
      'ru.example.org/wiki/Ссылка_%2F%20',
    ],
  ])('of %s is %s', (href, label) => expect(shown(href)).toBe(label));

  it('has the site in full, so none can pass for another one', () => {
    const site = 'login.example.org.'.repeat(6) + 'evil.example';
    expect(shown(`https://${site}/a/b/c?d=1`)).toMatch(
      new RegExp('^' + site.replaceAll('.', '\\.') + '/…'),
    );
    expect(shown(`https://${site}?d=${'1'.repeat(80)}`)).toBe(site + '…');
  });

  it('is the key of a ticket when the address leads to one', () => {
    expect(shown('https://example.atlassian.net/browse/PAY-9?focusedCommentId=7', 'PAY-9')).toBe(
      'PAY-9',
    );
    expect(shown('https://example.atlassian.net/jira/boards/1?selectedIssue=PAY-9', 'PAY-9')).toBe(
      'PAY-9',
    );
  });

  it('leaves the rest of the address in the page', () => {
    for (const href of ['https://www.example.org/', 'https://example.org/a/b?c=' + 'd'.repeat(90)])
      expect(
        addressParts(href)
          .map((part) => part.text)
          .join(''),
      ).toBe(href);
  });
});
