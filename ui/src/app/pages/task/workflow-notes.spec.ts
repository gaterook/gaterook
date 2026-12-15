import { TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, RepositoryWorkflow, Run, RunItem, WorkflowNote } from '../../core/api/development.api';
import { provideKitIcons } from '../../kit/icons';
import { run } from './task.fixtures';
import { GwWorkflowNotes } from './workflow-notes';

const at = '2026-12-15T10:00:00Z';
const testing: WorkflowNote = {
  kind: 'test',
  text: 'Run npm test -w ui.\nThen mvn -o -pl core -am test.',
  author: 'agent',
  agent: 'codex',
  issueKey: 'PAY-311',
  runId: 'dr_1',
  updatedAt: at,
};
const production: WorkflowNote = {
  kind: 'prod',
  text: 'Ask the release owner in #releases.',
  author: 'person',
  agent: null,
  issueKey: null,
  runId: null,
  updatedAt: at,
};
const shop: RepositoryWorkflow = { id: 'r1', repository: 'pay-311-k3f9', folder: 'shop', notes: [testing, production] };
const notice = (seq: number, text: string): RunItem => ({
  itemId: `notice-${seq}`,
  kind: 'notice',
  payload: { level: 'info', text },
  done: true,
  at,
  seq,
  position: seq,
});

