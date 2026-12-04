import { Injectable, computed, signal } from '@angular/core';
import type { CreatedIssue } from '../../core/api/development.api';
import type { DraftAttachment } from './draft-attachments';
import type { IssueReviewFields } from '../tasks/new-issue';

export interface TaskDraftInput {
  readonly connection: string;
  readonly scope: string;
  readonly projectLabel: string;
  readonly prompt: string;
  readonly agent: string;
  readonly accountId: string;
  readonly agentLabel: string;
  readonly files: readonly DraftAttachment[];
  readonly publishImages: boolean;
}

type Phase = 'new' | 'drafting' | 'question' | 'draft-error' | 'generated' | 'review' | 'creating' | 'opening' | 'created';

export class TaskPreparation {
  readonly phase = signal<Phase>('new');
  readonly clarifications = signal<readonly { question: string; answer: string }[]>([]);
  readonly question = signal('');
  readonly answer = signal('');
  readonly files;
  readonly summary = signal('');
  readonly description = signal('');
  readonly reviewFields = signal<IssueReviewFields | null>(null);
  readonly issue = signal<CreatedIssue['ref'] | null>(null);
  readonly error = signal<{ title: string; detail: string } | null>(null);

  constructor(readonly input: TaskDraftInput) {
    this.files = signal(input.files);
  }
}

/** The current request stays in this window while its author and the drafting agent refine it. */
@Injectable({ providedIn: 'root' })
export class TaskDraftStore {
  readonly current = signal<TaskDraftInput | null>(null);

  /** A return to the page rejoins any request in flight, including creation in the tracker. */
  readonly progress = computed(() => {
    const input = this.current();
    return input ? new TaskPreparation(input) : null;
  });

  clear(): void {
    this.current.set(null);
  }
}
