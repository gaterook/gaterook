import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { ToastService } from '../../kit/toast.service';
import { GwAttachmentImage } from './attachment-image';
import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, Pipe, booleanAttribute, computed, inject, input } from '@angular/core';

interface TicketList {
  readonly kind: 'list';
  readonly marker: '#' | '*';
  readonly items: { lines: string[]; children: TicketList[] }[];
}

type TicketBlock = TicketList | { kind: 'paragraph' | 'code'; lines: string[] }
  | { kind: 'quote'; blocks: TicketBlock[] } | { kind: 'heading'; level: number; text: string };

type Inline = { kind: 'text' | 'code'; text: string }
  | { kind: 'strong' | 'em'; children: Inline[] }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'image'; name: string; wiki: string };

/** A picture of the issue's own attachments, by name: what a Jira `!name!` in its text shows. */
export type TicketPicture = (name: string) => { readonly url: string; readonly alt: string } | undefined;

// The desktop checks the address it receives, which may be longer after URL encoding.
const MAX_LINK_LENGTH = 8192;
const ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#92;': '\\', '&#123;': '{', '&#125;': '}' };
const decode = (text: string) => text.replace(/&(?:amp|lt|gt|#92|#123|#125);/g, match => ENTITIES[match]);

/** Jira's v2 issue API represents editor marks as wiki text. Keep the text in DOM nodes, including literal HTML. */
@Pipe({ name: 'jiraInline' })
class JiraInline {
  transform(line: string): Inline[] {
    const stack: { mark: string; children: Inline[] }[] = [{ mark: '', children: [] }];
    const append = (text: string) => { if (text) stack.at(-1)!.children.push({ kind: 'text', text: decode(text) }); };
    let end = 0;
    // Jira can append "|smart-link" to a web link, often repeating the URL as its label.
    // A picture is `!name!` or `!name|thumbnail!`: an attachment's name, never an address.
    for (const match of line.matchAll(/\\[\\*_+^~{}\[\]!|?#-]|\{\{([^}\n]*)\}\}|\[(?:([^\[\]|\n]+)\|)?(https?:\/\/[^\s\[\]|]+)(?:\|smart-link)?\]|!([^|!\s:/\\][^|!\n:/\\]*?)(?:\|[^!\n]*)?!|[*_]/gi)) {
      append(line.slice(end, match.index));
      const token = match[0];
      end = match.index + token.length;
      const frame = stack.at(-1)!;
      if (token.startsWith('\\')) append(token.slice(1));
      else if (match[1] !== undefined) frame.children.push({ kind: 'code', text: decode(match[1]) });
      else if (match[3]) {
        const href = decode(match[3]);
        const label = match[2] ?? match[3];
        const page = href.length <= MAX_LINK_LENGTH && !href.includes('\\') ? URL.parse(href) : null;
        if (page && !page.username && !page.password && page.href.length <= MAX_LINK_LENGTH) {
          frame.children.push({ kind: 'link', text: decode(label), href: page.href });
        } else append(label);
      } else if (match[4] !== undefined) frame.children.push({ kind: 'image', name: decode(match[4]), wiki: token });
      else {
        const before = line[match.index - 1] ?? '';
        const after = line[end] ?? '';
        if (frame.mark === token && /\S/.test(before) && !/[\p{L}\p{N}]/u.test(after)) {
          stack.pop();
          stack.at(-1)!.children.push({ kind: token === '*' ? 'strong' : 'em', children: frame.children });
        } else if (!/[\p{L}\p{N}]/u.test(before) && /\S/.test(after) && !stack.some(open => open.mark === token)) {
          stack.push({ mark: token, children: [] });
        } else append(token);
      }
    }
    append(line.slice(end));
    while (stack.length > 1) {
      const open = stack.pop()!;
      append(open.mark);
      for (const child of open.children) stack.at(-1)!.children.push(child);
    }
    return stack[0].children;
  }
}

/** Jira spells out the list type at every level, e.g. "#*" is a bullet under a numbered item. */
function appendItem(blocks: TicketBlock[], lists: TicketList[], path: string, lines: string[]): boolean {
  const depth = path.length - 1;
  if (depth > lists.length || [...path.slice(0, depth)].some((marker, i) => marker !== lists[i].marker)) {
    return false;
  }
  const marker = path[depth] === '#' ? '#' : '*';
  let list = lists[depth];
  lists.length = depth;
  if (list?.marker !== marker) {
    list = { kind: 'list', marker, items: [] };
    const siblings = depth === 0 ? blocks : lists[depth - 1].items.at(-1)!.children;
    siblings.push(list);
  }
  lists.push(list);
  list.items.push({ lines, children: [] });
  return true;
}

function descriptionBlocks(text: string, jira: boolean, rich: boolean): TicketBlock[] {
  const blocks: TicketBlock[] = [];
  const lists: TicketList[] = [];
  const lines = text.split(/\r\n?|\n/);
  let paragraph: string[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const content: string[] = [];
    if (jira) {
      const heading = rich && /^h([1-6])\. (.+)$/.exec(line);
      if (heading) {
        blocks.push({ kind: 'heading', level: Number(heading[1]), text: heading[2] });
        lists.length = 0;
        paragraph = undefined;
        continue;
      }
      if (rich && line.trim() === '{quote}') {
        const quote: string[] = [];
        while (++i < lines.length && lines[i].trim() !== '{quote}') quote.push(lines[i]);
        blocks.push({ kind: 'quote', blocks: descriptionBlocks(quote.join('\n'), jira, rich) });
        lists.length = 0;
        paragraph = undefined;
        continue;
      }
      const fence = /^\{(code|noformat)(?::[^}]*)?\}$/.exec(line.trim());
      if (fence) {
        const literal: string[] = [];
        const end = '{' + fence[1] + '}';
        while (++i < lines.length && lines[i].trim() !== end) literal.push(lines[i]);
        blocks.push({ kind: 'code', lines: literal });
        lists.length = 0;
        paragraph = undefined;
        continue;
      }
      // A Jira hard break continues the current paragraph or list item on the next source line.
      while (line.endsWith('\\\\') && i + 1 < lines.length) {
        content.push(line.slice(0, -2));
        line = lines[++i];
      }
    }
    content.push(line);
    const item = jira && /^([#*]{1,16}|-)[ \t]+(.*)$/.exec(content[0]);
    if (item && appendItem(blocks, lists, item[1], [item[2], ...content.slice(1)])) {
      paragraph = undefined;
      continue;
    }
    lists.length = 0;
    if (!content.some(part => part.trim())) {
      paragraph = undefined;
      continue;
    }
    if (!paragraph) {
      paragraph = [];
      blocks.push({ kind: 'paragraph', lines: paragraph });
    }
    paragraph.push(...content);
  }
  return blocks;
}

@Component({
  selector: 'gw-ticket-description',
  imports: [NgTemplateOutlet, JiraInline, GwAttachmentImage],
  changeDetection: ChangeDetectionStrategy.OnPush,
  preserveWhitespaces: false,
  host: { class: 'gw-stack gw-stack--sm gw-text-body-read' },
  templateUrl: './ticket-description.html',
  styles: `
    /* The Tasks workspace takes the markers off its lists (.gw-split--workspace :is(ol, ul)): a ticket's keep theirs. */
    :host(.gw-text-body-read) ol, :host(.gw-text-body-read) ul { margin-block: 0; padding-inline-start: var(--gw-space-6); }
    :host(.gw-text-body-read) ol { list-style: decimal; }
    :host(.gw-text-body-read) ul { list-style: disc; }
    blockquote { margin: 0; padding-inline-start: var(--gw-space-3); border-inline-start: var(--gw-border-width-strong) solid var(--gw-color-border-default); }
    li + li { margin-block-start: var(--gw-space-1); }
    pre { white-space: pre-wrap; }
    :host { overflow-wrap: anywhere; }
    .picture-name { display: block; margin-block: var(--gw-space-2); }
  `,
})
export class GwTicketDescription {
  readonly text = input.required<string | null | undefined>();
  readonly jira = input.required<boolean>();
  readonly rich = input(false, { transform: booleanAttribute });
  /** The issue's own pictures, which a `!name!` in the text shows in its place; else the markup stays as text. */
  readonly picture = input<TicketPicture | undefined>(undefined);
  /**
   * A `!name!` without its picture shows the picture's name instead of its markup: where the pictures arrive later
   * than the text, or may not arrive at all.
   */
  readonly pictureNames = input(false, { transform: booleanAttribute });
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  protected readonly blocks = computed(() => descriptionBlocks(this.text() ?? '', this.jira(), this.rich()));
  protected pictureOf(name: string) {
    return this.picture()?.(name);
  }
  protected openLink(event: MouseEvent, href: string): void {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault();
    // A ticket can link to any web site. Show the destination in the desktop's confirmation dialog.
    void this.desktop.openChatLink(href).catch((e: unknown) =>
      this.toasts.show({
        tone: 'danger',
        title: 'The page didn’t open',
        body: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}
