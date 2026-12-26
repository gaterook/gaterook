import { TestBed } from '@angular/core/testing';
import type { Token } from 'marked';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { Ticket } from './ticket';
import { TicketsStore, type Binding, type Issue } from './tickets-store';

type Reply = { value: unknown } | { error: string };

const jira: Binding = {
  id: 'j',
  provider: 'jira',
  host: 'example.atlassian.net',
  account: 'demo',
  scopes: ['PAY'],
  checked: '',
  pending: false,
};

const richTokens = [
  {
    type: 'heading',
    depth: 2,
    align: 'center',
    tokens: [{ type: 'text', text: 'Overview' }],
  },
  {
    type: 'paragraph',
    tokens: [
      { type: 'mention', text: '@Alex' },
      { type: 'text', text: ' ' },
      { type: 'status', text: 'IN REVIEW', tone: 'info' },
      { type: 'text', text: ' ' },
      { type: 'date', text: '2026-10-21' },
      { type: 'text', text: ' ' },
      {
        type: 'inline_card',
        href: 'https://example.atlassian.net/browse/PAY-9',
        text: 'PAY-9',
      },
      { type: 'text', text: ' ' },
      {
        type: 'link',
        href: 'https://docs.example.org/spec',
        tokens: [{ type: 'text', text: 'Spec' }],
      },
    ],
  },
  {
    type: 'panel',
    tone: 'warning',
    tokens: [{ type: 'paragraph', tokens: [{ type: 'text', text: 'Check retries' }] }],
  },
  {
    type: 'expand',
    title: 'Details',
    tokens: [{ type: 'code', lang: 'json', text: '{"ok":true}' }],
  },
  {
    type: 'decision_list',
    items: [{ type: 'decision_item', tokens: [{ type: 'text', text: 'Keep direct upload' }] }],
  },
  {
    type: 'layout',
    items: [
      { type: 'layout_column', tokens: [{ type: 'paragraph', tokens: [{ type: 'text', text: 'Left' }] }] },
      { type: 'layout_column', tokens: [{ type: 'paragraph', tokens: [{ type: 'text', text: 'Right' }] }] },
    ],
  },
  {
    type: 'card',
    href: 'https://docs.example.org/embed',
    title: 'docs.example.org / embed',
  },
  {
    type: 'media_single',
    tokens: [{ type: 'text', text: 'Failure screenshot' }],
    items: [
      {
        type: 'media',
        file: '9',
        text: 'screen.png',
        title: 'screen.png',
        mediaType: 'image/png',
        size: 3,
      },
    ],
  },
  {
    type: 'media_group',
    items: [
      {
        type: 'media',
        file: '10',
        text: 'trace.zip',
        title: 'trace.zip',
        mediaType: 'application/zip',
        size: 90,
      },
      {
        type: 'media',
        mediaType: 'external',
        href: 'https://cdn.example.org/diagram.png',
        text: 'Diagram',
      },
    ],
  },
  {
    type: 'table',
    header: [
      { tokens: [{ type: 'text', text: 'Col A' }] },
      { colspan: 2, tokens: [{ type: 'text', text: 'Span' }] },
    ],
    rows: [
      [
        { headerCell: true, rowspan: 2, tokens: [{ type: 'text', text: 'Row' }] },
        {
          tokens: [
            {
              type: 'list',
              items: [{ type: 'list_item', tokens: [{ type: 'text', tokens: [{ type: 'text', text: 'Item' }] }] }],
            },
          ],
        },
      ],
    ],
  },
] as unknown as Token[];

