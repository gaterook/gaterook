import { TestBed } from '@angular/core/testing';
import { NodeSelection, Selection } from '@atlaskit/editor-prosemirror/state';
import type { EditorView } from '@atlaskit/editor-prosemirror/view';
import { provideKitIcons } from '../../kit/icons';
import { GwIssueDescription } from './issue-description';

async function render() {
  TestBed.configureTestingModule({ providers: [provideKitIcons()] });
  const fixture = TestBed.createComponent(GwIssueDescription);
  fixture.componentRef.setInput('allowImages', true);
  fixture.detectChanges();
  await fixture.whenStable();
  const host = fixture.nativeElement as HTMLElement;
  const editor = host.querySelector<HTMLElement>('[role=textbox]')!;
  const button = (name: string) =>
    host.querySelector<HTMLButtonElement>(`[aria-label^="${name}"]`)!;
  async function selectList(name: string) {
    button('Lists').click();
    await vi.waitFor(() => expect(button(name)).toBeTruthy());
    button(name).click();
    await vi.waitFor(() => expect(button(name)).toBeNull());
  }
  await vi.waitFor(() => expect(button('Bold')).toBeTruthy());
  async function paste(text: string, files: File[] = [], html = '') {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files,
        getData: (type: string) =>
          type === 'text/plain' ? text : type === 'text/html' ? html : '',
      },
    });
    editor.dispatchEvent(event);
    await vi.waitFor(() => expect(fixture.componentInstance.pendingImages()).toBe(0));
    await fixture.whenStable();
    expect(event.defaultPrevented).toBe(true);
  }
  return {
    fixture,
    host,
    editor,
    button,
    selectList,
    paste,
    read: () => fixture.componentInstance.read(),
  };
}

