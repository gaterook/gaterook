import {
  ChangeDetectionStrategy, Component, ElementRef, afterRenderEffect, effect, inject, input, output, untracked, viewChild,
} from '@angular/core';
import { DevelopmentApi } from '../../core/api/development.api';
import { GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { base64Bytes, issueImageLimit } from '../tasks/issue-image-limits';
import { problem } from '../tasks/trackers.data';
import { DraftAttachment, GwDraftAttachments, draftImages, taskFileHint } from './draft-attachments';
import { generatedDescription, TaskPreparation } from './task-draft.store';

/** The request and its clarification turns occupy the same dialog as the final ticket fields. */
@Component({
  selector: 'form[gwTaskDraft]',
  imports: [GwIcon, GwDialogClose, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './task-draft.html',
  host: { '(submit)': 'answer(draft(), $event)' },
  styles: '.draft-text { white-space: pre-wrap; overflow-wrap: anywhere; }',
})
export class GwTaskDraft {
  private readonly api = inject(DevelopmentApi);
  readonly draft = input.required<TaskPreparation>();
  readonly readyForReview = output<void>();
  protected readonly fileHint = taskFileHint;
  private readonly reply = viewChild<ElementRef<HTMLTextAreaElement>>('reply');
  private readonly status = viewChild<ElementRef<HTMLElement>>('status');

  constructor() {
    afterRenderEffect(() => (this.reply() ?? this.status())?.nativeElement.focus());
    effect(() => {
      const draft = this.draft();
      const phase = draft.phase();
      untracked(() => {
        if (phase === 'new') void this.generate(draft);
        if (phase === 'generated') this.readyForReview.emit();
      });
    });
  }

  protected async generate(draft: TaskPreparation): Promise<void> {
    if (draft.phase() !== 'new' && draft.phase() !== 'draft-error' && draft.phase() !== 'question') return;
    draft.phase.set('drafting');
    draft.error.set(null);
    const { prompt, agent, accountId } = draft.input;
    const images = draftImages(draft.files());
    const limit = issueImageLimit(images.map(image => base64Bytes(image.data)));
    if (limit) {
      draft.error.set({ title: 'Review the task attachments', detail: limit + ' Remove an image and try again.' });
      draft.phase.set('draft-error');
      return;
    }
    try {
      const result = await this.api.draftIssue({
        prompt, agent, accountId, clarifications: draft.clarifications(), images,
      });
      if ('question' in result) {
        if (draft.clarifications().length >= 3 || !result.question.trim()) throw new Error('The agent did not return a ticket draft.');
        draft.question.set(result.question);
        draft.phase.set('question');
      } else {
        draft.question.set('');
        draft.summary.set(result.summary);
        draft.generated.set(generatedDescription(result.description));
        draft.phase.set('generated');
      }
    } catch (err) {
      draft.error.set(problem(err, 'The agent couldn’t prepare the task'));
      draft.phase.set('draft-error');
    }
  }

  protected answerKey(draft: TaskPreparation, event: KeyboardEvent): void {
    if (event.key !== 'Enter' || !event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
        || event.isComposing || event.defaultPrevented) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    this.answer(draft, event);
  }

  protected answer(draft: TaskPreparation, event: Event): void {
    event.preventDefault();
    const answer = draft.answer().trim();
    if (draft.phase() !== 'question' || !answer || answer.length > 4000) return;
    draft.clarifications.update(turns => [...turns, { question: draft.question(), answer }]);
    draft.answer.set('');
    void this.generate(draft);
  }

  protected remove(file: DraftAttachment): void {
    this.draft().files.update(files => files.filter(item => item !== file));
  }
}
