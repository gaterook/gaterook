import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, Injector, ViewContainerRef, afterNextRender, afterRenderEffect, effect, inject, signal,
  untracked, viewChild,
} from '@angular/core';
import { NavigationStart, Router, RouterLink } from '@angular/router';
import { CreatedIssue, DevelopmentApi } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { base64Bytes, issueImageLimit } from '../tasks/issue-image-limits';
import type { IssueReviewFields } from '../tasks/new-issue';
import { problem } from '../tasks/trackers.data';
import { DraftAttachment, GwDraftAttachments, draftImages, taskFileHint } from './draft-attachments';
import { generatedDescription, TaskPreparation, TaskDraftStore } from './task-draft.store';

@Component({
  selector: 'gw-task-draft-page',
  imports: [RouterLink, GwIcon, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page gw-page--narrow' },
  templateUrl: './task-draft.page.html',
  styles: '.draft-text { white-space: pre-wrap; overflow-wrap: anywhere; }',
})
export class TaskDraftPage {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(TaskDraftStore);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly owner = inject(DestroyRef);
  private readonly dialogHost = viewChild.required('dialogHost', { read: ViewContainerRef });
  protected readonly current = this.store.progress;
  protected readonly fileHint = taskFileHint;
  private readonly reply = viewChild<ElementRef<HTMLTextAreaElement>>('reply');
  private readonly reviewButton = viewChild<ElementRef<HTMLButtonElement>>('reviewButton');
  protected readonly dialogOpen = signal(false);

  constructor() {
    afterRenderEffect(() => this.reply()?.nativeElement.focus());
    effect(() => {
      const draft = this.current();
      if (!draft) return;
      const phase = draft.phase();
      untracked(() => {
        if (phase === 'new') void this.generate(draft);
        if (phase === 'generated') void this.review(draft);
        if (phase === 'opening') void this.openTask(draft);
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

  protected async review(draft: TaskPreparation, opener: HTMLElement | null = null): Promise<void> {
    if (this.dialogOpen() || (draft.phase() !== 'review' && draft.phase() !== 'generated')) return;
    draft.phase.set('review');
    this.dialogOpen.set(true);
    try {
      const { GwNewIssue, issueCreationError } = await import('../tasks/new-issue');
      if (this.owner.destroyed || draft !== this.current()) return;
      const dialog = this.dialogHost().createComponent(GwNewIssue);
      const save = (fields: IssueReviewFields | null) => {
        if (!fields || draft.issue()) return;
        draft.reviewFields.set(fields);
        draft.summary.set(fields.summary);
        draft.files.set(fields.files);
      };
      const leaving = this.router.events.subscribe(event => {
        if (event instanceof NavigationStart && draft.phase() === 'review') save(dialog.instance.snapshot());
      });
      dialog.onDestroy(() => leaving.unsubscribe());
      dialog.instance.closed.subscribe(fields => {
        save(fields);
        this.dialogOpen.set(false);
        dialog.destroy();
        if (draft.phase() === 'review') {
          afterNextRender(() => this.reviewButton()?.nativeElement.focus(), { injector: this.injector });
        }
      });
      dialog.instance.publishing.subscribe(request => {
        save(dialog.instance.snapshot());
        draft.phase.set('creating');
        draft.error.set(null);
        void request.then(made => this.created(draft, made), err => {
          draft.error.set(issueCreationError(err));
          draft.phase.set('review');
        });
      });
      dialog.changeDetectorRef.detectChanges();
      const edits = draft.reviewFields();
      const opened = dialog.instance.open(opener, edits?.connection ?? draft.input.connection, {
        scope: edits?.scope ?? draft.input.scope, summary: draft.summary(), description: draft.description(), files: draft.files(),
        editor: draft.generated(),
      }, edits);
      if (!opened) {
        dialog.destroy();
        this.dialogOpen.set(false);
        draft.error.set({ title: 'No ticket system is available', detail: 'Connect a ticket system, then review the ticket again.' });
      }
    } catch (err) {
      this.dialogOpen.set(false);
      draft.error.set(problem(err, 'The ticket form didn’t open'));
    }
  }

  protected remove(draft: TaskPreparation, file: DraftAttachment): void {
    draft.files.update(files => files.filter(item => item !== file));
  }

  private created(draft: TaskPreparation, made: CreatedIssue): void {
    draft.issue.set(made.ref);
    draft.files.set([]);
    draft.reviewFields.set(null);
    draft.error.set(null);
    draft.phase.set('opening');
  }

  protected async openTask(draft: TaskPreparation): Promise<void> {
    const ref = draft.issue();
    if (!ref) return;
    draft.phase.set('created');
    const { agent, accountId } = draft.input;
    const opened = await this.router.navigate(['/tasks/task'], {
      queryParams: { connection: ref.connectionId, key: ref.key, agent, account: accountId },
      replaceUrl: true,
    }).catch(() => false);
    if (opened && this.store.current() === draft.input) this.store.clear();
  }
}
