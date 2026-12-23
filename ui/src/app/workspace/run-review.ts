import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Announcer } from '../kit/announcer';
import { GwCopy } from '../kit/copy';
import { GwDialog } from '../kit/dialog';
import { GwIcon } from '../kit/icons';
import { GwMenu, GwMenuTrigger } from '../kit/menu';
import { Toasts } from '../kit/toast';
import { BranchMenu } from './branch-menu';
import { codeOf, request } from './client';
import { DiffLines } from './diff-lines';
import { Formatted } from './formatted';
import { guides, steps, type Branches, type Run } from './model';
import { lag, waitsFor } from './next-step';
import { AgentMark, BusyButton, agentName } from './parts';
import { RemedyButton, hasRemedy } from './remedy';
import { Changed, RunReviews, type Environment, type Pull } from './run-reviews';
import {
  apart,
  finished,
  plural,
  splitTitle,
  totals,
  type ChangedFile,
  type RepoChanges,
} from './run-view';

/** Which window to open over a run. */
export type ReviewStep =
  | { readonly kind: 'changes'; readonly folder?: string; readonly path?: string }
  | { readonly kind: 'merge' }
  | { readonly kind: 'pull'; readonly folder?: string; readonly mode?: PullMode }
  | { readonly kind: 'manual' | 'view'; readonly folder: string }
  | { readonly kind: 'check'; readonly env: Environment };

type PullMode = 'regular' | 'draft' | 'manual';
const pullModes: readonly (readonly [PullMode, string])[] = [
  ['regular', 'Create PR'],
  ['draft', 'Create draft PR'],
  ['manual', 'Manually create PR'],
];
export const environments: readonly {
  env: Environment;
  label: string;
  icon: string;
  tone: string;
  summary: string;
  hint: string;
}[] = [
  {
    env: 'Dev',
    label: 'Test on Dev',
    icon: 'flask-conical',
    tone: 'dev',
    summary: 'Check the acceptance criteria.',
    hint: 'Use a test account and isolated sample data.',
  },
  {
    env: 'Production',
    label: 'Verify on Production',
    icon: 'activity',
    tone: 'prod',
    summary: 'Watch service health after rollout.',
    hint: 'Read-only checks after an approved rollout. Use existing data.',
  },
];
/** How the state of a pull request looks. */
function pullLook(pull: Pull) {
  if (pull.state === 'merged') return { label: 'Merged', tone: 'brand', icon: 'git-merge' };
  if (pull.state === 'closed')
    return { label: 'Closed', tone: 'danger', icon: 'git-pull-request-closed' };
  return pull.draft
    ? { label: 'Draft', tone: 'neutral', icon: 'git-pull-request-draft' }
    : { label: 'Open', tone: 'success', icon: 'git-pull-request' };
}
/** Rendering every file of a large change at once would freeze the window. */
const FILES = 20;
const QUOTE = 60;

/** Repositories that GateRook can publish: the change is complete and on its own branch in this run. */
function open(repos: readonly RepoChanges[]) {
  return repos.filter((r) => !r.direct && !r.truncated && !r.removed);
}
/** Whether a repository left the run with work that no merge has. It has to come back first. */
function away(repos: readonly RepoChanges[]) {
  return repos.some((r) => r.removed);
}
/** The key of the ticket is in the description. */
function pullTitle(run: Run) {
  const { title } = run.ticket ? splitTitle(run.title) : run;
  return title.replaceAll(/\s+/g, ' ').slice(0, 256);
}
function joined(names: readonly string[]) {
  return [...new Set(names)].join(' and ');
}

@Component({
  selector: 'gw-diff-stats',
  template: `<span class="gw-fg-success">+{{ sum().added }}</span
    ><span class="gw-fg-danger">−{{ sum().removed }}</span>`,
  host: { class: 'studio-meta gw-text-code-sm' },
})
export class DiffStats {
  readonly files = input.required<readonly { added: number; removed: number }[]>();
  protected readonly sum = computed(() => totals(this.files()));
}

