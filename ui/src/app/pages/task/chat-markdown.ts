import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, Injector, afterNextRender, computed, inject, input, linkedSignal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Lexer, type Token } from 'marked';
import { GwCodeBlock } from '../../code/code-block';
import { DevelopmentApi, Run } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { CoreStore } from '../../core/stores/core.store';
import { GwDialog, GwDialogClose } from '../../kit/dialog';
import { ToastService } from '../../kit/toast.service';
import { openTrackerPage, problem } from '../tasks/trackers.data';

type ChatLink = { readonly approval: string } | { readonly page: URL } | { readonly document: string };
interface DocumentPreview {
  readonly path: string;
  readonly tokens?: readonly Token[];
  readonly error?: ReturnType<typeof problem>;
}

/** Match the relative Markdown paths the core can preview. It verifies the run and its worktree on every read. */
function documentLink(href: string): ChatLink | null {
  if (/%2f/i.test(href)) return null;
  let path: string;
  try {
    path = decodeURIComponent(href.replace(/^\.\//, ''));
  } catch {
    return null;
  }
  if (path.length > 4096 || !/\.md$/i.test(path) || /[\\:?#%*"<>|\p{Cc}\p{Cf}\p{Cs}]/u.test(path)) return null;
  const parts = path.split('/');
  if (parts.some(part => !part || /^[. ]|[. ]$/.test(part)
      || /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i.test(part))) return null;
  return { document: path };
}

/**
 * Only a review route in this instance navigates inside the renderer; another instance's review stays text. Any
 * other http or https page opens in the browser after main shows its address. Opening a page never decides an
 * approval.
 */
function chatLink(href: string, address: string): ChatLink | null {
  if (href.length > 8192) return null;
  const review =
    /^(?:http:\/\/(127\.0\.0\.1|localhost):([0-9]+))?\/approvals\/(ap_[a-z0-9]{12})$/.exec(href);
  if (review)
    return !review[1] || address === '127.0.0.1:' + review[2] ? { approval: review[3] } : null;
  if (!/^https?:\/\//i.test(href)) return documentLink(href);
  if (/[\s\\]/.test(href)) return null;
  try {
    const page = new URL(href);
    return page.username || page.password ? null : { page };
  } catch {
    return null;
  }
}

/** Use the lexer only. Each supported token maps to an Angular template, including raw HTML as literal text. */
function markdown(text: string): readonly Token[] {
  try {
    return Lexer.lex(text, { gfm: true, breaks: true });
  } catch {
    return [{ type: 'text', raw: text, text }];
  }
}

@Component({
  selector: 'gw-chat-markdown',
  imports: [NgTemplateOutlet, RouterLink, GwCodeBlock, GwDialog, GwDialogClose],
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
  private readonly api = inject(DevelopmentApi);
  private readonly injector = inject(Injector);
  private readonly dialog = viewChild(GwDialog);
  private readonly runId = computed(() => this.run().id);

  protected readonly tokens = computed(() => markdown(this.text()));
  protected readonly preview = linkedSignal({
    source: this.runId, computation: (): DocumentPreview | null => null,
  });

  protected link(href: string): ChatLink | null {
    const target = chatLink(href, this.core.address());
    return target && 'document' in target && this.run().state === 'discarded' ? null : target;
  }

  protected async openDocument(path: string, opener: HTMLElement): Promise<void> {
    const loading: DocumentPreview = { path };
    this.preview.set(loading);
    afterNextRender(() => this.dialog()?.open(opener), { injector: this.injector });
    try {
      const { text } = await this.api.runDocument(this.runId(), path);
      if (this.preview() === loading) this.preview.set({ path, tokens: markdown(text) });
    } catch (e) {
      if (this.preview() === loading) this.preview.set({ path, error: problem(e, 'Could not open the document') });
    }
  }

  protected openPage(event: MouseEvent, page: URL): void {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault();
    const run = this.run();
    // Tracker links accept HTTPS pages without fragments. Comment and line anchors use the chat link dialog.
    if (this.desktop.available && page.protocol === 'https:' && !page.hash &&
        run.url && URL.canParse(run.url) && page.origin === new URL(run.url).origin) {
      void openTrackerPage(this.desktop, this.toasts, run.connectionId, page.href);
    } else {
      this.desktop.openChatLink(page.href).catch((e: unknown) =>
        this.toasts.show({
          tone: 'danger',
          title: 'The page didn’t open',
          body: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  }
}
