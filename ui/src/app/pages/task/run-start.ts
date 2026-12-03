import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  DevelopmentApi,
  Run,
  RunMode,
  RunPreview,
  RunPreviewImage,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { matchingSkills, SKILLS_PER_PAGE } from '../agents/skill-search';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { GwModelPicker } from './model-picker';
import { GwRunBaseBranch } from './run-base-branch';
import { EFFORTS, MODES, StartChoice, trackerName } from './task.data';

/** Worktree directories use the server's generated name, even when the person edits the Git branch. */
export function worktreeOf(folder: string, branch: string): string {
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${sep}.worktrees${sep}${branch.slice(branch.lastIndexOf('/') + 1)}`;
}

const PICTURES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A picture of the ticket as a `data:` address, only for the formats trackers send and plain base64; else null. */
export function pictureSrc(image: Pick<RunPreviewImage, 'mimeType' | 'data'>): string | null {
  return PICTURES.has(image.mimeType) && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
    ? `data:${image.mimeType};base64,${image.data}`
    : null;
}

/**
 * The start review of a ticket (kit task.html, `#tk-start`): the agent and account, where it works, the model, effort
 * and mode, the endpoints it may use and its first message, exactly as the core previewed them. Choosing another
 * account asks the core for a new preview; the message the person edited stays as they wrote it.
 */
@Component({
  selector: 'form[gwRunStart]',
  imports: [RouterLink, GwIcon, GwClientMark, GwModelPicker, GwRunBaseBranch],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-card',
    id: 'tk-start',
    method: 'dialog',
    'aria-labelledby': 'tk-start-t',
    '(submit)': 'submit($event)',
  },
  templateUrl: './run-start.html',
})
export class GwRunStart {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly cdr = inject(ChangeDetectorRef);
  protected readonly time = inject(TimeService);

  readonly preview = input.required<RunPreview>();
  readonly choices = input<readonly StartChoice[]>([]);
  /** The tracker's host, for a clone found by its remote: `github.com`. */
  readonly host = input('');
  /** A new preview is being read (another account chosen). */
  readonly reading = input(false);
  readonly previewFailed = input(false);
  readonly requestedFolders = input<readonly string[]>();
  readonly chooseFolders = output<readonly string[]>();
  readonly requestedBases = input<Readonly<Record<string, string>>>({});
  readonly chooseBase = output<{ id: string; branch: string }>();
  /** Asks the person before Bypass permissions; true once they confirmed. Without it nothing is bypassed. */
  readonly confirmBypass = input<() => Promise<boolean>>(() => Promise.resolve(false));
  /** Another account was chosen: the page asks for its preview. */
  readonly choose = output<StartChoice>();
  readonly started = output<Run>();
  /** The preview expired: the page asks for a new one. */
  readonly expired = output<void>();

  protected readonly modes = MODES;
  protected readonly efforts = EFFORTS;

