import { RunItem } from '../../core/api/development.api';

/** Keep ticket text, paths and agent output out of the person's draft. The agent has the run context. */
export function reviewPrompt(changed: boolean): string {
  const scope = changed
    ? 'Compare the issue with the current changes across all repositories. Start with the biggest risk and cite relevant files and lines.'
    : 'Compare the issue with the available evidence in this conversation and workspace. Explain what I can verify even without a diff.';
  return 'Walk me through reviewing this task in chat. ' + scope +
    ' Give me a short checklist with steps and expected results, including an edge case.' +
    ' Prefer local checks and explain when staging is needed. Separate verified results from gaps.' +
    ' Keep this read-only. Do not edit, merge, publish or deploy.';
}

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
