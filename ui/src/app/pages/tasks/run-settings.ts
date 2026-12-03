import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { DevelopmentApi, RunSettings, SaveRunSettings } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from './trackers.data';

let nextId = 0;

/**
 * A connection's settings form (kit trackers.html, `data-tr-form`): what the page puts in it (the tickets Tasks lists,
 * the projects or repositories), then What agents get (the parts of a ticket, the first message) and the Updates to
 * the tracker, read from the core when the tab first shows. Unsaved changes show the sticky Save bar; a save sends only
 * what changed, and the core's refusal is shown as it says it.
 */
@Component({
  selector: 'form[gwRunSettings]',
  imports: [GwIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'gw-form gw-form--sticky-actions',
    novalidate: '',
    '[attr.aria-label]': '"Settings of " + host()',
    '(submit)': 'save($event)',
    '(reset)': 'discard($event)',
  },
  templateUrl: './run-settings.html',
})
export class GwRunSettings {
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);

  readonly connectionId = input.required<string>();
  readonly host = input.required<string>();
  readonly jira = input.required<boolean>();
  /** Signed in in the browser, not connected with a token. */
  readonly oauth = input(false);
  /** Its tab shows: the settings are read the first time. */
  readonly active = input(false);

  protected readonly uid = `tr-run-${++nextId}`;
  protected readonly saved = signal<RunSettings | null>(null);
  protected readonly loadError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly saveError = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly busy = signal(false);
  private requested = false;

  protected readonly parts = linkedSignal(() => this.saved()?.parts ?? []);
  protected readonly template = linkedSignal(() => this.saved()?.template ?? '');
  /** The statuses to move to: the tracker's, and the ones saved even if it no longer lists them. */
  protected readonly statuses = computed(() => {
    const s = this.saved();
    return s
      ? [
          ...new Set(
            [...s.statuses, s.startStatus, s.handOffStatus].filter((x): x is string => !!x),
          ),
        ]
      : [];
  });
  protected readonly startOn = linkedSignal(() => !!this.saved()?.startStatus);
  protected readonly startStatus = linkedSignal(
    () => this.saved()?.startStatus ?? this.statuses()[0] ?? '',
  );
  protected readonly comment = linkedSignal(() => this.saved()?.handOffComment ?? false);
  protected readonly handOffOn = linkedSignal(() => !!this.saved()?.handOffStatus);
  protected readonly handOffStatus = linkedSignal(
    () => this.saved()?.handOffStatus ?? this.statuses()[0] ?? '',
  );
  protected readonly worklog = linkedSignal(() => this.saved()?.worklog ?? false);
  protected readonly fixes = linkedSignal(() => this.saved()?.fixes ?? false);

  /** What a save sends: only what changed. */
  protected readonly change = computed<SaveRunSettings>(() => {
    const s = this.saved();
    if (!s) return {};
    const parts = this.parts().filter((p) => p.on !== s.parts.find((x) => x.id === p.id)?.on);
    const start = this.startOn() ? this.startStatus() || null : null;
    const handOff = this.handOffOn() ? this.handOffStatus() || null : null;
    return {
      ...(parts.length ? { parts: Object.fromEntries(parts.map((p) => [p.id, p.on])) } : {}),
      ...(this.template() !== s.template ? { template: this.template() } : {}),
      ...(start !== s.startStatus ? { startStatus: start } : {}),
      ...(this.comment() !== s.handOffComment ? { handOffComment: this.comment() } : {}),
      ...(handOff !== s.handOffStatus ? { handOffStatus: handOff } : {}),
      ...(this.worklog() !== s.worklog ? { worklog: this.worklog() } : {}),
      ...(this.fixes() !== s.fixes ? { fixes: this.fixes() } : {}),
    };
  });
  protected readonly dirty = computed(() => Object.keys(this.change()).length > 0);

  constructor() {
    effect(() => {
      if (this.active() && !this.requested) untracked(() => void this.load());
    });
  }

  protected async load(): Promise<void> {
    this.requested = true;
    this.loadError.set(null);
    try {
      this.saved.set(await this.api.runSettings(this.connectionId()));
    } catch (e) {
      this.loadError.set(problem(e, 'The settings didn’t load'));
    }
  }

  protected togglePart(id: string, on: boolean): void {
    this.parts.update((ps) => ps.map((p) => (p.id === id ? { ...p, on } : p)));
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.dirty() || this.busy()) return;
    this.busy.set(true);
    this.saveError.set(null);
    try {
      this.saved.set(await this.api.saveRunSettings(this.connectionId(), this.change()));
      this.toasts.show({
        tone: 'success',
        title: `Settings of ${this.host()} saved`,
        body: 'Tasks lists and starts its tickets with them from now on.',
      });
    } catch (err) {
      this.saveError.set(problem(err, 'The settings weren’t saved'));
    } finally {
      this.busy.set(false);
    }
  }

  /** Discard: the saved settings again. */
  protected discard(e: Event): void {
    e.preventDefault();
    const s = this.saved();
    if (s) this.saved.set({ ...s });
    this.saveError.set(null);
  }
}
