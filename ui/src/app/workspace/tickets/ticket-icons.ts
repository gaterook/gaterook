import { workspaceIcons } from '../icons';

export const ticketIcons = workspaceIcons();

/** The types of a ticket that have an icon of their own. */
export const typeIcons: Readonly<Record<string, string>> = { Task: 'square-check', Bug: 'bug', Story: 'bookmark' };

/** The first letters of a name. A login without spaces has its parts between other signs. */
export function initials(name: string) {
  const words = name.trim().split(/\s+/);
  return (words.length > 1 ? words : words[0].split(/[-._]+/))
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => Array.from(s)[0])
    .join('')
    .toUpperCase();
}

export function personTone(name: string) {
  if (name === 'You') return 'studio-person-brand';
  // Use a stable palette across trackers, independently of the sort order.
  let hash = 2166136261;
  for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619) >>> 0;
  return 'studio-person-' + ['info', 'dev', 'stage'][hash % 3];
}
