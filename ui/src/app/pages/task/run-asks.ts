import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { GwCodeBlock } from '../../code/code-block';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwChatMarkdown } from './chat-markdown';
import { GwQuestionPicks, RunAnswering } from './run-answering';
import { GwRunDiff } from './run-diff';
import { Entry, PermissionOption, choiceOf, questionMeta } from './task.data';

/** What the agent of a run asks the person while its turn waits: its question, or its request to act. */
export type AgentAsk = Extract<Entry, { readonly kind: 'question' | 'permission' }>;

/**
 * What the agent asks of the person now, as the page's one alert above the stage's card (kit task.html, "Claude Code
 * asks you"): its question with its suggested answers, or its request with the exact action, and the buttons that
 * answer it in one click. The message box under the conversation answers too, with any text; the conversation only
 * says that it waits. `#tk-waiting` takes the person here.
 */
@Component({
  selector: 'div[gwRunAsks]',
  imports: [NgTemplateOutlet, GwIcon, GwChatMarkdown, GwCodeBlock, GwRunDiff, GwQuestionPicks],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'gw-alert gw-alert--warning', id: 'tk-waiting', tabindex: '-1', role: 'status' },
  styles: `
    /* An answer with what it means, one a line: the button, then its words. */
    .answers { display: grid; gap: var(--gw-space-2); margin: var(--gw-space-2) 0 0; padding: 0; list-style: none; }
    .answer { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--gw-space-1) var(--gw-space-2); }
  `,
  template: `
    @let e = entry();
    @let name = agent();
    @if (e.kind === 'question') {
      <svg lucideIcon="message-circle-question" class="gw-icon gw-alert__icon"></svg>
      <div class="gw-alert__content">
        <p class="gw-alert__title">{{ name }} asks you</p>
        @if (meta(); as m) {
          <p class="gw-alert__body">{{ m }}</p>
        }
        <div class="gw-alert__body"><gw-chat-markdown [text]="e.text" [run]="run()" /></div>
        @if (e.multiple && e.options.length) {
          <fieldset gwQuestionPicks #picks="gwQuestionPicks" class="gw-stack gw-stack--sm answers">
            <legend class="gw-sr-only">Pick any of the answers {{ name }} suggests</legend>
            @for (o of e.options; track $index; let i = $index) {
              @let choice = choiceOf(o.label);
              <div class="gw-checkbox">
                <input class="gw-checkbox__input" type="checkbox" [id]="'tk-ask-o' + i" [checked]="picks.labels().has(o.label)" [attr.aria-describedby]="o.description ? 'tk-ask-o' + i + '-d' : null" (change)="picks.pick(o.label, $any($event.target).checked)">
                <span class="gw-checkbox__control" aria-hidden="true"></span>
                <label class="gw-checkbox__label" [for]="'tk-ask-o' + i">{{ choice.label }}@if (choice.recommended) {&ngsp;<span class="gw-badge gw-badge--success gw-badge--sm">Recommended</span>}</label>
                @if (o.description) {
                  <p class="gw-checkbox__hint" [id]="'tk-ask-o' + i + '-d'">{{ o.description }}</p>
                }
              </div>
            }
          </fieldset>
          <div class="gw-alert__actions">
            <button class="gw-btn gw-btn--sm" type="button" [attr.aria-disabled]="busy() || !picks.labels().size ? 'true' : null" [attr.aria-busy]="busy() === e.itemId ? 'true' : null" (click)="sendPicked(picks.labels())">@if (busy() === e.itemId) {<span class="gw-spinner gw-spinner--sm" aria-hidden="true"></span>&ngsp;}Send answers</button>
            <ng-container [ngTemplateOutlet]="own" />
          </div>
        } @else if (e.options.length && described()) {
          <ul class="answers" role="list" [attr.aria-label]="'Suggested answers from ' + name">
            @for (o of e.options; track $index; let i = $index) {
              @let choice = choiceOf(o.label);
              <li class="answer">
                <button class="gw-btn gw-btn--sm" type="button" [attr.aria-describedby]="o.description ? 'tk-ask-a' + i : null" [attr.aria-disabled]="busy() ? 'true' : null" [attr.aria-busy]="busy() === e.itemId && chosen === o.label ? 'true' : null" (click)="choose(o.label)">{{ choice.label }}</button>
                <!-- The spaces keep the words apart for a screen reader; the row's gap spaces them on screen. -->
                @if (choice.recommended) {&ngsp;<span class="gw-badge gw-badge--success gw-badge--sm">Recommended</span>}
                @if (o.description) {&ngsp;<span class="gw-text-small gw-fg-secondary" [id]="'tk-ask-a' + i">{{ o.description }}</span>}
              </li>
            }
          </ul>
          <div class="gw-alert__actions"><ng-container [ngTemplateOutlet]="own" /></div>
        } @else {
          <div class="gw-alert__actions" [attr.role]="e.options.length ? 'group' : null" [attr.aria-label]="e.options.length ? 'Suggested answers from ' + name : null">
            @for (o of e.options; track $index) {
              <button class="gw-btn gw-btn--sm" type="button" [attr.aria-disabled]="busy() ? 'true' : null" [attr.aria-busy]="busy() === e.itemId && chosen === o.label ? 'true' : null" (click)="choose(o.label)">{{ choiceOf(o.label).label }}</button>
            }
            <ng-container [ngTemplateOutlet]="own" />
          </div>
        }
      </div>
    } @else {
      <svg lucideIcon="hourglass" class="gw-icon gw-alert__icon"></svg>
      <div class="gw-alert__content">
        <p class="gw-alert__title">{{ name }} {{ asks() }}</p>
        @if (e.mcpAction) {
          <p class="gw-alert__body">{{ e.mcpAction }}</p>
        }
        @if (e.command) {
          <gw-code-block wrap [copy]="false" [text]="e.command" regionLabel="Requested action" />
        }
        @if (e.change) {
          <div gwRunDiff [file]="e.change" [numbered]="false"></div>
        } @else if (e.paths.length) {
          <p class="gw-alert__body">@for (f of e.paths; track f) {<span class="gw-mono">{{ f }}</span>@if (!$last) {, }}</p>
        }
        <p class="gw-alert__body">{{ name }} can't go on until you decide.</p>
        <div class="gw-alert__actions" role="group" [attr.aria-label]="'Your decision on the request of ' + name">
          @for (o of e.options; track o.id) {
            <button class="gw-btn gw-btn--sm" type="button" [attr.aria-disabled]="busy() ? 'true' : null" [attr.aria-busy]="busy() === e.itemId && chosen === o.id ? 'true' : null" (click)="decide(o)">{{ o.label }}</button>
          }
          @if (e.browser && browserView) {
            <button class="gw-btn gw-btn--ghost gw-btn--sm" type="button" (click)="viewBrowser.emit({ tabId: '' })"><svg lucideIcon="app-window" class="gw-icon gw-icon--sm"></svg> View in browser</button>
          }
          @if (refusable()) {
            @if (several()) {
              <button class="gw-btn gw-btn--link gw-btn--sm" type="button" aria-controls="tk-reply-text" (click)="reply.emit(e.itemId)">Write a refusal note</button>
            } @else {
              <span class="gw-text-caption gw-fg-muted">or write below what {{ name }} should do instead</span>
            }
          }
        </div>
      </div>
    }
    <!-- Any text answers too: in the message box, or, while several wait, once the person picks this one there. -->
    <ng-template #own>
      @let q = entry();
      @if (q.kind === 'question' && q.browser && browserView) {
        <button class="gw-btn gw-btn--sm" type="button" (click)="viewBrowser.emit({ tabId: '' })"><svg lucideIcon="app-window" class="gw-icon gw-icon--sm"></svg> Open the browser</button>
      }
      @if (several()) {
        <button class="gw-btn gw-btn--link gw-btn--sm" type="button" aria-controls="tk-reply-text" (click)="reply.emit(q.itemId)">Write your own answer</button>
      } @else {
        <span class="gw-text-caption gw-fg-muted">{{ q.kind === 'question' && q.options.length ? 'or write your own answer below' : 'Write your answer below' }}</span>
      }
    </ng-template>
  `,
})
export class GwRunAsks {
  readonly run = input.required<Run>();
  readonly agent = input.required<string>();
  /** The first question or request of the agent that waits. */
  readonly entry = input.required<AgentAsk>();
  /** Waiting items to choose from when the message box can reply to several. */
  readonly replyChoices = input<readonly string[]>([]);
  /** The message box answers this item: the page selects it there. */
  readonly reply = output<string>();
  /** View in browser: the run's browser, for a request or question about its page. */
  readonly viewBrowser = output<{ tabId: string; url?: string }>();

