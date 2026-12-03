import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Lexer, type Token } from 'marked';
import { GwCodeBlock } from '../../code/code-block';
import { Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { CoreStore } from '../../core/stores/core.store';
import { ToastService } from '../../kit/toast.service';
import { openOutside, openTrackerPage } from '../tasks/trackers.data';

type ChatLink = { readonly approval: string } | { readonly page: URL };

/** Only a review route in this instance navigates inside the renderer. Opening a page never decides an approval. */
function chatLink(href: string, address: string): ChatLink | null {
  if (href.length > 8192 || /[\s\\]/.test(href)) return null;
  const review = /^(?:http:\/\/(127\.0\.0\.1|localhost):([0-9]+))?\/approvals\/(ap_[a-z0-9]{12})$/.exec(href);
  if (review && (!review[1] || address === '127.0.0.1:' + review[2])) return { approval: review[3] };
  if (!/^https:\/\//i.test(href)) return null;
  try {
    const page = new URL(href);
    return page.username || page.password ? null : { page };
  } catch {
    return null;
  }
}

@Component({
  selector: 'gw-chat-markdown',
  imports: [NgTemplateOutlet, RouterLink, GwCodeBlock],
  changeDetection: ChangeDetectionStrategy.OnPush,
  preserveWhitespaces: false,
  host: { class: 'gw-text-body gw-stack gw-stack--sm' },
  templateUrl: './chat-markdown.html',
})
export class GwChatMarkdown {
  readonly text = input.required<string>();
  readonly run = input.required<Run>();
  private readonly desktop = inject(DesktopBridge);
  private readonly core = inject(CoreStore);
  private readonly toasts = inject(ToastService);

  /** Use the lexer only. Each supported token maps to an Angular template, including raw HTML as literal text. */
  protected readonly tokens = computed<readonly Token[]>(() => {
    const text = this.text();
    try {
      return Lexer.lex(text, { gfm: true, breaks: true });
    } catch {
      return [{ type: 'text', raw: text, text }];
    }
  });

  protected link(href: string): ChatLink | null {
    return chatLink(href, this.core.address());
  }

  protected openPage(event: MouseEvent, page: URL): void {
    event.preventDefault();
    const run = this.run();
    if (this.desktop.available && run.url && URL.canParse(run.url) && page.origin === new URL(run.url).origin) {
      void openTrackerPage(this.desktop, this.toasts, run.connectionId, page.href);
    } else {
      void openOutside(this.desktop, this.toasts, page.href);
    }
  }
}
