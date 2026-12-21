export const formats = [
  ['Heading', 'heading-3'],
  ['Bold', 'bold'],
  ['Italic', 'italic'],
  ['Inline code', 'code'],
  ['Bulleted list', 'list'],
  ['Numbered list', 'list-ordered'],
  ['Link', 'link'],
] as const;
export type Format = (typeof formats)[number][1];

/** Work on literal text. Formatting produces GitHub Markdown and never imports HTML. */
export function formatted(kind: Format, text: string, href: string) {
  switch (kind) {
    case 'heading-3':
      return '### ' + text;
    case 'bold':
      return '**' + text + '**';
    case 'italic':
      return '*' + text + '*';
    case 'code': {
      const marker = String.fromCharCode(96);
      const n = Math.max(0, ...(text.match(/\x60+/g) ?? []).map((s) => s.length)) + 1;
      return marker.repeat(n) + text + marker.repeat(n);
    }
    case 'list':
      return text
        .split('\n')
        .map((line) => '- ' + line)
        .join('\n');
    case 'list-ordered':
      return text
        .split('\n')
        .map((line, n) => n + 1 + '. ' + line)
        .join('\n');
    case 'link': {
      const url = URL.canParse(href) ? new URL(href) : undefined;
      if (!url || !/^https?:\/\//i.test(href) || url.username || url.password) return '';
      return (
        '[' +
        (text || url.hostname).replaceAll('\\', '\\\\').replaceAll(']', '\\]') +
        '](<' +
        url.href +
        '>)'
      );
    }
  }
}
