import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  linkedSignal,
  resource,
  signal,
  viewChild,
} from '@angular/core';
import { isApiError } from '../../core/api/api-error';
import {
  DevelopmentApi,
  RepositoryWorkflow,
  Run,
  RunItem,
  WorkflowNote,
  WorkflowNoteKind,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { clientName } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { problem } from '../tasks/trackers.data';

/** The longest note the core keeps (`WorkflowNotes.MAX_TEXT`). */
const MAX_NOTE = 2000;

/** A note a repository keeps, as the task's inspector names it. */
interface Kind {
  readonly id: WorkflowNoteKind;
  readonly title: string;
  readonly icon: string;
  readonly placeholder: string;
}

const kinds: readonly Kind[] = [
  {
    id: 'review',
    title: 'Ready for review',
    icon: 'git-pull-request',
    placeholder: 'Merge the task branch into develop with --no-ff, without pushing, then move the ticket to In Review.',
  },
  {
    id: 'test',
    title: 'Testing',
    icon: 'flask-conical',
    placeholder: 'Run npm test and npm run build in ui/, then mvn -o -pl core -am test.',
  },
  {
    id: 'stage',
    title: 'Staging',
    icon: 'layers',
    placeholder:
      'Push the branch, run the “Deploy staging” workflow on GitHub Actions for that commit, then check https://staging.example.com/health.',
  },
  {
    id: 'prod',
    title: 'Production',
    icon: 'server',
    placeholder:
      'Ask the release owner in #releases to approve the staged commit, then run the “Deploy production” workflow.',
  },
];

/** A note the person is writing: the run and repository it is for, and the text the page read (null for none). */
interface NoteEdit {
  readonly run: string;
  readonly repository: RepositoryWorkflow;
  readonly kind: Kind;
  readonly previous: string | null;
}

/** An agent's change of a note leaves a notice in the conversation ("Saved the Testing workflow note for shop."). */
const NOTE_CHANGED = /^(?:Saved|Cleared) the .+ workflow note for /;

/**
 * The workflow notes of the run's repositories, in the task's inspector: what to do when work is ready for review,
 * how to test, how to deploy to staging and how to release to production. Agents keep them and every later task in
 * the repository reads them; the person reads and changes them here, and a note they save is theirs.
 */
@Component({
  selector: 'gw-workflow-notes',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [GwIcon, GwDialog, GwDialogClose],
  templateUrl: './workflow-notes.html',
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .notes {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .notes p {
      margin: 0;
    }
    .note-text {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
  `,
})
export class GwWorkflowNotes {
  readonly run = input.required<Run>();
  readonly items = input.required<readonly RunItem[]>();
  private readonly api = inject(DevelopmentApi);
  private readonly owner = inject(DestroyRef);
  protected readonly time = inject(TimeService);
  protected readonly kinds = kinds;
  protected readonly maxNote = MAX_NOTE;

  /** How many notes the run's agent changed: each change reads the notes again. */
  private readonly changes = computed(
    () => this.items().filter((i) => i.kind === 'notice' && NOTE_CHANGED.test(String(i.payload['text'] ?? ''))).length,
  );
  private readonly revision = signal(0);
  /** A plain key, so the notes are read again only for another run, an agent's change or a refresh. */
  private readonly key = computed(() => `${this.run().id}\n${this.changes()}\n${this.revision()}`);
  protected readonly notes = resource({
    params: () => this.key(),
    loader: ({ params }) => this.api.runWorkflowNotes(params.split('\n')[0]),
  });
  /** The notes as read, or as this page has just saved them until they are read again. */
  protected readonly repositories = linkedSignal<
    readonly RepositoryWorkflow[] | undefined,
    readonly RepositoryWorkflow[] | undefined
  >({
    source: () => (this.notes.hasValue() ? this.notes.value() : undefined),
    computation: (value) => value,
  });
  protected readonly several = computed(() => (this.repositories()?.length ?? 0) > 1);

  private readonly dialog = viewChild.required<GwDialog>('noteDlg');
  protected readonly editing = signal<NoteEdit | null>(null);
  protected readonly draft = signal('');
  protected readonly saving = signal(false);
  protected readonly saveError = signal<{
    readonly title: string;
    readonly detail: string;
    readonly invalid: boolean;
  } | null>(null);
  /** A first note needs words; clearing one the page read removes it. */
  protected readonly cannotSave = computed(
    () => this.saving() || (!this.editing()?.previous && !this.draft().trim()),
  );

  protected refresh(): void {
    this.revision.update((n) => n + 1);
  }

  protected noteOf(repository: RepositoryWorkflow, kind: WorkflowNoteKind): WorkflowNote | null {
    return repository.notes.find((n) => n.kind === kind) ?? null;
  }

  /** "You", or the agent and the ticket of the task whose agent wrote it: "Codex in PAY-311". */
  protected author(note: WorkflowNote): string {
    if (note.author === 'person') return 'You';
    return clientName(note.agent ?? 'An agent') + (note.issueKey ? ' in ' + note.issueKey : '');
  }

  protected open(repository: RepositoryWorkflow, kind: Kind, opener: HTMLElement | null): void {
    if (this.saving()) return;
    const note = this.noteOf(repository, kind.id);
    this.editing.set({ run: this.run().id, repository, kind, previous: note?.text ?? null });
    this.draft.set(note?.text ?? '');
    this.saveError.set(null);
    this.dialog().openAfterRender(opener);
  }

  protected onClosed(): void {
    this.editing.set(null);
    this.draft.set('');
    this.saveError.set(null);
  }

  /** Saves the note as the person's; an emptied note is removed. A note changed meanwhile is read again first. */
  protected async save(event: Event): Promise<void> {
    event.preventDefault();
    const edit = this.editing();
    if (!edit || this.cannotSave()) return;
    this.saving.set(true);
    this.saveError.set(null);
    try {
      const saved = await this.api.saveWorkflowNote(edit.run, {
        repository: edit.repository.id,
        kind: edit.kind.id,
        text: this.draft(),
        previous: edit.previous,
      });
      if (this.owner.destroyed) return;
      if (this.run().id === edit.run) this.repositories.set(saved);
      if (this.editing() !== edit) return;
      this.dialog().close('saved');
    } catch (error) {
      if (this.editing() !== edit) return;
      if (isApiError(error) && error.status === 409) {
        const fresh = await this.api.runWorkflowNotes(edit.run).catch(() => null);
        if (this.editing() !== edit) return;
        const repository = fresh?.find((r) => r.id === edit.repository.id);
        if (fresh && repository) {
          if (this.run().id === edit.run) this.repositories.set(fresh);
          this.editing.set({ ...edit, repository, previous: this.noteOf(repository, edit.kind.id)?.text ?? null });
          this.saveError.set({
            title: 'Changed meanwhile',
            invalid: false,
            detail:
              'This note was changed after you opened it. Save again to replace it with your text, or cancel to keep the new one.',
          });
          return;
        }
      }
      this.saveError.set({
        ...problem(error, 'The note wasn’t saved'),
        invalid: isApiError(error) && error.status === 422,
      });
    } finally {
      this.saving.set(false);
    }
  }
}
