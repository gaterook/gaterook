import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { codeOf } from '../client';
import type { Project, Selection } from '../model';
import { Loading } from '../parts';
import { ProjectPicker, UNDECIDED } from '../project-picker';
import { RemedyButton, hasRemedy } from '../remedy';
import { RunRepos, repositoriesOf } from '../run-repos';
import { resolveProject } from '../run-view';
import { failure, type Issue } from './tickets-store';

/** The project and the repositories that the person set up for a message before it became a ticket. */
export interface StartSetup {
  readonly project: string;
  /** Without a pick of the person the ticket decides. */
  readonly picked: boolean;
  readonly rows: readonly Selection[];
}

/** Names the project that the last work on a ticket of this tracker project went to. */
export type UsualProject = (issue: Pick<Issue, 'source' | 'scope'>) => string;

/** Where the work on a new ticket starts. It is independent of where the ticket goes. */
@Component({
  selector: 'div[gwTicketStart]',
  imports: [Loading, ProjectPicker, RemedyButton, RunRepos],
  templateUrl: './ticket-start.html',
  host: { id: 'ticket-workspace', class: 'gw-toolbar studio-scope' },
})
export class TicketStart {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly issue = input.required<Pick<Issue, 'source' | 'scope' | 'key' | 'title'>>();
  readonly projects = input.required<readonly Project[]>();
  readonly folders = input<Readonly<Record<string, string>>>({});
  readonly setup = input<StartSetup>();
  readonly usual = input<UsualProject>(() => '');
  readonly disabled = input(false);

  protected readonly picked = signal<string | undefined>(undefined);
  readonly project = computed(() => {
    const setup = this.setup();
    if (setup?.picked) return this.picked() ?? setup.project;
    const issue = this.issue();
    const usual = this.usual()(issue);
    return this.picked() ?? resolveProject(issue, this.projects(), this.folders(), { usual });
  });
  protected readonly chosen = computed(() => this.projects().find((p) => p.id === this.project()));
  /** The workspace reads its projects again and again. Only another project or a change of it counts. */
  private readonly version = computed(() => this.chosen()?.id + ' ' + this.chosen()?.revision);
  readonly rows = signal<readonly Selection[]>([]);
  protected readonly reading = signal(false);
  protected readonly failed = signal('');
  /** The code of that failure. */
  protected readonly lacking = signal('');
  protected readonly hasRemedy = hasRemedy;
  private reads = 0;

  constructor() {
    effect(() => {
      this.version();
      untracked(() => void this.read());
    });
  }

  protected async read() {
    const read = ++this.reads;
    const project = this.chosen();
    const setup = this.setup();
    this.rows.set([]);
    this.failed.set('');
    this.lacking.set('');
    this.reading.set(!!project);
    if (!project) return;
    try {
      const kept = setup?.project === project.id ? setup.rows : [];
      const { rows } = await repositoriesOf(project, this.folders(), kept);
      if (read === this.reads) this.rows.set(rows);
    } catch (e) {
      if (read === this.reads) {
        this.failed.set(failure(e));
        this.lacking.set(codeOf(e));
      }
    } finally {
      if (read === this.reads) this.reading.set(false);
    }
  }

  /** The run needs a project whose repositories open, or the decision to do without one. */
  validate() {
    if (this.project() !== UNDECIDED && !this.failed()) return true;
    const picker = this.host.querySelector<HTMLElement>('gw-project-picker > button');
    picker?.focus();
    if (picker?.getAttribute('aria-expanded') !== 'true') picker?.click();
    return false;
  }
}
