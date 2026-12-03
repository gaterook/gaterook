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
import { EFFORTS, MODES, StartChoice, trackerName } from './task.data';

/** Where a run's worktree goes: `.worktrees` in the folder, named as the branch without GateRook's prefix. */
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
  imports: [RouterLink, GwIcon, GwClientMark],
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
  readonly chooseFolder = output<string | undefined>();
  /** Asks the person before Bypass permissions; true once they confirmed. Without it nothing is bypassed. */
  readonly confirmBypass = input<() => Promise<boolean>>(() => Promise.resolve(false));
  /** Another account was chosen: the page asks for its preview. */
  readonly choose = output<StartChoice>();
  readonly started = output<Run>();
  /** The preview expired: the page asks for a new one. */
  readonly expired = output<void>();

  protected readonly modes = MODES;
  protected readonly efforts = EFFORTS;

  protected readonly folderChoice = linkedSignal(() => this.preview().folderId);
  protected readonly chosen = computed(() => `${this.preview().agent}:${this.preview().accountId}`);
  protected readonly allFolders = computed(() => this.preview().folders.length > 1 && !this.preview().folderId);
  protected readonly catalog = accountModels(() => this.preview().accountId);
  protected readonly model = this.reviewChoice(p => p.model ?? '');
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
  private readonly manualSkills = linkedSignal<RunPreview, ReadonlySet<string> | null>({
    source: this.preview,
    computation: (next, previous) => previous?.source.connectionId === next.connectionId
      && previous.source.key === next.key ? previous.value : null,
  });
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
  protected readonly edited = signal<string | null>(null);
  protected readonly message = computed(() => this.edited() ?? this.preview().message);
  protected readonly starting = signal(false);
  protected readonly blocked = computed(
    () =>
      this.starting() ||
      this.reading() ||
      this.previewFailed() ||
      this.folderChoice() !== this.preview().folderId ||
      this.preview().problems.length > 0 ||
      !this.message().trim(),
  );
  protected readonly tracker = computed(() => trackerName(this.preview().trackerKind));
  protected readonly worktree = computed(() => {
    const p = this.preview();
    return p.folderDisplay && !this.allFolders() ? worktreeOf(p.folderDisplay, p.branch) : null;
  });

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

  protected pickFolder(id: string): void {
    this.folderChoice.set(id || null);
    this.chooseFolder.emit(id || undefined);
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
        ...(this.edited() !== null ? { message: this.message() } : {}),
        mode: this.mode(),
        ...(this.catalog.options().some(option => option.id === this.model()) ? { model: this.model() } : {}),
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
