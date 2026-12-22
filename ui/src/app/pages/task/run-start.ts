import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  TemplateRef,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  DevelopmentApi,
  ProjectBranches,
  ProjectFolder,
  Run,
  RunMode,
  RunPreview,
} from '../../core/api/development.api';
import { AgentModelsStore } from '../../core/stores/agent-models.store';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { ToastService } from '../../kit/toast.service';
import { matchingSkills, SKILLS_PER_PAGE } from '../agents/skill-search';
import { problem } from '../tasks/trackers.data';
import { accountModels } from './account-models';
import { cursorModelOption, savedEffort } from './cursor-model';
import { GwAgentAccountPicker } from './agent-account-picker';
import { AttachmentDraft, DraftAttachment, GwDraftAttachments, MAX_ATTACHMENTS } from './draft-attachments';
import { GwModelPicker } from './model-picker';
import { GwRunBaseBranch } from './run-base-branch';
import { RunMessageDrafts } from './run-message-drafts';
import { MODES, StartChoice, TASK_LEVELS, fileName, modeLabel, trackerName } from './task.data';
import { TaskStartAttachments } from './task-start-attachments';

/** Worktree directories use the server's generated name, even when the person edits the Git branch. */
export function worktreeOf(folder: string, branch: string): string {
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${sep}.worktrees${sep}${branch.slice(branch.lastIndexOf('/') + 1)}`;
}

/** The core reports a lone GitHub clone outside the configured list, and includes it as "remote" in mixed runs. */
export function previewFolders(p: RunPreview): readonly ProjectFolder[] {
  return p.folderSource === 'remote' && p.folder && p.folderDisplay
    ? [{ id: 'remote', folder: p.folder, folderDisplay: p.folderDisplay, baseBranch: p.baseBranch }]
    : p.folders;
}

export function previewFolderIds(p: RunPreview | null): readonly string[] {
  return p?.folderSource === 'remote' ? ['remote'] : p?.folderIds ?? [];
}

/**
 * What the start box has of a run before the core's first preview of the issue is in: the issue alone, no choices.
 * Pass it with `placeholder`: none of its empty values is shown, kept as a choice or sent.
 */
export function placeholderPreview(connectionId: string, key: string, trackerKind: string): RunPreview {
  return {
    previewId: '', connectionId, trackerKind, key, title: key, url: null, scope: null, folder: null, folderDisplay: null,
    folders: [], folderId: null, folderIds: [], remoteBranches: [], folderSource: null, baseBranch: null, branch: '',
    agent: '', agentName: '', accountId: '', accountName: '', mode: 'ask', model: null, effort: null, message: '',
    masked: 0, endpoints: [], problems: [], expiresAt: '', startStatus: null, warnings: [], images: [], skills: [],
  };
}

/**
 * The box that starts a run on a ticket (kit task.html, `#tk-start`): optional instructions, the agent and account,
 * model, effort and mode under it. `aside` is the run as it will start, one line each, with Options for this run (where
 * it works, the endpoints it may use, its skills and first message), exactly as the core previewed them; the page shows
 * it beside the box. Choosing another account, repository or base branch asks the core for a new preview; the message
 * the person edited stays as they wrote it. Nothing waits for that preview: the choices stay open, a later one replaces
 * it, and Start agent pressed meanwhile starts once it is in. The box shows before the first preview too
 * (`placeholder`): the instructions and Start agent work at once, and the choices show when the preview is in.
 */
@Component({
  selector: 'form[gwRunStart]',
  imports: [NgTemplateOutlet, RouterLink, GwDialog, GwDialogClose, GwIcon, GwMenu, GwMenuTrigger, GwAgentAccountPicker, GwModelPicker,
    GwRunBaseBranch, GwDraftAttachments],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-composer',
    '[class.gw-composer--sticky]': '!compact()',
    id: 'tk-start',
    method: 'dialog',
    'aria-labelledby': 'tk-start-t',
    '(submit)': 'submit($event)',
  },
  templateUrl: './run-start.html',
  styleUrl: './run-start.css',
})
export class GwRunStart {
  private readonly api = inject(DevelopmentApi);
  private readonly modelStore = inject(AgentModelsStore);
  private readonly toasts = inject(ToastService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly handoff = inject(TaskStartAttachments);
  private readonly startDrafts = inject(RunMessageDrafts).starts;
  private readonly lifetime = inject(DestroyRef);
  private readonly menus = inject(MenuService);
  private readonly repositoryMenu = viewChild<GwMenu>('repoMenu');
  private readonly instructionsField = viewChild.required<ElementRef<HTMLTextAreaElement>>('instructionsField');
  protected readonly time = inject(TimeService);

  readonly preview = input.required<RunPreview>();
  /**
   * `preview` is {@link placeholderPreview}: the core's first preview of the issue isn't in yet. The box takes
   * instructions, files and a Start agent that waits for that preview; nothing of the run is shown until it is in.
   */
  readonly placeholder = input(false);
  readonly compact = input(false);
  protected readonly issueKey = computed(() => JSON.stringify([this.preview().connectionId, this.preview().key]));
  protected readonly files = new AttachmentDraft(
    this.issueKey,
    undefined,
    () => this.handoff.take(this.preview().connectionId, this.preview().key),
  );
  readonly choices = input<readonly StartChoice[]>([]);
  /** The tracker's host, for a clone found by its remote: `github.com`. */
  readonly host = input('');
  /** A new preview of the latest choices is being read (another agent, account, repository or base branch). */
  readonly reading = input(false);
  readonly previewFailed = input(false);
  readonly requestedFolders = input<readonly string[]>();
  readonly manualFolders = input<ReadonlyMap<string, ProjectBranches>>(new Map());
  readonly pickingFolder = input(false);
  readonly addFolder = output<void>();
  readonly chooseFolders = output<readonly string[] | undefined>();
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
  protected readonly modeLabel = modeLabel;
  /** The Run card and its options drawer, for the page's side column. */
  readonly aside = viewChild.required<TemplateRef<unknown>>('aside');

  private readonly previewIds = computed(() => previewFolderIds(this.preview()));
  private readonly folderIds = computed(() => this.requestedFolders() ?? this.previewIds());
  protected readonly repositories = computed(() => {
    const p = this.preview();
    const manual = this.manualFolders();
    const known = new Map(previewFolders(p).map(folder => [folder.id, folder]));
    // The preview contains selected grants only. Keep all picked rows in the order they were added.
    const folders = [...known.values()].filter(folder => !manual.has(folder.id));
    for (const [id, choice] of manual) folders.push(known.get(id) ?? choice.folder);
    const names = folders.map(f => fileName(f.folderDisplay));
    return folders.map((f, i) => ({
      id: f.id, path: f.folderDisplay, base: this.baseBranchFor(f.id, f.baseBranch),
      name: names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : f.folderDisplay,
      selected: this.folderIds().includes(f.id),
      branches: f.id === 'remote' ? p.remoteBranches : manual.get(f.id)?.branches,
    }));
  });
  protected readonly selectedRepositories = computed(() => this.repositories().filter(r => r.selected));
  protected readonly missingFolder = computed(() => this.repositories().length > 0 && !this.selectedRepositories().length);
  protected readonly optionsOpen = signal(false);
  private readonly searchingBases = linkedSignal({
    source: () => this.optionsOpen() ? 'drawer' : this.repositoryMenu()?.open ? 'popover' : null,
    computation: (): ReadonlySet<string> => new Set(),
  });
  protected readonly unresolvedBase = computed(() => this.selectedRepositories().some(r => this.searchingBases().has(r.id)));
  protected readonly catalog = accountModels(
    () => this.preview().accountId, () => this.preview().agent, (): string => this.requestedModel(),
  );
  protected readonly modelChoice = this.reviewChoice<string | null>(() => null);
  private readonly requestedModel = computed<string>(() => {
    const picked = this.modelChoice();
    if (picked !== null) return picked;
    const { agent, model } = this.preview();
    // The preview is newer than the cached shortcuts. Cursor may need to probe for the saved variant.
    if (model && (agent === 'cursor' || this.catalog.loading() || this.catalog.options().some(m => m.id === model))) {
      return model;
    }
    return this.catalog.recentIds()[0] ?? '';
  });
  protected readonly waitingForModel = computed(() =>
    this.catalog.loading() && !!(this.modelChoice() ?? this.preview().model) ||
    this.catalog.checkingModes() && (this.preview().agent === 'cursor' || this.ultraChoice() !== null || this.fastChoice() !== null));
  protected readonly model = computed<string>(() => {
    const chosen = this.requestedModel();
    if (this.catalog.loading()) return chosen;
    if (this.preview().agent === 'cursor') {
      if (this.catalog.checkingModes()) return chosen;
      return cursorModelOption(chosen, this.catalog.options())?.id ?? '';
    }
    return this.catalog.options().some(m => m.id === chosen) ? chosen : '';
  });
  protected readonly effortChoice = this.reviewChoice<string | null>(() => null);
  protected readonly effort = computed(() => this.effortChoice() ?? this.preview().effort ??
    savedEffort(this.catalog.savedEfforts(), this.preview().agent, this.model(), TASK_LEVELS));
  protected readonly ultraChoice = this.reviewChoice<boolean | null>(() => null);
  protected readonly fastChoice = this.reviewChoice<boolean | null>(() => null);
  protected readonly nativeModes = computed(() => this.catalog.nativeModes(
    this.preview().agent, this.model(), this.effort(), this.ultraChoice(), this.fastChoice(),
  ));
  /**
   * The permission mode, one for every new task: the first preview of the issue names the mode chosen last, and only a
   * pick here changes it. Another agent, account, repository or base branch keeps it, and so does a later preview naming
   * a mode chosen meanwhile for another task. The stand-in before the first preview has no id: its mode gives way.
   */
  private readonly modeState = linkedSignal<RunPreview, ModeState>({
    source: this.preview,
    computation: (next, previous) =>
      previous?.value.named && previous.source.connectionId === next.connectionId && previous.source.key === next.key
        ? previous.value : { mode: next.mode, named: !!next.previewId },
  });
  protected readonly mode = computed(() => this.modeState().mode);
  protected readonly supportsTurbo = computed(() => ['codex', 'claude-code'].includes(this.preview().agent));
  protected readonly turboCode = this.reviewChoice(() => false);
  protected readonly turboConcurrency = this.reviewChoice(() => '25');
  protected readonly invalidTurboLimit = computed(() => {
    const limit = Number(this.turboConcurrency());
    return this.turboCode() && (!Number.isInteger(limit) || limit < 1 || limit > 25);
  });
  protected readonly endpoints = this.reviewChoice<ReadonlySet<string>>(p => new Set(p.endpoints.map(e => e.slug)));
  protected readonly images = this.reviewChoice<ReadonlySet<string>>(p => new Set(p.images.map(i => i.id)));
  protected readonly tooManyFiles = computed(() => this.files.items().length + this.images().size > MAX_ATTACHMENTS);
  protected readonly attachedFolders = computed(() => this.files.items().filter(f => f.folder).length);
  protected readonly attachedFiles = computed(() => this.files.items().length - this.attachedFolders());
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
  protected readonly instructions = computed(() => this.startDrafts.texts().get(this.issueKey())?.text ?? '');
  protected writeInstructions(issue: string, text: string): void {
    this.startDrafts.write(issue, text);
  }
  protected readonly editedBranch = this.issueDraft<string>();
  protected readonly branch = computed(() => this.editedBranch() ?? this.preview().branch);
  protected readonly branchError = computed(() => {
    // The branch comes with the first preview.
    if (this.placeholder()) return null;
    const branch = this.branch();
    if (!branch) return 'Enter a new branch name.';
    if (!/^[A-Za-z0-9._/-]{1,255}$/.test(branch)) return 'Use up to 255 letters, numbers, dots, underscores, slashes or hyphens.';
    if (/^HEAD$|^refs\//i.test(branch) || /^[-./]|[./]$|\.\.|\/\/|\/\.|\.lock(?:\/|$)/.test(branch)) {
      return 'Choose a valid Git branch name.';
    }
    const taken = this.selectedRepositories().some(repo => repo.base === branch);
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
  /** A newer choice wins when two saves overlap. */
  private modeSave = 0;
  /** Start agent was pressed while the run was prepared, first or for a changed choice: it starts once that is done. */
  private readonly queued = signal(false);
  /**
   * The first preview, the preview of the latest choices or the account's models are on their way; nothing else waits
   * for them. A first preview that failed isn't on its way: a start held for it is dropped.
   */
  private readonly preparing = computed(() =>
    (this.placeholder() && !this.previewFailed()) || this.reading() || this.waitingForModel());
  /** Start agent can't be pressed: a start is under way, or waiting for the run to be prepared wouldn't help. */
  protected readonly blocked = computed(
    () =>
      this.starting() ||
      this.pickingFolder() ||
      this.files.pending() ||
      // A restored folder may be about to enter Bypass. Let the person see the saved mode before starting.
      (this.placeholder() && this.attachedFolders() > 0) ||
      this.tooManyFiles() ||
      this.previewFailed() ||
      this.missingFolder() ||
      this.unresolvedBase() ||
      this.invalidTurboLimit() ||
      !!this.branchError() ||
      // A preview on its way replaces this one's folders, problems and message: they count once it is in.
      (!this.reading() && !this.placeholder() && (
        this.folderIds().length !== this.previewIds().length ||
        this.folderIds().some(id => !this.previewIds().includes(id)) ||
        this.preview().problems.length > 0 ||
        !this.message().trim())),
  );
  /** The text that says why Start agent waits. */
  protected readonly why = computed(() => {
    if (this.invalidTurboLimit()) return 'tk-turbo-limit-error';
    if (this.placeholder() && this.attachedFolders()) return 'tk-folder-mode';
    if (this.tooManyFiles()) return 'tk-start-files-limit';
    if (this.missingFolder() || this.unresolvedBase()) return 'tk-repositories-hint';
    if (this.branchError()) return 'tk-branch-hint';
    if (this.preview().problems.length) return 'tk-start-problems';
    return this.waitingForModel() ? 'tk-model-hint' : null;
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
    afterRenderEffect(onCleanup => {
      const menu = this.repositoryMenu();
      if (!menu?.open) return;
      this.menus.place();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => { if (menu.open) this.menus.place(); });
      observer.observe(menu.element);
      onCleanup(() => observer.disconnect());
    });
    // A start pressed while the run was prepared goes on with the new preview, or stops where that preview can't start.
    effect(() => {
      if (!this.queued() || this.preparing()) return;
      untracked(() => {
        this.queued.set(false);
        this.starting.set(false);
        void this.start();
      });
    });
    this.lifetime.onDestroy(() => {
      this.repositoryMenu()?.close(false);
      // A start sent hands the files back itself if it fails; one still waiting sent nothing.
      if (this.starting() && !this.queued()) return;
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
    if (!checked) this.setBaseSearching(id, false);
    const selected = toggled(new Set(this.folderIds()), id, checked);
    this.chooseFolders.emit(this.repositories().map(f => f.id).filter(folder => selected.has(folder)));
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

  /** Enter starts the agent, Shift+Enter starts a new line. */
  protected key(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    void this.submit(e);
  }

  /**
   * Bypass permissions never asks, outside the worktree too: only on the person's word, else the mode goes back.
   * A choice that stays is the mode every later task starts in.
   */
  protected async pickMode(id: RunMode): Promise<void> {
    const was = this.modeState();
    if (id === was.mode) return;
    const save = ++this.modeSave;
    // Only this pick goes back: not a later one, nor the mode of another issue shown meanwhile.
    const picked: ModeState = { mode: id, named: true };
    this.modeState.set(picked);
    // The menu already shows the pick: render it, so putting it back reaches the screen.
    this.cdr.detectChanges();
    if (id === 'bypass' && !(await this.confirmBypass()())) {
      if (this.modeState() === picked) this.modeState.set(was);
      return;
    }
    if (save !== this.modeSave) return;
    try {
      await this.api.rememberRunMode(id);
    } catch (err) {
      if (this.modeState() === picked) this.modeState.set(was);
      const refused = problem(err, 'The mode wasn’t kept');
      this.toasts.show({ tone: 'danger', title: refused.title, body: refused.detail });
    }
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
    if (this.preparing()) {
      // Held as a start is until the preview of what the person chose, or the account's models, are in.
      this.starting.set(true);
      this.queued.set(true);
      return;
    }
    await this.start();
  }

  private async start(): Promise<void> {
    if (this.blocked() || this.preparing()) return;
    this.starting.set(true);
    const p = this.preview();
    const modes = this.nativeModes();
    const model = this.model();
    const issue = this.issueKey();
    const submitted = this.startDrafts.texts().get(issue);
    const extra = submitted?.text.trim();
    const files = this.files.items();
    try {
      const sent = await this.api.startRun({
        ...(this.supportsTurbo() && this.turboCode() && { turboCode: true, turboConcurrency: Number(this.turboConcurrency()) }),
        previewId: p.previewId,
        ...(files.length ? { attachments: files.map(file => file.attachment) } : {}),
        ...(this.branch() !== p.branch ? { branch: this.branch() } : {}),
        ...(this.edited() !== null || extra ? { message: extra ? `${this.message()}\n\n${extra}` : this.message() } : {}),
        mode: this.mode(),
        ...(model || this.modelChoice() === '' ? { model } : {}),
        ...(this.effort() || p.effort ? { effort: this.effort() } : {}),
        ...(this.ultraChoice() !== null && modes.ultra !== null ? { ultraMode: modes.ultra } : {}),
        ...(this.fastChoice() !== null && modes.fast !== null ? { fastMode: modes.fast } : {}),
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
      if (submitted && this.startDrafts.texts().get(issue) === submitted) this.startDrafts.write(issue, '');
      const current = !this.lifetime.destroyed && this.issueKey() === issue;
      if (current) {
        this.files.items.update(current => current.filter(file => !files.includes(file)));
      }
      if (sent.warnings.length)
        this.toasts.show({
          tone: 'warning',
          title: `${p.key}: not everything was done`,
          body: sent.warnings.join(' '),
        });
      if (p.accountId) this.modelStore.rememberModel(p.accountId, model);
      if (current) this.started.emit(sent.run);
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

/** The start box's mode, and whether a preview or the person named it rather than the stand-in. */
interface ModeState {
  readonly mode: RunMode;
  readonly named: boolean;
}

function toggled(set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}