/** The Changes section of Details: every changed file, with a pull request for each repository. */
@Component({
  selector: 'section[gwRunChanges]',
  imports: [BusyButton, DiffStats, GwCopy, GwIcon, GwMenu, GwMenuTrigger, RemedyButton],
  templateUrl: './run-changes.html',
  host: { class: 'gw-section', id: 'studio-changes' },
})
export class RunChanges {
  readonly run = input.required<Run>();
  /** The description of a new pull request. */
  readonly body = input<() => string>(() => '');
  readonly show = output<ReviewStep>();
  /** A pull request was opened. */
  readonly changed = output<void>();
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly announcer = inject(Announcer);
  protected readonly reviews = inject(RunReviews);
  protected readonly modes = pullModes;
  // Everything below is kept by run and repository, because this list stays while the person changes runs.
  protected readonly mode = signal<Readonly<Record<string, PullMode>>>({});
  protected readonly hidden = signal<ReadonlySet<string>>(new Set());
  protected readonly busy = signal('');
  protected readonly errors = signal<Readonly<Record<string, Problem | undefined>>>({});
  protected readonly hasRemedy = hasRemedy;
  protected readonly look = pullLook;
  protected readonly waitsFor = waitsFor;
  protected readonly unread = computed(() => this.reviews.unread(this.run()));
  protected readonly repos = computed(() => this.reviews.repos(this.run()));
  protected readonly files = computed(() => this.repos().flatMap((r) => r.files));

