import { DatePipe } from '@angular/common';
import { Component, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { GwDialog } from '../../kit/dialog';
import { GwIcon } from '../../kit/icons';
import type { Run } from '../model';
import { BusyButton, keepsFocus } from '../parts';
import { active, runPath, workTitle } from '../run-view';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import { AssistStore, releaseName, type Release, type ReleaseCheck } from './assist-store';
import { atWork } from './assist-control';
import { Saving } from './saving';

const badges: Readonly<Partial<Record<Release['state'], readonly [tone: string, icon: string, text: string]>>> = {
  preparing: ['info', 'flask-conical', 'Checking'],
  ready: ['brand', 'flask-conical', 'Checked'],
  asks: ['warning', 'circle-help', 'Has a question'],
  broken: ['danger', 'circle-alert', 'Fails its checks'],
  sending: ['info', 'rocket', 'On its way'],
  stopped: ['warning', 'circle-pause', 'Stopped'],
  out: ['success', 'circle-check', 'On Production'],
  failing: ['danger', 'triangle-alert', 'On Production'],
  back: ['neutral', 'undo-2', 'Taken back'],
};

/**
 * The next release of a project: what only the person can do, what it changes, what was checked, and the one step that is
 * always theirs. The system shows the exact commands and asks before they run.
 */
@Component({
  selector: 'gw-release-page',
  imports: [BusyButton, DatePipe, GwDialog, GwIcon],
  templateUrl: './release-page.html',
})
export class ReleasePage {
  readonly project = input.required<string>();
  readonly runs = input.required<readonly Run[]>();
  /** A fix of what got worse begins with this text in a new chat of the project. */
  readonly repair = output<string>();
  protected readonly store = inject(AssistStore);
  private readonly tickets = inject(TicketsStore);
  private readonly dialog = viewChild.required(GwDialog);
  protected readonly saving = new Saving();
  protected readonly answer = signal('');
  /** Which commands the window is about. */
  protected readonly returning = signal(false);

  protected readonly release = computed(() => this.store.view()?.releases.find(({ project }) => project === this.project()));
  protected readonly loaded = computed(() => !!this.store.view());
  protected readonly title = computed(() => {
    const release = this.release();
    return release ? releaseName(release) : 'Release';
  });
  protected readonly badge = computed(() => badges[this.release()?.state ?? '']);
  /** Another look at the merged work. An agent does it, so Assist has to be on. It is the main button where nothing else can be done. */
  protected readonly again = computed(() => {
    const { state, step, next = [] } = this.release() ?? {};
    if (!this.store.on()) return undefined;
    switch (state) {
      case '':
      case 'back':
        return { label: 'Prepare release', main: true };
      case 'broken':
        return { label: 'Check again', main: true };
      case 'ready':
        return { label: 'Check again', main: false };
      case 'stopped':
        return step ? { label: 'Check again', main: false } : { label: 'Try again', main: true };
      case 'out':
      case 'failing':
        // The one that has just gone out comes first.
        return next.length && !this.watching() ? { label: 'Prepare next release', main: state === 'out' } : undefined;
    }
    return undefined;
  });
  /** What is out can be taken back, also when it is out only halfway. The alert about errors has its own button. */
  protected readonly returnable = computed(() => {
    const { state, step = 0, returning, back = [] } = this.release() ?? {};
    return back.length > 0 && (state === 'out' || (state === 'stopped' && step > 1 && !returning));
  });
  /** It has been on Production. */
  protected readonly sent = computed(() => ['out', 'failing', 'back'].includes(this.release()?.state ?? ''));
  /** The tasks whose work goes out, as long as nobody has looked at it. */
  private readonly tasks = computed(() => {
    const ids = new Set(this.release()?.tasks);
    return this.runs().filter(({ id }) => ids.has(id));
  });
  protected readonly changes = computed(() => {
    const release = this.release();
    if (!release) return [];
    const rows = release.changes.length
      ? release.changes
      : this.tasks().map((run) => ({ title: this.nameOf(run), ref: this.tickets.known(run.ticket)?.key, look: undefined }));
    const linked = rows.map(({ title, ref = '', look }) => {
      const run = this.runOf(ref);
      return { title, ref, look: look || this.kindsOf(run), href: run && '#' + runPath(run) };
    });
    // Nothing that a person may want to see goes out without a word, even if the plan leaves it out.
    const named = new Set(linked.map(({ href }) => href));
    for (const run of this.tasks()) {
      const [look, href] = [this.kindsOf(run), '#' + runPath(run)];
      if (look && !named.has(href)) linked.push({ title: this.nameOf(run), ref: this.tickets.known(run.ticket)?.key ?? '', look, href });
    }
    // What deserves a look comes first.
    return [...linked.filter(({ look }) => look), ...linked.filter(({ look }) => !look)];
  });
  /** What Autopilot still builds in this project. It goes out later, unless the person waits. */
  protected readonly later = computed(() =>
    this.sent() ? [] : atWork(this.runs()).filter((run) => run.project === this.project()).map((run) => ({ title: this.nameOf(run), href: '#' + runPath(run) })),
  );
  protected readonly todo = computed(() => {
    const { todo = [], ticked = [] } = this.release() ?? {};
    return todo.map((row, at) => ({ ...row, at, done: ticked.includes(at) }));
  });
  protected readonly left = computed(() => this.todo().filter(({ done }) => !done));
  protected readonly checks = computed<readonly ReleaseCheck[]>(() => {
    const { checks = [], seen = [] } = this.release() ?? {};
    return this.sent() ? seen : checks;
  });
  protected readonly steps = computed(() => (this.returning() ? this.release()?.back : this.release()?.steps) ?? []);
  /** A step that did not go through is where the next press goes on. */
  protected readonly from = computed(() => {
    const { state, step = 0, returning = false } = this.release() ?? {};
    return state === 'stopped' && step && returning === this.returning() ? step : 1;
  });
  /** The tickets of this release that nobody has closed yet. */
  protected readonly unclosed = computed(() => {
    const issues = this.tasks().map(({ ticket }) => this.tickets.known(ticket));
    return issues.filter((issue): issue is Issue => !!issue && issue.phase !== 'done');
  });
  protected readonly closing = this.tickets.finishing;
  /** What the release does with its tickets, as one of its steps. */
  protected readonly closes = computed(() => {
    const open = (this.release()?.tickets ?? []).filter((id) => this.tickets.known(id)?.phase !== 'done');
    return open.length === 1 ? (this.tickets.known(open[0])?.key ?? 'its ticket') : open.length ? `${open.length} tickets` : '';
  });
  protected readonly watching = computed(() => {
    const { state, out, looks = 0 } = this.release() ?? {};
    return state === 'out' && out && looks < 2 ? new Date(Date.parse(out) + 30 * 60_000) : undefined;
  });
  protected readonly conversation = computed(() => {
    const run = this.runs().find(({ id }) => id === this.release()?.run);
    return run && { href: '#' + runPath(run), busy: active(run) };
  });

  constructor() {
    keepsFocus(this.release, '.gw-page-header .gw-btn--primary:not([disabled]), .gw-page-header .gw-btn:not([disabled])');
    // The page is about another project from now on.
    effect(() => {
      this.project();
      untracked(() => {
        this.answer.set('');
        this.saving.error.set('');
      });
    });
  }
  private nameOf(run: Run) {
    return this.tickets.known(run.ticket)?.title ?? workTitle(run);
  }
  private runOf(ref: string) {
    return this.tasks().find(({ ticket }) => ref && this.tickets.known(ticket)?.key === ref);
  }
  private kindsOf(run?: Run) {
    const kinds = (run && this.release()?.kinds?.[run.id]) ?? [];
    return kinds.length ? 'Changes ' + new Intl.ListFormat('en').format(kinds) : undefined;
  }

  protected act(action: 'prepare' | 'tick' | 'answer', more: object = {}) {
    const release = this.release();
    if (release) void this.saving.run(() => this.store.act(release, action, more));
  }
  protected ask(returning: boolean) {
    this.returning.set(returning);
    this.saving.error.set('');
    this.dialog().openAfterRender();
  }
  /** The system asks once more, with the exact commands. */
  protected async send() {
    const release = this.release();
    if (release && (await this.saving.run(() => this.store.act(release, this.returning() ? 'back' : 'start')))) this.dialog().close('sent');
  }
  protected close() {
    this.dialog().close();
  }
  protected closeTickets() {
    void this.tickets.finish(this.unclosed());
  }
  protected fix() {
    const { version, why } = this.release()!;
    this.repair.emit(`Fix the problem that ${version} has on Production: ${why}`);
  }
}
