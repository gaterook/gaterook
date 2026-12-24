import {
  Component,
  ElementRef,
  computed,
  effect,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GwIcon } from '../../kit/icons';
import { codeOf } from '../client';
import type { Project, Selection } from '../model';
import { AgentMark, Loading, agentName } from '../parts';
import { UNDECIDED } from '../project-picker';
import { RemedyButton, hasRemedy } from '../remedy';
import { RunRepos, placement, repositoriesOf } from '../run-repos';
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

/** Where the work on a new ticket starts, and who does it. It is independent of where the ticket goes. */
@Component({
  selector: 'div[gwTicketStart]',
  imports: [AgentMark, FormsModule, GwIcon, Loading, RemedyButton, RunRepos],
  templateUrl: './ticket-start.html',
  host: { id: 'ticket-workspace', class: 'gw-toolbar' },
})
export class TicketStart {
  private readonly field = viewChild.required<ElementRef<HTMLSelectElement>>('field');

  readonly issue = input.required<Pick<Issue, 'source' | 'scope' | 'key' | 'title'>>();
  readonly projects = input.required<readonly Project[]>();
  readonly folders = input<Readonly<Record<string, string>>>({});
  readonly setup = input<StartSetup>();
  readonly usual = input<UsualProject>(() => '');
  /** The app and the approvals of the run. */
  readonly worker = input<{ readonly agent: string; readonly mode: string }>();
  readonly disabled = input(false);

  protected readonly undecided = UNDECIDED;
  protected readonly picked = signal<string | undefined>(undefined);
  readonly project = computed(() => {
    const setup = this.setup();
    if (setup?.picked) return this.picked() ?? setup.project;
    const issue = this.issue();
    const usual = this.usual()(issue);
    return this.picked() ?? resolveProject(issue, this.projects(), this.folders(), { usual });
  });
  protected readonly agentName = agentName;
  protected readonly chosen = computed(() => this.projects().find((p) => p.id === this.project()));
  /** The workspace reads its projects again and again. Only another project or a change of it counts. */
  private readonly version = computed(() => this.chosen()?.id + ' ' + this.chosen()?.revision);
  readonly rows = signal<readonly Selection[]>([]);
  protected readonly reading = signal(false);
  protected readonly failed = signal('');
  /** The code of that failure. */
  protected readonly lacking = signal('');
  protected readonly hasRemedy = hasRemedy;
  protected readonly sources = computed(() =>
    this.rows()
      .filter((row) => row.included)
      .map(placement),
  );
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
    const field = this.field().nativeElement;
    field.setCustomValidity(
      this.project() === UNDECIDED
        ? 'Choose a work project or No Project.'
        : this.failed()
          ? 'The repositories of this project did not open. Choose another project or No Project.'
          : '',
    );
    return field.reportValidity();
  }
}
