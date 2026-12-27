import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { TicketsStore, type Issue } from '../tickets/tickets-store';
import { Finishing, FinishWindow } from './finish-window';

const issue = (n: number) => ({ id: 'j.' + n, key: 'GR-' + n, title: 'Task ' + n }) as Issue;

describe('Closing the tickets of merged work', () => {
  let fixture: ComponentFixture<FinishWindow>;
  let finish: ReturnType<typeof vi.spyOn>;
  const dialog = () => document.querySelector<HTMLDialogElement>('#finish-window')!;
  const button = (name: string) =>
    Array.from(dialog().querySelectorAll('button')).find((b) => b.textContent!.trim() === name)!;
  const until = (check: () => void) =>
    vi.waitFor(() => {
      fixture.detectChanges();
      check();
    });

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    finish = vi.spyOn(TestBed.inject(TicketsStore), 'finish').mockResolvedValue(undefined);
    fixture = TestBed.createComponent(FinishWindow);
    document.body.append(fixture.nativeElement);
    fixture.detectChanges();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('moves one ticket at once, because its name stands beside the button', () => {
    TestBed.inject(Finishing).finish([issue(1)]);
    fixture.detectChanges();
    expect(finish).toHaveBeenCalledExactlyOnceWith([issue(1)]);
    expect(dialog().open).toBe(false);
  });

  it('names several tickets first, and moves nothing without the answer', async () => {
    const issues = [issue(1), issue(2), issue(3)];
    const finishing = TestBed.inject(Finishing);
    finishing.finish(issues);
    await until(() => expect(dialog().open).toBe(true));
    expect(dialog().querySelector('h2')!.textContent).toBe('Move 3 tickets to Done?');
    expect(Array.from(dialog().querySelectorAll('li'), (row) => row.textContent!.trim().replace(/\s+/g, ' '))).toEqual([
      'GR-1 Task 1',
      'GR-2 Task 2',
      'GR-3 Task 3',
    ]);
    expect(document.activeElement).toBe(button('Cancel'));
    button('Cancel').click();
    await until(() => expect(dialog().open).toBe(false));
    expect(finish).not.toHaveBeenCalled();
    finishing.finish(issues);
    await until(() => expect(dialog().open).toBe(true));
    // The rest of a double click on the button in the list is no answer.
    button('Move to Done').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
    expect(finish).not.toHaveBeenCalled();
    button('Move to Done').click();
    expect(finish).toHaveBeenCalledExactlyOnceWith(issues);
    await until(() => expect(dialog().open).toBe(false));
  });
});
