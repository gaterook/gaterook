import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { Token } from 'marked';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Formatted } from './formatted';
import { workspaceIcons } from './icons';
import type { Message, Run } from './model';
import { MessageText, Transcript } from './transcript';

const run = { id: 'r1', agent: 'codex', revision: 1 } as Run;

describe('Transcript', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => TestBed.resetTestingModule());

  function show(messages: Message[]) {
    const fixture = TestBed.createComponent(Transcript);
    const ready = vi.fn();
    fixture.componentInstance.ready.subscribe(ready);
    fixture.componentRef.setInput('thread', { run, messages, questions: null });
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    return { fixture, host, ready };
  }

  it('shows the words of both sides exactly as they were written', () => {
    const { host, ready } = show([
      { role: 'You', text: 'Two  spaces\n  and an indent', files: ['log.txt'] },
      { role: 'codex', text: 'One line\nand another' },
    ]);
    // These elements keep white space, so a stray space of the template would show.
    const words = Array.from(host.querySelector('.studio-user')!.childNodes)
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join('');
    expect(words).toBe('Two  spaces\n  and an indent');
    expect(host.querySelector('.studio-user .gw-text-caption')?.textContent).toBe('log.txt');
    const answer = host.querySelector('.studio-answer .studio-copy')!;
    expect(answer.textContent!.replace(/\s/g, '|')).toBe('One|lineand|another');
    expect(answer.querySelectorAll('br')).toHaveLength(1);
    expect(ready).toHaveBeenCalledOnce();
  });

  it('keeps the task text and the work of the agent one click away', () => {
    const { host } = show([
      { role: 'You', text: '', context: 'PAY-318 · Show the refund reason\nSupport needs it.' },
      {
        role: 'codex',
        text: 'Done.',
        steps: [
          { kind: 'read', name: 'src/refund.ts' },
          { kind: 'changed', name: 'src/refund.ts' },
        ],
      },
    ]);
    const [task, work] = Array.from(host.querySelectorAll('details'));
    expect(host.querySelectorAll('details')).toHaveLength(2);
    expect(host.querySelector('.studio-user')).toBeNull();
    expect(task.open || work.open).toBe(false);
    expect(task.querySelector('summary')?.textContent).toBe('Task context · PAY-318');
    expect(task.textContent).toContain('Support needs it.');
    expect(work.querySelector('summary')?.textContent).toBe('1 file changed · Read 1 file');
    expect(Array.from(work.querySelectorAll('li'), (li) => li.textContent)).toEqual([
      'Read src/refund.ts',
      'Changed src/refund.ts',
    ]);
  });

  it('names the agent once in a row and marks a failed turn', () => {
    const { host } = show([
      { role: 'codex', text: 'Reading.' },
      { role: 'codex', text: 'Done.' },
      { role: 'Status', text: 'The turn failed.' },
      { role: 'Status', text: 'Declined in GRAI.', note: true },
    ]);
    expect(host.querySelectorAll('.studio-answer')).toHaveLength(4);
    expect(host.querySelectorAll('gw-agent-mark')).toHaveLength(1);
    expect(host.querySelector('.gw-fg-danger')?.textContent?.trim()).toBe('The turn failed.');
    // A plain fact does not look like a failure.
    expect(host.querySelector('.gw-fg-secondary')?.textContent?.trim()).toBe('Declined in GRAI.');
  });
});

describe('MessageText', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  function show(text: string) {
    const fixture = TestBed.createComponent(MessageText);
    fixture.componentRef.setInput('text', text);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }
  afterEach(() => TestBed.resetTestingModule());

  it('lays out what agents write in Markdown', () => {
    const host = show(
      [
        '## Result',
        'Set `retries` to **five**.',
        '',
        '1. First',
        '2. Second',
        '   - Inner',
        '',
        '```ts',
        'const retries = 5;',
        '```',
        '',
        '| File | Lines |',
        '| --- | --- |',
        '| retry.ts | 12 |',
      ].join('\n'),
    );
    expect(host.querySelector('[role="heading"]')?.getAttribute('aria-level')).toBe('4');
    expect(host.querySelector('p.studio-copy')?.textContent).toBe('Set retries to five.');
    expect(host.querySelector('strong')?.textContent).toBe('five');
    expect(host.querySelectorAll('ol.studio-bullets > li')).toHaveLength(2);
    expect(host.querySelector('ol ul li')?.textContent).toBe('Inner');
    expect(host.querySelector('gw-code-block')?.textContent).toContain('const retries = 5;');
    expect(Array.from(host.querySelectorAll('td'), (cell) => cell.textContent)).toEqual([
      'retry.ts',
      '12',
    ]);
  });

  it('never turns a message into markup, a link or a picture', () => {
    const host = show(
      'See [the guide](https://example.org/a?b=1) <img src=x onerror=alert(1)>\n\n' +
        '<script>alert(1)</script>\n\n![chart](https://example.org/c.png)\n\n[x](javascript:alert(1))',
    );
    expect(host.querySelector('a, img, script, iframe')).toBeNull();
    expect(host.querySelector('[title="https://example.org/a?b=1"]')?.textContent).toBe(
      'the guide',
    );
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(host.textContent).toContain('<script>alert(1)</script>');
    expect(host.innerHTML).not.toContain('href=');
  });

  it('shows text that is nested too deeply as it is', () => {
    const host = show('>'.repeat(60) + ' deep');
    expect(host.textContent).toContain('deep');
    expect(host.querySelectorAll('blockquote').length).toBeLessThan(30);
  });
});

