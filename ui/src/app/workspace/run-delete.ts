import {
  Component,
  Injectable,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { codeOf, request } from './client';
import { MemoryStore } from './memory/memory-store';
import type { Run } from './model';
import { BusyButton } from './parts';
import type { TaskRun } from './tickets/task-view';

/** Work that nothing but a worktree of the run has. */
interface Loss {
  readonly name: string;
  /** The files that are not committed. */
  readonly files: number;
  /** There can be more, such as commits on no branch. */
  readonly more?: boolean;
}

/** Which run the person wants to delete. One window asks about it for every page. */
@Injectable({ providedIn: 'root' })
export class RunRemoval {
  readonly run = signal('');
}

const kindOf = ({ ticket }: Pick<Run, 'ticket'>) => (ticket ? 'run' : 'chat');

/** Opens the window. A run whose agent works has a Stop button in this place. */
@Component({
  selector: 'button[gwDeleteRun]',
  imports: [GwIcon],
  template: '<svg lucideIcon="trash" class="gw-icon gw-icon--sm"></svg>',
  host: {
    type: 'button',
    class: 'gw-btn gw-btn--ghost gw-btn--icon gw-btn--sm',
    'aria-haspopup': 'dialog',
    '[title]': "'Delete ' + kind()",
    '[attr.aria-label]': "'Delete ' + kind() + ' ' + (gwDeleteRun().title ?? '')",
    '(click)': 'removal.run.set(gwDeleteRun().id)',
  },
})
export class DeleteRunButton {
  readonly gwDeleteRun = input.required<Pick<TaskRun, 'id' | 'ticket' | 'title'>>();
  protected readonly removal = inject(RunRemoval);
  protected readonly kind = computed(() => kindOf(this.gwDeleteRun()));
}

const problems: Readonly<Record<string, string>> = {
  STALE: 'This has just changed. Check once more what is deleted.',
  BUSY: 'GateRook is still at work here. Try again in a moment.',
};
/** What a deletion leaves alone, as one sentence. */
function keptOf(run: Run, worktrees: number) {
  const kept = [
    run.ticket && 'the ticket',
    worktrees && 'commits on ' + (worktrees > 1 ? 'the branches' : 'the branch'),
    run.checkouts?.some((repo) => repo.direct) && 'files in the original folder',
  ].filter((part) => !!part);
  const list = kept.slice(0, -1).join(', ') + (kept.length > 1 ? ' and ' : '') + (kept.at(-1) ?? '');
  const verb = kept.length === 1 && run.ticket ? ' stays.' : ' stay.';
  return list && list[0].toUpperCase() + list.slice(1) + verb;
}
function lossOf({ name, files, more }: Loss) {
  if (more) return `Work in ${name} that is on no branch will be lost.`;
  return `${files} ${files > 1 ? 'files' : 'file'} in ${name} ${files > 1 ? 'are' : 'is'} not committed and will be lost.`;
}

/** Asks before a run is deleted, and names the work that is lost with it. */
@Component({
  selector: 'gw-run-delete',
  imports: [BusyButton, GwDialog, GwIcon],
  templateUrl: './run-delete.html',
})
export class RunDelete {
  readonly runs = input.required<readonly Run[]>();
  readonly deleted = output<Run>();
  /** The run is not what this window shows. */
  readonly stale = output<void>();

  private readonly removal = inject(RunRemoval);
  private readonly memory = inject(MemoryStore);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly run = computed(() => this.runs().find(({ id }) => id === this.removal.run()));
  protected readonly kind = computed(() => kindOf(this.run() ?? { ticket: '' }));
  /** Nobody can delete a run before this is known. */
  protected readonly losses = signal<readonly Loss[] | undefined>(undefined);
  /** How many entries the memory of the task has. It goes with the last run that can read it. */
  protected readonly notes = signal(0);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly lossOf = lossOf;
  private readonly worktrees = computed(() => {
    const { checkouts = [], removed = [] } = this.run() ?? {};
    return [...checkouts, ...removed].filter((repo) => !repo.direct && repo.base).length;
  });
  protected readonly text = computed(() => {
    const [run, n] = [this.run(), this.worktrees()];
    if (!run) return '';
    const what = run.ticket ? 'This run' : `“${run.title}”`;
    const goes = n ? `${what} and its ${n > 1 ? 'worktrees' : 'worktree'} are` : what + ' is';
    return `${goes} deleted for good. ${keptOf(run, n)}`.trim();
  });

  constructor() {
    effect(() => {
      const id = this.removal.run();
      if (!id) return;
      untracked(() => {
        this.losses.set(undefined);
        this.notes.set(0);
        this.dialog().openAfterRender();
        void this.check(id);
      });
    });
  }
  private async check(id: string) {
    try {
      const [losses, notes] = await Promise.all([
        this.worktrees() ? request<readonly Loss[]>('run.delete.preview', { id }) : [],
        this.noted(id),
      ]);
      if (id !== this.removal.run()) return;
      this.notes.set(notes);
      this.losses.set(losses);
    } catch (e) {
      if (id === this.removal.run()) this.error.set((e as Error).message);
    }
  }
  private async noted(id: string) {
    const taskOf = (run?: Run) => run?.ticket || run?.linked;
    const task = taskOf(this.run());
    if (task && this.runs().some((other) => other.id !== id && taskOf(other) === task)) return 0;
    // Nobody has to keep a run because its memory cannot be counted.
    return this.memory.list({ run: id }).then(({ total }) => total, () => 0);
  }
  protected async delete(event: MouseEvent) {
    const [run, losses] = [this.run(), this.losses()];
    // The second click of a double click still belongs to what opened the window.
    if (!run || !losses || this.busy() || event.detail > 1) return;
    // Only the click itself confirms this. Nothing may come before this call.
    const unsaved = losses.length > 0;
    const sent = request('run.delete', { id: run.id, revision: run.revision, unsaved });
    this.busy.set(true);
    this.error.set('');
    try {
      await sent;
      this.deleted.emit(run);
      this.close();
    } catch (e) {
      const code = codeOf(e);
      if (code === 'STALE') {
        this.stale.emit();
        await this.check(run.id);
      }
      if (code !== 'CANCELLED') this.error.set(problems[code] ?? (e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }
  protected close() {
    this.dialog().close();
  }
  protected closed() {
    this.removal.run.set('');
    this.error.set('');
  }
}
