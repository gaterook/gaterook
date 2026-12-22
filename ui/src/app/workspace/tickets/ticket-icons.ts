import { workspaceIcons } from '../icons';

export const ticketIcons = workspaceIcons();

export function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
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
