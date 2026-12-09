import { Injectable, signal } from '@angular/core';
import type { Run } from '../../core/api/development.api';
import type { DraftAttachment } from './draft-attachments';

/** Unsent instructions and grants stay in this window and belong to one run and agent generation. */
export class RunMessageDraft {
  readonly texts = signal<ReadonlyMap<string | null, { text: string }>>(new Map());
  readonly attachments = signal<readonly DraftAttachment[]>([]);
  readonly sending = signal(false);
  readonly pendingQueueItem = signal<string | null>(null);
  suggestion?: { itemId: string; base: string; answers: Map<number, string>; draft: string };

  write(item: string | null, text: string): void {
    this.texts.update(current => {
      const next = new Map(current);
      if (text) next.set(item, { text });
      else next.delete(item);
      return next;
    });
  }

  restoreQueued(text: string): void {
    const next = this.texts().get(null)?.text ?? '';
    this.write(null, next.trim() ? text + '\n\n' + next : text);
  }
}

@Injectable({ providedIn: 'root' })
export class RunMessageDrafts {
  private readonly byRun = new Map<string, { generation: number; draft: RunMessageDraft }>();

  for(run: Run): RunMessageDraft {
    const generation = run.agentGeneration ?? 0;
    const saved = this.byRun.get(run.id);
    if (saved?.generation === generation) return saved.draft;
    const draft = new RunMessageDraft();
    if (!saved || generation > saved.generation) this.byRun.set(run.id, { generation, draft });
    return draft;
  }
}
