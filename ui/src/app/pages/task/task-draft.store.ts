import { Injectable, computed, signal } from '@angular/core';
import type { CreatedIssue } from '../../core/api/development.api';
import type { DraftAttachment } from './draft-attachments';
import type { IssueAdfNode } from '../tasks/issue-adf';
import type { IssueEditorDraft } from '../tasks/issue-description';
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

const LIST_ITEM = /^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+\S/;

/** Tracker paragraphs are separated by a blank line. Keep each run of plain-text items in one
 * paragraph with explicit line breaks so even non-sequential numbers and indentation survive. */
export function generatedDescription(text: string): IssueEditorDraft {
  const lines = text.split(/\r\n?|\n/);
  const paragraphs: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const paragraph = [lines[i]];
    paragraphs.push(paragraph);
    if (!LIST_ITEM.test(lines[i])) continue;
    for (let next = i + 1; next < lines.length; next++) {
      if (!lines[next].trim()) continue;
      if (!LIST_ITEM.test(lines[next])) break;
      paragraph.push(lines[next]);
      i = next;
    }
  }
  const content = paragraphs.map(lines => {
    const parts: IssueAdfNode[] = [];
    for (const line of lines) {
      if (parts.length) parts.push({ type: 'hardBreak' });
      if (line) parts.push({ type: 'text', text: line });
    }
    return { type: 'paragraph', content: parts };
  });
  return { document: { type: 'doc', content }, text: paragraphs.flat().join('\n'), images: new Map() };
}

export class TaskPreparation {
  readonly phase = signal<Phase>('new');
  readonly clarifications = signal<readonly { question: string; answer: string }[]>([]);
  readonly question = signal('');
  readonly answer = signal('');
  readonly files;
  readonly summary = signal('');
  readonly generated = signal<IssueEditorDraft | null>(null);
  readonly reviewFields = signal<IssueReviewFields | null>(null);
  readonly description = computed(() => this.reviewFields()?.description ?? this.generated()?.text ?? '');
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
