import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, ViewContainerRef, afterRenderEffect, effect, inject, signal,
  untracked, viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { CreatedIssue, DevelopmentApi } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { base64Bytes, issueImageLimit } from '../tasks/issue-image-limits';
import { preferredTaskType } from '../tasks/issues.data';
import { problem } from '../tasks/trackers.data';
import { DraftAttachment, GwDraftAttachments, draftImages, filesForRun, taskFileHint } from './draft-attachments';
import { TaskPreparation, TaskDraftStore } from './task-draft.store';
import { TaskStartAttachments } from './task-start-attachments';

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
  private readonly handoff = inject(TaskStartAttachments);
  private readonly router = inject(Router);
  private readonly toasts = inject(ToastService);
  private readonly owner = inject(DestroyRef);
  private readonly dialogHost = viewChild.required('dialogHost', { read: ViewContainerRef });
  protected readonly current = this.store.progress;
  protected readonly fileHint = taskFileHint;
  private readonly reply = viewChild<ElementRef<HTMLTextAreaElement>>('reply');
  protected readonly dialogOpen = signal(false);

  constructor() {
    afterRenderEffect(() => this.reply()?.nativeElement.focus());
    effect(() => {
      const draft = this.current();
      if (!draft) return;
      const phase = draft.phase();
      untracked(() => {
        if (phase === 'new') void this.generate(draft);
        if (phase === 'generated') void this.prepareCreation(draft);
        if (phase === 'needs-fields') void this.review(draft);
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
        draft.description.set(result.description);
        draft.phase.set(draft.input.moreFields ? 'needs-fields' : 'generated');
      }
    } catch (err) {
      draft.error.set(problem(err, 'The agent couldn’t prepare the task'));
      draft.phase.set('draft-error');
    }
  }

  protected answer(draft: TaskPreparation, event: Event): void {
    event.preventDefault();
    const answer = draft.answer().trim();
    if (draft.phase() !== 'question' || !answer || answer.length > 4000) return;
    draft.clarifications.update(turns => [...turns, { question: draft.question(), answer }]);
    draft.answer.set('');
    void this.generate(draft);
  }

  private async prepareCreation(draft: TaskPreparation): Promise<void> {
    const { connection, scope } = draft.input;
    draft.phase.set('checking');
    try {
      const meta = await this.api.createMeta(connection, scope);
      if (draft !== this.current()) return;
      const type = preferredTaskType(meta);
      if (!type || type.fields.some(field => field.required)) {
        draft.phase.set('needs-fields');
        return;
      }
      if (this.owner.destroyed) {
        // The next visit can continue from the generated text without publishing from a departed page.
        draft.phase.set('generated');
        return;
      }
      draft.phase.set('creating');
      const { publishImages } = draft.input;
      const files = draft.files();
      const made = await this.api.createIssue({
        connection, scope, type: type.id, summary: draft.summary(), description: draft.description(),
        images: publishImages ? draftImages(files) : [], fields: {},
      });
      if (made.ref.connectionId === connection) {
        this.handoff.set(connection, made.ref.key, filesForRun(files, publishImages, made.unconfirmedImageIndexes));
      }
      if (made.masked) this.toasts.show({ tone: 'success', title: `${made.ref.key} created`,
        body: `GateRook masked ${made.masked} ${made.masked === 1 ? 'sensitive value' : 'sensitive values'} in the issue.` });
      if (made.warnings.length) this.toasts.show({ tone: 'warning', title: `${made.ref.key}: not everything was set`,
        body: made.warnings.join(' ') });
      this.created(draft, made);
    } catch (err) {
      const publishing = draft.phase() === 'creating';
      draft.error.set(publishing ? this.publicationError(err) : problem(err, 'The ticket fields didn’t load'));
      draft.phase.set('review');
    }
  }

  protected async review(draft: TaskPreparation, opener: HTMLElement | null = null): Promise<void> {
    if (this.dialogOpen() || (draft.phase() !== 'review' && draft.phase() !== 'needs-fields')) return;
    draft.phase.set('review');
    this.dialogOpen.set(true);
    try {
      const { GwNewIssue } = await import('../tasks/new-issue');
      if (this.owner.destroyed || draft !== this.current()) return;
      const dialog = this.dialogHost().createComponent(GwNewIssue);
      dialog.instance.closed.subscribe(() => {
        this.dialogOpen.set(false);
        dialog.destroy();
        opener?.focus();
      });
      dialog.instance.publishing.subscribe(request => {
        draft.phase.set('creating');
        draft.error.set(null);
        void request.then(made => this.created(draft, made), err => {
          draft.error.set(this.publicationError(err));
          draft.phase.set('review');
        });
      });
      dialog.changeDetectorRef.detectChanges();
      dialog.instance.open(opener, draft.input.connection, {
        scope: draft.input.scope, summary: draft.summary(), description: draft.description(), files: draft.files(),
      });
    } catch (err) {
      this.dialogOpen.set(false);
      draft.error.set(problem(err, 'The ticket form didn’t open'));
    }
  }

  protected remove(draft: TaskPreparation, file: DraftAttachment): void {
    draft.files.update(files => files.filter(item => item !== file));
  }

  private publicationError(err: unknown): { title: string; detail: string } {
    const failure = problem(err, 'Couldn’t confirm issue creation');
    return err instanceof ApiError && err.kind !== 'network' && err.kind !== 'server' ? failure : {
      ...failure, detail: failure.detail + ' Check the ticket system for this issue before trying again.',
    };
  }

  private created(draft: TaskPreparation, made: CreatedIssue): void {
    draft.issue.set(made.ref);
    draft.files.set([]);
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