describe('Workflow notes', () => {
  const read = vi.fn<DevelopmentApi['runWorkflowNotes']>();
  const save = vi.fn<DevelopmentApi['saveWorkflowNote']>();
  beforeEach(() => {
    read.mockReset().mockResolvedValue([shop]);
    save.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideKitIcons(),
        { provide: DevelopmentApi, useValue: { runWorkflowNotes: read, saveWorkflowNote: save } },
      ],
    });
  });
  afterEach(() => (document.body.innerHTML = ''));

  async function render(items: RunItem[] = [], selected: Run = run()) {
    const fixture = TestBed.createComponent(GwWorkflowNotes);
    fixture.componentRef.setInput('run', selected);
    fixture.componentRef.setInput('items', items);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r));
        await fixture.whenStable();
        fixture.detectChanges();
      }
    };
    const row = (title: string) =>
      Array.from(el.querySelectorAll<HTMLElement>('.notes > li')).find((li) =>
        li.querySelector('strong')?.textContent === title,
      )!;
    const button = (label: string, within: ParentNode = el) =>
      Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.replace(/\s+/g, ' ').trim() === label,
      );
    const dialog = () => el.querySelector<HTMLDialogElement>('#tk-note')!;
    const box = () => el.querySelector<HTMLTextAreaElement>('#tk-note-text')!;
    return { fixture, el, settle, row, button, dialog, box };
  }

  it('shows the four notes of the repository with who wrote each and when', async () => {
    const { el, row } = await render();
    expect(read).toHaveBeenCalledExactlyOnceWith('run_1');
    expect(Array.from(el.querySelectorAll('.notes > li strong')).map((s) => s.textContent)).toEqual([
      'Ready for review', 'Testing', 'Staging', 'Production',
    ]);
    const test = row('Testing');
    expect(test.querySelector('.note-text')?.textContent).toBe(testing.text);
    expect(test.textContent).toContain('Codex in PAY-311 ·');
    expect(Date.parse(test.querySelector('time')?.getAttribute('datetime') ?? '')).toBe(Date.parse(at));
    expect(row('Production').textContent).toContain('You ·');
    expect(row('Staging').textContent).toContain('Not noted yet');
    expect(row('Staging').querySelector('button')?.getAttribute('aria-label')).toBe('Add a staging note');
    expect(test.querySelector('button')?.getAttribute('aria-label')).toBe('Edit the testing note');
    // One repository: no folder line.
    expect(el.querySelector('.work-source')).toBeNull();
  });

  it('names each repository of a task with several, and its buttons', async () => {
    read.mockResolvedValue([shop, { id: 'r2', repository: '2-web', folder: 'web', notes: [] }]);
    const { el } = await render();
    expect(Array.from(el.querySelectorAll('.work-source')).map((p) => p.textContent?.trim())).toEqual(['shop', 'web']);
    expect(el.querySelectorAll('[aria-label="Add a testing note for web"]')).toHaveLength(1);
  });

  it('saves an edited note as the person’s over the note it read', async () => {
    const mine = { ...testing, text: 'Run npm test -w ui only.', author: 'person' as const, agent: null, issueKey: null };
    save.mockResolvedValue([{ ...shop, notes: [mine, production] }]);
    const { el, settle, row, button, dialog, box } = await render();
    button('Edit', row('Testing'))!.click();
    await settle();
    expect(dialog().open).toBe(true);
    expect(el.querySelector('#tk-note-t')?.textContent).toBe('Testing note for shop');
    expect(box().value).toBe(testing.text);
    box().value = mine.text;
    box().dispatchEvent(new Event('input'));
    await settle();
    button('Save note', dialog())!.click();
    await settle();
    expect(save).toHaveBeenCalledExactlyOnceWith('run_1', {
      repository: 'r1', kind: 'test', text: mine.text, previous: testing.text,
    });
    expect(dialog().open).toBe(false);
    expect(row('Testing').querySelector('.note-text')?.textContent).toBe(mine.text);
    expect(row('Testing').textContent).toContain('You ·');
  });

  it('adds a first note only with words, and removes an emptied one', async () => {
    save.mockResolvedValue([shop]);
    const { settle, row, button, dialog, box } = await render();
    button('Add', row('Staging'))!.click();
    await settle();
    const submit = () => button('Save note', dialog()) ?? button('Remove note', dialog());
    expect(submit()?.getAttribute('aria-disabled')).toBe('true');
    submit()!.click();
    await settle();
    expect(save).not.toHaveBeenCalled();
    button('Cancel', dialog())!.click();
    await settle();

    button('Edit', row('Production'))!.click();
    await settle();
    box().value = '  ';
    box().dispatchEvent(new Event('input'));
    await settle();
    expect(dialog().textContent).toContain('Empty: saving removes the note.');
    button('Remove note', dialog())!.click();
    await settle();
    expect(save).toHaveBeenCalledExactlyOnceWith('run_1', {
      repository: 'r1', kind: 'prod', text: '  ', previous: production.text,
    });
  });

  it('reads a note changed meanwhile again, so the next save replaces it knowingly', async () => {
    const changed = { ...testing, text: 'Run the whole suite.', agent: 'claude-code', issueKey: 'PAY-312' };
    save.mockRejectedValueOnce(new ApiError('conflict', 409, { detail: 'Changed meanwhile' }))
      .mockResolvedValue([shop]);
    const { settle, row, button, dialog, box } = await render();
    button('Edit', row('Testing'))!.click();
    await settle();
    read.mockResolvedValue([{ ...shop, notes: [changed, production] }]);
    box().value = 'Mine.';
    box().dispatchEvent(new Event('input'));
    await settle();
    button('Save note', dialog())!.click();
    await settle();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('[role=alert]')?.textContent).toContain('Changed meanwhile');
    expect(row('Testing').querySelector('.note-text')?.textContent).toBe(changed.text);
    expect(box().value).toBe('Mine.');
    button('Save note', dialog())!.click();
    await settle();
    expect(save).toHaveBeenLastCalledWith('run_1', {
      repository: 'r1', kind: 'test', text: 'Mine.', previous: changed.text,
    });
    expect(dialog().open).toBe(false);
  });

  it('keeps the dialog open with the reason when the core refuses the text', async () => {
    save.mockRejectedValue(new ApiError('unprocessable', 422, {
      title: 'Remove the secret', detail: 'The note holds a value that looks like a password, token or key.',
    }));
    const { settle, row, button, dialog, box } = await render();
    button('Add', row('Staging'))!.click();
    await settle();
    box().value = 'Deploy with ghp_x';
    box().dispatchEvent(new Event('input'));
    await settle();
    button('Save note', dialog())!.click();
    await settle();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('[role=alert]')?.textContent).toContain('Remove the secret');
    expect(box().getAttribute('aria-invalid')).toBe('true');
  });

  it('reads the notes again when the agent changes one, and not for other messages', async () => {
    const { fixture, settle } = await render([notice(1, 'Added a comment to PAY-311.')]);
    expect(read).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('run', run({ seq: 9 }));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    fixture.componentRef.setInput('items', [notice(1, 'Added a comment to PAY-311.'),
      notice(2, 'Saved the Testing workflow note for shop.')]);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('says when the notes can’t be read', async () => {
    read.mockRejectedValue(new Error('Unavailable'));
    const { el, settle } = await render();
    await settle();
    expect(el.textContent).toContain('Workflow notes unavailable. Refresh to read them again.');
  });
});
