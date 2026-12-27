import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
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
  untracked,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { Toasts } from '../../kit/toast';
import { Origins, folderIcon, type FolderNames } from '../folders';
import { relevant, type Project, type Run } from '../model';
import { BusyButton } from '../parts';
import { DeleteRunButton } from '../run-delete';
import { active, runPath } from '../run-view';
import { MemoryCard } from '../memory/memory-card';
import { TaskPicker } from '../task-picker';
import { TicketSettings } from '../tickets/ticket-settings';
import { SourceNotes } from '../tickets/source-notes';
import {
  TicketsStore,
  hasError,
  limitText,
  type Issue,
  type Provider,
} from '../tickets/tickets-store';
import { ProjectSources } from './project-sources';
import { githubSummary, jiraSummary, repositoriesOf } from './sources';
import { found, placeOfRun, wordsOf, workOf, type Place } from './work';
import { RowAction } from './row-action';
import { Finishing } from './finish-window';
import { groups, needsFirst, stageOf, unclosed, type Stage } from './stages';
import { WorkRow } from './work-row';
import { WorkSearch } from './work-search';

const ALL = 'All work';
const CHATS = 'Chats';
/** Tickets of a project that the loaded lists leave out come one by one, so only a few of them do. */
const EXTRA = 10;

interface Row {
  readonly id: string;
  readonly path: string;
  readonly issue?: Issue;
  readonly run?: Run;
  readonly group: Stage;
  readonly place: Place;
  readonly updated: number;
}

/** The folders and the task sources of a project, and all the work that belongs to it. */
@Component({
  selector: 'div[gwProjectPage]',
  imports: [
    BusyButton,
    DeleteRunButton,
    GwDialog,
    GwIcon,
    MemoryCard,
    NgTemplateOutlet,
    ProjectSources,
    RowAction,
    SourceNotes,
    TaskPicker,
    TicketSettings,
    WorkRow,
    WorkSearch,
  ],
  templateUrl: './project-page.html',
  host: { class: 'gw-page gw-page--narrow studio-catalog studio-project' },
})
export class ProjectPage {
  readonly project = input.required<Project>();
  readonly projects = input<readonly Project[]>([]);
  readonly folders = input<FolderNames>({});
  /** The ones among them that have no branches. */
  readonly branchless = input<Readonly<Record<string, boolean>>>({});
  /** The work projects of tickets. */
  readonly assignments = input<Readonly<Record<string, string>>>({});
  readonly runs = input<readonly Run[]>([]);
  /** The run opened last for each ticket. */
  readonly opened = input<ReadonlyMap<string, string>>(new Map());
  /** How many entries its memory has. */
  readonly known = input(0);
  readonly simulated = input(false);
  readonly browserAuth = input(false);
  /** The person starts a chat in this project. */
  readonly chat = output<void>();
  readonly edit = output<void>();
  /** The task sources were saved. */
  readonly changed = output<void>();
  /** The id of a ticket to keep in this project. */
  readonly assign = output<string>();
  /** The person creates a ticket for this project. */
  readonly create = output<void>();

  protected readonly store = inject(TicketsStore);
  protected readonly finishing = inject(Finishing);
  private readonly origins = inject(Origins);
  private readonly toasts = inject(Toasts);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly field = viewChild.required(WorkSearch);
  private readonly tasks = viewChild<GwDialog>('tasks');
  private readonly manage = viewChild.required<ElementRef<HTMLButtonElement>>('manage');

  protected readonly systems = [
    ['jira', 'Jira'],
    ['github', 'GitHub'],
  ] as const;
  protected readonly active = active;
  protected readonly folderIcon = folderIcon;
  protected readonly versioned = computed(
    () => !this.project().folders.some((id) => this.branchless()[id]),
  );
  private readonly id = computed(() => this.project().id);
  /** Another project starts without the search of this one. */
  protected readonly query = linkedSignal({ source: this.id, computation: () => '' });
  protected readonly kind = linkedSignal({ source: this.id, computation: () => ALL });
  protected readonly filtered = computed(() => !!this.query().trim() || this.kind() !== ALL);
  protected readonly limitText = limitText;
  protected readonly choosing = signal(false);
  protected readonly adding = signal(false);

  protected readonly tint = computed(
    () =>
      'gw-icon studio-folder-' + (this.projects().findIndex((p) => p.id === this.id()) % 3 || 0),
  );
  protected readonly connected = (system: Provider) =>
    this.store.bindings().some((b) => b.provider === system);
  protected readonly kinds = computed(() => [
    ALL,
    ...this.systems.filter(([id]) => this.connected(id)).map(([, name]) => name),
    CHATS,
  ]);
  /** What each connected system suggests here. The folders have to say first where they come from. */
  protected readonly sources = computed(() => {
    const project = this.project();
    const bindings = this.store.bindings();
    const origins = this.origins.known();
    const jira = jiraSummary(project, bindings);
    const read = project.folders.every((id) => origins.has(id));
    return {
      jira: { label: jira, hint: jira },
      github: read
        ? githubSummary(project, repositoriesOf(project, this.folders(), origins, bindings))
        : undefined,
    };
  });

