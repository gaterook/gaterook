import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  AgentAccount,
  DevelopmentAgent,
  DevelopmentApi,
  Run,
} from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { TimeService } from '../../core/time/time.service';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwHowItWorks, GwHowItWorksStep } from '../../kit/elements/how-it-works/how-it-works';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { GwMenu, GwMenuTrigger } from '../../kit/menu';
import { ToastService } from '../../kit/toast.service';
import { active } from '../task/task.data';
import { problem } from '../tasks/trackers.data';
import { GwAddAccount } from './add-account';
import {
  AgentStatus,
  addChoice,
  agentName,
  agentStatus,
  checkSummary,
  programName,
  scanSummary,
  signInOf,
  signedInLabel,
} from './agents.data';
import { GwInstallAgent } from './install-agent';

interface Card {
  readonly a: DevelopmentAgent;
  readonly name: string;
  readonly status: AgentStatus;
  readonly bin: string;
  readonly canAdd: boolean;
}

interface Chosen {
  readonly card: Card;
  readonly account: AgentAccount;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const needs = (n: number, what: string) => `${n} ${n === 1 ? 'needs' : 'need'} ${what}`;

/**
 * Agents (kit agents.html): the coding agents of this computer and the accounts they sign in with. A ready agent is
 * a disclosure row with its program and its accounts (Make default, Sign in again, Rename, Remove account); an old or
 * missing one offers its maker's installer and Check again. `?dialog=install&agent=<id>` (Tasks) opens the installer.
 * Each account says how many runs it has now, from the runs list.
 */
@Component({
  selector: 'gw-agents-page',
  imports: [
    RouterLink,
    GwIcon,
    GwClientMark,
    GwMenu,
    GwMenuTrigger,
    GwDialog,
    GwDialogClose,
    GwHowItWorks,
    GwHowItWorksStep,
    GwAddAccount,
    GwInstallAgent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-page' },
  templateUrl: './agents.page.html',
})
export class AgentsPage {
  protected readonly store = inject(DevelopmentStore);
  private readonly time = inject(TimeService);
  private readonly api = inject(DevelopmentApi);
  private readonly toasts = inject(ToastService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly add = viewChild.required(GwAddAccount);
  private readonly install = viewChild.required(GwInstallAgent);
  private readonly renameDialog = viewChild.required<GwDialog>('renameDlg');
  private readonly removeDialog = viewChild.required<GwDialog>('removeDlg');

  /** `?dialog=install&agent=<id>` (Tasks' Install and Update) opens that agent's installer. */
  readonly dialog = input<string | undefined>();
  readonly agent = input<string | undefined>();

  /** The open agents; Tasks' link to `#ag-<id>-t` opens that one. */
  protected readonly opened = signal<ReadonlySet<string>>(
    new Set(
      [/^ag-(.+)-t$/.exec(inject(ActivatedRoute).snapshot.fragment ?? '')?.[1]].filter(
        (id): id is string => !!id,
      ),
    ),
  );
  protected readonly scanning = signal(false);
  protected readonly checking = signal<string | null>(null);
  protected readonly renaming = signal<Chosen | null>(null);
  protected readonly newName = signal('');
  protected readonly renameError = signal<string | null>(null);
  protected readonly renameBusy = signal(false);
  protected readonly removing = signal<Chosen | null>(null);
  protected readonly removeBusy = signal(false);
  private deepLinked = false;

  protected readonly loadError = computed(() => {
    const e = this.store.agentsError();
    return e && !this.store.agents() ? problem(e, "The agents didn't load") : null;
  });
  protected readonly cards = computed<readonly Card[]>(() =>
    (this.store.agents() ?? []).map((a) => ({
      a,
      name: agentName(a),
      status: agentStatus(a),
      bin: programName(a),
      canAdd: addChoice(a).enabled,
    })),
  );
  protected readonly meta = computed(() => {
    const n = (label: string) => this.cards().filter((c) => c.status.label === label).length;
    return [
      { tone: 'success', n: n('Ready'), label: `${count(n('Ready'), 'agent', 'agents')} ready` },
      { tone: 'info', n: n('Sign-in needed'), label: needs(n('Sign-in needed'), 'a sign-in') },
      { tone: 'warning', n: n('Update needed'), label: needs(n('Update needed'), 'an update') },
      { tone: 'neutral', n: n('Not installed'), label: `${n('Not installed')} not installed` },
      { tone: 'neutral', n: n('Not checked'), label: `${n('Not checked')} not checked` },
    ].filter((s) => s.n > 0);
  });
  /** The accounts of the agents that can use them now, and the runs on them. */
  protected readonly accounts = computed(() => {
    const n = this.running().length;
    return `${count(
      this.cards()
        .filter((c) => c.a.state === 'ready')
        .reduce((sum, c) => sum + c.a.accounts.length, 0),
      'account',
      'accounts',
    )}${n ? `, ${count(n, 'run', 'runs')} now` : ''}`;
  });
  /** The runs going on now. */
  private readonly running = computed(() => (this.store.runs() ?? []).filter(active));

  constructor() {
    void this.store.load();
    void this.store.loadRuns();
    effect(() => {
      const [dialog, id, agents] = [this.dialog(), this.agent(), this.store.agents()];
      if (dialog !== 'install') {
        this.deepLinked = false;
        return;
      }
      if (!agents || this.deepLinked) return;
      this.deepLinked = true;
      untracked(() => {
        // Cleared, so the same link opens it again from Tasks.
        void this.router.navigate([], {
          queryParams: { dialog: null, agent: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
        const a = agents.find((x) => x.id === id);
        const action = a ? agentStatus(a).action : null;
        if (a && action)
          afterNextRender(() => this.install().open(a, action.method), { injector: this.injector });
      });
    });
  }

  protected readonly signInOf = signInOf;
  protected readonly signedInLabel = signedInLabel;
  protected runsOn(accountId: string): readonly Run[] {
    return this.running().filter((r) => r.accountId === accountId);
  }
  protected runsOf(agentId: string): number {
    return this.running().filter((r) => r.agent === agentId).length;
  }
  /** "16:00" while the account's usage limit lasts. */
  protected backAt(account: AgentAccount): string | null {
    const until = account.limitedUntil;
    return until && Date.parse(until) > this.time.minute() ? this.time.clock(until) : null;
  }

  protected isOpen(id: string): boolean {
    return this.opened().has(id);
  }

  protected toggle(id: string): void {
    const next = new Set(this.opened());
    if (!next.delete(id)) next.add(id);
    this.opened.set(next);
  }

  protected async scan(): Promise<void> {
    if (this.scanning()) return;
    this.scanning.set(true);
    const before = this.store.agents();
    try {
      const agents = await this.api.scan();
      this.store.setAgents(agents);
      this.toasts.show({ title: 'This computer scanned', body: scanSummary(agents, before) });
    } catch (e) {
      const p = problem(e, "The scan didn't finish");
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.scanning.set(false);
    }
  }

  /** Check again of one agent: the core scans them all, the toast speaks of this one. */
  protected async checkAgain(c: Card): Promise<void> {
    if (this.checking()) return;
    this.checking.set(c.a.id);
    try {
      const agents = await this.api.scan();
      this.store.setAgents(agents);
      const after = agents.find((a) => a.id === c.a.id);
      this.toasts.show({ title: 'Checked again', body: after ? checkSummary(after, c.a) : null });
    } catch (e) {
      const p = problem(e, "The check didn't finish");
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.checking.set(null);
    }
  }

  protected openAdd(agentId: string | null, opener: EventTarget | null): void {
    this.add().open(agentId, opener as HTMLElement | null);
  }

  protected openInstall(c: Card, method: 'install' | 'update', opener: EventTarget | null): void {
    this.install().open(c.a, method, opener as HTMLElement | null);
  }

  protected signInAgain(c: Card, account: AgentAccount, opener: EventTarget | null): void {
    this.add().signInAgain(account, c.a, opener as HTMLElement | null);
  }

  protected async makeDefault(c: Card, account: AgentAccount): Promise<void> {
    if (account.isDefault) return;
    try {
      await this.api.makeDefault(account.id);
      this.toasts.show({
        title: `${account.name} is the default`,
        body: `New runs of ${c.name} start with ${account.name} unless a project chooses another account.`,
      });
    } catch (e) {
      const p = problem(e, `${account.name} isn't the default`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
    void this.store.refreshAgents();
  }

  // ── Rename ───────────────────────────────────────────────────────────────────────────────────────────────────

  protected openRename(card: Card, account: AgentAccount, opener: EventTarget | null): void {
    this.renaming.set({ card, account });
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
    const [r, name] = [this.renaming(), this.newName().trim()];
    if (!r || this.renameBusy()) return;
    if (!name) {
      this.renameError.set('Give the account a name.');
      return;
    }
    this.renameBusy.set(true);
    try {
      await this.api.renameAccount(r.account.id, name, r.account.version);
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

  protected openRemove(card: Card, account: AgentAccount, opener: EventTarget | null): void {
    this.removing.set({ card, account });
    this.removeDialog().openAfterRender(opener as HTMLElement | null);
  }

  protected async remove(): Promise<void> {
    const r = this.removing();
    if (!r || this.removeBusy()) return;
    this.removeBusy.set(true);
    try {
      await this.api.removeAccount(r.account.id, r.account.version);
      this.removeDialog().close('removed');
      this.toasts.show({
        title: `Account ${r.account.name} removed`,
        body: r.account.verified
          ? 'Signed out and its folder deleted.'
          : 'Its folder stays where it was.',
      });
    } catch (e) {
      this.removeDialog().close();
      const p = problem(e, `${r.account.name} wasn't removed`);
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.removeBusy.set(false);
      void this.store.refreshAgents();
    }
  }
}
