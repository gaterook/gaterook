import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddContext } from './add-context';
import { fileIcon, fileSize } from './file-view';
import { workspaceIcons } from './icons';
import type { Attachment } from './model';

const file = (name: string, size = 10, id = name): Attachment => ({ id, name, size });

/** Answers as the core does: the files that the message has, then the new ones. */
function answer(...fresh: readonly Attachment[]) {
  return async (input: object) => {
    const { files } = input as { files: string[] };
    return {
      value: { files: [...files.map((id) => file(id)), ...fresh], refused: [] as object[] },
    };
  };
}

describe('AddContext', () => {
  const pick = vi.fn(answer());
  const drop = vi.fn(answer());
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    window.workspace = { 'context.pick': pick, 'context.drop': drop };
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
    pick.mockReset();
    drop.mockReset();
  });

  async function show(attached: readonly Attachment[] = [], link = '') {
    const fixture = TestBed.createComponent(AddContext);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    fixture.componentRef.setInput('attached', attached);
    fixture.componentRef.setInput('link', link);
    const [added, linked, dismiss] = [vi.fn(), vi.fn(), vi.fn()];
    const { componentInstance } = fixture;
    componentInstance.added.subscribe(added);
    componentInstance.linked.subscribe(linked);
    componentInstance.dismiss.subscribe(dismiss);
    fixture.detectChanges();
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      host.querySelector<T>(selector)!;
    await vi.waitFor(() => expect(get<HTMLDialogElement>('dialog').open).toBe(true));
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve));
      fixture.detectChanges();
      await new Promise((resolve) => setTimeout(resolve));
    };
    const click = async (selector: string) => {
      get(selector).click();
      await settle();
    };
    const choose = async (reply: ReturnType<typeof answer>) => {
      pick.mockImplementationOnce(reply);
      await click('#files');
    };
    const text = (selector: string) => get(selector)?.textContent?.replace(/\s+/g, ' ').trim();
    const names = () =>
      Array.from(host.querySelectorAll('#context-files bdi'), (name) => name.textContent);
    const ids = () => added.mock.calls.at(-1)?.[0].map((f: Attachment) => f.id);
    return {
      get,
      click,
      choose,
      settle,
      text,
      names,
      ids,
      added,
      linked,
      dismiss,
      componentInstance,
    };
  }

  it('keeps the choice in the window until the person adds it, and shows names as text', async () => {
    const t = await show([file('earlier.md')]);
    expect(document.activeElement).toBe(t.get('#files'));
    expect(t.text('#context-hint')).toBe('1 of 10 files · 9 more available');
    expect(t.get('#context-add').disabled).toBe(true);
    const literal = '<img src=x>.txt';
    await t.choose(answer(file('notes.md', 512), file(literal, 1536)));
    expect(pick).toHaveBeenLastCalledWith({ files: ['earlier.md'] });
    expect(t.names()).toEqual(['notes.md', literal]);
    expect(t.get('#context-files img')).toBeNull();
    expect(t.text('#context-files')).toContain('512 B');
    expect(t.text('#context-files')).toContain('1.5 KB');
    expect(t.text('#context-add')).toBe('Add 2 files');
    await t.choose(answer(file('trace.log')));
    expect(pick).toHaveBeenLastCalledWith({ files: ['earlier.md', 'notes.md', literal] });
    expect(t.text('#context-hint')).toBe('4 of 10 files · 6 more available');
    await t.click(`#context-files li:nth-child(2) button`);
    expect(t.names()).toEqual(['notes.md', 'trace.log']);
    expect(t.added).not.toHaveBeenCalled();
    await t.click('#context-add');
    expect(t.ids()).toEqual(['earlier.md', 'notes.md', 'trace.log']);
    expect(t.dismiss).toHaveBeenCalledOnce();
  });

  it('drops the unfinished choice on Cancel', async () => {
    const t = await show();
    await t.choose(answer(file('notes.md')));
    await t.click('.gw-dialog__footer .gw-btn:not(.gw-btn--primary)');
    expect(t.added).not.toHaveBeenCalled();
    expect(t.dismiss).toHaveBeenCalledOnce();
  });

  it('uses the names that tell two files apart for the earlier file too', async () => {
    const t = await show([file('main.ts', 10, 'a')]);
    await t.choose(async () => ({
      value: { files: [file('web/main.ts', 10, 'a'), file('api/main.ts', 10, 'b')], refused: [] },
    }));
    expect(t.names()).toEqual(['api/main.ts']);
    await t.click('#context-add');
    expect(t.added).toHaveBeenLastCalledWith([
      file('web/main.ts', 10, 'a'),
      file('api/main.ts', 10, 'b'),
    ]);
  });

  it('says why files were left out and keeps the rest', async () => {
    const t = await show();
    const refuse = (...refused: (readonly [string, string])[]) =>
      t.choose(async (input) => {
        const reply = await answer(file('notes.md'))(input);
        reply.value.refused = refused.map(([name, problem]) => ({ name, problem }));
        return reply;
      });
    await refuse(['a.zip', 'binary'], ['big.log', 'large'], ['b.pdf', 'binary'], ['c.png', 'picture']);
    expect(t.names()).toEqual(['notes.md']);
    expect(t.text('#context-error')).toBe(
      'Only UTF-8 text files and PNG, JPEG, GIF or WebP pictures can be added. Skipped a.zip, b.pdf. ' +
        'Each text file can have up to 64 KB. Skipped big.log. ' +
        'Each picture can have up to 5 MB and 8,000 pixels on a side. Skipped c.png.',
    );
    expect(t.get('.gw-file-drop').dataset['state']).toBe('error');
    const fail = (error: string) => t.choose((async () => ({ error })) as never);
    await fail('LIMIT');
    expect(t.text('#context-error')).toContain('Each message can include up to 10 files');
    expect(t.names()).toEqual(['notes.md']);
    await fail('DENIED');
    expect(t.text('#context-error')).toContain('Save them on this computer');
    await fail('BUSY');
    expect(t.text('#context-error')).toContain('Try again shortly');
    // Closing the window of the system is not a problem to report.
    await fail('CANCELLED');
    expect(t.get('#context-error').hidden).toBe(true);
    expect(t.names()).toEqual(['notes.md']);
  });

  it('announces a drop at once and refuses folders', async () => {
    const t = await show([file('earlier.md')]);
    const send = async (folder: boolean, files = [new File([], 'trace.log')]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      const items = files.map(() => ({ webkitGetAsEntry: () => ({ isDirectory: folder }) }));
      Object.defineProperty(event, 'dataTransfer', { value: { items, files } });
      t.get('.gw-file-drop').dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      // The desktop reads the files from the event, which ends with this call.
      const calls = drop.mock.calls.length;
      await t.settle();
      return calls;
    };
    expect(await send(true)).toBe(0);
    expect(t.text('#context-error')).toBe('Drop individual files here.');
    expect(await send(false, [])).toBe(0);
    drop.mockImplementationOnce(answer(file('trace.log')));
    expect(await send(false)).toBe(1);
    expect(drop).toHaveBeenLastCalledWith({ files: ['earlier.md'] });
    expect(t.names()).toEqual(['trace.log']);
    expect(t.get('#context-error').hidden).toBe(true);
  });

  it('moves the focus to what can be done next', async () => {
    const earlier = Array.from({ length: 7 }, (_, i) => file('earlier-' + i));
    const t = await show(earlier);
    await t.choose(answer(file('a'), file('b'), file('c')));
    expect(t.text('#context-hint')).toBe('Limit reached. Remove a file to add another.');
    expect(t.get('#files').disabled).toBe(true);
    expect(document.activeElement).toBe(t.get('#context-add'));
    const focused = () => document.activeElement?.getAttribute('aria-label');
    await t.click('#context-files li:nth-child(2) button');
    expect(focused()).toBe('Remove c');
    await t.click('#context-files li:nth-child(2) button');
    expect(focused()).toBe('Remove a');
    await t.click('#context-files li:nth-child(1) button');
    expect(focused()).toBe('Choose files');
  });

  it('offers a task only before files are chosen', async () => {
    expect((await show()).get('#context-link')).toBeNull();
    const t = await show([], 'Link a Jira issue');
    expect(t.text('#context-link')).toBe('Link a Jira issue');
    await t.choose(answer(file('notes.md')));
    expect(t.get('#context-link')).toBeNull();
    await t.click('#context-files button');
    await t.click('#context-link');
    expect(t.linked).toHaveBeenCalledOnce();
    expect(t.get<HTMLDialogElement>('dialog').open).toBe(false);
  });
});

it('shows a file by its kind and size', () => {
  expect(
    ['a.svg', 'A.MD', 'trace.log', 'main.go', 'x.YAML', 'Makefile', 'a.svg.bak'].map(fileIcon),
  ).toEqual(['image', 'file-text', 'file-text', 'file-code', 'file-code', 'file', 'file']);
  expect([0, 1023, 1024, 65536].map(fileSize)).toEqual(['0 B', '1023 B', '1 KB', '64 KB']);
});
