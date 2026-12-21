import {
  LucideBold,
  LucideCalendarDays,
  LucideChevronsDownUp,
  LucideCode,
  LucideHeading3,
  LucideImagePlus,
  LucideItalic,
  LucideListOrdered,
  LucideLoader,
  LucideTicketPlus,
  provideLucideIcons,
} from '@lucide/angular';
import { KIT_ICONS } from '../../kit/icons.generated';

export const ticketIcons = provideLucideIcons(
  ...KIT_ICONS,
  LucideBold.icon,
  LucideCalendarDays.icon,
  LucideChevronsDownUp.icon,
  LucideCode.icon,
  LucideHeading3.icon,
  LucideImagePlus.icon,
  LucideItalic.icon,
  LucideListOrdered.icon,
  LucideLoader.icon,
  LucideTicketPlus.icon,
);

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