  protected readonly folderIds = computed(() => this.requestedFolders() ?? this.preview().folderIds);
  protected readonly missingFolder = computed(() => this.preview().folders.length > 0 && !this.folderIds().length);
  private readonly searchingBases = signal<ReadonlySet<string>>(new Set());
  protected readonly chosen = computed(() => `${this.preview().agent}:${this.preview().accountId}`);
  protected readonly catalog = accountModels(() => this.preview().accountId);
  protected readonly modelChoice = this.reviewChoice<string | null>(() => null);
  protected readonly waitingForModel = computed(() =>
    this.catalog.loading() && !!(this.modelChoice() ?? this.preview().model));
  protected readonly model = computed(() => {
    if (this.catalog.loading()) return this.modelChoice() ?? this.preview().model ?? '';
    const chosen = this.modelChoice() ?? this.catalog.recentIds()[0] ?? this.preview().model ?? '';
    return this.catalog.options().some(m => m.id === chosen) ? chosen : '';
  });
  protected readonly effort = this.reviewChoice(p => p.effort ?? '');
  protected readonly mode = this.reviewChoice(p => p.mode);
  protected readonly endpoints = this.reviewChoice<ReadonlySet<string>>(p => new Set(p.endpoints.map(e => e.slug)));
  protected readonly images = this.reviewChoice<ReadonlySet<string>>(p => new Set(p.images.map(i => i.id)));
  protected readonly recommendations = resource({
    params: () => this.preview().skills.length ? this.preview().previewId : undefined,
    loader: ({ params }) => this.api.recommendSkills(params),
  });
  protected readonly recommended = computed(() => new Set(
    this.recommendations.hasValue() ? this.recommendations.value().recommended : [],
  ));
  /** A person's choice, including no skills, stays with the issue across account and folder changes. */
  private readonly manualSkills = this.issueDraft<ReadonlySet<string>>();
  protected readonly skills = computed(() => this.manualSkills() ?? this.recommended());
  protected readonly browsingSkills = signal(false);
  protected readonly skillSearch = signal('');
  protected readonly skillLimit = linkedSignal({ source: this.skillSearch, computation: () => SKILLS_PER_PAGE });
  protected readonly matching = computed(() => matchingSkills(this.preview().skills, this.skillSearch()));
  protected readonly visibleSkills = computed(() => this.browsingSkills()
    ? this.matching().slice(0, this.skillLimit())
    : this.preview().skills.filter(skill => this.skills().has(skill.id) || this.recommended().has(skill.id)));

  protected showMoreSkills(): void {
    this.skillLimit.update(limit => limit + SKILLS_PER_PAGE);
  }
  /** The first message as the person edited it; null while it is the suggested one. */
  protected readonly edited = this.issueDraft<string>();
  protected readonly editedBranch = this.issueDraft<string>();
  protected readonly branch = computed(() => this.editedBranch() ?? this.preview().branch);
  protected readonly branchError = computed(() => {
    const branch = this.branch();
    if (!branch) return 'Enter a new branch name.';
    if (!/^[A-Za-z0-9._/-]{1,255}$/.test(branch)) return 'Use up to 255 letters, numbers, dots, underscores, slashes or hyphens.';
    if (/^HEAD$|^refs\//i.test(branch) || /^[-./]|[./]$|\.\.|\/\/|\/\.|\.lock(?:\/|$)/.test(branch)) {
      return 'Choose a valid Git branch name.';
    }
    const p = this.preview();
    const taken = p.folders.some(f => this.folderIds().includes(f.id) && this.baseBranchFor(f.id, f.baseBranch) === branch)
      || (p.folderSource === 'remote' && this.baseBranchFor('remote', p.baseBranch) === branch);
    if (taken) return 'Choose a new branch name that differs from the base branch.';
    return null;
  });
  protected readonly message = computed(() => {
    const p = this.preview();
    const branch = this.branch();
    const edited = this.edited();
    if (edited !== null) return edited;
    if (branch === p.branch || this.branchError()) return p.message;
    // Match the core's replacement of the generated branch, preserving longer branch names in the ticket.
    const proposal = p.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return p.message.replace(new RegExp(proposal + '(?![\\w/-])', 'g'), () => branch);
  });
  protected readonly starting = signal(false);
  protected readonly blocked = computed(
    () =>
      this.starting() ||
      this.reading() ||
      this.previewFailed() ||
      this.waitingForModel() ||
      this.missingFolder() ||
      this.folderIds().some(id => this.searchingBases().has(id)) ||
      (this.preview().folderSource === 'remote' && this.searchingBases().has('remote')) ||
      this.folderIds().length !== this.preview().folderIds.length ||
      this.folderIds().some(id => !this.preview().folderIds.includes(id)) ||
      !!this.branchError() ||
      this.preview().problems.length > 0 ||
      !this.message().trim(),
  );
  protected readonly tracker = computed(() => trackerName(this.preview().trackerKind));
  protected readonly worktree = computed(() => {
    const p = this.preview();
    return p.folderDisplay && !this.missingFolder() && !this.reading() && !this.previewFailed() && p.folderIds.length <= 1
      ? worktreeOf(p.folderDisplay, p.branch) : null;
  });

