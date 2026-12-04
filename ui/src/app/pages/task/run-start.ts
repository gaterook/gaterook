import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  TemplateRef,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  DevelopmentApi,
  Run,
  RunMode,
  RunPreview,
} from '../../core/api/development.api';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwAgentLogo } from '../../kit/elements/shared/agent-logo';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { matchingSkills, SKILLS_PER_PAGE } from '../agents/skill-search';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { AttachmentDraft, DraftAttachment, GwDraftAttachments, MAX_ATTACHMENTS } from './draft-attachments';
import { GwModelPicker } from './model-picker';
import { GwRunBaseBranch } from './run-base-branch';
import { EFFORTS, MODES, StartChoice, effortLabel, modeLabel, trackerName } from './task.data';
import { TaskStartAttachments } from './task-start-attachments';

/** Worktree directories use the server's generated name, even when the person edits the Git branch. */
export function worktreeOf(folder: string, branch: string): string {
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${sep}.worktrees${sep}${branch.slice(branch.lastIndexOf('/') + 1)}`;
}

/**
 * The box that starts a run on a ticket (kit task.html, `#tk-start`): optional instructions, the agent and account,
 * model, effort and mode under it. `aside` is the run as it will start, one line each, with Options for this run (where
 * it works, the endpoints it may use, its skills and first message), exactly as the core previewed them; the page shows
 * it beside the box. Choosing another account asks the core for a new preview; the message the person edited stays as
 * they wrote it.
 */
@Component({
  selector: 'form[gwRunStart]',
  imports: [RouterLink, GwDialog, GwDialogClose, GwIcon, GwAgentLogo, GwMenu, GwMenuTrigger, GwModelPicker, GwRunBaseBranch, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-composer gw-composer--sticky',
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
  private readonly handoff = inject(TaskStartAttachments);
  private readonly lifetime = inject(DestroyRef);
  private readonly instructionsField = viewChild.required<ElementRef<HTMLTextAreaElement>>('instructionsField');
  protected readonly time = inject(TimeService);

  readonly preview = input.required<RunPreview>();
  private readonly issueKey = computed(() => JSON.stringify([this.preview().connectionId, this.preview().key]));
  protected readonly files = new AttachmentDraft(
    this.issueKey,
    undefined,
    () => this.handoff.take(this.preview().connectionId, this.preview().key),
  );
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
  /** The issue's status now: a start to the status it is in already changes nothing in the ticket system. */
  readonly issueStatus = input<string | null>(null);
  /** What the start says of the issue's other runs: "Its other run stays as it is." */
  readonly others = input('');
  /** Another account was chosen: the page asks for its preview. */
  readonly choose = output<StartChoice>();
  readonly started = output<Run>();
  /** The preview expired: the page asks for a new one. */
  readonly expired = output<void>();

  protected readonly modes = MODES;
  protected readonly efforts = EFFORTS;
  protected readonly effortLabel = effortLabel;
  protected readonly modeLabel = modeLabel;
  /** The Run card and its options drawer, for the page's side column. */
  readonly aside = viewChild.required<TemplateRef<unknown>>('aside');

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
  protected readonly tooManyFiles = computed(() => this.files.items().length + this.images().size > MAX_ATTACHMENTS);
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
  /** What the person adds in the box: it goes after the first message. */
  protected readonly instructions = this.issueDraft<string>();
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
      this.files.pending() ||
      this.tooManyFiles() ||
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
  /** The text that says why Start agent waits. */
  protected readonly why = computed(() => this.tooManyFiles() ? 'tk-start-files-limit' : this.missingFolder() ? 'tk-folder-hint' : this.branchError() ? 'tk-branch-hint'
    : this.preview().problems.length ? 'tk-start-problems' : this.waitingForModel() ? 'tk-model-hint' : null);
  private readonly oneFolder = computed(() => {
    const p = this.preview();
    const ids = this.folderIds();
    return p.folders.length && ids.length === 1 ? p.folders.find(f => f.id === ids[0]) ?? null : null;
  });
  protected readonly workFolder = computed(() => this.oneFolder()?.folderDisplay ?? this.preview().folderDisplay);
  protected readonly workBase = computed(() => {
    const p = this.preview();
    const folder = this.oneFolder();
    if (folder) return this.baseBranchFor(folder.id, folder.baseBranch);
    return p.folders.length ? null : this.baseBranchFor(p.folderSource === 'remote' ? 'remote' : '', p.baseBranch);
  });
  protected readonly canUse = computed(() => {
    const all = this.preview().endpoints.length;
    const on = this.endpoints().size;
    const endpoints = !on ? 'No endpoints' : on < all ? `${on} of ${all} endpoints` : all === 1 ? '1 endpoint' : `All ${all} endpoints`;
    const skills = this.skills().size;
    return skills ? `${endpoints} · ${skills} ${skills === 1 ? 'skill' : 'skills'}` : endpoints;
  });
  protected readonly tracker = computed(() => trackerName(this.preview().trackerKind));
  /** The issue is in the start's status already, so the start leaves it there (as the core does, case aside). */
  protected readonly already = computed(() =>
    this.issueStatus()?.toLowerCase() === this.preview().startStatus?.toLowerCase() && !!this.issueStatus());
  protected readonly worktree = computed(() => {
    const p = this.preview();
    return p.folderDisplay && !this.missingFolder() && !this.reading() && !this.previewFailed() && p.folderIds.length <= 1
      ? worktreeOf(p.folderDisplay, p.branch) : null;
  });

  constructor() {
    this.lifetime.onDestroy(() => {
      if (this.starting()) return;
      const p = this.preview();
      this.handoff.restore(p.connectionId, p.key, this.files.items());
    });
  }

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

  protected pickChoice(value: string): void {
    const c = this.choices().find(choice => `${choice.agent}:${choice.accountId}` === value);
    if (c && !c.unavailable && value !== this.chosen()) this.choose.emit(c);
  }

  /** Enter starts the agent, Shift+Enter starts a new line. */
  protected key(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    void this.submit(e);
  }

  /** Bypass permissions never asks, outside the worktree too: only on the person's word, else the mode goes back. */
  protected async pickMode(id: RunMode): Promise<void> {
    const was = this.mode();
    this.mode.set(id);
    // The menu already shows the pick: render it, so putting it back reaches the screen.
    this.cdr.detectChanges();
    if (id === 'bypass' && !(await this.confirmBypass()()) && this.mode() === id) this.mode.set(was);
  }

  protected toggle(slug: string, on: boolean): void {
    this.endpoints.update((s) => toggled(s, slug, on));
  }

  protected toggleImage(id: string, on: boolean): void {
    this.images.update((s) => toggled(s, id, on));
  }

  protected removeFile(item: DraftAttachment): void {
    if (this.starting()) return;
    this.files.remove(item);
    this.instructionsField().nativeElement.focus();
  }

  protected toggleSkill(id: string, on: boolean): void {
    this.manualSkills.set(toggled(this.skills(), id, on));
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.blocked()) return;
    this.starting.set(true);
    const p = this.preview();
    const extra = this.instructions()?.trim();
    const files = this.files.items();
    try {
      const sent = await this.api.startRun({
        previewId: p.previewId,
        ...(files.length ? { attachments: files.map(file => file.attachment) } : {}),
        ...(this.branch() !== p.branch ? { branch: this.branch() } : {}),
        ...(this.edited() !== null || extra ? { message: extra ? `${this.message()}\n\n${extra}` : this.message() } : {}),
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
      if (this.preview().connectionId === p.connectionId && this.preview().key === p.key) {
        this.files.items.update(current => current.filter(file => !files.includes(file)));
      }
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
      if (this.lifetime.destroyed) {
        this.handoff.restore(p.connectionId, p.key, files);
        return;
      }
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
