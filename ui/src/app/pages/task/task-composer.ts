import { ChangeDetectionStrategy, Component, booleanAttribute, computed, inject, input, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { TrackerScope } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwAgentLogo } from '../../kit/elements/shared/agent-logo';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { problem } from '../tasks/trackers.data';
import { AttachmentDraft, GwDraftAttachments, taskFileHint } from './draft-attachments';
import { TaskDraftStore } from './task-draft.store';
import { startChoices } from './task.data';

interface DraftDestination {
  readonly connection: string;
  readonly scope: TrackerScope;
  readonly label: string;
  readonly publishImages: boolean;
}

/** Overview and New ticket share the prompt, local attachments, drafting account and review flow. */
@Component({
  selector: 'gw-task-composer',
  imports: [RouterLink, GwIcon, GwAgentLogo, GwMenu, GwMenuTrigger, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-composer' },
  templateUrl: './task-composer.html',
  styles: `
    .gw-composer__input {
      --prompt-min-height: calc(2lh + 2 * var(--gw-space-1-5));
      min-height: var(--prompt-min-height);
      max-height: calc(10lh + 2 * var(--gw-space-1-5));
    }
    .gw-composer__input:placeholder-shown { height: var(--prompt-min-height); }
    .gw-composer__row > button { flex-shrink: 0; }
    .gw-composer__options .gw-menu-host,
    .gw-composer__options [aria-haspopup="listbox"] {
      min-width: 0;
      max-width: 100%;
    }
  `,
})
export class GwTaskComposer {
  protected readonly store = inject(DevelopmentStore);
  private readonly time = inject(TimeService);
  private readonly router = inject(Router);
  private readonly draft = inject(TaskDraftStore);

  readonly destination = input.required<DraftDestination | null>();
  readonly loadingProjects = input.required<boolean>();
  readonly inDialog = input(false, { transform: booleanAttribute });
  readonly focusPrompt = input(false);
  protected readonly prefix = computed(() => this.inDialog() ? 'tk-new' : 'ov-new');
  readonly text = signal('');
  readonly files = new AttachmentDraft();
  readonly creating = signal(false);
  readonly busy = computed(() => this.creating() || this.files.pending());
  readonly error = signal<{ readonly title: string; readonly detail: string } | null>(null);
  protected readonly fileHint = computed(() =>
    taskFileHint(this.files.items(), !!this.destination()?.publishImages, !!this.agent()));

  protected readonly choices = computed(() =>
    startChoices(this.store.agents(), this.store.runs(), (iso) => this.time.clock(iso), this.time.minute())
      .filter(c => c.agent === 'claude-code' || c.agent === 'codex'),
  );
  private readonly chosenAgent = signal('');
  /** No project is chosen while projects are read: its default account isn't known, so none is guessed meanwhile. */
  protected readonly agentPending = computed(() => !this.destination() && this.loadingProjects() &&
    !this.choices().some(c => !c.unavailable && `${c.agent}:${c.accountId}` === this.chosenAgent()));
  /** The drafting account carries into the task, so use the same defaults as the start form. */
  readonly agent = computed(() => {
    const scope = this.destination()?.scope;
    const usable = this.choices().filter((c) => !c.unavailable);
    const chosen = usable.find((c) => `${c.agent}:${c.accountId}` === this.chosenAgent());
    if (chosen || this.agentPending()) return chosen ?? null;
    return (
      usable.find((c) => c.agent === scope?.defaultAgent && c.accountId === scope?.defaultAccountId) ??
      usable.find((c) => c.lastUsed) ??
      usable.at(0) ?? null
    );
  });
  protected readonly needsDraftingAccount = computed(() => this.store.agents() !== null && !this.agent() && !this.agentPending());
  readonly ready = computed(() => !!this.text().trim() && !!this.agent() && !!this.destination() && !this.busy() && !this.files.tooMany());

  projectChanged(): void {
    this.chosenAgent.set('');
    this.error.set(null);
  }

  protected pickAgent(value: string): void {
    this.chosenAgent.set(value);
  }

  protected key(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    void this.prepare(e);
  }

  /** Keep the entire request and local file grants in memory as the AI prepares this task. */
  async prepare(event: Event): Promise<void> {
    event.preventDefault();
    const where = this.destination();
    const agent = this.agent();
    if (!this.ready() || !where || !agent) return;
    this.error.set(null);
    this.creating.set(true);
    const request = {
      prompt: this.text().trim(),
      connection: where.connection,
      scope: where.scope.key,
      projectLabel: where.label,
      agent: agent.agent,
      accountId: agent.accountId,
      agentLabel: agent.agentName,
      files: this.files.items(),
      publishImages: where.publishImages,
    };
    this.draft.current.set(request);
    try {
      if (!(await this.router.navigate(['/tasks/draft']))) {
        this.error.set({ title: 'The task draft didn’t open', detail: 'Try again. Your request and files are still here.' });
      }
    } catch (err) {
      this.error.set(problem(err, 'The task draft didn’t open'));
    } finally {
      if (this.error() && this.draft.current() === request) this.draft.clear();
      this.creating.set(false);
    }
  }
}
