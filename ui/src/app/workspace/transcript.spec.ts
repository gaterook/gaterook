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

  it('tells what Assist has written from the words of the person', () => {
    const { host } = show([
      { role: 'You', text: 'Retry failed jobs' },
      { role: 'codex', text: 'Done.' },
      { role: 'You', text: 'Test these changes.', assist: true },
    ]);
    const [person, assist] = Array.from(host.querySelectorAll('.studio-user'));
    expect(person.querySelector('.gw-text-caption')).toBeNull();
    expect(assist.querySelector('.gw-text-caption')?.textContent?.trim()).toBe('Assist');
  });

  it('says below the answer what the agent has kept for later tasks, and forgets it on a press', async () => {
    const dropped: unknown[] = [];
    window.workspace = {
      'memory.drop': async (input: unknown) => {
        dropped.push(input);
        return { value: true };
      },
    } as unknown as typeof window.workspace;
    const kept = { project: 'pay', name: 'Payments', id: 'e1', title: 'The tests need Docker' };
    const { fixture, host } = show([
      { role: 'You', text: 'Test it' },
      { role: 'codex', text: 'I start the tests.' },
      { role: 'Status', note: true, text: 'Remembered for Payments: The tests need Docker', kept },
      { role: 'Status', note: true, text: 'Remembered for Payments: Old', kept: { ...kept, id: 'e0', gone: true } },
      { role: 'codex', text: 'They passed.' },
    ]);
    // One answer stays one answer, and the line comes after all of it.
    expect(host.querySelectorAll('gw-agent-mark')).toHaveLength(1);
    expect(host.textContent).not.toContain('Old');
    const lines = Array.from(host.querySelectorAll('.studio-answer .studio-copy, .studio-remembered span'), (one) => one.textContent!.trim());
    expect(lines).toEqual(['I start the tests.', 'They passed.', 'Remembered for Payments: The tests need Docker']);
    expect(host.querySelector('.studio-remembered a')?.getAttribute('href')).toBe('#project/pay/memory/e1');
    host.querySelector<HTMLButtonElement>('.studio-remembered button')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('.studio-remembered')).toBeNull();
    });
    expect(dropped).toEqual([{ project: 'pay', id: 'e1' }]);
    delete window.workspace;
  });

  it('keeps sent pictures in the message, away from the names of other files', async () => {
    window.workspace = {
      'context.picture': async () => ({ value: { type: 'image/png', size: 3, data: 'QUJD' } }),
    };
    const { fixture, host } = show([
      {
        role: 'You',
        text: 'Compare these',
        files: ['before.png', 'log.txt', 'after.png'],
        pictures: ['p1', '', 'p2'],
      },
    ]);
    const tiles = () => [...host.querySelectorAll('.studio-user .gw-picture-list button')];
    expect(tiles().map((tile) => tile.getAttribute('aria-label'))).toEqual([
      'View before.png',
      'View after.png',
    ]);
    expect(host.querySelector('.studio-user .gw-text-caption')?.textContent).toBe('log.txt');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelectorAll('.studio-user img')).toHaveLength(2);
    });
    // The page asks for the messages again and again. The pictures stay.
    const [image] = host.querySelectorAll('img');
    const { thread } = fixture.componentInstance;
    fixture.componentRef.setInput('thread', structuredClone(thread()));
    fixture.detectChanges();
    expect(host.querySelector('img')).toBe(image);
    (tiles()[1] as HTMLElement).click();
    fixture.detectChanges();
    expect(host.querySelector('.gw-picture-viewer [role="status"]')?.textContent).toBe('2 of 2');
    delete window.workspace;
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

  it('shows the pictures in the folders of a run, and words for what it can’t show', async () => {
    const read = vi.fn(async (input: object) => {
      const { path } = input as { path: string };
      if (path.includes('gone')) return { error: 'DENIED' };
      return { value: { type: 'image/png', size: 3, data: 'QUJD' } };
    });
    window.workspace = { 'run.picture': read };
    const fixture = TestBed.createComponent(MessageText);
    const host: HTMLElement = fixture.nativeElement;
    const grown = vi.fn();
    fixture.componentInstance.grown.subscribe(grown);
    const text = [
      'Look at ![the page](./docs/my%20page.png) now',
      '![one](a.png)\n![two](/work/run/b.webp)',
      '[three](C:/work/c.jpg)',
      'A [note](notes.md), ![remote](https://example.org/r.png) and ![mail](cid:x.png)',
      '- ![gone](gone.png)',
    ].join('\n\n');
    fixture.componentRef.setInput('run', 'r1');
    fixture.componentRef.setInput('text', text);
    fixture.detectChanges();
    expect(read.mock.calls.map(([input]) => input)).toEqual(
      ['docs/my page.png', 'a.png', '/work/run/b.webp', 'C:/work/c.jpg', 'gone.png'].map(
        (path) => ({ id: 'r1', path, from: 0 }),
      ),
    );
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelectorAll('img')).toHaveLength(4);
    });
    const names = (selector: string) =>
      [...host.querySelectorAll(selector)].map((e) => e.getAttribute('aria-label'));
    expect(names('.gw-picture--inline button')).toEqual(['View the page']);
    // Pictures that follow each other share a row, whatever paragraph they are in.
    expect(names('.gw-picture-list button')).toEqual(['View one', 'View two', 'View three']);
    expect(host.querySelector('[title="gone.png"]')?.textContent).toBe('Picture: gone');
    expect(host.querySelector('[title="https://example.org/r.png"]')?.textContent).toBe(
      'Picture: remote',
    );
    expect(host.querySelector('[title="cid:x.png"]')).not.toBeNull();
    expect(grown).toHaveBeenCalled();

    // The agent writes on, and no picture is read again.
    const image = host.querySelector('img');
    const calls = read.mock.calls.length;
    fixture.componentRef.setInput('text', text + '\n\nDone.');
    fixture.detectChanges();
    expect(host.querySelector('img')).toBe(image);
    expect(read).toHaveBeenCalledTimes(calls);
    delete window.workspace;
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
        [ticket]="ticket"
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
    ticket = '';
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

  it('opens the links of a ticket and leaves the pictures of other sites alone', async () => {
    const long = 'https://example.org/questions?from=' + '2026-09-01'.repeat(8);
    const text = `**Read** ${long} or [the page](${long}). [![Build](https://example.org/b.svg)](https://example.org/build)
      ![Chart](https://example.org/c.png) [mail](mailto:a@example.org) [x](javascript:alert(1)) \`https://example.org/code\``;
    const brief = (await show({ text, ticket: 'g.1' }))!;
    expect(Array.from(brief.querySelectorAll('a'), (a) => [a.textContent, a.href])).toEqual([
      [long, long],
      ['the page', long],
      ['Build', 'https://example.org/build'],
      ['Picture: Chart', 'https://example.org/c.png'],
    ]);
    expect(brief.querySelector('.studio-address')!.textContent).toBe(long);
    expect(brief.querySelector('img')).toBeNull();
  });

  it('leaves a text without formatting to the page', async () => {
    expect(await show({ text: 'One line\nand another\n\nThe end' })).toBeNull();
    expect(await show({ text: 'See https://example.org' })).not.toBeNull();
    expect(await show({ source: 'jira', text: 'a **b**' })).toBeNull();
  });
});
