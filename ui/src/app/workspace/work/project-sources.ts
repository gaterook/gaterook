import {
  Component,
  OnInit,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { request } from '../client';
import { Origins, type FolderNames } from '../folders';
import { relevant, type Project } from '../model';
import { plural } from '../run-view';
import { TicketsStore, failure, hasError, type Provider } from '../tickets/tickets-store';
import { assigneeLabel, repositoriesOf, scopesOf, sourcesOf } from './sources';

/**
 * The window that says which tasks a project suggests. A source whose access is gone waits here until the person
 * clears it.
 */
@Component({
  selector: 'gw-project-sources',
  imports: [GwDialog, GwIcon],
  templateUrl: './project-sources.html',
})
export class ProjectSources implements OnInit {
  readonly project = input.required<Project>();
  readonly folders = input<FolderNames>({});
  /** The work projects of tickets. Tickets that have one are not suggested. */
  readonly assignments = input<Readonly<Record<string, string>>>({});
  readonly saved = output<void>();
  readonly dismiss = output<void>();

  private readonly store = inject(TicketsStore);
  private readonly origins = inject(Origins);
  private readonly dialog = viewChild.required(GwDialog);

  /** The choices of the person start from the project as it was when the window opened. */
  private readonly sources = signal<readonly string[]>([]);
  protected readonly assignee = signal('');
  protected readonly status = signal('');
  protected readonly keyword = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal('');

  protected readonly connected = (provider: Provider) =>
    this.store.bindings().some((b) => b.provider === provider);
  protected readonly jira = computed(() => {
    const names: Record<string, string> = Object.assign(
      {},
      ...this.store.bindings().map((b) => (b.provider === 'jira' ? b.scopeNames : {})),
    );
    return scopesOf(this.store.bindings(), 'jira').map((id) => ({ id, name: names[id] || id }));
  });
  protected readonly github = computed(() =>
    repositoriesOf(
      { ...this.project(), sources: [...this.sources()] },
      this.folders(),
      this.origins.known(),
      this.store.bindings(),
    ),
  );
  protected readonly editable = computed(() => !!this.jira().length || !!this.github().length);
  private readonly draft = computed<Project>(() => ({
    ...this.project(),
    sources: [...this.sources()],
    // Without a Jira project there is nothing to narrow down.
    ...(this.codes().length
      ? { assignee: this.assignee(), status: this.status(), keyword: this.keyword().trim() }
      : { assignee: '', status: '', keyword: '' }),
  }));
  protected readonly codes = computed(() => sourcesOf({ sources: [...this.sources()] }, 'jira'));
  protected readonly pausedJira = computed(() =>
    this.codes().filter((code) => !this.jira().some((scope) => scope.id === code)),
  );
  protected readonly pausedGithub = computed(() =>
    sourcesOf(this.draft(), 'github').filter((scope) => !this.github().includes(scope)),
  );
  protected readonly filters = computed(
    () => [this.draft().assignee, this.draft().status, this.draft().keyword].filter(Boolean).length,
  );
  /** Whether the filters were in use when the window opened. */
  protected readonly filtered = signal(false);
  protected readonly every = computed(() =>
    this.github().every((scope) => this.has('github', scope)),
  );
  protected readonly some = computed(() =>
    this.github().some((scope) => this.has('github', scope)),
  );
  protected readonly matches = computed(() => {
    const assignments = this.assignments();
    const draft = this.draft();
    const found = this.store.issues().filter((i) => !assignments[i.id] && relevant(i, draft));
    const tasks = plural(found.length, 'suggested task');
    return this.store.more().length ? tasks + ' in the loaded results' : tasks;
  });
  private readonly tickets = computed(() => this.store.issues().filter((i) => i.source === 'jira'));
  protected readonly assignees = computed(() =>
    [
      ...new Set([
        'Unassigned',
        this.assignee(),
        ...this.tickets().flatMap((i) => i.assignees ?? []),
      ]),
    ]
      .filter(Boolean)
      .map((id) => ({ id, name: assigneeLabel(id) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  protected readonly statuses = computed(() =>
    [...new Set([this.status(), ...this.tickets().map((i) => i.status)])]
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b)),
  );

  constructor() {
    afterNextRender(() => this.dialog().open());
  }
  ngOnInit() {
    const { folders, sources, assignee, status, keyword } = this.project();
    this.sources.set(sources);
    this.assignee.set(assignee);
    this.status.set(status);
    this.keyword.set(keyword);
    this.filtered.set(this.filters() > 0);
    void this.origins.load(folders);
  }

  protected has(provider: Provider, scope: string) {
    return this.sources().includes(provider + ':' + scope);
  }
  protected toggle(provider: Provider, scope: string, on: boolean) {
    const source = provider + ':' + scope;
    this.sources.update((all) => [...all.filter((s) => s !== source), ...(on ? [source] : [])]);
  }
  protected toggleAll(on: boolean) {
    for (const scope of this.github()) this.toggle('github', scope, on);
  }
  /** Lets go of the paused projects too. */
  protected clearJira() {
    this.sources.update((all) => all.filter((s) => !s.startsWith('jira:')));
    this.dialog().element.querySelector<HTMLElement>('[data-jira-key]')?.focus();
  }
  protected close() {
    this.dialog().close();
  }
  protected async save() {
    if (this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      await request<Project>('project.save', this.draft());
      this.saved.emit();
      this.close();
    } catch (e) {
      this.error.set(
        hasError(e, 'STALE') ? 'This project has just changed. Try saving again.' : failure(e),
      );
    } finally {
      this.saving.set(false);
    }
  }
}
