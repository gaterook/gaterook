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
    expect(host.textContent).not.toMatch(/Question 1|Back|Next/);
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

  /** A set of questions on the screen, with the ways through it. */
  function ask(questions: Question[]) {
    const shown = show(questions);
    const { fixture, host, button } = shown;
    const turned = vi.fn();
    fixture.componentInstance.turned.subscribe(turned);
    const own = () => host.querySelector('input')!;
    return {
      ...shown,
      turned,
      own,
      write(text: string) {
        own().value = text;
        own().dispatchEvent(new Event('input'));
        fixture.detectChanges();
      },
      enter() {
        own().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        fixture.detectChanges();
      },
      press(name: string, detail = 1) {
        button(name).dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
        fixture.detectChanges();
      },
      /** The one question on the screen, with its number. */
      question() {
        const titles = host.querySelectorAll('h2');
        expect(titles).toHaveLength(1);
        const number = host.querySelector('#' + titles[0].getAttribute('aria-describedby'))!;
        return `${number.textContent!.trim()}: ${titles[0].textContent!.trim()}`;
      },
    };
  }
  const alert: Question = { id: 'ask-2', title: 'Who should get the alert?', options: [] };

  it('asks several questions one at a time and sends all answers after the last one', () => {
    const { fixture, host, answer, turned, button, own, write, press, question } = ask([
      retry,
      alert,
    ]);
    const [first, second] = [
      'Question 1 of 2: How many retries should we allow?',
      'Question 2 of 2: Who should get the alert?',
    ];
    expect(question()).toBe(first);
    expect(button('Back')).toBeUndefined();
    expect(button('Send answers')).toBeUndefined();
    expect(button('Next').disabled).toBe(true);
    // A suggested answer leads to the next question, and the keyboard goes along.
    press('3 retries');
    expect(question()).toBe(second);
    expect(document.activeElement).toBe(host.querySelector('h2'));
    expect(turned).toHaveBeenCalledOnce();
    expect(button('Next')).toBeUndefined();
    expect(button('Send answers').disabled).toBe(true);
    write('The payments team');
    // The way back keeps the answers. Own words take the place of the suggested one.
    press('Back');
    expect(question()).toBe(first);
    expect(button('3 retries').getAttribute('aria-pressed')).toBe('true');
    expect(own().value).toBe('');
    write('Until it works');
    expect(button('3 retries').getAttribute('aria-pressed')).toBe('false');
    // The same questions keep their place and their answers when they are read again.
    fixture.componentRef.setInput('questions', [{ ...retry }, { ...alert }]);
    fixture.detectChanges();
    expect(own().value).toBe('Until it works');
    press('Next');
    expect(own().value).toBe('The payments team');
    expect(answer).not.toHaveBeenCalled();
    press('Send answers');
    expect(answer).toHaveBeenCalledExactlyOnceWith({
      'ask-1': 'Until it works',
      'ask-2': 'The payments team',
    });
    // New questions start empty, with the first one.
    fixture.componentRef.setInput('questions', [
      { ...retry, id: 'ask-3' },
      { ...alert, id: 'ask-4' },
    ]);
    fixture.detectChanges();
    expect(question()).toBe(first);
    expect(own().value).toBe('');
    expect(button('Next').disabled).toBe(true);
  });

  it('does not answer the next question with the second click of a double click', () => {
    const { answer, button, press, question } = ask([
      retry,
      { ...retry, id: 'ask-2', title: 'And at night?' },
    ]);
    press('3 retries');
    press('3 retries', 2);
    expect(question()).toBe('Question 2 of 2: And at night?');
    expect(button('3 retries').getAttribute('aria-pressed')).toBe('false');
    // The last answer waits for the button.
    press('5 retries');
    expect(answer).not.toHaveBeenCalled();
    press('Back');
    press('Next');
    press('Send answers', 2);
    expect(answer).not.toHaveBeenCalled();
    press('Send answers');
    expect(answer).toHaveBeenCalledExactlyOnceWith({
      'ask-1': '3 retries',
      'ask-2': '5 retries (Recommended)',
    });
  });

  it('takes several answers to a question, together with own words', () => {
    const sizes: Question = {
      id: 'ask-1',
      title: 'Which sizes?',
      options: ['(Recommended) Small', 'Medium', 'Large'],
      multiple: true,
    };
    const { fixture, host, answer, button } = show([sizes]);
    const pressed = () =>
      Array.from(
        host.querySelectorAll('[aria-pressed="true"] > span:first-child'),
        (label) => label.textContent,
      );
    const own = () => host.querySelector('input')!;
    const write = (text: string) => {
      own().value = text;
      own().dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    expect(host.textContent).toContain('Choose all that apply.');
    expect(host.textContent).not.toContain('Write my own answer');
    expect(button('Send answer').disabled).toBe(true);
    for (const name of ['Large', 'Small', 'Medium', 'Medium']) {
      button(name).click();
      fixture.detectChanges();
    }
    expect(pressed()).toEqual(['Choose answer Small', 'Choose answer Large']);
    expect(host.querySelectorAll('.gw-card--selected')).toHaveLength(2);
    expect(answer).not.toHaveBeenCalled();
    // Own words join the choices. They come last, whatever was first.
    write(' and a tiny one ');
    expect(pressed()).toHaveLength(2);
    own().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(answer).toHaveBeenCalledExactlyOnceWith({
      'ask-1': '(Recommended) Small\nLarge\nand a tiny one',
    });
    // Own words alone are an answer too, and nothing is none.
    for (const name of ['Large', 'Small']) button(name).click();
    fixture.detectChanges();
    expect(button('Send answer').disabled).toBe(false);
    write('  ');
    expect(button('Send answer').disabled).toBe(true);
    own().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(answer).toHaveBeenCalledOnce();
  });

  it('keeps a choice of one apart from own words while they are typed', () => {
    const { answer, own, write, enter, press, question } = ask([
      { id: 'ask-1', title: 'Which one?', options: ['Red', 'Blue'] },
      { id: 'ask-2', title: 'Why?', options: [] },
    ]);
    // The words can pass through the text of an option on their way.
    for (const text of ['Red', 'Red wine']) {
      write(text);
      expect(own().value).toBe(text);
    }
    enter();
    expect(question()).toBe('Question 2 of 2: Why?');
    // Without an answer, Enter does nothing.
    enter();
    expect(answer).not.toHaveBeenCalled();
    write('It is darker');
    press('Back');
    press('Blue');
    press('Back');
    expect(own().value).toBe('');
    press('Next');
    enter();
    expect(answer).toHaveBeenCalledExactlyOnceWith({ 'ask-1': 'Blue', 'ask-2': 'It is darker' });
  });

  it('shows an explanation that the agent wrote into the answer', () => {
    const color = {
      id: 'ask-1',
      title: 'Which color?',
      options: ['(Recommended) Red: warm, and seen from afar', 'Blue', 'See https://example.com'],
    };
    const { fixture, host, answer, button } = show([color]);
    const shown = () =>
      Array.from(host.querySelectorAll('li'), (li) => [
        li.querySelector('button > span')!.textContent!.replace('Send answer ', ''),
        li.querySelector('.gw-badge')?.textContent ?? '',
        li.querySelector('.gw-card__description')?.textContent ?? '',
      ]);
    expect(shown()).toEqual([
      ['Red', 'Recommended', 'warm, and seen from afar'],
      ['Blue', '', ''],
      ['See https://example.com', '', ''],
    ]);
    button('Red').click();
    expect(answer).toHaveBeenCalledExactlyOnceWith({
      'ask-1': '(Recommended) Red: warm, and seen from afar',
    });
    // An app with explanations of its own writes whole answers.
    fixture.componentRef.setInput('questions', [
      { ...color, options: ['Use port: 8080', 'Another'], details: ['', 'Ask again later.'] },
    ]);
    fixture.detectChanges();
    expect(shown()).toEqual([
      ['Use port: 8080', '', ''],
      ['Another', '', 'Ask again later.'],
    ]);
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

  it('tells what GateRook adds to a question apart from the words of the agent', () => {
    const note = 'The agent can change this ticket later in this run without asking again.';
    const { host } = show([{ id: 'consent-1', title: 'Create a ticket in GR?\nCheck links\n\nSee <b>there</b>', options: ['Deny', 'Approve'], note }]);
    expect(host.querySelector('.gw-card__heading')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Create a ticket in GR? ' + note);
    expect(host.querySelector('.studio-copy')?.textContent).toBe('Check links\n\nSee <b>there</b>');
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
