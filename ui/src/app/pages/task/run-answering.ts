import { Directive, signal } from '@angular/core';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { ToastService } from '../../kit/toast.service';
import { problem } from '../tasks/trackers.data';
import { PermissionOption, QuestionOption } from './task.data';

/** Each waiting question keeps its own choices until its fieldset leaves the page. */
@Directive({ selector: 'fieldset[gwQuestionPicks]', exportAs: 'gwQuestionPicks' })
export class GwQuestionPicks {
  readonly labels = signal<ReadonlySet<string>>(new Set());

  pick(label: string, on: boolean): void {
    this.labels.update((now) => {
      const next = new Set(now);
      if (on) next.add(label);
      else next.delete(label);
      return next;
    });
  }
}

/**
 * Sends the person's answer to what the agent of a run asks: a decision on its request, or an answer to its question.
 * One at a time: while one is on its way, `busy` names its item and the other answers wait.
 */
export class RunAnswering {
  readonly busy = signal<string | null>(null);

  constructor(
    private readonly api: DevelopmentApi,
    private readonly toasts: ToastService,
    private readonly changed: (run: Run) => void,
  ) {}

  async decide(runId: string, itemId: string, option: PermissionOption): Promise<void> {
    if (this.busy()) return;
    this.busy.set(itemId);
    try {
      this.changed(await this.api.decide(runId, itemId, option.id));
    } catch (e) {
      const p = problem(e, 'The answer wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }

  async answer(runId: string, agent: string, itemId: string, choice: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(itemId);
    try {
      this.changed(await this.api.answer(runId, itemId, choice));
      this.toasts.show({ title: 'Answer sent', body: `${agent} goes on with your answer.` });
    } catch (e) {
      const p = problem(e, 'The answer wasn’t sent');
      this.toasts.show({ tone: 'danger', title: p.title, body: p.detail });
    } finally {
      this.busy.set(null);
    }
  }

  /** The picks in the order the agent offered them, one per line. */
  async sendPicked(
    runId: string,
    agent: string,
    itemId: string,
    options: readonly QuestionOption[],
    selected: ReadonlySet<string>,
  ): Promise<void> {
    const picks = options.filter((o) => selected.has(o.label)).map((o) => o.label);
    if (picks.length) await this.answer(runId, agent, itemId, picks.join('\n'));
  }
}