  private readonly work = computed(
    () => new Map(workOf(this.runs(), this.opened()).map((entry) => [entry.id, entry])),
  );
  /** The tickets that the person keeps here, also those that the loaded lists leave out. */
  private readonly own = computed(() => {
    const project = this.id();
    return Object.entries(this.assignments()).flatMap(([id, home]) => (home === project ? id : []));
  });
  private row(id: string, issue?: Issue): Row | undefined {
    const entry = this.work().get(id);
    const run = entry?.run;
    if (!issue && !run) return undefined;
    const scope = issue && this.store.scopeName(issue);
    return {
      id,
      path: run ? runPath(run) : 'task/' + encodeURIComponent(id),
      issue,
      run,
      group: stageOf(run, issue),
      place: scope ? { text: scope, title: scope } : placeOfRun(run!, undefined, this.projects()),
      updated: Math.max(entry?.updated ?? 0, run ? 0 : Date.parse(issue!.revision) || 0),
    };
  }
  private readonly groups = computed(() => {
    const project = this.project();
    const homes = new Set(this.projects().map((p) => p.id));
    const assignments = this.assignments();
    const list = (rows: readonly (Row | undefined)[]) => rows.filter((row) => !!row);
    return {
      // The latest activity comes first.
      own: list(this.own().map((id) => this.row(id, this.store.known(id)))).sort(
        (a, b) => b.updated - a.updated,
      ),
      // As in the list of tasks.
      suggested: list(
        this.store
          .issues()
          .filter((i) => !homes.has(assignments[i.id]) && relevant(i, project))
          .map((i) => this.row(i.id, i)),
      ),
      // As in the list of chats.
      chats: list(
        this.runs()
          .filter((run) => !run.ticket && run.project === project.id)
          .map((run) => this.row(run.id))
          .reverse(),
      ),
    };
  });
  protected readonly shown = computed(() => {
    const { own, suggested, chats } = this.groups();
    const kind = this.kind();
    const fits = ({ issue, run, place }: Row) => {
      const system = issue?.source ?? (run?.ticket && this.store.binding(run.ticket)?.provider);
      const name = run && !run.ticket ? CHATS : this.systems.find(([id]) => id === system)?.[1];
      if (kind !== ALL && kind !== name) return false;
      return found(this.query(), [this.project().name, ...wordsOf(run, issue, place.text)]);
    };
    const tasks = own.filter(fits);
    return [
      {
        title: 'Project tasks',
        hint: '',
        rows: tasks,
        // Its tasks stand by stage, as in the list of tasks.
        stages: groups.flatMap((stage) => {
          const rows = needsFirst(tasks.filter(({ group }) => group === stage));
          return rows.length ? { stage, rows, merged: unclosed(rows) } : [];
        }),
      },
      {
        title: 'Suggested tasks',
        hint: 'From your sources. Add a task or start a run to keep it here.',
        rows: suggested.filter(fits),
        stages: [],
      },
      { title: CHATS, hint: '', rows: chats.filter(fits), stages: [] },
    ].filter(({ rows }) => rows.length);
  });
  /** The stages whose rows the person has put away. */
  protected readonly folded = linkedSignal<string, ReadonlySet<Stage>>({
    source: this.id,
    computation: () => new Set(),
  });
  protected fold(stage: Stage) {
    this.folded.update((all) => {
      const next = new Set(all);
      if (!next.delete(stage)) next.add(stage);
      return next;
    });
  }
  /** The lists are still on their way, so an empty page would say too much. */
  protected readonly loading = computed(
    () => !this.store.error() && (!this.store.ready() || this.store.busy()),
  );

  constructor() {
    effect(() => {
      const { folders } = this.project();
      untracked(() => void this.origins.load(folders));
    });
    const projects = new Map<string, Set<string>>();
    effect(() => {
      if (this.loading()) return;
      const asked = projects.get(this.id()) ?? new Set<string>();
      projects.set(this.id(), asked);
      const missing = this.own().filter((id) => !asked.has(id) && !this.store.known(id));
      untracked(() => {
        for (const id of missing.slice(0, EXTRA - asked.size)) {
          asked.add(id);
          if (this.store.binding(id)) void this.read(id, asked);
        }
      });
    });
  }
  /** A ticket that cannot be read shows as its run does, or not at all. */
  private async read(id: string, asked: Set<string>) {
    try {
      this.store.keep(await this.store.load(id));
    } catch (e) {
      // Its own page says what went wrong. A limit passes, so the ticket comes with a later list.
      if (hasError(e, 'RATE_LIMITED')) asked.delete(id);
    }
  }

  protected clear() {
    this.kind.set(ALL);
    this.field().clear();
  }
  protected find() {
    this.adding.set(true);
    this.tasks()?.openAfterRender();
  }
  private updated = false;
  protected saved() {
    this.updated = true;
    this.changed.emit();
    this.toasts.report('Task sources updated');
  }
  /** New sources can replace the button that led to them, so the keyboard goes on from the one that stays. */
  protected chosen() {
    this.choosing.set(false);
    if (!this.updated) return;
    this.updated = false;
    this.manage().nativeElement.focus();
  }
  /** Where the button to connect a system was, there are its sources now. */
  protected connectedTo(system: string) {
    afterNextRender(
      () => {
        const at = document.activeElement;
        // The button of a closed window can still have the keyboard for a moment.
        if (at && at !== document.body && !at.closest('dialog:not([open])')) return;
        this.host.querySelector<HTMLElement>(`[data-system="${system}"] button`)?.focus();
      },
      { injector: this.injector },
    );
  }
  protected add(ticket: string) {
    this.tasks()?.close();
    this.assign.emit(ticket);
    const path = '#task/' + encodeURIComponent(ticket);
    afterNextRender(
      () => {
        const rows = Array.from(this.host.querySelectorAll<HTMLElement>('#work-list a'));
        rows.find((row) => row.getAttribute('href')?.startsWith(path))?.focus();
      },
      { injector: this.injector },
    );
  }
  protected createTicket() {
    this.tasks()?.close();
    this.create.emit();
  }
}
