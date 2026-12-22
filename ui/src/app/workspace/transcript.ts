import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { Component, afterNextRender, computed, input, output } from '@angular/core';
import { Lexer, type Token } from 'marked';
import { GwCodeBlock } from '../code/code-block';
import { GwIcon } from '../kit/icons';
import type { Thread } from './model';
import { AgentMark, agentName } from './parts';
import { conversation } from './run-view';

/** Uses the lexer only. Every token maps to a template, and raw HTML stays text. */
function markdown(text: string): readonly Token[] {
  try {
    return Lexer.lex(text, { gfm: true, breaks: true });
  } catch {
    return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] }];
  }
}

/** An agent's answer. Links keep their address in a tooltip, because the workspace opens no pages. */
@Component({
  selector: 'gw-message-text',
  imports: [GwCodeBlock, NgTemplateOutlet],
  templateUrl: './message-text.html',
  // The text keeps its own line breaks and spaces, so the template must not add any.
  preserveWhitespaces: false,
})
export class MessageText {
  readonly text = input.required<string>();
  protected readonly tokens = computed(() => markdown(this.text()));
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
