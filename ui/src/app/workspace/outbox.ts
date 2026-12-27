import { Injectable, signal } from '@angular/core';
import type { Attachment, Message, Run, Tested, Thread } from './model';

/** Words of the person that are on their way to an agent. */
export interface Outgoing {
  /** The run that gets them, or the unsent message that starts one. */
  readonly id: string;
  readonly text: string;
  /** What the person has typed of it. That goes back into the message box after a refusal. */
  readonly typed: string;
  readonly files: readonly Attachment[];
  readonly time: string;
  /** They wait for the end of a turn. */
  readonly queued: boolean;
  /** The test that they begin, or the one whose problem they are about. */
  readonly test?: Tested;
  /** The revision of the run that has them. Until the page knows it, they show from here. */
  readonly taken?: number;
}

/**
 * What the person has sent and the core has not taken yet. The core first checks the account and the ticket, and that
 * takes a second. The conversation shows the words at once, with their agent at work. The core refuses all of them or
 * none, so whoever sent them takes them back from here.
 */
@Injectable({ providedIn: 'root' })
export class Outbox {
  private readonly list = signal<readonly Outgoing[]>([]);
  readonly all = this.list.asReadonly();

  of(id: string) {
    return this.list().filter((words) => words.id === id);
  }
  words(
    id: string,
    text = '',
    more: Partial<Omit<Outgoing, 'id' | 'text' | 'time' | 'taken'>> = {},
  ): Outgoing {
    return {
      id,
      text,
      typed: '',
      files: [],
      queued: false,
      ...more,
      time: new Date().toISOString(),
    };
  }
  add(...what: Parameters<Outbox['words']>) {
    const words = this.words(...what);
    this.list.update((all) => [...all, words]);
    return words;
  }
  has(words: Outgoing) {
    return this.list().includes(words);
  }
  drop(words: Outgoing) {
    this.list.update((all) => all.filter((other) => other !== words));
  }
  /** Takes back everything that the core does not have yet, in the order in which it was sent. */
  recall(id: string) {
    const back = this.of(id).filter(({ taken }) => !taken);
    this.list.update((all) => all.filter((words) => !back.includes(words)));
    return back;
  }
  /** The run has the words. They stay until the page has read it again, so that they never leave the screen. */
  taken(words: Outgoing, run: Pick<Run, 'revision'> | undefined) {
    const taken = run?.revision;
    this.list.update((all) =>
      all.flatMap((other) => (other !== words ? other : taken ? { ...other, taken } : [])),
    );
  }
  /** Shows what a button asks the agent for while the core takes it. */
  async during(
    id: string,
    text: string,
    ask: () => Promise<Pick<Run, 'revision'> | undefined>,
    test?: Tested,
  ) {
    const words = this.add(id, text, { test });
    try {
      this.taken(words, await ask());
    } catch (e) {
      this.drop(words);
      throw e;
    }
  }
  /** Forgets what the page shows by itself now. */
  settle(runs: readonly Run[], thread?: Thread) {
    const known = ({ id, taken = Infinity }: Outgoing) =>
      (runs.find((run) => run.id === id)?.revision ?? 0) >= taken &&
      (thread?.run.id !== id || thread.run.revision >= taken);
    if (this.list().some(known)) this.list.update((all) => all.filter((words) => !known(words)));
  }

  /** The runs as they are with the words that they are about to get. Their agents work on those from now on. */
  applied(runs: Run[]): Run[] {
    const begun = this.list().filter(({ queued }) => !queued);
    if (!begun.length) return runs;
    return runs.map((run) => {
      const words = begun.find(({ id, taken = Infinity }) => id === run.id && run.revision < taken);
      if (!words) return run;
      if (!words.test) return { ...run, status: 'Running', waits: undefined };
      const { environment, state, fixing, checks } = words.test;
      const test = {
        environment,
        state,
        fixing,
        done: checks.filter((c) => c.result).length,
        total: checks.length,
      };
      return { ...run, status: 'Running', waits: undefined, test };
    });
  }
  /** The conversation with the words that it does not have yet. */
  shown(thread: Thread): Thread {
    const words = this.of(thread.run.id).filter(
      ({ queued, taken = Infinity }) => !queued && thread.run.revision < taken,
    );
    if (!words.length) return thread;
    const tests = words.flatMap(({ test }) => (test ? [[test.environment, test] as const] : []));
    return {
      ...thread,
      messages: [...thread.messages, ...words.map(messageOf)],
      tests: { ...thread.tests, ...Object.fromEntries(tests) },
    };
  }
}

export const messageOf = ({ text, files, time }: Outgoing): Message => ({
  role: 'You',
  text,
  time,
  files: files.map(({ name }) => name),
  pictures: files.map(({ id, picture }) => (picture ? id : '')),
});

/** Work about one thing that has to be done in its order, such as the settings and the messages of a conversation. */
export class InOrder {
  private readonly last = new Map<string, Promise<void>>();

  run<T>(id: string, work: () => Promise<T>): Promise<T> {
    const now = (this.last.get(id) ?? Promise.resolve()).then(work);
    const over = now.then(
      () => undefined,
      () => undefined,
    );
    this.last.set(id, over);
    void over.then(() => {
      if (this.last.get(id) === over) this.last.delete(id);
    });
    return now;
  }
}
