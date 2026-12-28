import { Component, computed, inject, input, output, signal } from '@angular/core';
import { GwCopy } from '../kit/copy';
import { GwIcon } from '../kit/icons';
import { RunWay } from './assist/run-way';
import { folderIcon } from './folders';
import { MemoryNotes } from './memory/memory-notes';
import { memoryPath } from './memory/memory-store';
import type { PlanStep, Run, Subagent } from './model';
import { RepoInstructions, type InstructionTarget } from './repo-instructions';
import { RemedyButton, hasRemedy } from './remedy';
import { RunChanges, type ReviewStep } from './run-review';
import { RunReviews } from './run-reviews';
import { RunPlan, awaitsPlan } from './run-plan';
import { RunSubagents } from './run-subagents';
import { active, runPath } from './run-view';

/** One folder of a run. A run that has not started has no branch of its own yet. */
export interface RunRepository {
  readonly id: string;
  readonly name: string;
  /** Empty in a folder without branches. */
  readonly base: string;
  readonly branch: string;
  readonly direct: boolean;
}

/** What a run plans, what it changed, who helps it and where it works. */
@Component({
  selector: 'aside[gwRunDetails]',
  imports: [GwCopy, GwIcon, MemoryNotes, RemedyButton, RepoInstructions, RunChanges, RunPlan, RunSubagents, RunWay],
  templateUrl: './run-details.html',
  host: { class: 'studio-details', id: 'details', 'aria-label': 'Run details' },
})
export class RunDetails {
  /** Missing while the run is being prepared. */
  readonly run = input<Run>();
  readonly plan = input<readonly PlanStep[] | null>();
  readonly subagents = input<readonly Subagent[]>([]);
  readonly stoppable = input(false);
  /** Chats linked to this task. */
  readonly chats = input<readonly Run[]>([]);
  /** All runs, for the entries of the memory that lead to one of them. */
  readonly runs = input<readonly Run[]>([]);
  /** Goes up when an agent writes in the memory of the task. */
  readonly noted = input(0);
  readonly project = input('');
  readonly projectID = input('');
  /** How many entries the memory of the project has. */
  readonly known = input(0);
  readonly repositories = input<readonly RunRepository[]>([]);
  /** The app that tests the work for Assist, or did so last. */
  readonly tester = input('');
  /** The description of a new pull request. */
  readonly body = input<() => string>(() => '');

  readonly dismiss = output<void>();
  readonly manage = output<void>();
  readonly folderEdited = output<void>();
  readonly draftInstructions = output<number>();
  readonly show = output<ReviewStep>();
  readonly changed = output<void>();
  protected readonly editing = signal<InstructionTarget | undefined>(undefined);

  protected instructions(repo: RunRepository, opener: HTMLElement) {
    this.editing.set({ ...repo, run: this.run()?.id ?? '', opener });
  }
  protected edited() {
    const run = this.run();
    if (!run) this.folderEdited.emit();
    else if (!active(run)) this.reread();
  }

  private readonly reviews = inject(RunReviews);
  /** The repositories by the branch that the work is on. Most tasks have one name for it everywhere. */
  protected readonly places = computed(() => {
    const places = new Map<string, { readonly key: string; readonly branch: string; readonly direct: boolean; readonly repos: RunRepository[] }>();
    for (const repo of this.repositories()) {
      const { branch, direct } = repo;
      const key = `${direct} ${branch}`;
      if (!places.has(key)) places.set(key, { key, branch, direct, repos: [] });
      places.get(key)!.repos.push(repo);
    }
    return [...places.values()];
  });
  protected readonly runPath = runPath;
  protected readonly folderIcon = folderIcon;
  protected readonly memoryPath = memoryPath;
  protected readonly awaitsPlan = awaitsPlan;

  protected readonly hasChanges = computed(() => {
    const run = this.run();
    return this.reviews.repos(run).length + this.reviews.unread(run).length > 0;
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

  protected reread() {
    const run = this.run();
    if (run) void this.reviews.load(run, true);
  }
}
