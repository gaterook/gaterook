import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { Announcer } from '../kit/announcer';
import { GwIcon } from '../kit/icons';
import { request } from './client';
import type { Run, Step, Subagent } from './model';
import { BusyButton, agentName } from './parts';
import { active, elapsed, plural, stepWords } from './run-view';
import { MessageText } from './transcript';

const looks: Readonly<Record<Subagent['state'], readonly [icon: string, tone: string]>> = {
  working: ['clock', 'muted'],
  finished: ['circle-check', 'success'],
  failed: ['circle-x', 'danger'],
  stopped: ['circle-stop', 'muted'],
};

/**
 * The helpers that an agent sent off, beside its conversation. Those at work come first, the others
 * wait behind their number. A row opens to the steps and the answer that the app reported.
 */
@Component({
  selector: 'section[gwRunSubagents]',
  imports: [BusyButton, GwIcon, MessageText, NgTemplateOutlet],
  templateUrl: './run-subagents.html',
  host: { class: 'gw-section', id: 'studio-subagents' },
})
export class RunSubagents {
  readonly run = input.required<Run>();
  readonly subagents = input.required<readonly Subagent[]>();
  /** The app can stop one of them and go on without it. */
  readonly stoppable = input(false);
  /** The run is worth reading again. */
  readonly changed = output<void>();

  private readonly host: HTMLElement = inject(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly announcer = inject(Announcer);
  private readonly now = signal(Date.now());

  /** A run that has ended says nothing more about the ones that worked in it. */
  protected readonly active = computed(() => active(this.run()));
  protected readonly working = computed(() =>
    this.subagents().filter((a) => a.state === 'working'),
  );
  protected readonly ended = computed(() => this.subagents().filter((a) => a.state !== 'working'));
  private readonly ticking = computed(() => this.active() && this.working().length > 0);
  protected readonly agent = computed(() => agentName(this.run().agent));

  protected readonly opened = signal<ReadonlySet<string>>(new Set());
  protected readonly showEnded = signal(false);
  protected readonly stopping = signal<ReadonlySet<string>>(new Set());
  protected readonly error = signal('');
  protected readonly words = stepWords;

  constructor() {
    effect((onCleanup) => {
      if (!this.ticking()) return;
      const tick = () => this.now.set(Date.now());
      tick();
      const id = setInterval(tick, 1000);
      onCleanup(() => clearInterval(id));
    });
    effect(() => {
      const ended = this.ended();
      const over = !this.ticking();
      untracked(() => this.settle(ended, over));
    });
  }

  protected look(a: Subagent) {
    const [icon, tone] = looks[a.state];
    const here = a.state === 'working' && this.active();
    const { count } = this.steps(a);
    return {
      here,
      icon,
      tone,
      word: a.state !== 'working' || here ? a.state : 'last reported working',
      note: here
        ? elapsed(this.now() - Date.parse(a.started))
        : a.state === 'working'
          ? 'Last reported working'
          : count
            ? plural(count, 'step')
            : '',
    };
  }
  /** The app names the latest steps and counts all of them. */
  protected steps(a: Subagent): { readonly list: readonly Step[]; readonly count: number } {
    const list = a.steps ?? [];
    return { list, count: Math.max(a.count ?? 0, list.length) };
  }
  protected toggle(id: string) {
    this.opened.update((ids) => {
      const next = new Set(ids);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected async stop(a: Subagent) {
    if (this.stopping().has(a.id)) return;
    this.error.set('');
    this.stopping.update((ids) => new Set(ids).add(a.id));
    try {
      await request('run.subagent.stop', { id: this.run().id, subagent: a.id });
    } catch {
      this.release([a.id]);
      if (this.working().some((b) => b.id === a.id))
        this.error.set(`${a.title} was not stopped. It may have finished already.`);
    }
    this.changed.emit();
  }
  private release(ids: readonly string[]) {
    this.stopping.update((all) => new Set([...all].filter((id) => !ids.includes(id))));
  }
  /** The app has reported the end of what the person stopped. */
  private settle(ended: readonly Subagent[], over: boolean) {
    const waiting = this.stopping();
    const gone = ended.filter((a) => waiting.has(a.id));
    if (over ? waiting.size : gone.length)
      this.release(over ? [...waiting] : gone.map((a) => a.id));
    const stopped = gone.find((a) => a.state === 'stopped');
    if (stopped)
      this.announcer.announce(
        `${stopped.title} stopped.${this.active() ? ` ${this.agent()} goes on without it.` : ''}`,
      );
    this.keepFocus();
  }
  /** What has the focus goes away when its row moves to the finished ones or can’t be stopped any more. */
  private keepFocus() {
    const at = document.activeElement;
    if (!at || !this.host.contains(at)) return;
    const row = at.closest('.studio-subagents > li')?.querySelector('.studio-file')?.id;
    if (!row) return;
    afterNextRender(
      () => {
        if (at.isConnected) return;
        const next =
          this.host.querySelector<HTMLElement>('#' + row) ??
          this.host.querySelector<HTMLElement>('[aria-controls="ended-subagents"]');
        next?.focus();
      },
      { injector: this.injector },
    );
  }
}
