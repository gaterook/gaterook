import { ChangeDetectionStrategy, Component, computed, inject, input, output, resource, signal } from '@angular/core';
import { DevelopmentApi } from '../../core/api/development.api';
import { GwSearchSelect } from '../../kit/search-select';
import { problem } from '../tasks/trackers.data';

/** Lists branches for one run folder. Changing the selection asks the parent for a new run preview. */
@Component({
  selector: 'gw-run-base-branch',
  imports: [GwSearchSelect],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.inline]': 'inline()',
    '[style.width.ch]': 'inline() ? inlineWidth() : null',
    '[attr.title]': 'inline() ? base() : null',
  },
  styles: [`
    :host(.inline) { display: block; min-width: 0; max-width: 100%; font-family: var(--gw-font-family-mono);
      font-size: var(--gw-type-code-sm-size); }
    :host(.inline) .gw-field__error, :host(.inline) .gw-field__hint,
    :host(.inline) .gw-btn { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
  `],
  template: `
    <fieldset class="gw-field" [disabled]="disabled()">
      <gw-search-select [id]="id()" [label]="label()" [compact]="inline() || compact()" [inline]="inline()" icon="git-branch"
        placeholder="Search branches" [options]="options()" [selected]="base() ? [base()!] : []"
        [loadingMessage]="inline() && catalog.isLoading() ? 'Loading branches…' : ''" (opened)="catalogRequested.set(true)"
        (selectedChange)="chosen.emit($event[0])" (unresolvedChange)="searching.set($event); unresolved.emit($event)"
        [describedBy]="searching() || catalog.isLoading() || catalog.error() ? id() + '-hint' : ''" />
      @if (catalog.error(); as error) {
        <p class="gw-field__error" [id]="id() + '-hint'" role="status">{{ errorMessage(error) }}</p>
        <div><button type="button" class="gw-btn gw-btn--sm" (click)="catalog.reload()">Retry loading branches</button></div>
      } @else if (catalog.isLoading()) {
        <p class="gw-field__hint" [class.gw-sr-only]="inline()" [id]="id() + '-hint'" role="status">Loading branches…</p>
      } @else if (searching()) {
        <p class="gw-field__hint" [class.gw-sr-only]="inline()" [id]="id() + '-hint'">Select a branch from the list.</p>
      }
    </fieldset>
  `,
})
export class GwRunBaseBranch {
  private readonly api = inject(DevelopmentApi);
  readonly folderId = input.required<string>();
  readonly connection = input.required<string>();
  readonly scope = input.required<string | null>();
  readonly label = input.required<string>();
  readonly base = input.required<string | null>();
  readonly remoteBranches = input<readonly string[]>();
  readonly compact = input(true);
  readonly inline = input(false);
  readonly disabled = input(false);
  readonly chosen = output<string>();
  readonly unresolved = output<boolean>();
  protected readonly id = computed(() => (this.inline() ? 'tk-inline-base-' : 'tk-base-') + this.folderId());
  protected readonly inlineWidth = computed(() => Math.min(32, Math.max(16, (this.base()?.length ?? 0) + 10)));
  protected readonly searching = signal(false);
  protected readonly catalogRequested = signal(false);
  protected readonly catalog = resource({
    params: () => {
      const scope = this.scope();
      if (!scope || this.remoteBranches() || (this.inline() && !this.catalogRequested())) return undefined;
      return { connection: this.connection(), scope, id: this.folderId() };
    },
    loader: async ({ params }) => (await this.api.scopeBranches(params.connection, params.scope, { id: params.id })).branches,
  });
  protected readonly options = computed(() => {
    const branches = this.remoteBranches() ?? (this.catalog.hasValue() ? this.catalog.value() : []);
    const base = this.base();
    const values = base && !branches.includes(base) ? [base, ...branches] : branches;
    return values.map(value => ({ value, label: value }));
  });

  protected errorMessage(error: unknown): string {
    return problem(error, 'Could not load branches').detail;
  }
}