describe('Issue description editor', () => {
  it('keeps marks, lists and literal code in the document, and clears undo for a new issue', async () => {
    const { fixture, editor, button, selectList, paste, read } = await render();
    button('Bold').click();
    await paste('First');
    expect(editor.querySelector('strong')?.textContent).toBe('First');
    await selectList('Bulleted list');
    expect(editor.querySelector('ul li strong')?.textContent).toBe('First');
    await fixture.whenStable();
    await selectList('Numbered list');
    await fixture.whenStable();
    expect(read().descriptionDoc.content?.[0]?.type).toBe('ordered_list');
    await selectList('Numbered list');
    await fixture.whenStable();
    button('Code block').click();
    await paste('\n<example>()');
    expect(read().descriptionDoc.content?.[0]).toEqual({
      type: 'code_block',
      content: [{ type: 'text', text: 'First\n<example>()' }],
    });
    expect(editor.querySelector('example')).toBeNull();
    fixture.componentInstance.clear();
    await fixture.whenStable();
    await vi.waitFor(() => expect(button('Undo')?.disabled).toBe(true));
    expect(read().description).toBe('');
  });

  it('keeps Enter and Shift+Enter inside a code block and exits with the modifier shortcut', async () => {
    const { editor, button, paste, read } = await render();
    const mod = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    const enter = (options: KeyboardEventInit = {}) =>
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 13,
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
    button('Code block').click();
    await paste('one');
    enter();
    await paste('two');
    enter({ shiftKey: true });
    await paste('three');
    enter(mod);
    await paste('After code');
    expect(read().descriptionDoc.content).toEqual([
      { type: 'code_block', content: [{ type: 'text', text: 'one\ntwo\nthree' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'After code' }] },
    ]);
  });

  it('handles keyboard formatting and history, and treats pasted HTML as untrusted', async () => {
    const { editor, fixture, button, paste, read } = await render();
    const mod = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    editor.dispatchEvent(
      new KeyboardEvent('keydown', { ...mod, key: 'i', bubbles: true, cancelable: true }),
    );
    await paste('Safe', [], '<img src="https://untrusted.example/a">');
    expect(read().descriptionDoc.content?.[0]?.content?.[0]).toEqual({
      type: 'text',
      text: 'Safe',
      marks: [{ type: 'em' }],
    });
    expect(editor.querySelector('img')).toBeNull();
    await vi.waitFor(() => expect(button('Undo').disabled).toBe(false));
    button('Undo').click();
    await fixture.whenStable();
    expect(read().description).toBe('');
    await vi.waitFor(() => expect(button('Redo').disabled).toBe(false));
    button('Redo').click();
    await fixture.whenStable();
    expect(read().description).toBe('Safe');
  });

  it('keeps a pending screenshot local when the destination changes during its read', async () => {
    const { fixture, paste, read } = await render();
    const original = FileReader.prototype.readAsDataURL;
    let finish!: () => void;
    const delayed = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
      this: FileReader,
      file,
    ) {
      finish = () => original.call(this, file);
    });
    try {
      const pasted = paste('', [new File(['a'], 'a.png', { type: 'image/png' })]);
      expect(fixture.componentInstance.pendingImages()).toBe(1);
      fixture.componentRef.setInput('allowImages', false);
      await fixture.whenStable();
      finish();
      await pasted;
      expect(fixture.componentInstance.unsupportedImages()).toBe(true);
      expect(read().images).toEqual([]);
      fixture.componentRef.setInput('allowImages', true);
      expect(read().images).toEqual([{ mimeType: 'image/png', data: 'YQ==' }]);
    } finally {
      delayed.mockRestore();
    }
  });

  it('keeps attachments in text order and supports removing them when switching to GitHub', async () => {
    const { host, fixture, paste, read } = await render();
    const file = new File([new Uint8Array([1, 2, 3])], 'screenshot.png', { type: 'image/png' });
    await paste('Before');
    await paste('', [file]);
    await paste('After');
    expect(read().descriptionDoc.content?.[0]?.content?.map((n) => n.type)).toEqual([
      'text',
      'screenshot',
      'text',
    ]);
    expect(read().descriptionDoc.content?.[0]?.content?.[1]?.attrs).toEqual({ index: 0 });
    expect(read().images).toEqual([{ mimeType: 'image/png', data: 'AQID' }]);
    fixture.componentRef.setInput('allowImages', false);
    await fixture.whenStable();
    expect(fixture.componentInstance.unsupportedImages()).toBe(true);
    expect(read().images).toEqual([]);
    expect(read().descriptionDoc.content?.[0]?.content?.map((n) => n.type)).toEqual([
      'text',
      'text',
    ]);
    const remove = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Remove screenshots',
    )!;
    remove.click();
    expect(fixture.componentInstance.unsupportedImages()).toBe(false);
    expect(read().description).toBe('BeforeAfter');
  });

  it('pastes a copy that held kept Jira markup back as kept markup, not as text', async () => {
    TestBed.configureTestingModule({ providers: [provideKitIcons()] });
    const fixture = TestBed.createComponent(GwIssueDescription);
    fixture.componentRef.setInput('initialDraft', {
      document: { type: 'doc', version: 1, content: [
        { type: 'jiraRawBlock', attrs: { wiki: '||a||b||\n|1|2|' } },
        { type: 'paragraph', content: [{ type: 'text', text: 'end' }] },
      ] },
      images: new Map(),
      text: '',
    });
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => expect(host.querySelector('[role=textbox] div[data-kept]')).not.toBeNull());
    const editor = host.querySelector<HTMLElement>('[role=textbox]')!;
    const view = (fixture.componentInstance as unknown as { view: EditorView }).view;
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
    let copied = '';
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: { setData: (_: string, text: string) => (copied = text) } });
    editor.dispatchEvent(copy);
    expect(copied).toBe('||a||b||\n|1|2|');

    view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [], getData: (type: string) => type === 'text/plain' ? copied : '' } });
    editor.dispatchEvent(paste);
    await fixture.whenStable();

    expect(editor.querySelectorAll('div[data-kept]')).toHaveLength(2);
    expect(fixture.componentInstance.read().descriptionDoc.content?.filter(node => node.type === 'raw_block'))
      .toEqual([{ type: 'raw_block', attrs: { wiki: '||a||b||\n|1|2|' } }, { type: 'raw_block', attrs: { wiki: '||a||b||\n|1|2|' } }]);
  });
});
