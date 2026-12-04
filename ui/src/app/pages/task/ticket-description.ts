import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

interface TicketList {
  readonly kind: 'list';
  readonly marker: '#' | '*';
  readonly items: { lines: string[]; children: TicketList[] }[];
}

type TicketBlock = TicketList | { kind: 'paragraph' | 'code'; lines: string[] };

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

function descriptionBlocks(text: string, jira: boolean): TicketBlock[] {
  const blocks: TicketBlock[] = [];
  const lists: TicketList[] = [];
  const lines = text.split(/\r\n?|\n/);
  let paragraph: string[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const content: string[] = [];
    if (jira) {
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
  imports: [NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  preserveWhitespaces: false,
  host: { class: 'gw-stack gw-stack--sm gw-text-body-read' },
  templateUrl: './ticket-description.html',
  styles: `
    ol, ul { margin-block: 0; padding-inline-start: var(--gw-space-6); }
    li + li { margin-block-start: var(--gw-space-1); }
    pre { white-space: pre-wrap; }
    :host { overflow-wrap: anywhere; }
  `,
})
export class GwTicketDescription {
  readonly text = input.required<string | null | undefined>();
  readonly jira = input.required<boolean>();
  protected readonly blocks = computed(() => descriptionBlocks(this.text() ?? '', this.jira()));
}
