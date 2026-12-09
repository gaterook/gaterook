import { Injectable, signal } from '@angular/core';
import type { Run } from '../../core/api/development.api';
import type { DraftAttachment } from './draft-attachments';

class MessageDraftTexts<Key> {
  readonly texts = signal<ReadonlyMap<Key, { text: string }>>(new Map());

  write(item: Key, text: string): void {
    this.texts.update(current => {
      const next = new Map(current);
      if (text) next.set(item, { text });
      else next.delete(item);
      return next;
    });
  }
}

export type ComposerSetting = 'model' | 'effort' | 'mode';

/** Unsent instructions, their settings and grants belong to one run and agent generation in this window. */
export class RunMessageDraft extends MessageDraftTexts<string | null> {
  readonly attachments = signal<readonly DraftAttachment[]>([]);
  readonly sending = signal(false);
  readonly pendingQueueItem = signal<string | null>(null);
  suggestion?: { itemId: string; base: string; answers: Map<number, string>; draft: string };
  private readonly picks = signal<Partial<Record<ComposerSetting, { value: string; saved: Promise<boolean> }>>>({});
  private readonly accepted = signal<Partial<Record<ComposerSetting, { value: string; version: number }>>>({});

  setting(run: Run, field: ComposerSetting): string {
    const pending = this.picks()[field];
    if (pending) return pending.value;
    const saved = this.accepted()[field];
    return saved && saved.version >= run.version ? saved.value : run[field] ?? '';
  }

  pendingSettings(): Promise<boolean>[] {
    return Object.values(this.picks()).map(pick => pick.saved);
  }

  /** Keep picks in order, even if the person leaves this conversation and comes back before a request settles. */
  saveSetting(field: ComposerSetting, value: string, save: () => Promise<Run | null>): void {
    const saved = Promise.all(this.pendingSettings()).then(save).then(run => {
      if (run) this.accepted.update(settings => ({ ...settings, [field]: { value, version: run.version } }));
      return !!run;
    }).finally(() => {
      this.picks.update(picks => {
        if (picks[field]?.saved !== saved) return picks;
        const next = { ...picks };
        delete next[field];
        return next;
      });
    });
    this.picks.update(picks => ({ ...picks, [field]: { value, saved } }));
  }

  restoreQueued(text: string): void {
    const next = this.texts().get(null)?.text ?? '';
    this.write(null, next.trim() ? text + '\n\n' + next : text);
  }
}

@Injectable({ providedIn: 'root' })
export class RunMessageDrafts {
  /** The initial instructions belong to the tracker connection and issue until the run exists. */
  readonly starts = new MessageDraftTexts<string>();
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
