import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AgentAccount, DevelopmentAgent, DevelopmentApi, Run } from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { agentName, agentStatus, programName, signInOf } from '../agents/agents.data';
import { active } from '../task/task.data';
import { problem } from '../tasks/trackers.data';

/**
 * `<div gwAgentAccounts [agent]="codex">`: the accounts GateRook starts a coding agent with on tasks, inside that
 * app's row on AI apps (kit clients.html). A ready agent: its program and one row per account — who it is signed in
 * as, what runs on it now, and Make default, Sign in again, Rename and Remove account in a menu. An old or missing
 * program has no accounts until it runs: one line and its maker's installer. Rename and Remove confirm here; the page
 * owns the sign-in and install dialogs (`signIn`, `install`).
 */
@Component({
  selector: 'div[gwAgentAccounts]',
  imports: [RouterLink, GwIcon, GwMenu, GwMenuTrigger, GwDialog, GwDialogClose],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-stack gw-stack--sm' },
  templateUrl: './agent-accounts.html',
})
export class GwAgentAccounts {
  protected readonly store = inject(DevelopmentStore);
  private readonly time = inject(TimeService);
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly renameDialog = viewChild.required<GwDialog>('renameDlg');
  private readonly removeDialog = viewChild.required<GwDialog>('removeDlg');

  readonly agent = input.required<DevelopmentAgent>();
  /** Sign in, or Sign in again: the page's sign-in dialog runs the agent's own sign-in for the account. */
  readonly signIn = output<{ readonly account: AgentAccount; readonly opener: HTMLElement | null }>();
  /** Install or Update of an old or missing program: the page's install dialog. */
  readonly install = output<{ readonly method: 'install' | 'update'; readonly opener: HTMLElement | null }>();

  protected readonly name = computed(() => agentName(this.agent()));
  protected readonly bin = computed(() => programName(this.agent()));
  protected readonly action = computed(() => agentStatus(this.agent()).action);
  protected readonly renaming = signal<AgentAccount | null>(null);
  protected readonly newName = signal('');
  protected readonly renameError = signal<string | null>(null);
  protected readonly renameBusy = signal(false);
  protected readonly removing = signal<AgentAccount | null>(null);
  protected readonly removeBusy = signal(false);

  protected readonly signInOf = signInOf;
  /** The runs going on now on an account. */
  protected runsOn(accountId: string): readonly Run[] {
    return (this.store.runs() ?? []).filter((r) => active(r) && r.accountId === accountId);
  }
  /** "16:00" while the account's usage limit lasts. */
  protected backAt(account: AgentAccount): string | null {
    const until = account.limitedUntil;
    return until && Date.parse(until) > this.time.minute() ? this.time.clock(until) : null;
  }

  protected async makeDefault(account: AgentAccount): Promise<void> {
    if (account.isDefault) return;
    try {
      await this.api.makeDefault(account.id);
      this.toasts.show({
        title: `${account.name} is the default`,
        body: `New runs of ${this.name()} start with ${account.name} unless a project chooses another account.`,
      });
    } catch (e) {
      const p = problem(e, `${account.name} isn't the default`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
    void this.store.refreshAgents();
  }

  // ── Rename ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected openRename(account: AgentAccount, opener: EventTarget | null): void {
    this.renaming.set(account);
    this.newName.set(account.name);
    this.renameError.set(null);
    this.renameDialog().openAfterRender(opener as HTMLElement | null);
  }

  protected typeNewName(value: string): void {
    this.newName.set(value);
    this.renameError.set(null);
  }

  protected async rename(e: Event): Promise<void> {
    e.preventDefault();
    const [account, name] = [this.renaming(), this.newName().trim()];
    if (!account || this.renameBusy()) return;
    if (!name) {
      this.renameError.set('Give the account a name.');
      return;
    }
    this.renameBusy.set(true);
    try {
      await this.api.renameAccount(account.id, name, account.version);
      this.renameDialog().close('renamed');
      this.toasts.show({ title: 'Account renamed', body: 'Tasks shows the new name on its runs.' });
      void this.store.refreshAgents();
    } catch (err) {
      this.renameError.set(problem(err, "The account wasn't renamed").detail);
    } finally {
      this.renameBusy.set(false);
    }
  }

  // ── Remove ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected openRemove(account: AgentAccount, opener: EventTarget | null): void {
    this.removing.set(account);
    this.removeDialog().openAfterRender(opener as HTMLElement | null);
  }

  protected async remove(): Promise<void> {
    const account = this.removing();
    if (!account || this.removeBusy()) return;
    this.removeBusy.set(true);
    try {
      await this.api.removeAccount(account.id, account.version);
      this.removeDialog().close('removed');
      this.toasts.show({
        title: `Account ${account.name} removed`,
        body: account.verified ? 'Signed out and its folder deleted.' : 'Its folder stays where it was.',
      });
    } catch (e) {
      this.removeDialog().close();
      const p = problem(e, `${account.name} wasn't removed`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.removeBusy.set(false);
      void this.store.refreshAgents();
    }
  }
}