  private issueDraft<T>() {
    return linkedSignal<RunPreview, T | null>({
      source: this.preview,
      computation: (next, previous) => previous?.source.connectionId === next.connectionId
        && previous.source.key === next.key ? previous.value : null,
    });
  }

  /** A folder change or a retry must preserve what the person selected or excluded for this run. */
  private reviewChoice<T>(initial: (preview: RunPreview) => T) {
    return linkedSignal<RunPreview, T>({
      source: this.preview,
      computation: (next, previous) => {
        const last = previous?.source;
        return last && last.connectionId === next.connectionId && last.key === next.key
          && last.agent === next.agent && last.accountId === next.accountId
          ? previous.value : initial(next);
      },
    });
  }

  protected toggleFolder(id: string, checked: boolean): void {
    const selected = toggled(new Set(this.folderIds()), id, checked);
    if (!checked) this.setBaseSearching(id, false);
    this.chooseFolders.emit(this.preview().folders.map(f => f.id).filter(folder => selected.has(folder)));
  }

  protected baseBranchFor(id: string, fallback: string | null): string | null {
    return this.requestedBases()[id] ?? fallback;
  }

  protected pickBaseBranch(id: string, branch: string): void {
    this.chooseBase.emit({ id, branch });
  }

  protected setBaseSearching(id: string, searching: boolean): void {
    this.searchingBases.update(current => toggled(current, id, searching));
  }

  protected pick(c: StartChoice): void {
    if (`${c.agent}:${c.accountId}` !== this.chosen()) this.choose.emit(c);
  }

  /** Bypass permissions never asks, outside the worktree too: only on the person's word, else the mode goes back. */
  protected async pickMode(id: RunMode): Promise<void> {
    const was = this.mode();
    this.mode.set(id);
    // The radio already shows the pick: render it, so putting it back reaches the screen.
    this.cdr.detectChanges();
    if (id === 'bypass' && !(await this.confirmBypass()()) && this.mode() === id) this.mode.set(was);
  }

  protected toggle(slug: string, on: boolean): void {
    this.endpoints.update((s) => toggled(s, slug, on));
  }

  protected toggleImage(id: string, on: boolean): void {
    this.images.update((s) => toggled(s, id, on));
  }

  protected toggleSkill(id: string, on: boolean): void {
    this.manualSkills.set(toggled(this.skills(), id, on));
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.blocked()) return;
    this.starting.set(true);
    const p = this.preview();
    try {
      const sent = await this.api.startRun({
        previewId: p.previewId,
        ...(this.branch() !== p.branch ? { branch: this.branch() } : {}),
        ...(this.edited() !== null ? { message: this.message() } : {}),
        mode: this.mode(),
        ...(this.model() || this.modelChoice() === '' ? { model: this.model() } : {}),
        ...(this.effort() ? { effort: this.effort() } : {}),
        // In the preview's order: the core takes the slugs as they come.
        endpoints: p.endpoints.map((x) => x.slug).filter((s) => this.endpoints().has(s)),
        // Starting while analysis is pending uses its result unless the person made a choice.
        ...(this.manualSkills() !== null || !this.recommendations.isLoading()
          ? { skills: p.skills.filter(s => this.skills().has(s.id)).map(s => s.id) }
          : {}),
        ...(p.images.length
          ? { images: p.images.map((i) => i.id).filter((id) => this.images().has(id)) }
          : {}),
      });
      this.toasts.show({
        title: 'Starting the agent',
        body: 'Making the worktree, then the agent reads the ticket. You can follow it here.',
      });
      if (sent.warnings.length)
        this.toasts.show({
          tone: 'warning',
          title: `${p.key}: not everything was done`,
          body: sent.warnings.join(' '),
        });
      this.started.emit(sent.run);
    } catch (err) {
      const pr = problem(err, 'The agent didn’t start');
      this.toasts.show({ tone: 'danger', title: pr.title, body: pr.detail });
      if (pr.title === 'Preview expired') this.expired.emit();
    } finally {
      this.starting.set(false);
    }
  }
}

function toggled(set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}
