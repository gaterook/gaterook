import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { DevelopmentApi, TrackerConnection, trackerHost } from '../../core/api/development.api';
import { isApiError } from '../../core/api/api-error';
import { DevelopmentStore } from '../../core/stores/development.store';
import { ToastService } from '../../kit/toast.service';
import { problem } from './trackers.data';

const DEFAULT_JQL = 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC';

@Component({
  selector: 'form[gwIssueFilter]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-form',
    '[attr.aria-label]': '"Ticket filter for " + host()',
    '(submit)': 'save($event)',
  },
  templateUrl: './issue-filter.html',
})
export class GwIssueFilter {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly toasts = inject(ToastService);
  readonly connection = input.required<TrackerConnection>();
  protected readonly host = computed(() => trackerHost(this.connection().baseUrl));
  protected readonly jira = computed(() => this.connection().kind === 'jira');
  protected readonly uid = computed(() => 'tr-which-' + this.connection().id);
  protected readonly savedJql = computed(() => this.connection().settings['issueJql'] || null);
  protected readonly defaultJql = DEFAULT_JQL;
  private readonly original = computed(() => ({
    custom: !!this.savedJql(), text: this.savedJql() ?? DEFAULT_JQL, version: this.connection().version,
  }));
  private readonly draft = signal<{ custom: boolean; text: string; version: number } | null>(null);
  protected readonly form = computed(() => this.draft() ?? this.original());
  private readonly jql = computed(() => this.form().custom ? this.form().text.trim() : null);
  protected readonly dirty = computed(() => this.jql() !== this.savedJql());
  protected readonly conflict = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<{ title: string; detail: string } | null>(null);
  protected readonly disabled = computed(() => !this.dirty() || this.busy() || this.jql() === '');

  protected edit(changes: { custom?: boolean; text?: string }): void {
    this.draft.set({ ...this.form(), ...changes });
    this.error.set(null);
    this.conflict.set(false);
  }

  protected discard(): void {
    this.draft.set(null);
    this.error.set(null);
    this.conflict.set(false);
  }

  protected async save(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.jira() || this.disabled()) return;
    const connection = this.connection();
    this.busy.set(true);
    this.error.set(null);
    try {
      const saved = await this.api.saveIssueFilter(connection.id, this.jql(), this.form().version);
      this.store.connections.update(rows => rows?.map(row =>
        row.id === saved.id && row.version <= saved.version ? saved : row) ?? null);
      this.discard();
      this.toasts.show({ tone: 'success', title: 'Ticket filter saved' });
    } catch (err) {
      this.error.set(problem(err, 'The filter wasn’t saved'));
      if (isApiError(err) && err.kind === 'conflict') {
        await this.store.refreshTrackers();
        const latest = this.store.connections()?.find(row => row.id === connection.id);
        if (latest && latest.version > this.form().version) {
          this.draft.set({ ...this.form(), version: latest.version });
          this.conflict.set(true);
          this.error.set({
            title: 'This connection changed',
            detail: 'Check the saved filter below. Save again to apply your draft or discard your changes.',
          });
        }
      }
    } finally {
      this.busy.set(false);
    }
  }
}
