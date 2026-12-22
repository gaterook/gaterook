import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import type { Question } from './model';
import { Questions } from './questions';

const retry: Question = {
  id: 'ask-1',
  title: 'How many retries should we allow?\nThree cover a brief interruption.',
  options: ['3 retries', '5 retries (Recommended)'],
  details: ['Flag the failure after 4 attempts.', 'Allow up to 6 attempts.'],
};

describe('Questions', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => TestBed.resetTestingModule());

  function show(questions: Question[]) {
    const fixture = TestBed.createComponent(Questions);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const answer = vi.fn();
    const custom = vi.fn();
    fixture.componentInstance.answer.subscribe(answer);
    fixture.componentInstance.custom.subscribe(custom);
    fixture.componentRef.setInput('questions', questions);
    fixture.detectChanges();
    const button = (name: string) =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent!.trim().includes(name),
      )!;
    return { fixture, host, answer, custom, button };
  }

  it('sends the answer as the agent wrote it, and explains each one', () => {
    const { fixture, host, answer, custom, button } = show([retry]);
    expect(host.querySelector('h2')?.textContent?.trim()).toBe('How many retries should we allow?');
    expect(host.textContent).toContain('Three cover a brief interruption.');
    const five = button('5 retries');
    expect(five.textContent).toContain('Send answer 5 retries');
    expect(five.textContent).not.toContain('(Recommended)');
    expect(host.querySelectorAll('.gw-badge')).toHaveLength(1);
    expect(five.querySelector('.gw-badge')?.textContent).toBe('Recommended');
    const note = document.getElementById(five.getAttribute('aria-describedby')!);
    expect(note?.textContent).toBe('Allow up to 6 attempts.');
    five.click();
    expect(answer).toHaveBeenCalledExactlyOnceWith({ 'ask-1': '5 retries (Recommended)' });
    button('Write my own answer').click();
    expect(custom).toHaveBeenCalledOnce();
    // One answer is on its way.
    fixture.componentRef.setInput('busy', true);
    fixture.detectChanges();
    expect(button('3 retries').disabled).toBe(true);
  });

  it('moves between the answers with the arrow keys and leaves the other keys alone', () => {
    const { button } = show([retry]);
    const press = (key: string, more: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more });
      document.activeElement!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    button('3 retries').focus();
    expect(press('ArrowDown')).toBe(true);
    expect(document.activeElement).toBe(button('5 retries'));
    press('ArrowRight');
    expect(document.activeElement).toBe(button('Write my own answer'));
    press('ArrowDown');
    expect(document.activeElement).toBe(button('3 retries'));
    press('ArrowUp');
    expect(document.activeElement).toBe(button('Write my own answer'));
    for (const key of ['Enter', ' ', 'Tab', 'Home']) expect(press(key)).toBe(false);
    expect(press('ArrowUp', { metaKey: true })).toBe(false);
  });

  it('collects an answer to every question before it sends any', () => {
    const { fixture, host, answer, button } = show([
      retry,
      { id: 'ask-2', title: 'Who should get the alert?', options: [] },
    ]);
    expect(host.querySelectorAll('h2')).toHaveLength(2);
    expect(button('Send answers').disabled).toBe(true);
    button('3 retries').click();
    fixture.detectChanges();
    expect(button('3 retries').getAttribute('aria-pressed')).toBe('true');
    expect(answer).not.toHaveBeenCalled();
    const [own, team] = Array.from(host.querySelectorAll('input'));
    // A suggested answer is marked in the list and does not fill the field.
    expect(own.value).toBe('');
    team.value = 'The payments team';
    team.dispatchEvent(new Event('input'));
    own.value = 'Until it works';
    own.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(button('3 retries').getAttribute('aria-pressed')).toBe('false');
    button('Send answers').click();
    expect(answer).toHaveBeenCalledExactlyOnceWith({
      'ask-1': 'Until it works',
      'ask-2': 'The payments team',
    });
    // The same questions keep their answers when they are read again.
    fixture.componentRef.setInput('questions', [
      { ...retry },
      { id: 'ask-2', title: 'Who should get the alert?', options: [] },
    ]);
    fixture.detectChanges();
    expect(own.value).toBe('Until it works');
    expect(button('Send answers').disabled).toBe(false);
    // New questions start empty.
    fixture.componentRef.setInput('questions', [
      { ...retry, id: 'ask-3' },
      { id: 'ask-4', title: 'Anything else?', options: [] },
    ]);
    fixture.detectChanges();
    expect(host.querySelector('input')?.value).toBe('');
    expect(button('Send answers').disabled).toBe(true);
  });

  it('asks for a decision about a file and offers no other answer', () => {
    const { host, answer, button } = show([
      {
        id: 'consent-1',
        title: 'Review file change: src/retry.ts\nBefore\nold line\nAfter\nnew line',
        options: ['Approve', 'Deny'],
      },
    ]);
    expect(host.querySelector('h2')?.textContent?.trim()).toBe('Review file change: src/retry.ts');
    expect(host.querySelector('.gw-diff__line--del')?.textContent).toContain('old line');
    expect(host.querySelector('.gw-diff__line--add')?.textContent).toContain('new line');
    expect(host.querySelector('.studio-options-list')).toBeNull();
    expect(host.textContent).not.toContain('Write my own answer');
    expect(Array.from(host.querySelectorAll('.gw-btn'), (b) => b.textContent!.trim())).toEqual([
      'Deny',
      'Approve',
    ]);
    button('Deny').click();
    button('Approve').click();
    expect(answer.mock.calls).toEqual([[{ 'consent-1': 'Deny' }], [{ 'consent-1': 'Approve' }]]);
  });

  it('names the subagent that asks', () => {
    const { fixture, host } = show([retry]);
    expect(host.textContent).not.toMatch(/subagent/i);
    const by = 'Check <b>the</b> retries';
    fixture.componentRef.setInput('questions', [{ ...retry, by }]);
    fixture.detectChanges();
    expect(host.querySelector('p')?.textContent).toBe('Subagent · ' + by);
    fixture.componentRef.setInput('questions', [
      { id: 'consent-1', title: 'Review file change: a.ts\nBefore\n\nAfter\nnew', options: [], by },
    ]);
    fixture.detectChanges();
    expect(host.querySelector('p')?.textContent).toBe('Subagent · ' + by);
    expect(host.textContent).toContain('The subagent waits for your decision.');
  });
});
