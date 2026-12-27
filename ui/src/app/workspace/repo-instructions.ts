import {
  Component,
  DestroyRef,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { codeOf, request } from './client';
import { BusyButton } from './parts';

export interface InstructionTarget {
  readonly id: string;
  readonly run: string;
  readonly name: string;
  readonly direct: boolean;
  readonly opener: HTMLElement;
}

interface Guide {
  readonly file?: string;
  readonly branch?: string;
  readonly text: string;
  readonly revision: string;
}

class Draft {
  readonly guide = signal<Guide | undefined>(undefined);
  readonly text = signal('');
  readonly dirty = computed(() => this.text() !== (this.guide()?.text ?? ''));
  readonly loading = signal(false);
  readonly error = signal('');
  readonly stale = signal(false);
  readonly size = computed(() =>
    this.scope === 'personal'
      ? Array.from(this.text()).length
      : new TextEncoder().encode(this.text()).length,
  );
  get limit() {
    return this.scope === 'personal' ? 4000 : 65536;
  }

  constructor(
    readonly scope: 'shared' | 'personal',
    readonly label: string,
  ) {}
}

function problem(e: unknown) {
  switch (codeOf(e)) {
    case 'SECRET':
      return 'These instructions look like they contain a password or key. Remove it before sharing them with an agent.';
    case 'LIMIT':
      return 'This file is too large for the editor. Keep it under 64 KiB.';
    case 'WORKTREE_CHANGED':
      return 'The worktree is on another branch. Switch back to the branch of this run.';
    case 'STALE':
    case 'FILE_CHANGED':
      return 'The instructions changed. Copy any edits you want to keep before reloading.';
    default:
      return e instanceof Error ? e.message : 'Could not open the instructions.';
  }
}

/** Each scope keeps its own unsaved text and revision until this dialog closes. */
@Component({
  selector: 'gw-repo-instructions',
  imports: [BusyButton, GwDialog, GwIcon],
  templateUrl: './repo-instructions.html',
})
export class RepoInstructions {
  readonly target = input.required<InstructionTarget>();
  readonly closed = output<void>();
  readonly edited = output<void>();
  readonly draftRequested = output<void>();
  protected readonly dialog = viewChild.required(GwDialog);
  protected readonly shared = new Draft('shared', 'Everyone on this project');
  protected readonly personal = new Draft('personal', 'Only me');
  protected readonly drafts = [this.shared, this.personal];
  protected readonly current = signal(this.shared);
  protected readonly saving = signal(false);
  protected readonly discard = signal(false);
  protected readonly dirty = computed(() => this.drafts.some((d) => d.dirty()));
  private readonly life = inject(DestroyRef);
  private changedFile = false;

  constructor() {
    afterNextRender(() => {
      this.dialog().open(this.target().opener);
      void this.read(this.shared);
    });
  }

  protected select(draft: Draft) {
    this.current.set(draft);
    this.discard.set(false);
    if (!draft.guide() && !draft.loading()) void this.read(draft);
  }

  protected async read(draft: Draft) {
    const { id, run } = this.target();
    draft.loading.set(true);
    draft.error.set('');
    try {
      const guide = await request<Guide>('instructions.read', { id, run, scope: draft.scope });
      const text = guide.text.replace(/\r\n?/g, '\n');
      draft.guide.set({ ...guide, text });
      draft.text.set(text);
      draft.stale.set(false);
    } catch (e) {
      draft.error.set(problem(e));
    } finally {
      draft.loading.set(false);
    }
  }

  protected cancel(event?: Event) {
    event?.preventDefault();
    if (this.saving()) return;
    if (this.dirty()) this.discard.set(true);
    else this.dialog().close();
  }

  protected finish(result: string) {
    if (result === 'draft') this.draftRequested.emit();
    this.closed.emit();
    if (this.changedFile) this.edited.emit();
  }

  protected async save() {
    const draft = this.current();
    const guide = draft.guide();
    if (
      !guide ||
      !draft.dirty() ||
      draft.loading() ||
      draft.stale() ||
      this.saving() ||
      draft.size() > draft.limit
    )
      return;
    const { id, run } = this.target();
    this.saving.set(true);
    draft.error.set('');
    try {
      await request('instructions.save', {
        id,
        run,
        scope: draft.scope,
        revision: guide.revision,
        text: draft.text(),
      });
      if (this.life.destroyed) return;
      if (draft === this.shared) this.changedFile = true;
      draft.guide.set(undefined);
      draft.text.set('');
      const other = this.drafts.find((d) => d.dirty());
      if (other) this.select(other);
      else this.dialog().close();
    } catch (e) {
      draft.stale.set(['STALE', 'FILE_CHANGED', 'OUTCOME_UNKNOWN'].includes(codeOf(e)));
      draft.error.set(problem(e));
    } finally {
      this.saving.set(false);
    }
  }
}