  protected key(repo: RepoChanges) {
    return this.run().id + '/' + repo.id;
  }
  protected label(key: string) {
    const mode = this.mode()[key] ?? 'regular';
    return pullModes.find(([id]) => id === mode)?.[1] ?? '';
  }
  protected base(path: string) {
    return path.split('/').at(-1);
  }
  /** Why a pull request cannot be created now. */
  protected reason(repo: RepoChanges) {
    // Its origin is not read while it is out of the run, so this comes first.
    if (repo.removed) return 'Add this repository back to the run to create a PR.';
    if (!this.reviews.hosted(repo.id)) return 'This repository has no remote on GitHub.';
    if (repo.direct) return 'Choose a source branch different from the PR target.';
    if (repo.truncated)
      return 'GateRook cannot check this change here. Create the PR in your Git client.';
    if (this.run().status === 'Needs you') return 'Answer the agent first to finish this run.';
    if (!finished(this.run())) return 'Create a PR when the agent finishes.';
    return '';
  }
  /** Why an open pull request cannot be changed from here. */
  protected held(repo: RepoChanges, pull: Pull) {
    const late = this.late(repo, pull);
    if (late) return late.next ? '' : late.why;
    if (pull.state !== 'open' || pull.draft) return '';
    if (repo.removed) return 'Add this repository back to the run to change this PR.';
    if (this.run().status === 'Needs you') return 'Answer the agent first to finish this run.';
    if (this.run().status === 'Running') return 'Change this PR when the agent finishes.';
    if (!finished(this.run())) return 'Change this PR on GitHub.';
    return '';
  }
  /** How an open pull request differs from the work of the run. */
  protected late(repo: RepoChanges, pull: Pull) {
    return lag(this.run(), repo, pull);
  }
  /** What happens to an open pull request now. The conversation can have started it too. */
  protected acting(repo: RepoChanges) {
    const act = this.reviews.doing(this.run(), repo.id);
    return (
      act && { 'pull.merge': 'Merging…', 'pull.draft': 'Converting…', update: 'Updating…' }[act]
    );
  }
  protected choose(key: string, value: string) {
    const mode = pullModes.find(([id]) => id === value)?.[0];
    if (!mode) return;
    this.mode.update((all) => ({ ...all, [key]: mode }));
    this.focus(key, 'create');
  }
  protected toggle(key: string) {
    this.hidden.update((all) => {
      const next = new Set(all);
      if (!next.delete(key)) next.add(key);
      return next;
    });
    this.focus(key, this.hidden().has(key) ? 'restore' : 'more');
  }
  /** Gives the focus to the control that takes the place of the one that was used. */
  private focus(key: string, control: 'create' | 'restore' | 'more') {
    afterNextRender(
      () => {
        const at = this.repos().findIndex((r) => this.key(r) === key);
        const repo = this.host.nativeElement.querySelectorAll('.studio-repo-changes')[at];
        const { activeElement: active, body } = document;
        // The person may have gone on to something else while GitHub answered.
        if (active && active !== body && !repo?.contains(active)) return;
        const next = repo?.querySelector<HTMLElement>(`[data-pr="${control}"]`);
        next?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
  protected async create(repo: RepoChanges) {
    if (this.reason(repo) || this.busy()) return;
    const key = this.key(repo);
    const mode = this.mode()[key] ?? 'regular';
    // A window can take over from here. It says itself what stops the next try.
    this.explain(key);
    // An uncommitted change has nothing to publish yet, so that window commits it first.
    if (repo.dirty) return this.show.emit({ kind: 'pull', folder: repo.id, mode });
    if (mode === 'manual') return this.show.emit({ kind: 'manual', folder: repo.id });
    await this.act(key, async () => {
      const text = {
        title: pullTitle(this.run()),
        body: this.body()(),
        draft: mode === 'draft',
      };
      const pull = await this.reviews.publish(this.run(), repo, text);
      if (pull) this.announcer.announce(createdPull(pull, repo));
      this.changed.emit();
      this.focus(key, 'more');
    });
  }
  protected async change(repo: RepoChanges, method: 'pull.merge' | 'pull.draft') {
    if (this.busy() || this.acting(repo)) return;
    const key = this.key(repo);
    const run = this.run();
    await this.act(key, async () => {
      this.announcer.announce(changedPull(await this.reviews.changePull(run, repo.id, method)));
      // The run is over once GitHub has all of its work.
      this.changed.emit();
    });
    this.focus(key, 'more');
  }
  /** Gives an open pull request the newest work. What is not committed yet needs a message first. */
  protected async update(repo: RepoChanges, next: 'commit' | 'push') {
    if (this.busy() || this.acting(repo)) return;
    if (next === 'commit') return this.show.emit({ kind: 'view', folder: repo.id });
    const key = this.key(repo);
    const run = this.run();
    await this.act(key, async () => {
      this.announcer.announce(pushedPull(await this.reviews.update(run, repo), repo));
    });
    this.focus(key, 'more');
  }
  protected reread() {
    void this.reviews.readPulls(this.run(), 0);
  }
  private async act(key: string, action: () => Promise<void>) {
    this.busy.set(key);
    this.explain(key);
    try {
      await action();
    } catch (e) {
      const found = problem(e, () => {
        if (!this.busy()) void this.act(key, action);
      });
      this.explain(key, found);
    } finally {
      this.busy.set('');
    }
  }
  /** Says what stopped the last try. Nothing does once the next one starts. */
  private explain(key: string, problem?: Problem) {
    this.errors.update((all) => ({ ...all, [key]: problem }));
  }
}

/** What a person hears whose new pull request appears in Details. */
const createdPull = ({ draft, number }: Pull, { name }: RepoChanges) =>
  `${draft ? 'Draft PR' : 'PR'} #${number} created in ${name}`;
/** What a person hears about a pull request that was merged or converted to a draft. */
export const changedPull = ({ state, number, base }: Pull) =>
  `PR #${number} ` + (state === 'merged' ? 'merged into ' + base : 'converted to a draft');
/** What a person hears about new commits. They can also have got there in another way. */
const pushedPull = ({ headSHA, number }: Pull, { name }: RepoChanges) =>
  `PR #${number} in ${name} has commit ${headSHA.slice(0, 12)} now`;

/** Why an action failed, and how to do it again once the person has what it lacks. */
export interface Problem {
  readonly text: string;
  readonly code: string;
  /** The files that changed in the meantime. The person checks them before the next try. */
  readonly files: readonly ChangedFile[];
  readonly again: () => void;
}
/** The person closed the system's confirmation, which needs no message. */
export function problem(e: unknown, again: () => void): Problem | undefined {
  const code = codeOf(e);
  if (code === 'CANCELLED') return undefined;
  const text = e instanceof Error ? e.message : 'Unavailable. Try again.';
  return { text, code, files: e instanceof Changed ? e.files : [], again };
}

/** The windows of a run: the full diff, merging, pull requests and test checklists. */
@Component({
  selector: 'gw-run-dialogs',
  imports: [
    AgentMark,
    BranchMenu,
    BusyButton,
    DiffLines,
    DiffStats,
    Formatted,
    GwDialog,
    GwIcon,
    NgTemplateOutlet,
    RemedyButton,
  ],
  templateUrl: './run-dialogs.html',
})
export class RunDialogs {
  readonly run = input.required<Run>();
  /** The description of a new pull request. */
  readonly body = input<() => string>(() => '');
  /** The run changed: it was committed, merged or published. */
  readonly changed = output<void>();
  /** Quote code in the composer. */
  readonly quote = output<string>();
  /** Draft a testing guide. */
  readonly guide = output<Environment>();
  readonly browse = output<void>();
  /** An action failed after the person had closed its window. */
  readonly failed = output<string>();
  protected readonly reviews = inject(RunReviews);
  private readonly dialog = viewChild.required(GwDialog);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toasts = inject(Toasts);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  protected readonly step = signal<ReviewStep>({ kind: 'changes' });
  /** The runs that an action works on. It goes on when the person opens another run. */
  private readonly working = signal<ReadonlySet<string>>(new Set());
  protected readonly busy = computed(() => this.working().has(this.run().id));
  protected readonly error = signal<Problem | undefined>(undefined);
  protected readonly message = signal('');
  protected readonly text = signal('');
  protected readonly excluded = signal<ReadonlySet<string>>(new Set());
  protected readonly draft = signal(false);
  /** The branches that were chosen for a merge, by repository. The others go where they started. */
  protected readonly into = signal<Readonly<Record<string, string>>>({});
  private readonly branches = signal<Readonly<Record<string, readonly string[]>>>({});
  protected readonly checked = signal<readonly string[]>([]);
  protected readonly limit = signal(FILES);
  protected readonly agentName = agentName;
  protected readonly plural = plural;

  protected readonly repos = computed(() => this.reviews.repos(this.run()));
  protected readonly folder = computed(() => {
    const step = this.step();
    return 'folder' in step ? step.folder : undefined;
  });
  protected readonly shown = computed(() => {
    const step = this.step();
    const path = step.kind === 'changes' ? step.path : undefined;
    return this.repos()
      .filter((r) => !this.folder() || r.id === this.folder())
      .map((r) => ({ ...r, files: r.files.filter((f) => !path || f.path === path) }));
  });
  protected readonly files = computed(() => this.shown().flatMap((r) => r.files));
  protected readonly targets = computed(() => {
    const { kind } = this.step();
    const merging = kind === 'merge';
    return open(this.repos()).filter(
      (r) =>
        (!this.folder() || r.id === this.folder()) &&
        // GitHub has nothing to compare in a repository whose work is merged already.
        (kind !== 'pull' || (this.reviews.hosted(r.id) && (!!this.folder() || !r.done))) &&
        // The branch that was chosen here can have the work by now, as when another one refused it.
        (!merging || (apart(r) && !(r.merged && r.into === this.into()[r.id]))),
    );
  });
  protected readonly chosen = computed(() =>
    this.targets().filter((r) => !this.excluded().has(r.id)),
  );
  protected readonly uncommitted = computed(() => this.chosen().filter((r) => r.dirty));
  protected readonly destinations = computed(() =>
    this.targets().map((repo) => ({
      ...repo,
      target: this.into()[repo.id] ?? repo.base,
      options: (this.branches()[repo.id] ?? [repo.base]).filter(
        (branch) => !repo.merged || branch !== repo.into,
      ),
    })),
  );
  protected readonly incomplete = computed(
    () => this.step().kind === 'merge' && away(this.repos()),
  );
  protected readonly commonHead = computed(() => {
    const [first, ...rest] = this.targets();
    return first && rest.every((r) => r.branch === first.branch) ? first.branch : '';
  });
  protected readonly pull = computed<Pull | undefined>(() =>
    this.reviews.pull(this.run(), this.folder() ?? ''),
  );
  /** Why the pull request on screen differs from its run. */
  protected readonly behind = computed(() => {
    const repo = this.repos().find((r) => r.id === this.folder());
    return this.step().kind === 'view' ? lag(this.run(), repo, this.pull()) : undefined;
  });
  /**
   * The changes that the window of a pull request asks to commit. They stay the ones that it began
   * with until it has shown what is different, so that later ones are not committed unseen.
   */
  protected readonly asked = linkedSignal<
    { readonly step: ReviewStep; readonly repo?: RepoChanges },
    RepoChanges | undefined
  >({
    source: () => ({
      step: this.step(),
      repo: this.behind()?.next === 'commit' ? this.shown()[0] : undefined,
    }),
    computation: ({ step, repo }, before) =>
      repo && before?.source.step === step ? (before.value ?? repo) : repo,
  });
  /** Whether a window waits for a decision about the changes that it opened with. */
  readonly deciding = computed(() => this.dialog().isOpen() && this.step().kind !== 'view');
  protected readonly environment = computed(() => {
    const step = this.step();
    return environments.find((e) => step.kind === 'check' && e.env === step.env) ?? environments[0];
  });
  protected readonly guides = computed(() => {
    const { env } = this.environment();
    return steps.map((id, i) => ({ id, text: guides[env][i] }));
  });
  protected readonly revisions = computed(() => revisionsOf(this.repos()));

  protected readonly view = computed(() => {
    const step = this.step();
    const count = this.chosen().length;
    const several = this.targets().length > 1;
    const waits = this.uncommitted().length > 0;
    switch (step.kind) {
      case 'changes':
        return { title: 'Review changes', wide: true };
      case 'merge':
        if (this.incomplete()) return { title: 'Check the source folders' };
        return {
          title: 'Merge to local branches',
          agent: this.run().agent,
          subtitle: `Choose where to merge the changes of ${agentName(this.run().agent)} in each repository.`,
          confirm: 'Merge to ' + joined(this.destinations().map((r) => r.target)),
        };
      case 'pull': {
        const kind = this.draft() ? 'draft PR' : 'PR';
        return {
          title: several ? 'Create pull requests' : 'Create a pull request',
          tile: 'git-pull-request',
          subtitle: pullTitle(this.run()),
          confirm: !count
            ? 'Select a repository'
            : waits
              ? 'Commit changes'
              : several
                ? 'Create ' + plural(count, kind)
                : 'Create ' + kind,
        };
      }
      case 'manual':
        return {
          title: 'Manually create PR',
          subtitle: 'Edit the text before the pull request is created.',
          confirm: waits ? 'Commit changes' : 'Create PR',
        };
      case 'view': {
        const pull = this.pull();
        if (!pull) return { title: 'Pull request' };
        const name = pull.scope.split('/').at(-1);
        const next = this.behind()?.next;
        return {
          title: `${name} #${pull.number} · ${pullLook(pull).label}`,
          confirm: next && { commit: 'Commit changes', push: 'Update PR' }[next],
        };
      }
      case 'check': {
        const { label, icon, hint } = this.environment();
        return {
          title: label,
          tile: icon,
          subtitle: hint,
          confirm: this.checked().length === steps.length ? 'Mark verified' : 'Save progress',
        };
      }
    }
  });
  protected readonly blocked = computed(() => {
    const { kind } = this.step();
    if (this.busy()) return true;
    if (kind === 'manual' || this.asked()) return !this.message().trim();
    if (kind !== 'merge' && kind !== 'pull') return false;
    return !this.chosen().length || (this.uncommitted().length > 0 && !this.message().trim());
  });

  constructor() {
    const action = computed(() => this.view().confirm);
    // "Update PR" goes away once the pull request has the new commits, or is not open anymore.
    effect(() => {
      if (!action()) this.stay();
    });
  }

  open(step: ReviewStep, opener?: HTMLElement | null) {
    this.step.set(step);
    this.error.set(undefined);
    this.draft.set(step.kind === 'pull' && step.mode === 'draft');
    this.excluded.set(new Set());
    this.into.set({});
    this.branches.set({});
    this.limit.set(FILES);
    const { title } = this.run();
    this.message.set(
      step.kind === 'manual' ? pullTitle(this.run()) : title.replaceAll(/\s+/g, ' ').slice(0, 256),
    );
    this.text.set(step.kind === 'manual' ? this.body()() : '');
    this.checked.set(step.kind === 'check' ? this.reviews.done(this.run(), step.env) : []);
    this.dialog().openAfterRender(opener);
    if (step.kind === 'merge' && !this.incomplete()) this.loadBranches();
  }
  private loadBranches() {
    for (const { id, branch } of this.targets()) {
      void request<Branches>('repository.branches', { id }).then(
        ({ branches }) =>
          this.branches.update((all) => ({ ...all, [id]: branches.filter((b) => b !== branch) })),
        // The branch that the run started from stays available.
        () => undefined,
      );
    }
  }
  protected send(id: string, branch: string) {
    this.into.update((all) => ({ ...all, [id]: branch }));
  }
  close() {
    this.dialog().close();
  }
  /** "Merge to…" goes away with the last merge. Its focus stays with the other next steps. */
  protected settle() {
    afterNextRender(
      () => {
        if (document.activeElement !== document.body) return;
        document
          .querySelector<HTMLElement>('#review-actions button')
          ?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
  /** The focus of a button that went away stays in the window. */
  private stay() {
    afterNextRender(
      () => {
        const { element } = this.dialog();
        if (!element.open || element.contains(document.activeElement)) return;
        element.querySelector<HTMLElement>('footer button')?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
  protected include(id: string, on: boolean) {
    this.excluded.update((all) => {
      const next = new Set(all);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  protected mark(id: string, on: boolean) {
    this.checked.update((all) => steps.filter((s) => (s === id ? on : all.includes(s))));
  }
  protected async apply() {
    if (this.blocked()) return;
    const run = this.run();
    const step = this.step();
    const shown = () => this.step() === step && this.dialog().isOpen();
    this.work(run.id, true);
    this.error.set(undefined);
    try {
      let finished = true;
      let news = '';
      if (step.kind === 'merge')
        await this.reviews.merge(run, this.chosen(), this.message(), this.into());
      else if (step.kind === 'check') {
        await this.reviews.check(run, step.env, this.checked());
        this.toasts.report('Checklist saved for this run');
      } else if (step.kind !== 'view' && this.uncommitted().length) {
        // The person sees the new commit before it goes to GitHub.
        await this.reviews.commit(run, this.uncommitted(), this.message());
        finished = false;
        if (shown()) this.writeByHand();
      } else if (step.kind === 'view') {
        const [repo] = this.shown();
        const asked = this.asked();
        const done = asked
          ? await this.record(run, asked)
          : pushedPull(await this.reviews.update(run, repo), repo);
        // The window stays and shows the new commit, before it goes to GitHub and after.
        finished = false;
        if (shown()) news = done;
        else this.toasts.report(done);
      } else news = await this.publish(run, step.kind === 'manual');
      if (finished && shown()) this.close();
      if (news) this.announcer.announce(news);
    } catch (e) {
      const found = problem(e, () => void this.apply());
      if (shown()) {
        this.writeByHand();
        this.error.set(found);
        // The person sees what is different, so the next press is about that.
        if (e instanceof Changed) this.asked.update((asked) => asked && this.shown()[0]);
        // There can be other repositories and branches now.
        if (found && step.kind === 'merge') this.loadBranches();
      } else if (found && !this.destroyRef.destroyed)
        this.failed.emit(`${run.title}: ${found.text}`);
    } finally {
      this.work(run.id, false);
      if (!this.destroyRef.destroyed) this.changed.emit();
    }
  }
  /** Whoever writes the pull request by hand gets to it once everything is committed. */
  private writeByHand() {
    const step = this.step();
    if (step.kind !== 'pull' || step.mode !== 'manual' || !step.folder) return;
    if (!this.uncommitted().length) this.open({ kind: 'manual', folder: step.folder });
  }
  /** Commits what an open pull request does not have yet. The person pushes it in the next step. */
  private async record(run: Run, repo: RepoChanges) {
    await this.reviews.commit(run, [repo], this.message());
    return `Committed the changes in ${repo.name}`;
  }
  private work(id: string, on: boolean) {
    this.working.update((all) => {
      const next = new Set(all);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  /** Returns what to say about a pull request that the person wrote by hand. The others get a message on screen. */
  private async publish(run: Run, manual: boolean) {
    // The person can open another window before the last pull request is there.
    const text = {
      title: manual ? this.message().trim() : pullTitle(run),
      body: manual ? this.text() : this.body()(),
      draft: this.draft(),
    };
    const several = this.targets().length > 1;
    let created = 0;
    let news = '';
    // The backend keeps one confirmed preview at a time.
    for (const repo of this.chosen()) {
      if (this.reviews.published(run, repo)) continue;
      const pull = await this.reviews.publish(run, repo, text);
      if (!pull) continue;
      created++;
      news = createdPull(pull, repo);
    }
    if (!created || manual) return news;
    const kind = (text.draft ? 'draft ' : '') + (created === 1 ? 'PR' : 'PRs');
    this.toasts.report(`Created ${several ? created + ' ' : ''}${kind}`);
    return '';
  }
  /** Quotes the selected code, or the start of the new text when nothing in this file is selected. */
  protected ask(file: ChangedFile, body: HTMLElement) {
    const selection = window.getSelection();
    const inside =
      selection && body.contains(selection.anchorNode) && body.contains(selection.focusNode);
    const picked = inside ? selection.toString().trim() : '';
    const added = file.lines.filter((l) => l.kind === 'add');
    const source = added.length ? added : file.lines.filter((l) => l.kind !== 'hunk');
    const lines = picked ? picked.split('\n') : source.map((l) => l.text);
    const cut = lines.slice(0, QUOTE).map((line) => '> ' + line);
    this.close();
    this.quote.emit([file.path, ...cut].join('\n') + '\n\n');
  }
}

/** Names the exact revision of every changed repository. */
export function revisionsOf(repos: readonly RepoChanges[]) {
  return repos.map((r) => `${r.name} @ ${r.head.slice(0, 12)} (${r.branch})`).join(' · ');
}
