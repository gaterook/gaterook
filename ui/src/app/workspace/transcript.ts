import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  type TemplateRef,
} from '@angular/core';
import { Lexer, type Token } from 'marked';
import { GwCodeBlock } from '../code/code-block';
import { GwIcon } from '../kit/icons';
import type { Thread } from './model';
import { AgentMark, agentName } from './parts';
import {
  PictureFile,
  Pictures,
  PictureTile,
  PictureViewer,
  type Picture,
  type Viewing,
} from './pictures';
import { ACCEPTANCE, briefOf, conversation } from './run-view';

/** Uses the lexer only. Every token maps to a template, and raw HTML stays text. */
function markdown(text: string): readonly Token[] {
  try {
    return Lexer.lex(text, { gfm: true, breaks: true });
  } catch {
    return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] }];
  }
}

const inner = (token: Token): readonly Token[] => ('tokens' in token ? (token.tokens ?? []) : []);
const words = (token: Token): string =>
  inner(token).map(words).join('') || ('text' in token ? token.text : '');

/** A picture in an answer. Its words stand in for it when it can't be shown. */
interface Named extends Picture {
  readonly words: string;
  readonly path: string;
}
type Finder = (token: Token) => Named | undefined;

/** The file that a link or a picture of an answer leads to, unless it is an address or no picture. */
function picturePath(href: string) {
  let path = href;
  try {
    path = decodeURIComponent(href);
  } catch {
    // The name of a file can have a percent sign.
  }
  path = path.replace(/^(\.\/)+/, '');
  if (/^(?![a-z]:[\\/])[a-z][a-z\d+.-]*:|^\/\//i.test(path)) return;
  return /\.(png|jpe?g|gif|webp)$/i.test(path) ? path : undefined;
}
const blank = (token: Token) =>
  ['br', 'space'].includes(token.type) || (token.type === 'text' && !token.raw.trim());

/**
 * Puts the pictures of an answer in the place of the tokens that name them. Pictures that follow
 * each other become one row, also when each has a paragraph of its own.
 */
function withPictures(tokens: readonly Token[], find: Finder): Token[] {
  /** The pictures of a token that holds nothing else. */
  const only = (token: Token): readonly Named[] => {
    const picture = find(token);
    if (picture) return [picture];
    if (!['paragraph', 'text'].includes(token.type)) return [];
    const parts = inner(token).filter((part) => !blank(part));
    const pictures = parts.map(only);
    return pictures.every((list) => list.length) ? pictures.flat() : [];
  };
  const list: Token[] = [];
  let row: Named[] | undefined;
  let gap: Token[] = [];
  for (const token of tokens) {
    const pictures = only(token);
    if (pictures.length && row) row.push(...pictures);
    else if (pictures.length)
      list.push({ type: 'pictures', raw: token.raw, pictures: (row = [...pictures]) });
    else if (row && blank(token)) {
      gap.push(token);
      continue;
    } else {
      list.push(...gap, nested(token, find));
      row = undefined;
    }
    gap = [];
  }
  return list;
}
function nested(token: Token, find: Finder): Token {
  const into = <T extends object>(part: T): T =>
    'tokens' in part ? { ...part, tokens: withPictures(part.tokens as Token[], find) } : part;
  if (token.type === 'list') return { ...token, items: token.items.map(into) } as Token;
  if (token.type !== 'table') return into(token);
  return {
    ...token,
    header: token.header.map(into),
    rows: token.rows.map((r: object[]) => r.map(into)),
  } as Token;
}

/**
 * An agent's answer or the text of a ticket. Links and pictures keep their address in a tooltip,
 * because the workspace opens no pages. The answer of a run shows the pictures in its folders.
 */
@Component({
  selector: 'gw-message-text',
  imports: [GwCodeBlock, GwIcon, NgTemplateOutlet, PictureTile, PictureViewer],
  templateUrl: './message-text.html',
  // The text keeps its own line breaks and spaces, so the template must not add any.
  preserveWhitespaces: false,
})
export class MessageText {
  /** Markdown, or a text that has its tokens already. */
  readonly text = input.required<string | readonly Token[]>();
  /** The id of the run that the text belongs to. */
  readonly run = input('');
  /** A picture takes its room with the next rendering. */
  readonly grown = output<void>();
  protected readonly viewing = signal<Viewing | undefined>(undefined);
  /** The text grows while the agent writes it, and its pictures stay. */
  private readonly files = computed(() => ({
    run: this.run(),
    known: new Map<string, PictureFile>(),
  }));
  protected readonly tokens = computed(() => {
    const text = this.text();
    const tokens = typeof text === 'string' ? markdown(text) : text;
    return this.run() ? withPictures(tokens, (token) => this.picture(token)) : tokens;
  });

  private picture(token: Token): Named | undefined {
    if (token.type !== 'image' && token.type !== 'link') return;
    const path = picturePath(token.href);
    if (!path) return;
    const { run, known } = this.files();
    const file = known.get(path) ?? new PictureFile('run.picture', { id: run, path });
    known.set(path, file);
    const name = words(token) || path.split('/').at(-1)!;
    return { name, file, path, words: token.type === 'image' ? 'Picture: ' + name : name };
  }
}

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
  imports: [AgentMark, DatePipe, GwIcon, MessageText, PictureTile, PictureViewer],
  preserveWhitespaces: false,
  template: `<ol class="studio-messages">
      @for (m of entries(); track $index) {
        @if (m.by === 'you') {
          <li class="studio-user">
            <ng-container>{{ m.text }}</ng-container>
            @if (m.pictures?.length) {
              <ul class="gw-picture-list" aria-label="Pictures">
                @for (p of m.pictures; track p.id) {
                  <li>
                    <gw-picture
                      [name]="p.name"
                      [file]="p.file"
                      (view)="viewing.set({ pictures: m.pictures!, start: $index })"
                    />
                  </li>
                }
              </ul>
            }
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
              <gw-message-text [text]="m.text" [run]="thread().run.id" (grown)="grown.emit()" />
            }
          </li>
        }
      }
    </ol>
    @if (viewing(); as v) {
      <gw-picture-viewer
        [pictures]="v.pictures"
        [start]="v.start"
        (closed)="viewing.set(undefined)"
      />
    }`,
})
export class Transcript {
  readonly thread = input.required<Thread>();
  /** The messages are on the page. */
  readonly ready = output<void>();
  /** A picture takes its room with the next rendering. */
  readonly grown = output<void>();
  private readonly pictures = inject(Pictures);
  protected readonly viewing = signal<Viewing | undefined>(undefined);
  protected readonly entries = computed(() =>
    conversation(this.thread().messages, this.thread().run.agent).map((entry) => ({
      ...entry,
      pictures: entry.pictures?.map((p) => ({ ...p, file: this.pictures.of(p.id) })),
    })),
  );
  protected readonly agentName = agentName;

  constructor() {
    afterNextRender(() => this.ready.emit());
  }
  protected today(value: string) {
    return new Date(value).toDateString() === new Date().toDateString();
  }
}
