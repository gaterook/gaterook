import { TestBed } from '@angular/core/testing';
import { workspaceIcons } from '../../workspace/icons';
import { GwModelPicker } from './model-picker';
import type { AgentModelOption } from './task.data';

const options: readonly AgentModelOption[] = [
  { id: 'run-fast', label: 'Quick' },
  { id: 'run-deep', label: 'Deep', favorite: true },
  { id: 'run-balanced', label: 'Balanced' },
  { id: 'run-small', label: 'Small' },
  { id: 'run-large', label: 'Large' },
];
/** Two favorites stand beside Default. */
const favored = options.map(option => ({ ...option, favorite: option.id === 'run-deep' || option.id === 'run-large' }));

const items = (within: Element) =>
  [...within.querySelectorAll('.studio-model-list [role="option"] .gw-menu__label')].map(label => label.textContent);

function render(models = options, selected = '') {
  TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  const fixture = TestBed.createComponent(GwModelPicker);
  const update = (name: string, value: unknown) => fixture.componentRef.setInput(name, value);
  update('controlId', 'model');
  update('agent', 'acp');
  update('accountId', 'account-a');
  update('options', models);
  update('value', selected);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const trigger = el.querySelector<HTMLButtonElement>('#model')!;
  /** Holds the focus for the models at hand. */
  const own = el.querySelector<HTMLElement>('[role="listbox"][aria-label="Models"]')!;
  const menu = el.querySelector<HTMLElement>('.studio-model-menu')!;
  /** The panel of the other models, and its search. */
  const side = () => el.querySelector<HTMLElement>('.studio-model-others');
  const field = () => el.querySelector<HTMLInputElement>('[role="combobox"]')!;
  /** The model the arrow keys are on. */
  const active = () => el.querySelector<HTMLElement>('#' + document.activeElement?.getAttribute('aria-activedescendant'))?.dataset['value'];
  const listed = () => [...el.querySelectorAll<HTMLElement>('.studio-model-list [role="option"]')];
  const rows = () => listed().map(row => row.dataset['value']);
  const row = (model: string) => listed().find(item => item.dataset['value'] === model)!;
  const others = () => el.querySelector<HTMLButtonElement>('[data-other-models]');
  /** The block of levels, or null for a model without effort. */
  const levels = () => el.querySelector<HTMLElement>('#model-effort');
  const level = (id: string) => el.querySelector<HTMLElement>(`#model-effort [data-value="${id}"]`)!;
  const offered = () => [...el.querySelectorAll<HTMLElement>('#model-effort [role="option"]')].map(item => item.dataset['value']);
  const modes = () => [...el.querySelectorAll<HTMLInputElement>('.studio-model-modes [role="switch"]')];
  const speed = () => modes().find(input => input.labels![0].textContent!.includes('Fast'))!;
  const ultra = () => modes().find(input => input.labels![0].textContent!.includes('Ultra'))!;
  const text = (element: Element) => element.textContent!.replace(/\s+/g, ' ').trim();
  const summary = () => text(trigger);
  const click = (button: HTMLElement) => { button.click(); fixture.detectChanges(); };
  const type = (text: string) => {
    field().focus();
    field().value = text;
    field().dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
  };
  const key = (element: Element | null, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    element!.dispatchEvent(event);
    fixture.detectChanges();
    return event;
  };
  /** The pointer comes onto a control from another one, or from outside the menu. */
  const point = (target: Element, from: Element | null = null, pointerType = 'mouse') => {
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType, relatedTarget: from }));
    fixture.detectChanges();
  };
  const wait = (ms: number) => { vi.advanceTimersByTime(ms); fixture.detectChanges(); };
  const calls: [string, unknown][] = [];
  const picker = fixture.componentInstance;
  picker.modelPicked.subscribe(value => calls.push(['model', value]));
  picker.effortPicked.subscribe(value => calls.push(['effort', value]));
  picker.ultraPicked.subscribe(value => calls.push(['ultra', value]));
  picker.fastPicked.subscribe(value => calls.push(['fast', value]));
  return {
    fixture, el, trigger, own, menu, side, field, active, listed, rows, row, others, levels, level, offered, speed, ultra, summary, text,
    click, type, key, point, wait, update, calls,
  };
}

