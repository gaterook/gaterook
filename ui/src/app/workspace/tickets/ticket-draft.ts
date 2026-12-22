import { signal } from '@angular/core';
import { request } from '../client';
import { hasError } from './tickets-store';

/** The most characters that an AI app takes as a request. */
export const REQUEST_LIMIT = 10000;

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
  readonly failed = signal<'' | 'disconnected' | 'unusable'>('');
  private asked = 0;

  /** Gives nothing when the app failed or the person went on without it. */
  async write(agent: string, text: string, question = '', answer = '') {
    const asked = ++this.asked;
    this.busy.set(true);
    this.failed.set('');
    try {
      const clarified = question && answer ? { question, answer } : {};
      const proposal = await request<Proposal>('issue.draft', { agent, text, ...clarified });
      return asked === this.asked ? proposal : undefined;
    } catch (e) {
      if (asked === this.asked)
        this.failed.set(hasError(e, 'DENIED') ? 'disconnected' : 'unusable');
      return undefined;
    } finally {
      if (asked === this.asked) this.busy.set(false);
    }
  }

  /** Goes on without the answer. One that still arrives changes nothing. */
  cancel() {
    if (!this.busy()) return;
    this.asked++;
    this.busy.set(false);
    // The core also stops by itself after a while.
    request('issue.draft.cancel').catch(() => undefined);
  }
}
