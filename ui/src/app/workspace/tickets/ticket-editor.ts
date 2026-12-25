export const formats = [
  ['Heading', 'heading-3'],
  ['Bold', 'bold'],
  ['Italic', 'italic'],
  ['Strikethrough', 'strikethrough'],
  ['Inline code', 'code'],
  ['Code block', 'file-code'],
  ['Quote', 'text-quote'],
  ['Info panel', 'info'],
  ['Bulleted list', 'list'],
  ['Numbered list', 'list-ordered'],
  ['Task list', 'square-check'],
  ['Link', 'link'],
] as const;
export type Format = (typeof formats)[number][1];

/** Work on literal text. Formatting produces Markdown (converted to ADF for Jira) and never imports HTML. */
export function formatted(kind: Format, text: string, href: string) {
  switch (kind) {
    case 'heading-3':
      return '### ' + text;
    case 'bold':
      return '**' + text + '**';
    case 'italic':
      return '*' + text + '*';
    case 'strikethrough':
      return '~~' + text + '~~';
    case 'code': {
      const marker = String.fromCharCode(96);
      const n = Math.max(0, ...(text.match(/\x60+/g) ?? []).map((s) => s.length)) + 1;
      return marker.repeat(n) + text + marker.repeat(n);
    }
    case 'file-code': {
      const fence = text.includes('```') ? '````' : '```';
      return `${fence}\n${text}\n${fence}`;
    }
    case 'text-quote':
      return text
        .split('\n')
        .map((line) => '> ' + line)
        .join('\n');
    case 'info':
      return (
        '> [!INFO]\n' +
        text
          .split('\n')
          .map((line) => '> ' + line)
          .join('\n')
      );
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
    case 'square-check':
      return text
        .split('\n')
        .map((line) => '- [ ] ' + line)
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

/** Formats an inline media reference for a Jira attachment. */
export function mediaMarkdown(id: string, name: string) {
  const safeName = name.replaceAll('[', '\\[').replaceAll(']', '\\]').replaceAll('\n', ' ');
  return `![${safeName}](attachment:${id})`;
}
