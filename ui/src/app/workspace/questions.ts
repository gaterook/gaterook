import {
  afterNextRender,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  input,
  linkedSignal,
  output,
} from '@angular/core';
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
 * of questions and a question that takes several options need an explicit decision. A set shows one
 * question at a time and sends all answers after the last one.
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
  /** Another question of the set is on the screen. */
  readonly turned = output<void>();
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);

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
  protected readonly several = computed(() => this.questions().length > 1);
  /** The card collects the answers and sends them together. */
  protected readonly collects = computed(() => this.several() || !!this.questions()[0]?.multiple);
  /** The same questions arrive again whenever something else about the run changes. */
  private readonly asked = computed(() => this.questions(), {
    equal: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
  private readonly drafts = linkedSignal<readonly Question[], Record<string, Draft>>({
    source: this.asked,
    computation: () => ({}),
  });
  /** The place of the question on the screen. */
  protected readonly step = linkedSignal<readonly Question[], number>({
    source: this.asked,
    computation: () => 0,
  });
  protected readonly shown = computed(() => this.rows().slice(this.step(), this.step() + 1));
  protected readonly last = computed(() => this.step() === this.questions().length - 1);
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
  /** The way on is open after an answer to this question, and after the last one if every question has its own. */
  protected readonly ready = computed(() => {
    const all = this.answers();
    return this.last()
      ? Object.values(all).every(Boolean)
      : !!all[this.questions()[this.step()].id];
  });

  protected draft(id: string) {
    return this.drafts()[id] ?? empty;
  }
  /** The one answer that a question takes leads to the next question. The last one waits for the button. */
  protected pick({ id, multiple }: Pick<Question, 'id' | 'multiple'>, value: string, e: Event) {
    if (this.repeated(e)) return;
    const { picks, own } = this.draft(id);
    if (!multiple) {
      this.keep(id, [value], '');
      if (!this.last()) this.turn(1);
      return;
    }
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
  protected next(e: Event) {
    if ((e as KeyboardEvent).isComposing || this.repeated(e) || this.busy() || !this.ready())
      return;
    if (this.last()) this.answer.emit(this.answers());
    else this.turn(1);
  }
  protected back(e: Event) {
    if (!this.repeated(e)) this.turn(-1);
  }
  /** The second click of a double click was meant for the question before. */
  private repeated(e: Event) {
    return this.several() && e.type === 'click' && (e as MouseEvent).detail > 1;
  }
  private turn(by: number) {
    this.step.update((step) => step + by);
    afterNextRender(
      () => this.host.querySelector<HTMLElement>('#agent-question')?.focus({ preventScroll: true }),
      { injector: this.injector },
    );
    this.turned.emit();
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
