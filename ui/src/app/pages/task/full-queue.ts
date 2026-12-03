import { DestroyRef, effect, inject, linkedSignal } from '@angular/core';
import { DevelopmentApi, QueuedMessage, Run } from '../../core/api/development.api';

function sameRecipient(a: Run | null, b: Run | null): boolean {
  return !!a && !!b && a.id === b.id && (a.agentGeneration ?? 0) === (b.agentGeneration ?? 0);
}

/** Queue membership comes from the current run. A previous detail read can supply its full masked text. */
function withFullText(queue: readonly QueuedMessage[], known: readonly QueuedMessage[]): readonly QueuedMessage[] {
  if (!known.length) return queue;
  const messages = queue.map(message => {
    if (!message.truncated) return message;
    const full = known.find(m => m.id === message.id && !m.truncated);
    return full ? { ...message, text: full.text, truncated: false } : message;
  });
  return messages.some((message, i) => message !== queue[i]) ? messages : queue;
}

/** Only the open conversation reads the full text of messages shortened in the run list. */
export function fullQueue(run: () => Run | null) {
  const api = inject(DevelopmentApi);
  const destroy = inject(DestroyRef);
  const queue = linkedSignal<Run | null, readonly QueuedMessage[]>({
    source: run,
    computation: (current, previous) => withFullText(
      current?.queue ?? [],
      previous && sameRecipient(previous.source, current) ? previous.value : [],
    ),
  });
  const reading = new Set<string>();
  effect(() => {
    const current = run();
    const missing = queue().filter(m => m.truncated).map(m => m.id);
    if (!current || !missing.length) return;
    const key = JSON.stringify([current.id, current.agentGeneration ?? 0, ...missing]);
    if (reading.has(key)) return;
    reading.add(key);
    void api.run(current.id).then(detail => {
      if (!destroy.destroyed && sameRecipient(current, run()) && sameRecipient(detail, current)) {
        queue.update(messages => withFullText(messages, detail.queue ?? []));
      }
    }).catch(() => {
      // Keep the preview. The next run list refresh retries the detail read.
    }).finally(() => reading.delete(key));
  });
  return queue.asReadonly();
}