const fullIssue: Issue = {
  id: 'j.1.67.67',
  key: 'PAY-5',
  revision: 'r1',
  source: 'jira',
  scope: 'PAY',
  title: 'Full Jira website content',
  description: 'Overview',
  editable: '## Overview\n\nSee [Spec](https://docs.example.org/spec)',
  rich: richTokens,
  status: 'In Progress',
  phase: 'active',
  type: 'Task',
  files: [
    { id: '9', name: 'screen.png', size: 3, type: 'image/png' },
    { id: '10', name: 'trace.zip', size: 90, type: 'application/zip' },
  ],
  parent: {
    id: 'j.1.10.10',
    key: 'PAY-1',
    title: 'Payments Epic',
    status: 'In Progress',
    phase: 'active',
    relationship: 'Parent',
    url: 'https://example.atlassian.net/browse/PAY-1',
  },
  subtasks: [
    {
      id: 'j.1.68.68',
      key: 'PAY-6',
      title: 'Child task',
      status: 'Done',
      phase: 'done',
      url: 'https://example.atlassian.net/browse/PAY-6',
    },
  ],
  issueLinks: [
    {
      id: 'j.1.70.70',
      key: 'PAY-9',
      title: 'Linked authorized',
      status: 'To Do',
      phase: 'todo',
      relationship: 'blocks',
      url: 'https://example.atlassian.net/browse/PAY-9',
    },
    {
      key: 'SEC-1',
      title: 'External project',
      status: 'Open',
      phase: 'todo',
      relationship: 'relates to',
      url: 'https://example.atlassian.net/browse/SEC-1',
    },
  ],
  webLinks: [
    {
      id: '1',
      title: 'Runbook',
      url: 'https://docs.example.org/runbook',
      relationship: 'links to',
    },
    { id: '2', title: 'The other ticket', url: 'https://example.atlassian.net/browse/PAY-9' },
  ],
  comments: [
    {
      id: '55',
      revision: '2026-10-21T10:00:00Z',
      author: 'You',
      body: 'Check docs',
      editable: 'Check **docs**',
      own: true,
      edited: false,
      rich: [
        {
          type: 'paragraph',
          tokens: [
            { type: 'text', text: 'Check ' },
            { type: 'strong', tokens: [{ type: 'text', text: 'docs' }] },
          ],
        },
      ] as unknown as Token[],
    },
  ],
  transitions: [],
};

const linkedListed: Issue = {
  id: 'j.1.70.70',
  key: 'PAY-9',
  revision: 'r1',
  source: 'jira',
  scope: 'PAY',
  title: 'Linked authorized',
  status: 'To Do',
  phase: 'todo',
  type: 'Task',
};

/** The words that a person sees of an element. */
function seen(el: Element) {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('.studio-address__cut').forEach((cut) => cut.replaceWith('…'));
  copy.querySelectorAll('[aria-hidden="true"]').forEach((rest) => rest.remove());
  return copy.textContent!.trim();
}

