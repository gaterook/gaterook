import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { GwIcon } from '../kit/icons';
import { Linked } from './address-link';
import { folderIcon } from './folders';
import { Formatted } from './formatted';
import type { PlanStep, Run, Subagent } from './model';
import { Loading, SourceMark } from './parts';
import { RemedyButton, hasRemedy } from './remedy';
import { RunChanges, type ReviewStep } from './run-review';
import { RunReviews } from './run-reviews';
import { RunSubagents } from './run-subagents';
import { active, briefOf, finished, runPath } from './run-view';
import { TicketsStore, limitText } from './tickets/tickets-store';

/** One folder of a run. A run that has not started has no branch of its own yet. */
export interface RunRepository {
  readonly name: string;
  /** Empty in a folder without branches. */
  readonly base: string;
  readonly branch: string;
  readonly direct: boolean;
}

/** What a run works on, what it plans, who helps it, what it changed and where. */
@Component({
  selector: 'aside[gwRunDetails]',
  imports: [
    Formatted,
    GwIcon,
    Linked,
    Loading,
    NgTemplateOutlet,
    RemedyButton,
    RunChanges,
    RunSubagents,
    SourceMark,
  ],
  templateUrl: './run-details.html',
  host: { class: 'studio-details', id: 'details', 'aria-label': 'Run details' },
})
export class RunDetails {
  /** Missing while the run is being prepared. */
  readonly run = input<Run>();
  /** The issue of the task, or the one linked to a chat. */
  readonly issueID = input('');
  /** The page belongs to a task and reads its issue itself. */
  readonly task = input(false);
  /** The page is reading the issue of its task. */
  readonly reading = input(false);
  readonly unread = input(false);
  readonly plan = input<readonly PlanStep[] | null>();
  readonly subagents = input<readonly Subagent[]>([]);
  readonly stoppable = input(false);
  /** Chats linked to this task. */
  readonly chats = input<readonly Run[]>([]);
  readonly project = input('');
  readonly repositories = input<readonly RunRepository[]>([]);
  readonly mode = input('');
  /** The description of a new pull request. */
  readonly body = input<() => string>(() => '');

  readonly dismiss = output<void>();
  readonly comments = output<void>();
  /** Read the issue of the task again. */
  readonly retry = output<void>();
  readonly link = output<void>();
  readonly manage = output<void>();
  readonly show = output<ReviewStep>();
  readonly changed = output<void>();

  private readonly store = inject(TicketsStore);
  private readonly reviews = inject(RunReviews);
  protected readonly runPath = runPath;
  protected readonly folderIcon = folderIcon;
  protected readonly encode = encodeURIComponent;
  protected readonly look = {
    done: ['circle-check', 'success'],
    current: ['circle-dot', 'brand'],
    pending: ['circle', 'muted'],
  } as const;

  protected readonly full = computed(() => this.store.detail(this.issueID()));
  /** A task list row can be newer than a ticket read earlier. */
  protected readonly issue = computed(
    () => this.store.issues().find((i) => i.id === this.issueID()) ?? this.full(),
  );
  private readonly own = signal<'' | 'reading' | 'failed'>('');
  protected readonly waiting = computed(() =>
    this.task() ? this.reading() : this.own() === 'reading',
  );
  /** Says until when the ticket system refuses to send the issue. */
  protected readonly limit = computed(() => {
    const binding = this.store.binding(this.issueID());
    return binding ? limitText(binding) : '';
  });
  protected readonly failed = computed(() =>
    this.task() ? this.unread() : this.own() === 'failed',
  );
  protected readonly heading = computed(() => {
    if (!this.issueID()) return 'Chat context';
    const source =
      this.issue()?.source ??
      this.store.bindings().find((b) => this.issueID().startsWith(b.id + '.'))?.provider;
    return source === 'jira' ? 'Jira issue' : source === 'github' ? 'GitHub issue' : 'Issue';
  });
  protected readonly brief = computed(() => briefOf(this.full()?.description ?? ''));
  protected readonly steps = computed(() => this.plan() ?? []);
  protected readonly done = computed(() => this.steps().filter((s) => s.state === 'done').length);
  protected readonly hasChanges = computed(() => {
    const run = this.run();
    return this.reviews.repos(run).length + this.reviews.unread(run).length > 0;
  });
  protected readonly reviewed = computed(() => {
    const run = this.run();
    return !!run && finished(run) && this.hasChanges();
  });
  /** The folders whose changes nobody can list. */
  protected readonly unlisted = computed(() => {
    const run = this.run();
    const plain = run && !active(run) ? (run.checkouts ?? []).filter((c) => !c.base) : [];
    return plain.map((c) => c.name).join(', ');
  });
  protected readonly hasRemedy = hasRemedy;
  protected readonly changesFailed = computed(() => {
    const run = this.run();
    return run ? this.reviews.failure(run) : '';
  });

  constructor() {
    effect(() => {
      const id = this.issueID();
      // The end of a limit reads the issue again.
      const linked = !!id && !this.task() && this.store.ready() && !this.limit();
      untracked(() => {
        this.own.set('');
        if (linked) void this.read(id);
      });
    });
  }

  private async read(id: string) {
    this.own.set('reading');
    let state: '' | 'failed' = '';
    try {
      this.store.keep(await this.store.load(id));
    } catch {
      state = 'failed';
    }
    if (id === this.issueID()) this.own.set(state);
  }
  protected again() {
    if (this.task()) this.retry.emit();
    else void this.read(this.issueID());
  }
  protected reread() {
    const run = this.run();
    if (run) void this.reviews.load(run, true);
  }
}
