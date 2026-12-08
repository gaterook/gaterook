import { RunItem } from '../../core/api/development.api';

/** The reply that ended the latest turn, if its agent supplied one. */
export function finalReply(items: readonly RunItem[]): RunItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'user' || item.kind === 'agent-switch') return null;
    if (item.kind === 'text') {
      const text = item.payload['text'];
      return item.done && typeof text === 'string' && text.trim() ? item : null;
    }
    if (!['usage', 'notice', 'plan'].includes(item.kind)) return null;
  }
  return null;
}
