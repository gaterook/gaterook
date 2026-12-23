import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  afterNextRender,
  computed,
  inject,
  input,
  model,
  signal,
  viewChild,
} from '@angular/core';
import { GwIcon } from '../../kit/icons';
import { GwSearchClearButton } from '../../kit/search';
import {
  TicketsStore,
  accountName,
  failure,
  hasError,
  refusedText,
  type Binding,
  type Projects,
} from './tickets-store';

/** A project key as Jira writes it. */
const KEY = /^[A-Z][A-Z0-9_]{1,63}$/;

interface Row {
  key: string;
  name: string;
  note?: string;
  gone?: boolean;
}
const unlisted = (key: string): Row => ({
  key,
  name: '',
  note: 'Not in the list. GateRook checks this key when you confirm.',
});

/** The projects of a Jira account with an API token, of which the person chooses some. */
@Component({
  selector: 'gw-project-choice',
  imports: [GwIcon, GwSearchClearButton, NgTemplateOutlet],
  templateUrl: './project-choice.html',
  host: { '[style.display]': '"contents"' },
})
export class ProjectChoice implements OnInit {
  readonly account = input.required<Binding>();
  readonly disabled = input(false);
  /** The keys of the chosen projects, in the order of the list. */
  readonly selected = model.required<string[]>();

  private readonly store = inject(TicketsStore);
  private readonly lifetime = inject(DestroyRef);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  protected readonly limit = 20;
  protected readonly query = signal('');
  /** What was ticked when the person last changed the search. */
  private readonly kept = signal<readonly string[]>([]);
  /** Keys that the person entered because a long list does not reach them. */
  private readonly entered = signal<readonly string[]>([]);
  private readonly loaded = signal<Projects | undefined>(undefined);
  protected readonly loading = signal(false);
  protected readonly problem = signal('');
  /** A new token comes with its projects. An account that is already connected has to ask for them. */
  protected readonly found = computed<Projects | undefined>(() =>
    this.account().pending ? this.account() : this.loaded(),
  );

  /** The connected projects come first, so they stay where they are when the others arrive. */
  private readonly rows = computed(() => {
    const account = this.account();
    const found = this.found();
    const connected = account.pending
      ? this.store.bindings().find((b) => b.id === account.replaces)
      : account;
    const names = { ...connected?.scopeNames, ...found?.scopeNames };
    const listed = new Set(found?.scopes);
    const missing = (key: string) => !!found && !found.truncated && !listed.has(key);
    const row = (key: string): Row => ({ key, name: names[key] ?? '' });
    const first = (connected?.scopes ?? []).map((key) =>
      missing(key)
        ? { ...row(key), note: 'This account can no longer open it.', gone: true }
        : row(key),
    );
    const keys = new Set(first.map((r) => r.key));
    return [
      ...first,
      ...this.entered().map(unlisted),
      ...[...listed].filter((key) => !keys.has(key)).map((key) => this.free(row(key))),
    ];
  });
  private readonly taken = computed(() => this.store.taken(this.account()));
  /** A project belongs to one account, so another one cannot bring it in as well. */
  private free(row: Row): Row {
    const other = this.taken().get(row.key);
    return other
      ? { ...row, note: `Already connected through ${accountName(other)}.`, gone: true }
      : row;
  }
  protected readonly matches = computed(() => {
    const rows = this.rows();
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = rows.filter(({ key, name }) => {
      const text = (key + ' ' + name).toLowerCase();
      return words.every((word) => text.includes(word));
    });
    const key = this.query().trim().toUpperCase();
    const unknown = this.found()?.truncated && KEY.test(key) && !rows.some((r) => r.key === key);
    return unknown ? [...matches, this.free(unlisted(key))] : matches;
  });
  /** The person confirms everything that is ticked, so a search hides none of it. */
  protected readonly others = computed(() => {
    const shown = new Set(this.matches().map((r) => r.key));
    return this.rows().filter((r) => this.kept().includes(r.key) && !shown.has(r.key));
  });

  constructor() {
    afterNextRender(() => this.field().nativeElement.focus());
  }

  ngOnInit() {
    if (!this.account().pending) void this.load();
  }

  protected async load() {
    this.loading.set(true);
    this.problem.set('');
    try {
      const projects = await this.store.projects(this.account().id);
      if (this.lifetime.destroyed) return;
      this.loaded.set(projects);
      this.choose(this.selected());
    } catch (e) {
      const refused = hasError(e, 'AUTH_REQUIRED');
      this.problem.set(refused ? refusedText(this.account()) : failure(e));
    } finally {
      this.loading.set(false);
    }
  }

  protected find(text: string) {
    this.query.set(text);
    this.kept.set(this.selected());
  }

  protected toggle(key: string) {
    if (!this.rows().some((r) => r.key === key)) this.entered.update((keys) => [...keys, key]);
    const chosen = this.selected();
    this.choose(chosen.includes(key) ? chosen.filter((k) => k !== key) : [...chosen, key]);
  }

  private choose(keys: readonly string[]) {
    const rows = this.rows().filter((r) => !r.gone && keys.includes(r.key));
    this.selected.set(rows.map((r) => r.key));
  }
}