  protected readonly browserView = inject(DesktopBridge).runBrowserAvailable;
  private readonly answering = new RunAnswering(inject(DevelopmentApi), inject(ToastService));
  protected readonly busy = this.answering.busy;
  protected readonly choiceOf = choiceOf;
  /** The answer on its way, so only its button shows that it is busy. */
  protected chosen: string | null = null;

  /** "Checks · Question 2 of 3". */
  protected readonly meta = computed(() => {
    const e = this.entry();
    return e.kind === 'question' ? questionMeta(e) : '';
  });
  /** Answers with what they mean, or one the agent recommends, go one a line. */
  protected readonly described = computed(() => {
    const e = this.entry();
    return e.kind === 'question' && e.options.some((o) => o.description || choiceOf(o.label).recommended);
  });
  /** "asks to run a command outside its worktree". */
  protected readonly asks = computed(() => {
    const e = this.entry();
    return e.kind === 'permission' ? e.title[0].toLowerCase() + e.title.slice(1) : '';
  });
  /** The message box can hold a note that goes with the refusal. */
  protected readonly refusable = computed(() => {
    const e = this.entry();
    return e.kind === 'permission' && e.options.some((o) => o.kind === 'reject_once');
  });
  /** Several items wait and the message box answers one of them at a time. */
  protected readonly several = computed(() => this.replyChoices().includes(this.entry().itemId));

  protected choose(label: string): void {
    this.chosen = label;
    void this.answering.answer(this.run().id, this.agent(), this.entry().itemId, label);
  }

  protected sendPicked(selected: ReadonlySet<string>): void {
    const e = this.entry();
    if (e.kind !== 'question') return;
    this.chosen = null;
    void this.answering.sendPicked(this.run().id, this.agent(), e.itemId, e.options, selected);
  }

  protected decide(option: PermissionOption): void {
    this.chosen = option.id;
    void this.answering.decide(this.run().id, this.entry().itemId, option);
  }
}
