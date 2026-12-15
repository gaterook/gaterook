import {
  ChangeDetectionStrategy, Component, DestroyRef, afterRenderEffect, computed, effect, inject,
  input, output, resource, ResourceRef, signal, untracked, viewChild,
} from '@angular/core';
import { DevelopmentApi, Issue, IssueTransition } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { ToastService } from '../../kit/toast.service';
import { statusGroup, statusTone } from './issues.data';
import { problem } from './trackers.data';

/** Tracker order is arbitrary. Skip absent groups, but leave competing workflow actions to the person. */
function nextTransition(issue: Issue, choices: readonly IssueTransition[]): IssueTransition | undefined {
  const stages = ['todo', 'progress', 'review', 'done'] as const;
  for (const stage of stages.slice(stages.indexOf(statusGroup(issue)) + 1)) {
    const moves = choices.filter(move => move.status !== issue.status && statusGroup(move) === stage);
    if (moves.length) return moves.length === 1 ? moves[0] : undefined;
  }
  return undefined;
}

@Component({
  selector: 'gw-issue-status',
  imports: [GwIcon, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="gw-menu-host">
      @if (quickAction()) {
        <div class="gw-btn-group" role="group" [attr.aria-label]="'Task status for ' + issue().key">
          @if (next(); as move) {
            <button type="button" class="gw-btn gw-btn--sm" [title]="move.label"
              [attr.aria-disabled]="saving() || disabled() || choices.isLoading() || null"
              [attr.aria-busy]="saving() || null" (click)="change(move.id); arrow.focus()">
              Move to {{ move.status }}
            </button>
          }
          <button type="button" #arrow class="gw-btn gw-btn--sm" [class.gw-btn--icon]="!!next()"
            aria-haspopup="menu" [gwMenuTrigger]="menu" [attr.aria-disabled]="saving() || disabled() || null"
            [attr.aria-busy]="saving() || null"
            [attr.aria-label]="'Change task status for ' + issue().key + ', ' + issue().status"
            (click)="focusLast = false" (keydown.arrowdown)="focusLast = false" (keydown.arrowup)="focusLast = true">
            @if (!next()) {Change task status}
            @if (saving()) {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>}
            @else {<svg lucideIcon="chevron-down" class="gw-icon gw-btn__chevron" aria-hidden="true"></svg>}
          </button>
        </div>
      } @else {
        <button type="button" [class]="'gw-badge gw-badge--' + tone()"
          aria-haspopup="menu" [gwMenuTrigger]="menu" [attr.aria-disabled]="saving() || disabled() || null"
          [attr.aria-busy]="saving() || null"
          [attr.aria-label]="'Change status for ' + issue().key + ', ' + issue().status"
          (click)="focusLast = false" (keydown.arrowdown)="focusLast = false" (keydown.arrowup)="focusLast = true">
          {{ issue().status }}
          @if (saving()) {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>}
          @else {<svg lucideIcon="chevron-down" class="gw-icon gw-badge__icon" aria-hidden="true"></svg>}
        </button>
      }
      <div class="gw-menu" [class.gw-menu--right]="quickAction()" gwMenu #menu="gwMenu" role="menu" [id]="menuId()" hidden
        [attr.aria-label]="'Change status for ' + issue().key" (picked)="change($event.value)">
        @if (!choices.isLoading() && choices.hasValue() && choices.value().length) {
          @for (move of choices.value(); track move.id) {
            <button class="gw-menu__item" type="button" role="menuitem" tabindex="-1" [attr.data-value]="move.id">
              <span class="gw-menu__label">{{ move.status }}
                @if (move.label && move.label !== move.status) {<span class="gw-menu__hint">{{ move.label }}</span>}
              </span>
            </button>
          }
        } @else {
          <span class="gw-menu__item" role="menuitem" tabindex="-1" aria-disabled="true">
            <span class="gw-menu__label">
              @if (choices.error(); as err) { {{ readError(err) }} }
              @else if (choices.hasValue() && !choices.isLoading()) {No status changes available}
              @else {Loading statuses…}
            </span>
          </span>
        }
      </div>
    </div>
    @if (saveError(); as message) {<p class="gw-text-caption gw-fg-danger" role="alert">{{ message }}</p>}
  `,
  styles: `
    :host { display: block; }
    .gw-menu-host { max-width: 100%; }
    .gw-btn-group { min-width: 0; }
    .gw-btn-group .gw-btn { height: auto; min-height: var(--gw-size-control-sm); white-space: normal; overflow-wrap: anywhere; }
    .gw-btn--icon { flex: none; }
    button.gw-badge { cursor: pointer; min-height: var(--gw-size-target-min); white-space: normal; overflow-wrap: anywhere; }
    [role="alert"], .gw-menu__label { white-space: normal; overflow-wrap: anywhere; }
  `,
})
export class GwIssueStatus {
  readonly issue = input.required<Issue>();
  readonly menuId = input.required<string>();
  readonly quickAction = input(false);
  readonly quickChoices = input<ResourceRef<readonly IssueTransition[] | undefined>>();
  readonly disabled = input(false);
  /** The page follows the change even if the person switches run tabs before it finishes. */
  readonly changed = output<Promise<Issue | null>>();
  private readonly api = inject(DevelopmentApi);
  private readonly menus = inject(MenuService);
  private readonly toasts = inject(ToastService);
  private readonly destroy = inject(DestroyRef);
  private readonly panel = viewChild(GwMenu);
  protected readonly tone = computed(() => statusTone(this.issue()));
  protected readonly saving = signal(false);
  protected readonly saveError = signal('');
  protected focusLast = false;
  private readonly suggest = computed(() => this.quickAction() && this.tone() !== 'success');
  private readonly shared = computed(() => this.suggest() ? this.quickChoices() : undefined);
  private readonly localChoices = resource({
    params: () => !this.shared() && (this.suggest() || this.panel()?.open) ? this.issue() : undefined,
    loader: ({ params }) => this.api.issueTransitions(params.connectionId, params.key),
  });
  protected get choices() { return this.shared() ?? this.localChoices; }
  protected readonly next = computed(() => this.suggest() && this.choices.hasValue()
    ? nextTransition(this.issue(), this.choices.value()) : undefined);

  constructor() {
    // The arrow still reads fresh choices, even if the shortcut was loaded some time ago.
    effect(() => {
      if (this.suggest() && this.panel()?.open) untracked(() => this.choices.reload());
    });
    afterRenderEffect(() => {
      const panel = this.panel();
      if (!panel?.open || this.choices.status() === 'idle') return;
      this.menus.place();
      const items = MenuService.items(panel.element);
      (this.focusLast ? items.at(-1) : items[0])?.focus();
    });
    this.destroy.onDestroy(() => this.panel()?.close(false));
  }

  protected readError(error: unknown): string {
    return problem(error, 'The statuses didn’t load').detail;
  }

  protected change(id: string): void {
    if (this.saving() || this.disabled() || this.choices.isLoading() || !this.choices.hasValue()) return;
    const move = this.choices.value().find(option => option.id === id);
    if (move) this.changed.emit(this.save(this.issue(), move.id, move.status));
  }

  private async save(issue: Issue, id: string, toStatus: string): Promise<Issue | null> {
    this.saving.set(true);
    this.saveError.set('');
    try {
      const move = await this.api.transitionIssue(issue.connectionId, issue.key, id, issue.status, toStatus);
      this.toasts.show({ tone: 'success', title: `${issue.key} moved to ${move.status}` });
      return { ...issue, status: move.status, statusCategory: move.statusCategory };
    } catch (err) {
      const failure = problem(err, 'The status couldn’t be changed');
      if (!this.destroy.destroyed) this.saveError.set(failure.detail);
      else this.toasts.show({ tone: 'danger', title: failure.title, body: failure.detail });
      return null;
    } finally {
      this.saving.set(false);
    }
  }
}
