import { Component, computed, input, linkedSignal, output } from '@angular/core';
import { GwIcon } from '../kit/icons';
import { DiffLines } from './diff-lines';
import type { Question } from './model';
import { comparison } from './run-view';

/** Agents mark the answer they suggest in its text. The answer itself stays as they wrote it. */
const recommended = /^\s*\(recommended\)[\s:]*|\s*\(recommended\)\s*$/i;
/** An app that has no field for explanations writes them into the answer, behind a colon. */
const explained = /^(.{1,80}?):\s+(.+)$/s;

/** The options that the person chose for a question, and what they wrote themselves. */
interface Draft {
  picks: readonly string[];
  own: string;
}
const empty: Draft = { picks: [], own: '' };

/**
 * What the agent waits for. Picking an answer to a single question sends it. A change to a file, a set
 * of questions and a question that takes several options need an explicit decision.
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
      const plain = !q.details?.some((note) => note?.trim());
      const options = q.options.map((value, index) => {
        const text = value.replace(recommended, '') || value;
        const [, label = text, note = q.details?.[index]?.trim()] =
          (plain && explained.exec(text)) || [];
        return { value, label, note, recommended: recommended.test(value) };
      });
      return { ...q, title, text: rest.join('\n').trim(), options };
    }),
  );
  /** The card collects the answers and sends them together. */
  protected readonly collects = computed(
    () => this.questions().length > 1 || !!this.questions()[0]?.multiple,
  );
  /** The same questions arrive again whenever something else about the run changes. */
  private readonly drafts = linkedSignal<readonly Question[], Record<string, Draft>>({
    source: this.questions,
    computation: (now, last) =>
      last && JSON.stringify(last.source) === JSON.stringify(now) ? last.value : {},
  });
  /** Several options go one to a line, in the order of the agent. Own words come last. */
  private readonly answers = computed(() =>
    Object.fromEntries(
      this.questions().map((q) => {
        const { picks, own } = this.draft(q.id);
        const chosen = q.multiple ? q.options.filter((o) => picks.includes(o)) : picks;
        return [q.id, [...chosen, own.trim()].filter(Boolean).join('\n')];
      }),
    ),
  );
  protected readonly complete = computed(() => Object.values(this.answers()).every(Boolean));

  protected draft(id: string) {
    return this.drafts()[id] ?? empty;
  }
  protected pick({ id, multiple }: Pick<Question, 'id' | 'multiple'>, value: string) {
    const { picks, own } = this.draft(id);
    if (!multiple) return this.keep(id, [value], '');
    const others = picks.filter((pick) => pick !== value);
    this.keep(id, others.length < picks.length ? others : [...picks, value], own);
  }
  /** Own words stand beside several options, and in place of a single one. */
  protected write({ id, multiple }: Pick<Question, 'id' | 'multiple'>, own: string) {
    this.keep(id, multiple ? this.draft(id).picks : [], own);
  }
  private keep(id: string, picks: readonly string[], own: string) {
    this.drafts.update((all) => ({ ...all, [id]: { picks, own } }));
  }
  protected send(id: string, value: string) {
    if (!this.busy()) this.answer.emit({ [id]: value });
  }
  protected sendAll(e?: Event) {
    if ((e as KeyboardEvent | undefined)?.isComposing) return;
    if (!this.busy() && this.complete()) this.answer.emit(this.answers());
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