describe('Full Jira website content', () => {
  let openLink: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
  let download: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;
  let picture: ReturnType<typeof vi.fn<(input: object) => Promise<Reply>>>;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    openLink = vi.fn(async () => ({ value: { opened: true } }));
    download = vi.fn(async () => ({ value: { name: 'trace.zip', size: 90 } }));
    picture = vi.fn(async () => ({ value: { type: 'image/png', size: 3, data: 'AAAA' } }));
    window.workspace = {
      'integration.status': async () => ({ value: [jira] }),
      'issue.list': async () => ({ value: { issues: [fullIssue, linkedListed], partial: false } }),
      'issue.get': async () => ({ value: fullIssue }),
      'issue.fields': async () => ({ value: { sprints: [], current: {} } }),
      'issue.picture': picture,
      'issue.download': download,
      'link.open': openLink,
      'preferences.get': async () => ({ value: null }),
    };
  });

  afterEach(() => {
    delete window.workspace;
    location.hash = '';
  });

  it('renders Jira ADF panels, expands, statuses, mentions, tables, inline media, links, and relations', async () => {
    const fixture = TestBed.createComponent(Ticket);
    fixture.componentRef.setInput('ticketId', fullIssue.id);
    fixture.componentRef.setInput('view', 'issue');
    const host = fixture.nativeElement as HTMLElement;
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });

    await TestBed.inject(TicketsStore).refresh();
    await settled(() => expect(host.querySelector('.studio-panel--warning')).not.toBeNull());

    expect(host.querySelector('.studio-mention')?.textContent).toBe('@Alex');
    expect(host.querySelector('.studio-description .gw-badge--info')?.textContent).toBe('IN REVIEW');
    expect(host.querySelector('.studio-date')?.textContent).toContain('2026-10-21');
    expect(host.querySelector('.studio-expand summary')?.textContent).toBe('Details');
    expect(host.querySelector('.studio-decision-list li')?.textContent).toContain('Keep direct upload');
    expect(host.querySelectorAll('.studio-layout__column')).toHaveLength(2);
    expect(host.querySelector('th[colspan="2"]')?.textContent?.trim()).toBe('Span');
    expect(host.querySelector('th[rowspan="2"]')?.textContent?.trim()).toBe('Row');
    expect(host.querySelector('.studio-media-caption')?.textContent).toBe('Failure screenshot');

    // Inline Jira image attachment loads via issue.picture, and external media stays a safe card (no remote img).
    await settled(() =>
      expect(host.querySelector('.studio-media-figure img')?.getAttribute('src')).toMatch(/^data:image\/png/),
    );
    expect(host.querySelector('img[src^="https://"]')).toBeNull();
    expect(host.querySelector('a.studio-link-card[href="https://cdn.example.org/diagram.png"]')).not.toBeNull();

    // Locally accessible Jira inlineCard resolves straight to an in-app #task link.
    const inlineJira = host.querySelector<HTMLAnchorElement>('a.studio-inline-card')!;
    expect(inlineJira.getAttribute('href')).toBe('#task/j.1.70.70/issue');
    expect(inlineJira.hasAttribute('data-external-link')).toBe(false);
    expect(seen(inlineJira)).toBe('PAY-9');

    // External link opens via link.open on click.
    const externalSpec = host.querySelector<HTMLAnchorElement>('a[href="https://docs.example.org/spec"]')!;
    expect(externalSpec.hasAttribute('data-external-link')).toBe(true);
    externalSpec.click();
    expect(openLink).toHaveBeenCalledWith({ url: 'https://docs.example.org/spec' });

    // Non-image attachment download button triggers issue.download.
    const dl = host.querySelector<HTMLButtonElement>('button[data-download-file="10"]')!;
    expect(dl.dataset['downloadTicket']).toBe(fullIssue.id);
    dl.click();
    expect(download).toHaveBeenCalledWith({ id: fullIssue.id, file: '10', name: 'trace.zip' });

    // Related Jira sections: Parent, Child work items, Linked work items, Web links.
    expect(host.querySelector('ul[aria-label="Parent work item"] a[href="#task/j.1.10.10/issue"]')).not.toBeNull();
    expect(host.querySelector('ul[aria-label="Child work items"] a[href="#task/j.1.68.68/issue"]')).not.toBeNull();
    expect(host.querySelector('ul[aria-label="Linked work items"] a[href="#task/j.1.70.70/issue"]')).not.toBeNull();
    expect(
      host.querySelector('ul[aria-label="Linked work items"] a[data-external-link][href="https://example.atlassian.net/browse/SEC-1"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('ul[aria-label="Web links"] a[data-external-link][href="https://docs.example.org/runbook"]'),
    ).not.toBeNull();
    // A web link can lead to a ticket that is known here. Its page opens, and the browser stays closed.
    openLink.mockClear();
    const web = [...host.querySelectorAll<HTMLElement>('ul[aria-label="Web links"] a')];
    expect(web.map((a) => a.textContent.trim())).toEqual(['Runbook', 'The other ticket']);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    web[1].dispatchEvent(click);
    expect(web[1].getAttribute('href')).toBe('#task/j.1.70.70/issue');
    expect(click.defaultPrevented).toBe(false);
    expect(openLink).not.toHaveBeenCalled();
  });

  it('makes a link of every address in a ticket, and shows a long one in short', async () => {
    const report = 'https://reports.example.org/questions?topic=refunds&from=' + '2026-09-01'.repeat(6);
    const text = (words: string) => ({ type: 'text', text: words });
    const about = (issue: Partial<Issue>, body: string): Issue => ({
      ...fullIssue,
      ...{ parent: undefined, subtasks: [], issueLinks: [], files: [], editable: undefined, rich: undefined },
      ...{ webLinks: [{ title: report, url: report }] },
      ...issue,
      comments: [{ ...fullIssue.comments![0], own: false, body, rich: undefined }],
    });
    const rich = [
      {
        type: 'paragraph',
        tokens: [
          { type: 'strong', tokens: [text(`Read ${report}, please.`)] },
          { type: 'codespan', text: 'https://example.org/code' },
          // The words of a link cannot name another address than its own.
          { type: 'link', href: report, tokens: [text('https://bank.example.org')] },
          { type: 'link', href: 'https://example.org/built', tokens: [{ type: 'image', text: 'Build' }] },
          { type: 'inline_card', href: 'https://video.example.org/share/42', text: 'video.example.org / 42' },
        ],
      },
      { type: 'table', rows: [[{ tokens: [text('https://example.org/cell')] }]] },
      { type: 'list', items: [{ type: 'list_item', tokens: [{ type: 'text', tokens: [text('https://example.org/item')] }] }] },
      { type: 'code', text: 'curl https://example.org/block' },
      // The core leaves out what a task without words does not have.
      { type: 'list', items: [{ type: 'list_item', tokens: [{ type: 'checkbox' }, { type: 'text' }] }] },
    ] as unknown as Token[];
    const comment = `Counted in ${report}.\nSee https://example.atlassian.net/browse/PAY-9`;
    const shows = async (issue: Issue, selector: string, links: string[]) => {
      window.workspace!['issue.get'] = async () => ({ value: issue });
      const fixture = TestBed.createComponent(Ticket);
      fixture.componentRef.setInput('ticketId', issue.id);
      const host = fixture.nativeElement as HTMLElement;
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect([...host.querySelectorAll(selector + ' a')].map(seen)).toEqual(links);
      });
      return host;
    };
    await TestBed.inject(TicketsStore).refresh();
    const short = 'reports.example.org/questions…';

    // Jira's own formatting, and a comment without any.
    const host = await shows(about({ rich }, comment), '.studio-description', [
      ...[short, short, 'Build', 'video.example.org/share/42', 'example.org/cell', 'example.org/item'],
    ]);
    expect(host.querySelector('.studio-description strong')!.textContent).toBe(`Read ${report}, please.`);
    const said = host.querySelector('.studio-comment p')!;
    expect(said.textContent).toBe(comment);
    expect([...said.querySelectorAll('a')].map((a) => [seen(a), a.getAttribute('href')])).toEqual([
      [short, report],
      ['PAY-9', '#task/j.1.70.70/issue'],
    ]);
    expect(seen(host.querySelector('[aria-label="Web links"] a')!)).toBe(short);
    // Other people can get the ticket from its key.
    const key = host.querySelector('.studio-heading a')!;
    expect(key.textContent).toContain('PAY-5');
    key.parentElement!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
    await vi.waitFor(() =>
      expect(host.querySelector('.studio-address-card')?.textContent?.trim()).toBe(
        'https://example.atlassian.net/browse/PAY-5',
      ),
    );
    const plain = { id: 'j.1.81.81', description: `Plain\n${report}` };
    await shows(about(plain, ''), '.studio-brief p', [short]);
  });

  it('loads editable Markdown and offers rich formatting and media insertion for Jira descriptions and comments', async () => {
    const fixture = TestBed.createComponent(Ticket);
    fixture.componentRef.setInput('ticketId', fullIssue.id);
    fixture.componentRef.setInput('view', 'issue');
    const host = fixture.nativeElement as HTMLElement;
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        fixture.detectChanges();
        check();
      });

    await TestBed.inject(TicketsStore).refresh();
    await settled(() => expect(host.querySelector('#comment')).not.toBeNull());

    // Comment box has the full formatting toolbar and media menu.
    expect(host.querySelector('#comment-form [aria-label="Format comment"]')).not.toBeNull();
    expect(host.querySelector('#comment-form [aria-label="Info panel"]')).not.toBeNull();
    expect(host.querySelector('#comment-form [aria-label="Insert attached media"]')).not.toBeNull();

    // Editing own Jira comment loads editable Markdown.
    host.querySelector<HTMLButtonElement>('[data-edit-comment="0"]')!.click();
    await settled(() =>
      expect(host.querySelector<HTMLTextAreaElement>('#comment')?.value).toBe('Check **docs**'),
    );

    // Editing the Jira ticket loads editable Markdown and inserts inline attachment references.
    host.querySelector<HTMLButtonElement>('#edit-issue')!.click();
    await settled(() =>
      expect(host.querySelector<HTMLTextAreaElement>('#description')?.value).toBe(fullIssue.editable),
    );
    host.querySelector<HTMLButtonElement>('button[aria-label="Insert attached media"]')!.click();
    await settled(() =>
      expect(host.querySelector('[role="menu"][aria-label="Insert attached media"]')?.hasAttribute('hidden')).toBe(false),
    );
    const mediaItem = host.querySelector<HTMLButtonElement>('[role="menu"][aria-label="Insert attached media"] [role="menuitem"]')!;
    mediaItem.click();
    await settled(() =>
      expect(host.querySelector<HTMLTextAreaElement>('#description')?.value).toContain(
        '![screen.png](attachment:9)',
      ),
    );
  });
});
