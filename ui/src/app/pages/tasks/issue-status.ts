import {
  ChangeDetectionStrategy, Component, DestroyRef, afterRenderEffect, computed, inject,
  input, output, resource, signal, viewChild,
} from '@angular/core';
import { DevelopmentApi, Issue, Run } from '../../core/api/development.api';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { MenuService } from '../../kit/menu.service';
import { ToastService } from '../../kit/toast.service';
import { statusTone } from './issues.data';
import { problem } from './trackers.data';

@Component({
  selector: 'gw-issue-status',
  imports: [GwIcon, GwMenu, GwMenuTrigger],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="gw-menu-host">
      <button type="button" #statusButton [class]="actionLabel() ? 'gw-btn gw-btn--sm' : 'gw-badge gw-badge--' + tone()"
        aria-haspopup="menu" [gwMenuTrigger]="menu" [attr.aria-disabled]="saving() || null"
        [attr.aria-busy]="saving() || null"
        [attr.aria-label]="'Change status for ' + issue().key + ', ' + issue().status"
        (click)="focusLast = false" (keydown.arrowdown)="focusLast = false" (keydown.arrowup)="focusLast = true">
        {{ actionLabel() || issue().status }}
        @if (saving()) {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>}
        @else {<svg lucideIcon="chevron-down" class="gw-icon gw-badge__icon" aria-hidden="true"></svg>}
      </button>
      <div class="gw-menu" gwMenu #menu="gwMenu" role="menu" [id]="menuId()" hidden
        [attr.aria-label]="'Change status for ' + issue().key" (picked)="change($event.value)">
        @if (note(); as n) {<p class="gw-menu__note">{{ n }}</p>}
        @if (choices.hasValue() && choices.value().length) {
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
              @else if (choices.hasValue()) {No status changes available}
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
    button.gw-badge { cursor: pointer; min-height: var(--gw-size-target-min); white-space: normal; overflow-wrap: anywhere; }
    [role="alert"], .gw-menu__label { white-space: normal; overflow-wrap: anywhere; }
  `,
})
export class GwIssueStatus {
  readonly issue = input.required<Issue>();
  readonly menuId = input.required<string>();
  readonly actionLabel = input('');
  readonly run = input.required<Run>();
  readonly requested = output<Run>();
  /** A line above the statuses that says what picking one does, such as "Moves the issue in Jira". */
  readonly note = input('');
  private readonly api = inject(DevelopmentApi);
  private readonly menus = inject(MenuService);
  private readonly toasts = inject(ToastService);
  private readonly destroy = inject(DestroyRef);
  private readonly panel = viewChild(GwMenu);
  protected readonly tone = computed(() => statusTone(this.issue()));
  protected readonly saving = signal(false);
  protected readonly saveError = signal('');
  protected focusLast = false;
  protected readonly choices = resource({
    params: () => this.panel()?.open ? this.issue() : undefined,
    loader: ({ params }) => this.api.issueTransitions(params.connectionId, params.key),
  });

  constructor() {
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
    if (this.saving() || !this.choices.hasValue()) return;
    const move = this.choices.value().find(option => option.id === id);
    if (move) void this.save(this.issue(), move.id, move.status);
  }

  private async save(issue: Issue, id: string, toStatus: string): Promise<void> {
    this.saving.set(true);
    this.saveError.set('');
    try {
      const run = this.run();
      const sent = await this.api.requestIssueStatus(run.id, { agentGeneration: run.agentGeneration ?? 0, id, fromStatus: issue.status, toStatus });
      if (!this.destroy.destroyed) this.requested.emit(sent.run);
      this.toasts.show({ title: 'Status change sent to the agent', body: sent.warnings.join(' ') });
    } catch (err) {
      const failure = problem(err, 'The status couldn’t be changed');
      if (!this.destroy.destroyed) this.saveError.set(failure.detail);
      else this.toasts.show({ tone: 'danger', title: failure.title, body: failure.detail });
    } finally {
      this.saving.set(false);
    }
  }
}
