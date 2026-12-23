import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  afterNextRender,
  computed,
  input,
  output,
  type TemplateRef,
} from '@angular/core';
import { Lexer, type Token } from 'marked';
import { GwCodeBlock } from '../code/code-block';
import { GwIcon } from '../kit/icons';
import type { Thread } from './model';
import { AgentMark, agentName } from './parts';
import { ACCEPTANCE, briefOf, conversation } from './run-view';

/** Uses the lexer only. Every token maps to a template, and raw HTML stays text. */
function markdown(text: string): readonly Token[] {
  try {
    return Lexer.lex(text, { gfm: true, breaks: true });
  } catch {
    return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] }];
  }
}

/**
 * An agent's answer or the text of a ticket. Links and pictures keep their address in a tooltip,
 * because the workspace opens no pages.
 */
@Component({
  selector: 'gw-message-text',
  imports: [GwCodeBlock, GwIcon, NgTemplateOutlet],
  templateUrl: './message-text.html',
  // The text keeps its own line breaks and spaces, so the template must not add any.
  preserveWhitespaces: false,
})
export class MessageText {
  /** Markdown, or a text that has its tokens already. */
  readonly text = input.required<string | readonly Token[]>();
  protected readonly tokens = computed(() => {
    const text = this.text();
    return typeof text === 'string' ? markdown(text) : text;
  });
}

const inner = (token: Token): readonly Token[] => ('tokens' in token ? (token.tokens ?? []) : []);
const words = (token: Token): string =>
  inner(token).map(words).join('') || ('text' in token ? token.text : '');

/** Parts that a plain line shows as well. */
const plain = (tokens: readonly Token[]): boolean =>
  tokens.every((t) => t.type === 'br' || (t.type === 'text' && plain(inner(t))));
const line = (token: Token) => ['paragraph', 'text'].includes(token.type) && plain(inner(token));
/** The acceptance criteria are a plain list anyway. */
const listed = (token: Token) =>
  token.type === 'list' &&
  !!token.items?.every((item: Token) => inner(item).length === 1 && inner(item).every(line));

/** A text of a ticket with the formatting of its tracker, or its lines when it has none. */
@Component({
  selector: 'gw-rich-text',
  imports: [MessageText, NgTemplateOutlet],
  preserveWhitespaces: false,
  template: `@if (blocks(); as tokens) {
      <div [class]="'studio-description gw-stack gw-stack--sm ' + size()">
        <gw-message-text [text]="tokens" />
      </div>
    } @else {
      <ng-container *ngTemplateOutlet="lines(); context: { $implicit: text() }" />
    }`,
})
export class RichText {
  readonly text = input.required<string>();
  readonly rich = input<readonly Token[]>();
  readonly part = input<'all' | 'text' | 'criteria'>('all');
  readonly size = input('');
  readonly lines = input.required<TemplateRef<{ $implicit: string }>>();

  protected readonly blocks = computed(() => {
    const [text, rich, part] = [this.text(), this.rich(), this.part()];
    let tokens = rich;
    if (part !== 'all' && briefOf(text).criteria.length) {
      const cut = <T>(rows: readonly T[], title: (row: T) => string) => {
        const heading = rows.findIndex((row) => ACCEPTANCE.test(title(row).trim()));
        if (heading < 0) return;
        return part === 'text' ? rows.slice(0, heading) : rows.slice(heading + 1);
      };
      // Jira can hold the heading in the same paragraph as the text above it. Then only lines keep them apart.
      if (rich && !(tokens = cut(rich, words))) return;
      tokens ??= markdown(cut(text.split(/\r?\n/), String)!.join('\n'));
    }
    tokens ??= markdown(text);
    // Criteria can have marks that Markdown does not know. A definition alone, like "[WIP]: text", shows nothing.
    const same = (t: Token) => line(t) || (part === 'criteria' && listed(t));
    return tokens.every((t) => ['space', 'def'].includes(t.type) || same(t)) ? undefined : tokens;
  });
}

/**
 * The conversation of a run: what the person sent and what the agent answered. The app loads this
 * file with the first conversation, because it does not need the Markdown parser to start.
 */
@Component({
  selector: 'gw-transcript',
  imports: [AgentMark, DatePipe, GwIcon, MessageText],
  preserveWhitespaces: false,
  template: `<ol class="studio-messages">
    @for (m of entries(); track $index) {
      @if (m.by === 'you') {
        <li class="studio-user">
          <ng-container>{{ m.text }}</ng-container>
          @if (m.files.length) {
            <div class="gw-text-caption gw-fg-muted">{{ m.files.join(' · ') }}</div>
          }
        </li>
      } @else {
        <li class="studio-answer">
          @if (m.heading) {
            <div class="studio-meta">
              <gw-agent-mark [agent]="m.agent" /><span class="gw-text-h3">{{
                agentName(m.agent)
              }}</span>
              @if (m.time) {
                <span class="gw-text-caption gw-fg-muted">{{
                  m.time | date: (today(m.time) ? 'HH:mm' : 'MMM d, HH:mm')
                }}</span>
              }
            </div>
          }
          @if (m.brief; as brief) {
            <details class="studio-disclosure">
              <summary>Task context · {{ brief.key }}</summary>
              <p class="gw-text-h3">{{ brief.title }}</p>
              <p class="studio-copy">{{ brief.text || 'No description.' }}</p>
            </details>
          }
          @if (m.activity; as activity) {
            <details class="studio-disclosure">
              <summary>{{ activity.label }}</summary>
              <ul class="studio-bullets gw-text-small">
                @for (line of activity.lines; track $index) {
                  <li class="gw-wrap-anywhere">{{ line }}</li>
                }
              </ul>
            </details>
          }
          @if (m.by === 'failure') {
            <p class="studio-meta gw-text-small gw-fg-danger">
              <svg class="gw-icon gw-icon--sm" lucideIcon="circle-alert"></svg>{{ m.text }}
            </p>
          } @else if (m.by === 'note') {
            <p class="studio-meta gw-text-small gw-fg-secondary">
              <svg class="gw-icon gw-icon--sm" lucideIcon="info"></svg>{{ m.text }}
            </p>
          } @else if (m.text) {
            <gw-message-text [text]="m.text" />
          }
        </li>
      }
    }
  </ol>`,
})
export class Transcript {
  readonly thread = input.required<Thread>();
  /** The messages are on the page. */
  readonly ready = output<void>();
  protected readonly entries = computed(() =>
    conversation(this.thread().messages, this.thread().run.agent),
  );
  protected readonly agentName = agentName;

  constructor() {
    afterNextRender(() => this.ready.emit());
  }
  protected today(value: string) {
    return new Date(value).toDateString() === new Date().toDateString();
  }
}
