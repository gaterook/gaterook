import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { GwCodeBlock } from '../../code/code-block';
import {
  DevelopmentAgent,
  DevelopmentApi,
  DevelopmentJob,
  InstallPlan,
} from '../../core/api/development.api';
import { DevelopmentStore } from '../../core/stores/development.store';
import { formatBytes } from '../../core/time/time-format';
import { TimeService } from '../../core/time/time.service';
import { Announcer } from '../../kit/announcer';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { GwToggle } from '../../kit/disclosure';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import {
  addChoice,
  agentName,
  followJob,
  installFailure,
  jobTook,
  programName,
  vendor,
} from './agents.data';

type Step = 'confirm' | 'running' | 'done' | 'failed';

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Installs or updates an agent with its maker's own installer (kit `#ag-install`). The core downloads the script
 * first; the person checks the maker's command, where the script came from and its SHA-256, and Install runs that
 * copy. A package manager's plan (winget) shows the command that runs instead. The plan's `confirmDigest` is the
 * confirmation. Its output streams in while it runs, Stop is the only way out, and afterwards
 * the dialog says what GateRook found: done, or failed with the output kept and Try again.
 */
@Component({
  selector: 'gw-install-agent',
  imports: [GwCodeBlock, GwDialog, GwDialogClose, GwIcon, GwToggle],
  templateUrl: './install-agent.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GwInstallAgent {
  private readonly api = inject(DevelopmentApi);
  private readonly store = inject(DevelopmentStore);
  private readonly time = inject(TimeService);
  private readonly toasts = inject(ToastService);
  private readonly announcer = inject(Announcer);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild.required<GwDialog>('dlg');
  private readonly log = viewChild<ElementRef<HTMLElement>>('log');

  /** Add an account, chosen once the agent is installed: the agent's id. */
  readonly addAccount = output<string>();

  /** The agent as it was when the dialog opened, and as GateRook found it after the installer. */
  protected readonly agent = signal<DevelopmentAgent | null>(null);
  protected readonly found = signal<DevelopmentAgent | null>(null);
  protected readonly method = signal<'install' | 'update'>('install');
  protected readonly step = signal<Step>('confirm');
  protected readonly plan = signal<InstallPlan | null>(null);
  protected readonly plannedAt = signal('');
  protected readonly error = signal<{ readonly title: string; readonly detail: string } | null>(
    null,
  );
  protected readonly busy = signal(false);
  protected readonly job = signal<DevelopmentJob | null>(null);
  protected readonly lines = signal<readonly string[]>([]);
  protected readonly showOutput = signal(false);
  private jobId: string | null = null;
  private stop: (() => void) | null = null;
  private reads = 0;

  protected readonly update = computed(() => this.method() === 'update');
  protected readonly name = computed(() => {
    const a = this.agent();
    return a ? agentName(a) : '';
  });
  protected readonly maker = computed(() => {
    const a = this.agent();
    return a ? vendor(a).maker : '';
  });
  protected readonly bin = computed(() => {
    const a = this.found() ?? this.agent();
    return a ? programName(a) : '';
  });
  protected readonly title = computed(() => {
    const [name, update] = [this.name(), this.update()];
    switch (this.step()) {
      case 'confirm':
        return `${update ? 'Update' : 'Install'} ${name}?`;
      case 'running':
        return `${update ? 'Updating' : 'Installing'} ${name}`;
      case 'done':
        return `${name} ${update ? 'updated' : 'installed'}`;
      default:
        return `${name} ${update ? "wasn't updated" : "wasn't installed"}`;
    }
  });
  protected readonly about = computed(() => {
    switch (this.step()) {
      case 'confirm':
        return `GateRook runs ${this.maker()}'s own installer, as you. Check where it comes from before it runs.`;
      case 'running':
        return 'Its output appears below as it runs. Stop the installer ends it.';
      case 'done':
        return `GateRook found ${this.bin()} ${this.found()?.version ?? ''} and checked that it runs.`.replace(
          '  ',
          ' ',
        );
      default:
        return this.update() && this.agent()?.version
          ? `${this.bin()} ${this.agent()!.version} is still there. The output says what happened.`
          : 'The output says what happened.';
    }
  });
  protected readonly tile = computed(() =>
    this.step() === 'done'
      ? 'circle-check'
      : this.step() === 'failed'
        ? 'circle-x'
        : this.update()
          ? 'circle-arrow-up'
          : 'download',
  );
  /** Where the script came from: its host, the host it redirected to, and its size. */
  protected readonly from = computed(() => {
    const p = this.plan();
    if (!p?.script || !p.source) return null;
    const first = host(p.source);
    const last = host(p.redirects.at(-1) ?? p.source);
    return {
      first,
      last: last !== first ? last : null,
      size: p.bytes === null ? null : formatBytes(p.bytes),
    };
  });
  /** The script's file name, the last word of the command the core runs (`bash install.sh`). */
  protected readonly script = computed(() => {
    const p = this.plan();
    return p?.script ? (p.command.split(' ').at(-1) ?? null) : null;
  });
  protected readonly output = computed(() => this.lines().join('\n'));
  protected readonly took = computed(() => {
    const j = this.job();
    return j ? jobTook(j) : '';
  });
  protected readonly failure = computed(() => {
    const [j, a] = [this.job(), this.found() ?? this.agent()];
    return j && a ? installFailure(j, a) : null;
  });
  /** What to do next once it is installed: add an account, or sign in in a terminal for an agent that only can. */
  protected readonly next = computed(() => {
    const a = this.found();
    if (!a) return null;
    if (addChoice(a).enabled)
      return {
        add: true,
        text: `Next, add an account: ${agentName(a)} signs in with ${vendor(a).signIn}, in your browser.`,
      };
    if (a.interactiveLogin && a.loginCommand)
      return {
        add: false,
        text: `Next, sign in: run ${a.loginCommand} once in a terminal. GateRook picks the sign-in up afterwards.`,
      };
    return null;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.stopFollowing());
  }

  /** Opens the dialog for `agent` and downloads its installer to show it. */
  open(
    agent: DevelopmentAgent,
    method: 'install' | 'update',
    opener: HTMLElement | null = null,
  ): void {
    this.agent.set(agent);
    this.method.set(method);
    this.dialog().openAfterRender(opener);
    void this.review();
  }

  /** The confirmation, with a plan downloaded now: a plan is good for one run. */
  protected async review(): Promise<void> {
    const a = this.agent();
    if (!a) return;
    const read = ++this.reads;
    this.stopFollowing();
    this.found.set(null);
    this.step.set('confirm');
    this.plan.set(null);
    this.error.set(null);
    this.job.set(null);
    this.lines.set([]);
    this.showOutput.set(false);
    this.focusStep();
    try {
      const plan = await this.api.installPlan(a.id, this.method());
      if (read !== this.reads) return;
      this.plan.set(plan);
      this.plannedAt.set(this.time.clock(new Date(this.time.now()).toISOString()));
    } catch (e) {
      if (read === this.reads) this.error.set(problem(e, "The installer didn't download"));
    }
  }

  protected async run(): Promise<void> {
    const [a, p] = [this.agent(), this.plan()];
    if (!a || !p || this.busy()) return;
    const read = this.reads;
    this.busy.set(true);
    try {
      const { jobId } = await this.api.install(a.id, p.methodId, p.confirmDigest);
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
      this.plan.set(null);
      this.error.set(problem(e, "The installer didn't start"));
    } finally {
      this.busy.set(false);
    }
  }

  protected async stopInstaller(): Promise<void> {
    const [a, id] = [this.agent(), this.jobId];
    if (!a || !id) return;
    this.stopFollowing();
    ++this.reads;
    this.dialog().close();
    try {
      await this.api.cancelJob(id);
      this.toasts.show({
        tone: 'warning',
        title: 'Installer stopped',
        body:
          this.update() && a.version
            ? `${agentName(a)} is still ${a.version}.`
            : `${agentName(a)} isn't installed. Check again shows what the installer left.`,
      });
    } catch (e) {
      const p = problem(e, "The installer didn't stop");
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    }
    void this.store.refreshAgents();
  }

  protected addAnAccount(): void {
    const a = this.agent();
    if (!a) return;
    this.dialog().close();
    this.addAccount.emit(a.id);
  }

  /** Escape doesn't end a running installer: only Stop does. */
  protected onCancel(e: Event): void {
    if (this.step() === 'running') e.preventDefault();
  }

  protected onClosed(): void {
    this.stopFollowing();
    ++this.reads;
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
    // The core looks for the program again before the job ends: read what it found.
    await this.store.refreshAgents();
    if (read !== this.reads) return;
    const a = this.agent()!;
    const found = this.store.agents()?.find((x) => x.id === a.id) ?? a;
    this.found.set(found);
    this.step.set(job.state === 'succeeded' && found.state === 'ready' ? 'done' : 'failed');
    this.focusStep();
    this.announcer.announce(`${this.title()}. ${this.about()}`);
  }

  private stopFollowing(): void {
    this.stop?.();
    this.stop = null;
  }

  /** Each step's first control: Cancel, Stop the installer, Close. */
  private focusStep(): void {
    afterNextRender(
      () => this.dialog().element.querySelector<HTMLElement>('[data-ag-focus]')?.focus(),
      { injector: this.injector },
    );
  }
}
