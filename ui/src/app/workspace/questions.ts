import { Component, computed, input, linkedSignal, output } from '@angular/core';
import { GwIcon } from '../kit/icons';
import { DiffLines } from './diff-lines';
import type { Question } from './model';
import { comparison } from './run-view';

/** Agents mark the answer they suggest in its label. The answer itself stays as they wrote it. */
const recommended = /\s*\(recommended\)\s*$/i;

/**
 * What the agent waits for. Picking an answer to a single question sends it. A change to a file and
 * a set of questions need an explicit decision.
 */
@Component({
  selector: 'gw-questions',
  imports: [DiffLines, GwIcon],
  templateUrl: './questions.html',
  host: {
    class: 'gw-card studio-question',
    id: 'questions',
    role: 'region',
    'aria-labelledby': 'agent-question',
    '(keydown)': 'move($event)',
  },
})
export class Questions {
  readonly questions = input.required<readonly Question[]>();
  readonly busy = input(false);
  /** One answer for every question, by its id. */
  readonly answer = output<Record<string, string>>();
  /** The person wants to type an answer in the composer. */
  readonly custom = output<void>();

  protected readonly change = computed(() => {
    const [question] = this.questions();
    return question?.id.startsWith('consent-') ? comparison(question.title) : undefined;
  });
  protected readonly rows = computed(() =>
    this.questions().map((q) => {
      const [title, ...rest] = q.title.trim().split('\n');
      const options = q.options.map((value, index) => ({
        value,
        label: value.replace(recommended, '') || value,
        recommended: recommended.test(value),
        note: q.details?.[index]?.trim(),
      }));
      return { ...q, title, text: rest.join('\n').trim(), options };
    }),
  );
  /** The same questions arrive again whenever something else about the run changes. */
  protected readonly answers = linkedSignal<readonly Question[], Record<string, string>>({
    source: this.questions,
    computation: (now, last) =>
      last && JSON.stringify(last.source) === JSON.stringify(now) ? last.value : {},
  });
  protected readonly complete = computed(() =>
    this.questions().every((q) => this.answers()[q.id]?.trim()),
  );

  /** An answer in the person's own words. A suggested one is marked in the list instead. */
  protected typed(id: string) {
    const value = this.answers()[id] ?? '';
    return this.questions().some((q) => q.id === id && q.options.includes(value)) ? '' : value;
  }
  protected set(id: string, value: string) {
    this.answers.update((all) => ({ ...all, [id]: value }));
  }
  protected send(id: string, value: string) {
    if (!this.busy()) this.answer.emit({ [id]: value });
  }
  /** The arrow keys move between the answers. Enter and Space keep their native meaning. */
  protected move(e: KeyboardEvent) {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const step = { ArrowUp: -1, ArrowLeft: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    const button = e.target as HTMLElement;
    if (!step || !button.matches('button')) return;
    e.preventDefault();
    const card = e.currentTarget as HTMLElement;
    const all = Array.from(card.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    all[(all.indexOf(button as HTMLButtonElement) + step + all.length) % all.length]?.focus();
  }
}
