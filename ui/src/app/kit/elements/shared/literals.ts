/** A run of text, or a literal (tool, connection, slug) the kit sets in `gw-code` / mono. */
export interface TextPart {
  readonly text: string;
  readonly code: boolean;
}

/**
 * Splits a sentence of the core ("sql_query reads dev-db") into text and the literals it names, so the template can
 * set the literals in code without parsing markup: `literalParts("sql_query reads dev-db", ["sql_query", "dev-db"])`.
 * Longer literals win where they overlap; matches are whole words of [A-Za-z0-9_.-].
 */
export function literalParts(text: string, literals: readonly (string | null | undefined)[]): TextPart[] {
  const names = [...new Set(literals.filter((l): l is string => !!l))].sort((a, b) => b.length - a.length);
  if (!names.length) return [{ text, code: false }];
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?<![A-Za-z0-9_.-])(${escaped.join('|')})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'g');
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) parts.push({ text: text.slice(last, at), code: false });
    parts.push({ text: m[0], code: true });
    last = at + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), code: false });
  return parts;
}
