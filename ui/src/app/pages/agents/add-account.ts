import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  AgentAccount,
  DevelopmentAgent,
  DevelopmentApi,
  DevelopmentJob,
} from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { Announcer } from '../../kit/announcer';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwClientMark } from '../../kit/elements/shared/client-mark';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { addChoice, agentName, followJob, jobEnd } from './agents.data';

type Step = 'form' | 'running' | 'failed';

/**
 * Add an account (kit `#ag-add`): a name and an agent, then the agent's own sign-in, which opens the browser itself.
 * While it runs the dialog shows what the program prints (the address or code a sign-in may ask for), masked by the
 * core; GateRook never sees the password or token. Sign in again of an account opens the same dialog at its sign-in.
 */
@Component({
  selector: 'gw-add-account',
  imports: [GwClientMark, GwDialog, GwDialogClose, GwIcon],
  templateUrl: './add-account.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GwAddAccount {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly toasts = inject(ToastService);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<GwDialog>('dlg');
  private readonly log = viewChild<ElementRef<HTMLElement>>('log');

  protected readonly step = signal<Step>('form');
  protected readonly name = signal('');
  protected readonly nameError = signal<string | null>(null);
  protected readonly chosen = signal<string | null>(null);
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly busy = signal(false);
  /** The account being signed in, and its agent. */
  protected readonly account = signal<AgentAccount | null>(null);
  protected readonly agent = signal<DevelopmentAgent | null>(null);
  protected readonly startError = signal<{
    readonly title: string;
    readonly detail: string;
  } | null>(null);
  protected readonly job = signal<DevelopmentJob | null>(null);
  protected readonly lines = signal<readonly string[]>([]);
  private jobId: string | null = null;
  private stop: (() => void) | null = null;
  private reads = 0;

  protected readonly choices = computed(() =>
    (this.store.agents() ?? []).map((a) => ({ agent: a, name: agentName(a), ...addChoice(a) })),
  );
  protected readonly agentLabel = computed(() => {
    const a = this.agent();
    return a ? agentName(a) : '';
  });
  protected readonly title = computed(() =>
    this.step() === 'failed'
      ? `${this.account()?.name} isn't signed in`
      : `Signing in to ${this.agentLabel()}`,
  );
  protected readonly about = computed(() =>
    this.step() === 'running'
      ? "Finish signing in in your browser. The account appears here when it's done."
      : this.job()
        ? 'The output says what happened.'
        : "GateRook didn't start the sign-in.",
  );
  protected readonly failure = computed(() => {
    const j = this.job();
    return (
      this.startError() ??
      (j ? { title: "The sign-in didn't finish", detail: `${jobEnd(j)}.` } : null)
    );
  });
  protected readonly output = computed(() => this.lines().join('\n'));

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stopFollowing());
  }

  /** Opens the form with `agentId` chosen when it can sign in here, else the first agent that can. */
  open(agentId: string | null, opener: HTMLElement | null = null): void {
    ++this.reads;
    this.stopFollowing();
    const choices = this.choices();
    const asked = choices.find((c) => c.agent.id === agentId && c.enabled);
    this.chosen.set((asked ?? choices.find((c) => c.enabled))?.agent.id ?? null);
    this.step.set('form');
    this.name.set('');
    this.nameError.set(null);
    this.error.set(null);
    this.dialog().openAfterRender(opener);
  }

  /** Signs an existing account in again: the dialog opens at its sign-in. */
  signInAgain(
    account: AgentAccount,
    agent: DevelopmentAgent,
    opener: HTMLElement | null = null,
  ): void {
    const read = ++this.reads;
    this.stopFollowing();
    this.step.set('running');
    this.account.set(account);
    this.agent.set(agent);
    this.job.set(null);
    afterNextRender(
      () => {
        if (read !== this.reads) return;
        this.dialog().open(opener);
        void this.startSignIn(read);
      },
      { injector: this.injector },
    );
  }

  protected typeName(value: string): void {
    this.name.set(value);
    this.nameError.set(null);
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy()) return;
    const name = this.name().trim();
    const agent = this.choices().find((c) => c.agent.id === this.chosen() && c.enabled)?.agent;
    if (!name) {
      this.nameError.set('Give the account a name.');
      this.dialog().element.querySelector<HTMLInputElement>('#ag-add-name')?.focus();
      return;
    }
    if (!agent) return;
    const read = ++this.reads;
    this.busy.set(true);
    this.error.set(null);
    try {
      const account = await this.api.addAccount(agent.id, name);
      if (read !== this.reads) return;
      void this.store.refreshAgents();
      this.account.set(account);
      this.agent.set(agent);
      await this.startSignIn(read);
    } catch (err) {
      if (read === this.reads) this.error.set(problem(err, "The account wasn't added"));
    } finally {
      this.busy.set(false);
    }
  }

  protected retry(): void {
    void this.startSignIn(++this.reads);
  }

  protected async stopSignIn(): Promise<void> {
    const [account, id] = [this.account(), this.jobId];
    if (!account || !id) return;
    this.stopFollowing();
    ++this.reads;
    this.dialog().close();
    try {
      await this.api.cancelJob(id);
      this.toasts.show({
        tone: 'warning',
        title: 'Sign-in stopped',
        body: `You can restart sign-in from the ${account.name} account row.`,
      });
    } catch (e) {
      const p = problem(e, "The sign-in didn't stop");
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
  }

  /** Escape doesn't end a running sign-in: only Stop does. */
  protected onCancel(e: Event): void {
    if (this.step() === 'running') e.preventDefault();
  }

  protected onClosed(): void {
    this.stopFollowing();
    ++this.reads;
  }

  private async startSignIn(read: number): Promise<void> {
    const account = this.account();
    if (!account) return;
    this.stopFollowing();
    this.startError.set(null);
    this.job.set(null);
    this.lines.set([]);
    try {
      const { jobId } = await this.api.signIn(account.id);
      if (read !== this.reads) {
        // Closed while it started: nothing would follow or stop it.
        void this.api.cancelJob(jobId).catch(() => undefined);
        return;
      }
      this.jobId = jobId;
      this.step.set('running');
      this.focusStep();
      this.stop = followJob(this.api, jobId, (job, lines) => void this.seen(job, lines, read));
    } catch (e) {
      if (read !== this.reads) return;
      this.startError.set(problem(e, "The sign-in didn't start"));
      this.step.set('failed');
      this.focusStep();
    }
  }

  private async seen(job: DevelopmentJob, lines: readonly string[], read: number): Promise<void> {
    if (read !== this.reads) return;
    this.job.set(job);
    this.lines.set(lines);
    afterNextRender(
      () => {
        const el = this.log()?.nativeElement;
        if (el) el.scrollTop = el.scrollHeight;
      },
      { injector: this.injector },
    );
    if (job.state === 'running') return;
    this.stop = null;
    // The core records who the program said is signed in before the job ends.
    await this.store.refreshAgents();
    if (read !== this.reads) return;
    const account = this.account()!;
    if (job.state === 'succeeded') {
      const who = this.store
        .agents()
        ?.flatMap((a) => a.accounts)
        .find((a) => a.id === account.id)?.signedInAs;
      this.dialog().close('signed-in');
      this.toasts.show({
        tone: 'success',
        title: `Account ${account.name} signed in`,
        body: who ? `Signed in as ${who}.` : null,
      });
      return;
    }
    this.step.set('failed');
    this.focusStep();
    this.announcer.announce(`${this.title()}. ${this.about()}`);
  }

  private stopFollowing(): void {
    this.stop?.();
    this.stop = null;
  }

  /** Each step's first control: Stop the sign-in, Close. */
  private focusStep(): void {
    afterNextRender(
      () => {
        const dialog = this.dialog().element;
        if (dialog.open) dialog.querySelector<HTMLElement>('[data-ag-focus]')?.focus();
      },
      { injector: this.injector },
    );
  }
}
