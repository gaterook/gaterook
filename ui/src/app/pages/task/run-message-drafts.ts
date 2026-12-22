import { Injectable, signal } from '@angular/core';
import type { PullMode, Run, RunMode } from '../../core/api/development.api';
import type { DraftAttachment } from './draft-attachments';
import type { ChatQuestions } from './task.data';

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

type NativeMode = 'ultraMode' | 'fastMode';
/** Settings a person changes together. The core takes all of them or none. */
export interface SettingsChange {
  readonly model?: string;
  readonly effort?: string;
  readonly mode?: RunMode;
  readonly ultraMode?: boolean;
  readonly fastMode?: boolean;
}
export type ComposerSetting = keyof SettingsChange;

/** Answers stay with their question positions, even when two questions have the same title. */
export interface ChatAnswerStep {
  readonly from: ChatQuestions;
  readonly index: number;
  readonly answers: readonly { text: string; custom: boolean }[];
}

/** Unsent instructions, their settings and grants belong to one run and agent generation in this window. */
export class RunMessageDraft extends MessageDraftTexts<string | null> {
  readonly attachments = signal<readonly DraftAttachment[]>([]);
  readonly sending = signal(false);
  /** A delivered choice must not be sent twice while the conversation is catching up. */
  readonly answeredChatItem = signal<string | null>(null);
  /** A PR request can finish while another task is in view. Keep it until GitHub answers for this tree. */
  readonly pendingPulls = new Map<string, { mode: PullMode; tree: string }>();
  /** Dismissal is local to this task in this window. It never closes the pull request. */
  readonly dismissedPulls = signal<ReadonlySet<string>>(new Set());
  readonly pendingQueueItem = signal<string | null>(null);
  readonly chatStep = signal<ChatAnswerStep | null>(null);
  private readonly picks = signal<Partial<Record<ComposerSetting, { value: string | boolean; saved: Promise<boolean> }>>>({});
  private readonly accepted = signal<Partial<Record<ComposerSetting, { value: string | boolean; version: number }>>>({});

  setting(run: Run, field: NativeMode): boolean | null;
  setting(run: Run, field: Exclude<ComposerSetting, NativeMode>): string;
  setting(run: Run, field: ComposerSetting): boolean | string | null;
  setting(run: Run, field: ComposerSetting): boolean | string | null {
    const pending = this.picks()[field];
    if (pending) return pending.value;
    const saved = this.accepted()[field];
    return saved && saved.version >= run.version ? saved.value : run[field] ?? (field === 'ultraMode' || field === 'fastMode' ? null : '');
  }

  pendingSettings(): Promise<boolean>[] {
    return Object.values(this.picks()).map(pick => pick.saved);
  }

  /** Keep picks in order, even if the person leaves this conversation and comes back before a request settles. */
  saveSettings(change: SettingsChange, save: () => Promise<Run | null>): void {
    const values = Object.entries(change) as [ComposerSetting, string | boolean][];
    const saved = Promise.all(this.pendingSettings()).then(save).then(run => {
      if (run) this.accepted.update(settings => {
        const next = { ...settings };
        for (const [field, value] of values) next[field] = { value, version: run.version };
        if (change.model !== undefined) {
          for (const mode of ['ultraMode', 'fastMode'] as const) {
            if (typeof run[mode] === 'boolean') next[mode] = { value: run[mode], version: run.version };
          }
        }
        return next;
      });
      return !!run;
    }).finally(() => {
      // A later pick of the same setting is still on its way.
      this.picks.update(picks => Object.fromEntries(Object.entries(picks).filter(([, pick]) => pick.saved !== saved)));
    });
    this.picks.update(picks => ({ ...picks, ...Object.fromEntries(values.map(([field, value]) => [field, { value, saved }])) }));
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
