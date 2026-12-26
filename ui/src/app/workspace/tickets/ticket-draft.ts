import { signal } from '@angular/core';
import { request } from '../client';
import type { Attachment } from '../model';
import { hasError } from './tickets-store';

/** The most characters that an AI app takes as a request. */
export const REQUEST_LIMIT = 10000;

/** With no model specified, the app chooses a small one from its live catalog. */
export interface DraftChoice {
  readonly agent: string;
  readonly model?: string;
}

/** What an AI app writes a ticket from. */
export interface TicketRequest {
  readonly text: string;
  readonly files: readonly Attachment[];
}

/** What an AI app proposes for a new ticket. */
export interface Proposal {
  title: string;
  type: string;
  description: string;
  criteria: string[];
  /** One question whose answer would change the ticket. The rest is usable without an answer. */
  question?: string;
  options?: string[];
}

/** Asks a connected AI app to write a ticket. It creates nothing: the person reads the result first. */
export class TicketDraft {
  readonly busy = signal(false);
  readonly failed = signal<'' | 'disconnected' | 'files' | 'unusable'>('');
  private asked = 0;
  /** Settles once the core knows about the session that waits for the next request. */
  private waiting?: Promise<unknown>;

  /** Lets an app start while the person still writes. It learns nothing about the ticket yet. */
  prepare(choice: DraftChoice) {
    this.waiting = request('issue.draft.prepare', choice).catch(() => undefined);
  }

  /** Gives nothing when the app failed or the person went on without it. */
  async write(choice: DraftChoice, { text, files }: TicketRequest, question = '', answer = '') {
    const asked = ++this.asked;
    this.waiting = undefined;
    this.busy.set(true);
    this.failed.set('');
    try {
      const proposal = await request<Proposal>('issue.draft', {
        ...choice,
        text,
        ...(files.length ? { files: files.map(({ id }) => id) } : {}),
        ...(question && answer ? { question, answer } : {}),
      });
      return asked === this.asked ? proposal : undefined;
    } catch (e) {
      if (asked === this.asked)
        this.failed.set(
          hasError(e, 'DENIED')
            ? 'disconnected'
            : hasError(e, 'FILE_CHANGED')
              ? 'files'
              : 'unusable',
        );
      return undefined;
    } finally {
      if (asked === this.asked) this.busy.set(false);
    }
  }

  /** Goes on without the answer. One that still arrives changes nothing. */
  cancel() {
    const { waiting } = this;
    if (!this.busy() && !waiting) return;
    this.asked++;
    this.waiting = undefined;
    this.busy.set(false);
    // The core also stops by itself after a while.
    const stop = () => request('issue.draft.cancel').catch(() => undefined);
    if (waiting) void waiting.then(stop);
    else void stop();
  }
}