describe('Model and effort picker', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  describe('chooses a model and its effort', () => {
    it('lists the models without a level of their own, and one block of levels for the selected one', () => {
      const { trigger, el, menu, own, summary, text, click, rows, offered, level, update, fixture, row } = render(favored, 'run-deep');
      update('effort', 'high');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Deep · High');
      expect(trigger.classList).toContain('gw-btn--ghost');
      click(trigger);
      expect(document.activeElement).toBe(own);
      expect([...el.querySelectorAll('.studio-model-main .gw-menu__note[aria-hidden]')].map(text)).toEqual(['Model', 'Effort']);
      expect(rows()).toEqual(['', 'run-deep', 'run-large']);
      expect(items(menu)).toEqual(['Default model', 'Deep', 'Large']);
      expect(row('run-deep').getAttribute('aria-selected')).toBe('true');
      expect(offered()).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect([level('high').getAttribute('aria-selected'), level('high').tabIndex, level('').tabIndex]).toEqual(['true', 0, -1]);
    });

    it('picks a model with one click, closes and returns the focus', () => {
      const { trigger, click, row, calls, summary, update, fixture } = render(favored, 'run-deep');
      update('effort', 'high');
      fixture.detectChanges();
      click(trigger);
      click(row('run-large'));
      expect(calls).toEqual([['model', 'run-large']]);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
      update('value', 'run-large');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Large · High');
    });

    it('takes a level for the selected model and closes', () => {
      const { trigger, click, level, calls, update, fixture } = render(options, 'run-deep');
      update('effort', 'high');
      fixture.detectChanges();
      click(trigger);
      click(level('max'));
      expect(calls).toEqual([['effort', 'max']]);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
    });

    it('offers each model its own levels and no block for a model without effort', () => {
      const { trigger, click, levels, level, offered, text, update, fixture, summary } = render(options, 'run-deep');
      update('effortLevels', ['low', 'minimal']);
      update('modelEfforts', { 'run-large': ['high'], 'run-small': [], 'run-balanced': null });
      fixture.detectChanges();
      click(trigger);
      expect(offered()).toEqual(['', 'low', 'minimal']);
      expect(text(level('minimal'))).toBe('Minimal');
      update('value', 'run-large');
      fixture.detectChanges();
      expect(offered()).toEqual(['', 'high']);
      for (const model of ['run-small', 'run-balanced']) {
        update('value', model);
        fixture.detectChanges();
        expect(levels()).toBeNull();
      }
      expect(summary()).toBe('Model: Balanced');
    });

    it('lets a level that the model no longer offers go back to Default', () => {
      const { trigger, el, click, level, offered, update, fixture, calls } = render(options, 'run-deep');
      update('effortLevels', []);
      fixture.detectChanges();
      expect(el.querySelector('#model-effort, .studio-model-modes')).toBeNull();
      update('effort', 'high');
      fixture.detectChanges();
      click(trigger);
      expect(offered()).toEqual(['']);
      expect([level('').getAttribute('aria-selected'), level('').tabIndex]).toEqual(['false', 0]);
      click(level(''));
      expect(calls).toEqual([['effort', '']]);
    });

    it('keeps the choice when the person only browses or dismisses the menu', () => {
      const { fixture, trigger, own, key, click, el, calls, side } = render(options, 'run-deep');
      click(trigger);
      key(own, 'ArrowDown');
      key(own, 'ArrowDown');
      key(document.activeElement, 'Escape');
      click(trigger);
      click(el.querySelector<HTMLElement>('[data-other-models]')!);
      document.body.click();
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(side()?.hidden).toBe(true);
      expect(calls).toEqual([]);
    });

    it('closes when the conversation changes on the same account and starts afresh again', () => {
      const { fixture, trigger, own, active, update, key, click, others, side } = render(options);
      update('contextId', 'first/0');
      click(trigger);
      click(others()!);
      update('contextId', 'second/0');
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      click(trigger);
      expect(side()?.hidden).toBe(true);
      expect(active()).toBe('');
      key(own, 'ArrowDown');
      expect(active()).toBe('run-deep');
      key(own, 'Escape');
      click(trigger);
      expect(active()).toBe('');
    });
  });

  describe('by keyboard', () => {
    it('moves through the models, Other models, the levels and the switches as one group', () => {
      const { trigger, own, active, key, level, speed, others, update, el } = render(favored, 'run-deep');
      update('fastMode', false);
      key(trigger, 'ArrowDown');
      expect([document.activeElement, active()]).toEqual([own, 'run-deep']);
      key(own, 'ArrowDown');
      expect(active()).toBe('run-large');
      key(own, 'ArrowDown');
      expect(document.activeElement).toBe(others());
      key(others(), 'ArrowDown');
      expect(document.activeElement).toBe(level(''));
      key(document.activeElement, 'End');
      expect(document.activeElement).toBe(speed());
      key(speed(), 'ArrowUp');
      expect(document.activeElement).toBe(level('max'));
      key(document.activeElement, 'Home');
      expect([document.activeElement, active()]).toEqual([own, '']);
      key(own, 'ArrowUp');
      expect(document.activeElement).toBe(speed());
      key(speed(), 'ArrowDown');
      expect([document.activeElement, active()]).toEqual([own, '']);
      expect(el.querySelector('.gw-menu__item--active')?.textContent).toContain('Default model');
    });

    it('crosses the two columns of levels and takes one with Enter or Space', () => {
      const { trigger, level, key, click } = render(options, 'run-deep');
      click(trigger);
      level('').focus();
      key(level(''), 'ArrowRight');
      expect(document.activeElement).toBe(level('high'));
      key(level('high'), 'ArrowRight');
      expect(document.activeElement).toBe(level('high'));
      key(level('high'), 'ArrowLeft');
      expect(document.activeElement).toBe(level(''));
      // A button takes Enter and Space itself.
      for (const name of ['Enter', ' ']) expect(key(level(''), name).defaultPrevented).toBe(false);
    });

    it('picks a model with Enter or Space, but not with a key that is still held', () => {
      const { trigger, own, key, click, calls } = render(favored, 'run-deep');
      for (const name of ['Enter', ' ']) {
        click(trigger);
        key(own, 'ArrowDown');
        expect(key(own, name, { repeat: true }).defaultPrevented).toBe(true);
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        key(own, name);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
      }
      expect(calls).toEqual([['model', 'run-large'], ['model', 'run-large']]);
    });

    it('enters the other models with Right Arrow and leaves them with Left Arrow or Escape, to their row', () => {
      const { trigger, own, field, active, key, click, others, side } = render(favored, 'run-deep');
      click(trigger);
      expect(key(own, 'ArrowRight').defaultPrevented).toBe(false);
      for (const back of ['ArrowLeft', 'Escape']) {
        others()!.focus();
        key(others(), 'ArrowRight');
        expect([document.activeElement, active(), side()?.hidden]).toEqual([field(), 'run-fast', false]);
        key(field(), 'ArrowUp');
        expect([document.activeElement, active()]).toEqual([field(), 'run-small']);
        key(field(), 'ArrowDown');
        expect(active()).toBe('run-fast');
        key(field(), 'End');
        expect(active()).toBe('run-small');
        key(field(), 'Home');
        expect(active()).toBe('run-fast');
        key(field(), back);
        expect([document.activeElement, side()?.hidden]).toEqual([others(), true]);
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
      }
      key(others(), 'Escape');
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    it('leaves Space and the arrow keys to the search text while the caret has text to cross', () => {
      const { trigger, others, field, key, type, click, side } = render();
      click(trigger);
      click(others()!);
      type('bala');
      field().setSelectionRange(2, 2);
      for (const name of ['ArrowLeft', 'ArrowRight', 'Home', 'End', ' ']) expect(key(field(), name).defaultPrevented).toBe(false);
      field().setSelectionRange(0, 0);
      expect(key(field(), 'ArrowLeft', { repeat: true }).defaultPrevented).toBe(false);
      expect(side()?.hidden).toBe(false);
      key(field(), 'ArrowLeft');
      expect(side()?.hidden).toBe(true);
    });

    it('ignores an input method that is composing and lets shortcuts through', () => {
      const { trigger, others, field, active, key, click, calls } = render(options, 'run-deep');
      const reached: string[] = [];
      const listen = (event: KeyboardEvent) => reached.push(event.key);
      document.addEventListener('keydown', listen);
      click(trigger);
      click(others()!);
      expect(key(field(), 'Enter', { repeat: true }).defaultPrevented).toBe(true);
      key(field(), 'ArrowDown', { isComposing: true });
      key(field(), 'Escape', { isComposing: true });
      expect([document.activeElement, active()]).toEqual([field(), 'run-fast']);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect([reached, calls]).toEqual([[], []]);
      key(field(), 'k', { metaKey: true });
      expect(reached).toEqual(['k']);
      document.removeEventListener('keydown', listen);
    });

    it('takes the keys of the main menu away from the other models that the mouse had shown', () => {
      const { fixture, trigger, own, field, active, key, click, others, side } = render(favored, 'run-deep');
      click(trigger);
      click(others()!);
      // Tab or a press moves the focus between the two.
      own.focus();
      fixture.detectChanges();
      expect(active()).toBe('run-deep');
      field().focus();
      fixture.detectChanges();
      expect(active()).toBe('run-fast');
      own.focus();
      fixture.detectChanges();
      key(own, 'ArrowDown');
      expect(side()?.hidden).toBe(true);
      expect(active()).toBe('run-large');
    });

    it('flips a switch with Enter instead of submitting the form around the picker', () => {
      const { trigger, key, click, speed, ultra, update, calls } = render(options, 'run-deep');
      update('agent', 'codex');
      update('fastMode', false);
      update('ultraMode', false);
      click(trigger);
      expect(key(speed(), 'Enter').defaultPrevented).toBe(true);
      expect(key(ultra(), 'Enter').defaultPrevented).toBe(true);
      expect(calls).toEqual([['fast', true], ['ultra', true]]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });
  });

  describe('with a mouse', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // jsdom has no layout: give the panel a window with room on the right.
      vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1320);
    });
    afterEach(() => vi.restoreAllMocks());

    it('shows the other models where the mouse rests on their row, and leaves the focus', () => {
      const { trigger, own, others, side, menu, click, point, wait, calls } = render(options, 'run-deep');
      click(trigger);
      point(others()!);
      wait(119);
      expect(side()?.hidden).toBe(true);
      wait(1);
      expect([side()?.hidden, menu.dataset['side'], document.activeElement]).toEqual([false, 'right', own]);
      expect(others()?.getAttribute('aria-expanded')).toBe('true');
      expect(calls).toEqual([]);
    });

    it('keeps them on the way there and puts them away on another control', () => {
      const { trigger, others, side, field, level, click, point, wait } = render(options, 'run-deep');
      click(trigger);
      point(others()!);
      wait(120);
      // On a slant the pointer crosses a level first.
      point(level(''), others());
      wait(200);
      point(side()!, level(''));
      wait(500);
      expect(side()?.hidden).toBe(false);
      point(level(''), side());
      wait(249);
      expect(side()?.hidden).toBe(false);
      wait(1);
      expect(side()?.hidden).toBe(true);
      // Somebody who uses them keeps them.
      click(others()!);
      expect(document.activeElement).toBe(field());
      point(level(''), side());
      wait(500);
      expect(side()?.hidden).toBe(false);
    });

    it('does nothing for touch, for a pointer that has left and for a menu that has closed', () => {
      const { trigger, own, others, side, menu, key, click, point, wait } = render(options, 'run-deep');
      click(trigger);
      point(others()!, null, 'touch');
      wait(500);
      expect(side()?.hidden).toBe(true);
      point(others()!);
      menu.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
      wait(500);
      expect(side()?.hidden).toBe(true);
      point(others()!);
      key(own, 'Escape');
      wait(500);
      click(trigger);
      expect(side()?.hidden).toBe(true);
    });

    it('covers the menu only for a click, where neither side has room', () => {
      vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(0);
      const { trigger, others, side, menu, click, point, wait, field } = render(options, 'run-deep');
      click(trigger);
      point(others()!);
      wait(120);
      expect(side()?.hidden).toBe(true);
      click(others()!);
      expect([side()?.hidden, menu.dataset['side'], document.activeElement]).toEqual([false, 'over', field()]);
    });
  });

  describe('switches', () => {
    it('describe the selected model and tell why one is off limits', () => {
      const models = [
        { id: 'claude-opus-9', label: 'Opus 9', supportsFast: true, supportsUltra: true },
        { id: 'claude-sonnet-9', label: 'Sonnet 9', supportsFast: false },
      ];
      const { trigger, summary, click, speed, ultra, update, fixture } = render(models, 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', true);
      update('ultraMode', false);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Opus 9 · Default · Fast');
      click(trigger);
      expect([speed().checked, speed().disabled, speed().title]).toEqual([true, false, 'Opus 9']);
      update('value', 'claude-sonnet-9');
      update('fastMode', null);
      update('ultraMode', null);
      fixture.detectChanges();
      expect([speed().checked, speed().disabled, speed().title]).toEqual([false, true, 'Unavailable for Sonnet 9']);
      expect([ultra().disabled, ultra().title]).toEqual([true, 'Unavailable for Sonnet 9']);
      expect(ultra().labels![0].textContent).toContain('Ultracode');
      update('agent', 'codex');
      update('checkingModes', true);
      fixture.detectChanges();
      expect([ultra().disabled, ultra().title]).toEqual([true, 'Checking Sonnet 9 for Ultra mode…']);
      expect(ultra().labels![0].textContent).toContain('Ultra mode');
      update('value', 'claude-opus-9');
      update('ultraMode', true);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Opus 9 · Default · Ultra mode');
    });

    it('keep the menu open', () => {
      const models = [{ id: 'claude-opus-9', label: 'Opus 9', supportsFast: true, supportsUltra: true }];
      const { trigger, click, speed, ultra, update, fixture, calls } = render(models, 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', false);
      update('ultraMode', false);
      fixture.detectChanges();
      click(trigger);
      click(speed());
      click(ultra());
      expect(calls).toEqual([['fast', true], ['ultra', true]]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });

    it('take the focus on a press, which no row or heading does', () => {
      const { trigger, others, field, el, speed, click, update, fixture, calls } = render([
        { id: 'claude-opus-9', label: 'Opus 9', supportsFast: true },
        { id: 'claude-opus-8', label: 'Opus 8' },
      ], 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', false);
      fixture.detectChanges();
      click(trigger);
      click(others()!);
      const control = speed().parentElement!.querySelector<HTMLElement>('.gw-switch__control')!;
      // The menu closes as soon as the focus leaves it, so only what a person types in or flips takes it.
      const takesFocus = (target: Element) => target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      expect([control, ...el.querySelectorAll('.gw-menu__note, [role="option"], [data-other-models], [data-gw-menu-back]')]
        .filter(takesFocus).map(target => target.className)).toEqual([]);
      expect([field(), speed()].every(takesFocus)).toBe(true);
      control.click();
      expect(calls).toEqual([['fast', true]]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });

    it('are left out for an account without either mode', () => {
      const { trigger, click, el } = render();
      click(trigger);
      expect(el.querySelector('[role="switch"]')).toBeNull();
    });
  });

  describe('Cursor variants', () => {
    const slow = 'gemini-4-neon[context=300k,reasoning_effort=high]';
    const fast = 'gemini-4-neon[context=300k,reasoning_effort=high,fast=true]';

    it('lists one row for both speeds and resolves the exact variant', () => {
      const { fixture, trigger, summary, rows, row, others, speed, level, click, type, update, calls } = render([
        { id: fast, label: fast, favorite: true }, { id: slow, label: slow, favorite: false }, { id: 'composer-3[]', label: 'Composer 3' },
        { id: 'composer-2[]', label: 'Composer 2' },
      ]);
      update('agent', 'cursor');
      update('modelEfforts', { [slow]: ['low', 'high'], [fast]: ['low', 'high'] });
      update('effortLevels', []);
      update('defaultModel', slow);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Gemini 4 Neon · High');
      click(trigger);
      expect(rows()).toEqual([slow, 'composer-3[]']);
      expect(row(slow).querySelector('.gw-menu__label')?.textContent).toBe('Gemini 4 Neon');
      expect(row(slow).title).toBe('Gemini 4 Neon (300k, High)');
      expect(row(slow).getAttribute('aria-selected')).toBe('true');
      expect(level('').textContent).toContain('Default (High)');
      expect(level('').getAttribute('aria-selected')).toBe('true');
      expect(speed().checked).toBe(false);
      click(speed());
      expect(calls.pop()).toEqual(['model', fast]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      update('value', fast);
      fixture.detectChanges();
      expect(speed().checked).toBe(true);
      expect(summary()).toBe('Model and effort: Gemini 4 Neon · High · Fast');
      expect(rows()).toEqual([fast, 'composer-3[]']);
      click(level('low'));
      expect(calls.splice(0)).toEqual([['effort', 'low']]);
      click(trigger);
      click(speed());
      expect(calls.pop()).toEqual(['model', slow]);

      update('value', '');
      fixture.detectChanges();
      click(others()!);
      type('neon fast');
      expect(rows()).toEqual([slow, 'composer-3[]', fast]);
      expect(row(fast).textContent).toContain('Gemini 4 Neon (300k, High, Fast)');
      type('neon');
      expect(rows()).toEqual([slow, 'composer-3[]']);
      update('value', fast);
      fixture.detectChanges();
      type('neon fast');
      expect(rows()).toEqual([fast, 'composer-3[]']);
    });

    it('names what tells a variant from the others of its model, and no more', () => {
      const variants = ['context=256k,reasoning_effort=high', 'context=256k,reasoning_effort=low', 'context=1m,reasoning_effort=high'];
      const { trigger, listed, others, click, update, fixture } = render([
        ...variants.map(settings => ({ id: `grok-4.7[${settings}]`, label: 'Grok 4.7' })), { id: 'grok-5[context=256k]', label: 'Grok 5' },
      ]);
      update('agent', 'cursor');
      fixture.detectChanges();
      click(trigger);
      click(others()!);
      expect(listed().map(item => item.querySelector('.gw-menu__label')?.textContent).sort()).toEqual([
        'Default model', 'Grok 4.7 (1m)', 'Grok 4.7 (256k, High)', 'Grok 4.7 (256k, Low)', 'Grok 5',
      ]);
    });

    it('marks the saved selection after a catalog refresh and switches the matching effective variant', () => {
      const saved = 'grok-4.7[reasoning=high,context=256k,fast=false]';
      const equivalent = 'grok-4.7[context=256k,fast=false,reasoning=high]';
      const normal = 'grok-4.7[context=256k,reasoning=low,fast=false]';
      const quick = 'grok-4.7[fast=true,reasoning=low,context=256k]';
      const { el, fixture, trigger, summary, click, speed, update, calls } = render([{ id: equivalent, label: 'Super Grok' }], saved);
      update('agent', 'cursor');
      click(trigger);
      const selected = () => el.querySelector<HTMLElement>('.studio-model-list [aria-selected="true"]');
      expect(selected()?.dataset['value']).toBe(equivalent);
      expect(summary()).toContain('Super Grok · High');
      expect(el.querySelector('[role="switch"]')).toBeNull();
      update('options', [normal, quick].map(id => ({ id, label: 'Grok' })));
      update('effort', 'low');
      fixture.detectChanges();
      expect(selected()?.dataset['value']).toBe(saved);
      expect(summary()).toContain('· Low');
      expect(speed().checked).toBe(false);
      click(speed());
      expect(calls).toEqual([['model', quick]]);
    });
  });

  describe('models', () => {
    it('offers the newest available Astra, Sol, Terra and Luna and keeps older picks searchable', () => {
      const ids = ['gpt-8.9-sol', 'gpt-7-luna', 'gpt-8.10-sol', 'gpt-8-astra', 'gpt-8-terra', 'gpt-8-mini', 'gpt-6-sol'];
      const models = ids.map(id => ({ id, label: id, favorite: id === 'gpt-8.9-sol' }));
      const { trigger, el, fixture, update, rows, others, click, type, key, field, calls } = render(models, ids[0]);
      update('agent', 'codex');
      fixture.detectChanges();
      const expected = ['gpt-8-astra', 'gpt-8.10-sol', 'gpt-8-terra', 'gpt-7-luna'];
      expect(trigger.textContent).toContain(ids[0]);
      click(trigger);
      expect(rows()).toEqual(['', ...expected, ids[0]]);
      click(others()!);
      expect(rows()).toEqual(['', ...expected, ids[0], 'gpt-8-mini', 'gpt-6-sol']);
      expect(el.querySelector('.studio-model-list [aria-selected="true"]')?.textContent).toContain(ids[0]);
      type('sol');
      expect(rows()).toEqual(['', ...expected, ids[0], 'gpt-6-sol']);
      key(field(), 'Enter');
      expect(calls).toEqual([['model', 'gpt-6-sol']]);
      expect(document.activeElement).toBe(trigger);
    });

    it('ranks Claude aliases by their displayed versions alongside pinned models', () => {
      const { trigger, fixture, update, rows, others, click } = render([
        { id: 'haiku', label: 'Haiku 7' },
        { id: 'claude-opus-6-9-20261001', label: 'Opus 6.9' },
        { id: 'sonnet', label: 'Sonnet 6.9', favorite: true },
        { id: 'fable', label: 'Fable 7.1' },
        { id: 'opus', label: 'Opus 6.10' },
        { id: 'claude-sonnet-6-10', label: 'Sonnet 6.10' },
        { id: 'unrelated', label: 'Alternative', favorite: true },
      ]);
      update('agent', 'claude-code');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['', 'fable', 'opus', 'claude-sonnet-6-10', 'haiku']);
      click(others()!);
      expect(rows().slice(5)).toEqual(['claude-opus-6-9-20261001', 'sonnet', 'unrelated']);
    });

    it('orders the newest Cursor releases by family and keeps all the others in Other models and its search', () => {
      const expected = [
        'grok-5.10', 'claude-fable-7-1', 'claude-opus-8', 'gpt-7.10-astra', 'gpt-7-sol',
        'gemini-5-neon', 'gemini-5.1-carbon', 'composer-4', 'deepseek-v5-flash',
      ];
      const more = [
        'gemini-5-hydrogen', 'gpt-7.9-astra', 'grok-5.9', 'gemini-5-carbon', 'gpt-6.9-sol',
        'claude-fable-6-12', 'claude-opus-7-9', 'gemini-4-neon', 'kimi-k4', 'grok-5.10[fast=true]',
      ];
      const { trigger, fixture, update, rows, others, click, type } = render(
        more.concat([...expected].reverse()).map(id => ({ id, label: id })),
      );
      update('agent', 'cursor');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['', ...expected]);
      click(others()!);
      expect(rows()).toEqual(['', ...expected, ...more]);
      type('hydrogen');
      expect(rows()).toEqual(['', ...expected, 'gemini-5-hydrogen']);
    });

    it('offers one Cursor variant per family and uses preferences within the newest version', () => {
      const { trigger, fixture, update, rows, others, click } = render([
        { id: 'auto', label: 'Auto', favorite: true },
        { id: 'composer-2', label: 'Composer 2', favorite: true },
        { id: 'claude-4.6-sonnet-high', label: 'Claude 4.6 Sonnet' },
        { id: 'composer-3', label: 'Composer 3' },
        { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5' },
        { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 High', favorite: true },
      ]);
      update('agent', 'cursor');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['', 'composer-3', 'claude-sonnet-5-5-high']);
      click(others()!);
      expect(rows().slice(3)).toEqual(['auto', 'composer-2', 'claude-4.6-sonnet-high', 'claude-sonnet-5-5-medium']);
    });

    it('shows the model the account uses by default under its own name and picks it by its id', () => {
      const { trigger, summary, rows, row, others, click, update, fixture, calls } = render();
      update('defaultModel', 'run-large');
      update('effort', 'high');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Large · High');
      click(trigger);
      expect(rows()).toEqual(['run-large', 'run-deep']);
      expect(row('run-large').getAttribute('aria-selected')).toBe('true');
      click(row('run-large'));
      expect(calls).toEqual([['model', 'run-large']]);
      update('value', 'run-deep');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['run-large', 'run-deep']);
      click(others()!);
      expect(rows()).toEqual(['run-large', 'run-deep', 'run-fast', 'run-balanced', 'run-small']);
    });

    it('keeps the default among the newest models of its provider, and offers Default while nobody names it', () => {
      const models = [{ id: 'opus', label: 'Opus 6' }, { id: 'sonnet', label: 'Sonnet 6' }, { id: 'claude-opus-5', label: 'Opus 5' }];
      const { trigger, summary, rows, click, update, fixture } = render(models);
      update('agent', 'claude-code');
      update('defaultModel', 'sonnet');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['opus', 'sonnet']);
      expect(summary()).toBe('Model and effort: Sonnet 6 · Default');
      update('defaultModel', 'withdrawn');
      fixture.detectChanges();
      expect(rows()).toEqual(['', 'opus', 'sonnet']);
      expect(summary()).toBe('Model: Default model');
      update('effort', 'low');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Default model · Low');
    });

    it('shows favorites, Default and the current selection first, and the others in a panel beside the menu', () => {
      const { trigger, own, field, side, active, text, row, rows, others, click, calls } = render(options, 'run-large');
      click(trigger);
      expect([document.activeElement, active()]).toEqual([own, 'run-large']);
      expect(rows()).toEqual(['', 'run-deep', 'run-large']);
      expect(side()?.hidden).toBe(true);
      expect(others()?.getAttribute('aria-expanded')).toBe('false');
      expect(text(others()!)).toBe('Other models 3');
      click(others()!);
      expect(others()?.getAttribute('aria-expanded')).toBe('true');
      expect([side()?.hidden, side()?.getAttribute('aria-label')]).toEqual([false, 'Other models']);
      expect(rows()).toEqual(['', 'run-deep', 'run-large', 'run-fast', 'run-balanced', 'run-small']);
      expect([document.activeElement, active(), field().placeholder]).toEqual([field(), 'run-fast', 'Search other models']);
      click(row('run-small'));
      expect(calls).toEqual([['model', 'run-small']]);
      expect(document.activeElement).toBe(trigger);
      click(trigger);
      expect(others()?.getAttribute('aria-expanded')).toBe('false');
      expect(side()?.hidden).toBe(true);
    });

    it('leaves Other models out when every model is at hand', () => {
      const { trigger, others, side, rows, click } = render(options.slice(0, 2).map(option => ({ ...option, favorite: true })));
      click(trigger);
      expect(rows()).toEqual(['', 'run-fast', 'run-deep']);
      expect([others(), side()]).toEqual([null, null]);
    });

    it('searches the labels and ids of the other models and reports no results', () => {
      const { trigger, field, active, key, type, click, rows, others, el, calls } = render();
      click(trigger);
      click(others()!);
      type('  RUN-BA ');
      expect(rows()).toEqual(['', 'run-deep', 'run-balanced']);
      expect(active()).toBe('run-balanced');
      type('zzz');
      expect(rows()).toEqual(['', 'run-deep']);
      expect(el.querySelector('[role="status"]')?.textContent).toBe('No other models match');
      expect(others()?.textContent).toContain('4');
      for (const name of ['Enter', 'ArrowDown']) key(field(), name);
      expect([document.activeElement, active()]).toEqual([field(), undefined]);
      click(el.querySelector<HTMLElement>('.gw-search__clear')!);
      expect([field().value, document.activeElement, active()]).toEqual(['', field(), 'run-fast']);
      key(field(), 'Escape');
      expect(document.activeElement).toBe(others());
      expect(calls).toEqual([]);
    });

    it('puts the panel away with its search and forgets it', () => {
      const { trigger, side, field, key, type, click, rows, others, el } = render(options, 'run-deep');
      click(trigger);
      click(others()!);
      type('small');
      // The press does not take the focus, so the row knows that it closes what it opened.
      click(others()!);
      expect([side()?.hidden, document.activeElement]).toEqual([true, others()]);
      click(others()!);
      expect([field().value, rows().length]).toEqual(['', 6]);
      click(el.querySelector<HTMLElement>('[data-gw-menu-back]')!);
      expect([side()?.hidden, document.activeElement]).toEqual([true, others()]);
      click(others()!);
      type('large');
      key(field(), 'Escape');
      key(others(), 'Escape');
      click(trigger);
      expect(side()?.hidden).toBe(true);
    });

    it('collapses unranked catalogs for other agents and respects an explicitly empty favorites list', () => {
      const unranked = options.map(({ id, label }) => ({ id, label }));
      const { trigger, click, rows, update, fixture, others, side, type } = render(unranked);
      click(trigger);
      expect(rows()).toEqual(['', 'run-fast', 'run-deep', 'run-balanced']);
      click(others()!);
      type('small');
      update('accountId', 'account-b');
      update('options', unranked.map(model => ({ ...model, favorite: false })));
      fixture.detectChanges();
      expect(side()?.hidden).toBe(true);
      expect(others()?.getAttribute('aria-expanded')).toBe('false');
      expect(rows()).toEqual(['']);
    });

    it('keeps a chosen model and its levels at hand while the catalog loads and when it stays empty', () => {
      const { trigger, el, click, fixture, row, rows, update, level, calls } = render([], 'saved-model');
      update('loading', true);
      fixture.detectChanges();
      expect(trigger.textContent).toContain('saved-model');
      expect(trigger.getAttribute('aria-busy')).toBeNull();
      expect(trigger.querySelector('.gw-spinner')).toBeNull();
      click(trigger);
      expect(el.querySelector('[role="status"]')?.textContent).toContain('Loading models');
      update('loading', false);
      update('note', 'The account did not offer models.');
      fixture.detectChanges();
      expect(el.querySelector('[role="status"]')?.textContent).toContain('The account did not offer models.');
      expect(rows()).toEqual(['', 'saved-model']);
      click(level('high'));
      click(trigger);
      click(row(''));
      expect(calls).toEqual([['effort', 'high'], ['model', '']]);
    });

    it('offers a withdrawn model of a running conversation, but not of a strict catalog', () => {
      const { trigger, click, row, rows, update, fixture } = render(options, 'withdrawn');
      click(trigger);
      expect(rows()).toEqual(['', 'run-deep', 'withdrawn']);
      expect(row('withdrawn').getAttribute('aria-selected')).toBe('true');
      update('agent', 'codex');
      fixture.detectChanges();
      expect(rows()).toContain('withdrawn');
      update('strictCatalog', true);
      fixture.detectChanges();
      expect(rows()).not.toContain('withdrawn');
      expect(trigger.textContent).toContain('withdrawn');
    });

    it('shows a loading indicator only before any model or catalog is available', () => {
      const { trigger, fixture, update } = render([], '');
      update('loading', true);
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-busy')).toBe('true');
      expect(trigger.querySelector('.gw-spinner')).not.toBeNull();
      update('options', [{ id: 'ready', label: 'Ready' }]);
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-busy')).toBeNull();
      expect(trigger.querySelector('.gw-spinner')).toBeNull();
    });

    it('keeps the list still while a catalog is read again, and tells before it opens what a change means', () => {
      const { trigger, el, click, fixture, update } = render(options, 'run-deep');
      expect(trigger.hasAttribute('title')).toBe(false);
      update('hint', 'Changes apply after this turn');
      update('note', 'The account did not answer.');
      update('loading', true);
      fixture.detectChanges();
      expect(trigger.title).toBe('Changes apply after this turn');
      click(trigger);
      expect(el.querySelector('[role="status"]')).toBeNull();
      update('loading', false);
      fixture.detectChanges();
      expect(el.querySelector('[role="status"]')?.textContent).toBe('The account did not answer.');
    });
  });
});
