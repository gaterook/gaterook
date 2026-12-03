import { HandOffPlan, RunItem } from '../../core/api/development.api';

export interface ReviewAction {
  readonly kind: 'test' | 'demo' | 'handoff';
  readonly label: string;
  readonly prompt: string;
  readonly target?: string;
}

export function reviewOf(items: readonly RunItem[], plan: HandOffPlan | null): {
  readonly summary: string; readonly summaryItemId: string | null; readonly actions: readonly ReviewAction[]; readonly generated: boolean;
} {
  const reply = finalReply(items);
  if (reply?.actions) return { summary: reply.summary, summaryItemId: reply.itemId, actions: reply.actions, generated: true };

  const repositories = plan?.repositories?.length ? plan.repositories.filter(repo => repo.changed) : plan ? [plan] : [];
  const targets = [...new Set(repositories.filter(repo => repo.repository && repo.pullRequestVia && repo.pullRequestVia !== 'open')
    .map(repo => repo.baseBranch).filter(Boolean))];
  const handoffLabel = targets.length === 1 ? `Prepare a pull request into ${targets[0]}` : 'Review hand-off options';
  return { summary: reply?.summary ?? '', summaryItemId: reply?.itemId ?? null, generated: false, actions: [
    { kind: 'test', label: 'Test the changes', prompt: 'Identify the tests that cover these changes from the repository instructions and scripts. Run them locally and summarize the results.' },
    { kind: 'demo', label: 'Prepare a walkthrough', prompt: 'Find the local demo or manual verification steps for these changes. Walk me through what to do and what I should see.' },
    { kind: 'handoff', label: handoffLabel, prompt: 'Review the branch, pull request and ticket updates in Hand off.' },
  ] satisfies ReviewAction[] };
}

function finalReply(items: readonly RunItem[]) {
  let laterActivity = false;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === 'user' || item.kind === 'agent-switch') break;
    if (item.kind === 'text') {
      const text = item.payload['text'];
      if (!item.done || typeof text !== 'string' || !text.trim()) break;
      const actions = reportedActions(item.payload['reviewActions']);
      // A provider may send a final plan or tool update after the explicit review reply.
      if (actions || !laterActivity) return { summary: text.trim(), itemId: item.itemId, actions };
      break;
    }
    if (item.kind !== 'usage' && item.kind !== 'notice') laterActivity = true;
  }
  return null;
}

function reportedActions(raw: unknown): ReviewAction[] | null {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const actions: ReviewAction[] = [];
  for (const kind of ['test', 'demo', 'handoff'] as const) {
    const entry = raw.find(item => item?.kind === kind);
    if (!singleLine(entry?.label, 80) || !singleLine(entry.prompt, 900)) return null;
    const target = kind === 'test' ? undefined : entry.target;
    if (target !== undefined && !singleLine(target, 255)) return null;
    actions.push({ kind, label: entry.label.trim(), prompt: entry.prompt.trim(), target });
  }
  return actions;
}

function singleLine(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}