describe('Formatted', () => {
  @Component({
    imports: [Formatted],
    template: `<gw-formatted
        [source]="source"
        [text]="text"
        [rich]="rich"
        [part]="part"
        [lines]="lines"
      /><ng-template #lines let-text
        ><p class="lines">{{ text }}</p></ng-template
      >`,
  })
  class Host {
    source: 'jira' | 'github' = 'github';
    text = '';
    rich?: Token[];
    part: 'all' | 'text' | 'criteria' = 'text';
  }
  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [Host], providers: [workspaceIcons()] });
  });
  afterEach(() => TestBed.resetTestingModule());

  async function show(values: Partial<Host>) {
    const fixture = TestBed.createComponent(Host);
    Object.assign(fixture.componentInstance, values);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const shown = host.querySelector('.studio-description');
    expect(!!host.querySelector('.lines')).toBe(!shown);
    return shown;
  }
  const word = (text: string) => ({ type: 'text', text }) as Token;
  const node = (type: string, ...tokens: Token[]) => ({ type, tokens }) as Token;

  it('shows the Markdown of GitHub and keeps the criteria apart', async () => {
    const text =
      'A **bold** word\r\n\r\n![Error](https://example.org/e.png)\r\n\r\n## Acceptance criteria\r\n\r\n- [x] Uses `retries`\r\n- [ ] Stays short';
    const brief = (await show({ text }))!;
    expect(brief.querySelector('strong')?.textContent).toBe('bold');
    expect(brief.querySelector('[title="https://example.org/e.png"]')?.textContent).toBe(
      'Picture: Error',
    );
    expect(brief.textContent).not.toContain('criteria');
    const criteria = (await show({ text, part: 'criteria' }))!;
    expect(Array.from(criteria.querySelectorAll('li'), (li) => li.textContent)).toEqual([
      'Done: Uses retries',
      'To do: Stays short',
    ]);
    expect(criteria.querySelector('code')?.textContent).toBe('retries');
    expect((await show({ text, part: 'all' }))!.querySelectorAll('[role="heading"]')).toHaveLength(
      1,
    );
  });

  it('shows what Jira formats, and the lines when only they keep the criteria apart', async () => {
    const text = 'Read it\nAcceptance criteria\n- Shows it';
    const list = {
      type: 'list',
      items: [node('list_item', node('text', word('Shows it')))],
    } as unknown as Token;
    const heading = node('heading', word('Acceptance criteria'));
    const rich = [node('paragraph', node('strong', word('Read it'))), heading, list];
    const brief = (await show({ source: 'jira', text, rich }))!;
    expect(brief.querySelector('strong')?.textContent).toBe('Read it');
    expect(brief.textContent).toBe('Read it');
    // A plain list looks as it always does.
    expect(await show({ source: 'jira', text, rich, part: 'criteria' })).toBeNull();
    const joined = [
      node('paragraph', word('Read it'), node('br'), word('Acceptance criteria')),
      list,
    ];
    expect(await show({ source: 'jira', text, rich: joined })).toBeNull();
    expect(await show({ source: 'jira', text })).toBeNull();
  });

  it('gives each task of a list its box instead of a bullet, also with space between them', async () => {
    for (const text of ['- [ ] One\n- [x] Two', '- [ ] One\n\n- [x] Two']) {
      const items = (await show({ text, part: 'all' }))!.querySelectorAll('li');
      expect(Array.from(items, (li) => li.style.listStyleType)).toEqual(['none', 'none']);
      expect(Array.from(items, (li) => li.textContent)).toEqual(['To do: One', 'Done: Two']);
    }
  });

  it('keeps the words that Markdown would hide and the criteria with other marks', async () => {
    expect(await show({ text: '[WIP]: retries' })).toBeNull();
    const text = 'Read it\n\nAcceptance criteria\n• Shows it\n• Stays short';
    expect(await show({ text, part: 'criteria' })).toBeNull();
    expect(await show({ text: text + ' and `fast`', part: 'criteria' })).not.toBeNull();
  });

  it('leaves a text without formatting to the page', async () => {
    expect(await show({ text: 'One line\nand another\n\nThe end' })).toBeNull();
    expect(await show({ text: 'See https://example.org' })).not.toBeNull();
    expect(await show({ source: 'jira', text: 'a **b**' })).toBeNull();
  });
});
