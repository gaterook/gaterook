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
  /** The search, which is there only while Other models is open. */
  const field = () => el.querySelector<HTMLInputElement>('[role="combobox"]')!;
  /** The model the arrow keys are on. */
  const active = () => el.querySelector<HTMLElement>('#' + document.activeElement?.getAttribute('aria-activedescendant'))?.dataset['value'];
  const items = () => [...el.querySelectorAll<HTMLElement>('#model-options [role="option"]')];
  const rows = () => items().map(row => row.dataset['value']);
  const row = (model: string) => items().find(item => item.dataset['value'] === model)!;
  const hint = (model: string) => row(model).querySelector('.gw-menu__hint')?.textContent?.replace(', effort ', '');
  const others = () => el.querySelector<HTMLButtonElement>('button.other-models');
  /** The levels of the model being browsed, or null while only the list shows. */
  const levels = () => el.querySelector('.picker.open') && el.querySelector<HTMLElement>('#model-effort');
  const level = (id: string) => el.querySelector<HTMLElement>(`#model-effort [data-value="${id}"]`)!;
  const speed = () => el.querySelector<HTMLInputElement>('.picker-main [role="switch"]')!;
  const ultra = () => el.querySelector<HTMLInputElement>('#model-effort [role="switch"]')!;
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
  const point = (target: Element, pointerType = 'mouse', name = 'pointermove') => {
    target.dispatchEvent(new PointerEvent(name, { bubbles: true, pointerType }));
    fixture.detectChanges();
  };
  const wait = (ms: number) => { vi.advanceTimersByTime(ms); fixture.detectChanges(); };
  const calls: [string, unknown][] = [];
  const picker = fixture.componentInstance;
  picker.picked.subscribe(value => calls.push(['picked', value]));
  picker.effortSaved.subscribe(value => calls.push(['saved', value]));
  picker.ultraPicked.subscribe(value => calls.push(['ultra', value]));
  picker.fastPicked.subscribe(value => calls.push(['fast', value]));
  return {
    fixture, el, trigger, own, field, active, items, rows, row, hint, others, levels, level, speed, ultra, summary, text, click, type, key, point, wait,
    update, calls,
  };
}

describe('Model and effort picker', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  describe('chooses both in one block', () => {
    it('opens as a list of models with the effort of each and reveals no levels on its first focus', () => {
      const { trigger, el, own, summary, text, click, others, hint, levels, update, fixture, row } = render(options, 'run-deep');
      update('effort', 'high');
      update('savedEfforts', { 'run-large': 'xhigh', 'run-small': 'removed-level' });
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Deep · High');
      expect(trigger.classList).toContain('gw-btn--ghost');
      click(trigger);
      expect(document.activeElement).toBe(own);
      expect(levels()).toBeNull();
      expect(el.querySelector('.picker-main .heading')?.textContent).toBe('ModelSaved effort');
      click(others()!);
      expect([hint(''), hint('run-deep'), hint('run-large'), hint('run-small')]).toEqual(['Default', 'High', 'Extra high', 'Default']);
      expect(row('run-deep').getAttribute('aria-selected')).toBe('true');
      expect(text(row('run-deep'))).toBe('Deep, effort High');
    });

    it('commits a level together with its model, remembers it, closes and returns the focus', () => {
      const { trigger, click, row, level, levels, calls, summary, update, fixture } = render(options, 'run-deep');
      update('effort', 'high');
      update('savedEfforts', { 'run-large': 'low' });
      fixture.detectChanges();
      click(trigger);
      update('value', 'run-large');
      update('effort', 'low');
      fixture.detectChanges();
      click(row('run-deep'));
      expect(levels()?.getAttribute('aria-label')).toBe('Thinking effort for Deep');
      expect(levels()?.querySelector('.heading')?.textContent).toBe('Deep · Effort');
      expect(document.activeElement).toBe(level(''));
      expect(row('run-deep').getAttribute('aria-selected')).toBe('false');
      expect(calls).toEqual([]);
      click(level('max'));
      expect(calls).toEqual([
        ['saved', { key: 'run-deep', effort: 'max' }],
        ['picked', { model: 'run-deep', effort: 'max' }],
      ]);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
      update('value', 'run-deep');
      update('effort', 'max');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Deep · Max');
    });

    it('enters the saved level of another model and the current one of the selected model', () => {
      const { trigger, click, row, level, update, others } = render(options, 'run-deep');
      update('effort', 'medium');
      update('savedEfforts', { 'run-deep': 'low', 'run-large': 'xhigh' });
      click(trigger);
      click(others()!);
      click(row('run-large'));
      expect(document.activeElement).toBe(level('xhigh'));
      click(row('run-deep'));
      expect(document.activeElement).toBe(level('medium'));
    });

    it('offers each model its own levels and picks one without levels at once', () => {
      const { trigger, el, click, row, level, text, hint, update, fixture, calls, summary } = render(options.map(option => ({ ...option, favorite: true })), 'run-deep');
      update('effortLevels', ['low', 'minimal']);
      update('modelEfforts', { 'run-large': ['high'], 'run-small': [], 'run-balanced': null });
      update('savedEfforts', { 'run-large': 'low', 'run-small': 'low' });
      fixture.detectChanges();
      click(trigger);
      const offered = () => [...el.querySelectorAll<HTMLElement>('#model-effort [role="option"]')].map(item => item.dataset['value']);
      click(row('run-deep'));
      expect(offered()).toEqual(['', 'low', 'minimal']);
      expect(text(level('minimal'))).toBe('Minimal');
      click(row('run-large'));
      expect(offered()).toEqual(['', 'high']);
      expect(hint('run-large')).toBe('Default');
      expect(row('run-small').querySelector('.gw-menu__hint, [lucideIcon="chevron-right"]')).toBeNull();
      click(row('run-small'));
      expect(calls).toEqual([['picked', { model: 'run-small', effort: '' }]]);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      update('value', 'run-small');
      fixture.detectChanges();
      expect(summary()).toBe('Model: Small');
    });

    it('shows one panel for a catalog without effort and lets a withdrawn level go back to Default', () => {
      const { trigger, el, click, row, level, update, fixture, calls } = render(options, 'run-deep');
      update('effortLevels', []);
      fixture.detectChanges();
      expect(el.querySelector('#model-effort, .with-effort')).toBeNull();
      expect(el.querySelector('.picker-main .heading')?.textContent).toBe('Model');
      update('effort', 'high');
      fixture.detectChanges();
      click(trigger);
      click(row('run-deep'));
      expect(document.activeElement).toBe(level(''));
      click(level(''));
      expect(calls).toEqual([['saved', { key: 'run-deep', effort: '' }], ['picked', { model: 'run-deep', effort: '' }]]);
    });

    it('keeps the choice when the person only browses or dismisses the menu', () => {
      const { fixture, trigger, own, key, click, row, el, calls } = render(options, 'run-deep');
      click(trigger);
      click(row('run-deep'));
      key(document.activeElement, 'ArrowDown');
      key(document.activeElement, 'Escape');
      expect(document.activeElement).toBe(own);
      key(own, 'ArrowUp');
      key(own, 'Enter');
      document.body.click();
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(el.querySelector('.picker.open')).toBeNull();
      expect(calls).toEqual([]);
    });

    it('closes when the conversation changes on the same account and starts afresh again', () => {
      const { fixture, trigger, own, active, update, key, click, row, levels } = render(options);
      update('contextId', 'first/0');
      click(trigger);
      click(row('run-deep'));
      update('contextId', 'second/0');
      fixture.detectChanges();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      click(trigger);
      expect(levels()).toBeNull();
      expect(active()).toBe('');
      key(own, 'ArrowDown');
      expect(active()).toBe('run-deep');
      key(own, 'Escape');
      click(trigger);
      expect(active()).toBe('');
    });
  });

  describe('by keyboard', () => {
    it('enters the levels with Enter or Right Arrow and comes back to the same model', () => {
      const { trigger, own, active, key, level, levels } = render(options, 'run-deep');
      key(trigger, 'ArrowDown');
      expect(document.activeElement).toBe(own);
      expect(active()).toBe('run-deep');
      expect(key(own, 'ArrowRight').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(level(''));
      key(document.activeElement, 'ArrowDown');
      expect(document.activeElement).toBe(level('low'));
      key(document.activeElement, 'End');
      expect(document.activeElement).toBe(level('max'));
      key(document.activeElement, 'ArrowDown');
      expect(document.activeElement).toBe(level(''));
      key(document.activeElement, 'ArrowLeft');
      expect(levels()).toBeNull();
      expect(document.activeElement).toBe(own);
      expect(active()).toBe('run-deep');
      key(own, 'Enter');
      key(document.activeElement, 'Home');
      key(document.activeElement, 'Escape');
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      key(own, ' ');
      expect(document.activeElement).toBe(level(''));
      key(document.activeElement, 'ArrowLeft');
      key(own, 'Escape');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
    });

    it('comes back from the levels to the list the model is in', () => {
      const { trigger, own, field, active, key, click, row, others } = render(options, 'run-deep');
      click(trigger);
      click(others()!);
      click(row('run-large'));
      key(document.activeElement, 'ArrowLeft');
      expect([document.activeElement, active()]).toEqual([field(), 'run-large']);
      click(row(''));
      key(document.activeElement, 'ArrowLeft');
      expect([document.activeElement, active()]).toEqual([own, '']);
    });

    it('leaves Space and the arrow keys to the search text until the caret is past it', () => {
      const { trigger, others, field, key, type, click, levels } = render();
      click(trigger);
      click(others()!);
      type('bala');
      field().setSelectionRange(2, 2);
      for (const name of ['ArrowRight', 'Home', ' ']) expect(key(field(), name).defaultPrevented).toBe(false);
      field().setSelectionRange(0, 4);
      key(field(), 'ArrowRight');
      expect(levels()).toBeNull();
      field().setSelectionRange(4, 4);
      key(field(), 'ArrowRight');
      expect(levels()).not.toBeNull();
    });

    it('ignores a held Enter and an input method that is composing, and lets shortcuts through', () => {
      const { trigger, own, others, field, active, key, click, levels } = render(options, 'run-deep');
      const reached: string[] = [];
      const listen = (event: KeyboardEvent) => reached.push(event.key);
      document.addEventListener('keydown', listen);
      click(trigger);
      expect(key(own, 'Enter', { repeat: true }).defaultPrevented).toBe(true);
      click(others()!);
      expect(key(field(), 'Enter', { repeat: true }).defaultPrevented).toBe(true);
      expect(levels()).toBeNull();
      key(field(), 'ArrowDown', { isComposing: true });
      key(field(), 'Escape', { isComposing: true });
      expect([document.activeElement, active()]).toEqual([field(), 'run-fast']);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(reached).toEqual([]);
      key(field(), 'k', { metaKey: true });
      expect(reached).toEqual(['k']);
      document.removeEventListener('keydown', listen);
    });

    it('moves through the models and the controls below them as one group', () => {
      const { trigger, own, active, key, click, el, speed, others, update } = render(options, 'run-deep');
      update('fastMode', false);
      click(trigger);
      expect(active()).toBe('run-deep');
      key(own, 'ArrowDown');
      expect(document.activeElement).toBe(others());
      expect(own.getAttribute('aria-activedescendant')).toBeNull();
      key(others(), 'ArrowDown');
      expect(document.activeElement).toBe(speed());
      key(speed(), 'ArrowDown');
      expect([document.activeElement, active()]).toEqual([own, '']);
      key(own, 'ArrowUp');
      expect(document.activeElement).toBe(speed());
      key(speed(), 'Home');
      expect(active()).toBe('');
      key(own, 'End');
      expect(document.activeElement).toBe(speed());
      key(speed(), 'ArrowUp');
      key(others(), 'ArrowUp');
      expect(document.activeElement).toBe(own);
      expect(el.querySelector('.gw-menu__item--active')?.textContent).toContain('Deep');
    });

    it('moves on through the other models with the focus in their search', () => {
      const { trigger, own, field, active, key, click, type, others, speed, update } = render(options, 'run-deep');
      update('fastMode', false);
      click(trigger);
      click(others()!);
      expect([document.activeElement, active()]).toEqual([field(), 'run-fast']);
      key(field(), 'ArrowDown');
      expect(active()).toBe('run-balanced');
      key(field(), 'End');
      expect(document.activeElement).toBe(speed());
      key(speed(), 'ArrowUp');
      expect([document.activeElement, active()]).toEqual([field(), 'run-large']);
      key(field(), 'Home');
      expect([document.activeElement, active()]).toEqual([own, '']);
      key(own, 'ArrowDown');
      key(own, 'ArrowDown');
      expect(document.activeElement).toBe(others());
      key(others(), 'ArrowDown');
      expect([document.activeElement, active()]).toEqual([field(), 'run-fast']);

      // Without an answer the search itself is the stop between Other models and Fast mode.
      type('zzz');
      key(field(), 'ArrowUp');
      expect(document.activeElement).toBe(others());
      key(others(), 'ArrowDown');
      expect([document.activeElement, active()]).toEqual([field(), undefined]);
      key(field(), 'ArrowDown');
      expect(document.activeElement).toBe(speed());
    });

    it('finds its place in a list that Tab or a press leads to', () => {
      const { fixture, trigger, own, field, active, key, click, others } = render(options, 'run-deep');
      const focus = (target: HTMLElement) => { target.focus(); fixture.detectChanges(); };
      click(trigger);
      click(others()!);
      focus(own);
      expect(active()).toBe('');
      key(own, 'ArrowDown');
      focus(field());
      expect(active()).toBe('run-fast');
      key(field(), 'ArrowDown');
      focus(others()!);
      focus(field());
      expect(active()).toBe('run-balanced');
    });

    it('flips a switch with Enter instead of submitting the form around the picker', () => {
      const { trigger, key, click, row, speed, ultra, update, calls } = render(options, 'run-deep');
      update('agent', 'codex');
      update('fastMode', false);
      update('ultraMode', false);
      click(trigger);
      expect(key(speed(), 'Enter').defaultPrevented).toBe(true);
      click(row('run-deep'));
      expect(key(ultra(), 'Enter').defaultPrevented).toBe(true);
      expect(calls).toEqual([['fast', true], ['ultra', true]]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });
  });

  describe('with a mouse', () => {
    beforeEach(() => { vi.useFakeTimers(); });

    it('opens the levels of the model the pointer rests on and keeps them on the way there', () => {
      const { trigger, own, active, click, row, levels, point, wait, el, calls } = render(options, 'run-deep');
      click(trigger);
      point(row('run-deep'));
      wait(119);
      expect(levels()).toBeNull();
      wait(1);
      expect(levels()?.getAttribute('aria-label')).toContain('Deep');
      expect(document.activeElement).toBe(own);
      expect(row('run-deep').classList).toContain('previewed');

      // Another model fades the levels first. Crossing into them cancels the change.
      point(row(''));
      expect(el.querySelector('.picker.changing')).not.toBeNull();
      wait(100);
      point(levels()!);
      expect(el.querySelector('.picker.changing')).toBeNull();
      wait(500);
      expect(levels()?.getAttribute('aria-label')).toContain('Deep');

      point(row(''));
      wait(120);
      expect(levels()?.getAttribute('aria-label')).toBe('Thinking effort for Default model');
      expect(active()).toBe('');

      point(el.querySelector('.heading')!);
      wait(149);
      expect(levels()).not.toBeNull();
      wait(1);
      expect(levels()).toBeNull();
      expect(calls).toEqual([]);
    });

    it('closes the levels when the pointer leaves the menu or rests on a model without any', () => {
      const { trigger, click, row, level, levels, own, point, wait, update } = render(options.map(option => ({ ...option, favorite: true })), 'run-deep');
      update('modelEfforts', { 'run-small': [] });
      click(trigger);
      click(row('run-deep'));
      point(level('high'));
      point(level('high').closest('.picker')!, 'mouse', 'pointerleave');
      wait(150);
      expect(levels()).toBeNull();
      expect(document.activeElement).toBe(own);
      point(row('run-large'));
      wait(120);
      expect(levels()?.getAttribute('aria-label')).toContain('Large');
      point(row('run-small'));
      wait(150);
      expect(levels()).toBeNull();
    });

    it('ignores touch, a menu that has closed and the pointer the keyboard moved away from', () => {
      const { trigger, own, active, key, click, row, levels, point, wait } = render(options, 'run-deep');
      click(trigger);
      point(row('run-deep'), 'touch');
      wait(500);
      expect(levels()).toBeNull();
      point(row('run-deep'));
      key(own, 'ArrowUp');
      wait(500);
      expect(levels()).toBeNull();
      expect(active()).toBe('');
      point(row('run-deep'));
      key(own, 'Escape');
      wait(500);
      click(trigger);
      expect(levels()).toBeNull();
    });

    it('gives the focus back to the list of the model it went on to', () => {
      const { trigger, own, field, active, click, others, row, point, wait } = render(options, 'run-deep');
      click(trigger);
      click(others()!);
      click(row('run-deep'));
      point(row('run-large'));
      wait(120);
      expect([document.activeElement, active()]).toEqual([field(), 'run-large']);
      click(row('run-large'));
      point(row(''));
      wait(120);
      expect([document.activeElement, active()]).toEqual([own, '']);
    });
  });

  describe('switches', () => {
    it('describe the model in view and tell why one is off limits', () => {
      const models = [
        { id: 'claude-opus-9', label: 'Opus 9', supportsFast: true, supportsUltra: true },
        { id: 'claude-sonnet-9', label: 'Sonnet 9', supportsFast: false },
        { id: 'claude-haiku-9', label: 'Haiku 9', supportsFast: true, supportsUltra: true },
      ];
      const { trigger, summary, click, row, speed, ultra, key, update, fixture } = render(models, 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', true);
      update('ultraMode', false);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Opus 9 · Default · Fast');
      click(trigger);
      expect([speed().checked, speed().disabled, speed().title]).toEqual([true, false, 'Opus 9']);
      click(row('claude-sonnet-9'));
      expect([speed().checked, speed().disabled, speed().title]).toEqual([false, true, 'Unavailable for Sonnet 9']);
      expect([ultra().disabled, ultra().title]).toEqual([true, 'Choose Sonnet 9 to check for Ultracode']);
      expect(ultra().labels![0].textContent).toContain('Ultracode');
      click(row('claude-haiku-9'));
      // Another model starts without the modes of the selected one.
      expect([speed().checked, speed().disabled, ultra().disabled, ultra().title]).toEqual([false, false, false, 'Haiku 9']);
      key(document.activeElement, 'Escape');
      expect(speed().checked).toBe(true);
      update('ultraMode', true);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Opus 9 · Default · Ultracode · Fast');
      update('agent', 'codex');
      fixture.detectChanges();
      expect(summary()).toContain('Ultra mode');
      update('ultraMode', null);
      update('checkingModes', true);
      fixture.detectChanges();
      expect([ultra().disabled, ultra().title]).toEqual([true, 'Checking Opus 9 for Ultra mode…']);
      update('checkingModes', false);
      fixture.detectChanges();
      expect(ultra().title).toBe('Unavailable for Opus 9');
    });

    it('keep the menu open, leave Fast to the selected model and select the model whose Ultra they change', () => {
      const [one, two] = ['claude-opus-9', 'claude-sonnet-9'];
      const models = [one, two].map(id => ({ id, label: id, supportsFast: true, supportsUltra: true }));
      const { trigger, click, row, speed, ultra, update, fixture, calls, levels } = render(models, one);
      update('agent', 'claude-code');
      update('effort', 'low');
      update('savedEfforts', { [two]: 'high' });
      update('fastMode', false);
      update('ultraMode', false);
      fixture.detectChanges();
      click(trigger);
      click(row(two));
      speed().parentElement!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      fixture.detectChanges();
      expect(levels()).toBeNull();
      click(speed());
      expect(calls).toEqual([['fast', true]]);
      click(row(two));
      click(ultra());
      expect(calls.slice(1)).toEqual([['picked', { model: two, effort: 'high' }], ['ultra', true]]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });

    it('stay in reach after a press on another model, a heading or a switch that is off limits', () => {
      const { trigger, others, field, el, row, speed, click, update, fixture, calls } = render([
        { id: 'claude-opus-9', label: 'Opus 9', supportsFast: true },
        { id: 'claude-sonnet-9', label: 'Sonnet 9', supportsFast: false },
        { id: 'claude-opus-8', label: 'Opus 8' },
      ], 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', false);
      fixture.detectChanges();
      click(trigger);
      click(others()!);
      click(row('claude-sonnet-9'));
      expect(speed().disabled).toBe(true);
      const control = speed().parentElement!.querySelector<HTMLElement>('.gw-switch__control')!;
      // The menu closes as soon as the focus leaves it, so only what a person types in or flips takes it.
      const takesFocus = (target: Element) => target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      expect([control, ...el.querySelectorAll('.heading, [role="option"], .other-models')].filter(takesFocus).map(target => target.className)).toEqual([]);
      expect([field(), speed()].every(takesFocus)).toBe(true);
      // A tap leaves no time to render between the press and its click.
      control.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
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

    it('lists one row for both speeds, keeps one saved effort for them and resolves the exact variant', () => {
      const { fixture, trigger, summary, rows, row, others, hint, speed, level, click, type, update, calls } = render([
        { id: fast, label: fast, favorite: true }, { id: slow, label: slow, favorite: false }, { id: 'composer-3[]', label: 'Composer 3' },
        { id: 'composer-2[]', label: 'Composer 2' },
      ]);
      update('agent', 'cursor');
      update('modelEfforts', { [slow]: ['low', 'high'], [fast]: ['low', 'high'] });
      update('effortLevels', []);
      update('defaultModel', slow);
      update('savedEfforts', { 'gemini-4-neon[context=300k]': 'low' });
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Gemini 4 Neon · High');
      click(trigger);
      expect(rows()).toEqual([slow, 'composer-3[]']);
      expect(row(slow).querySelector('.gw-menu__label')?.textContent).toBe('Gemini 4 Neon');
      expect(row(slow).title).toBe('Gemini 4 Neon (300k, High)');
      expect(row(slow).getAttribute('aria-selected')).toBe('true');
      expect(hint(slow)).toBe('High');
      expect(speed().checked).toBe(false);
      click(speed());
      expect(calls.pop()).toEqual(['picked', { model: fast, effort: '' }]);

      update('value', fast);
      fixture.detectChanges();
      expect(speed().checked).toBe(true);
      expect(summary()).toBe('Model and effort: Gemini 4 Neon · High · Fast');
      expect(rows()).toEqual([fast, 'composer-3[]']);
      expect(hint(fast)).toBe('High');
      click(row(fast));
      expect(level('').textContent).toContain('Default (High)');
      expect(level('').getAttribute('aria-selected')).toBe('true');
      click(level('low'));
      expect(calls.splice(0)).toEqual([
        ['saved', { key: 'gemini-4-neon[context=300k]', effort: 'low' }],
        ['picked', { model: fast, effort: 'low' }],
      ]);
      click(trigger);
      click(speed());
      expect(calls.pop()).toEqual(['picked', { model: slow, effort: '' }]);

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
      const { trigger, items, others, click, update, fixture } = render([
        ...variants.map(settings => ({ id: `grok-4.7[${settings}]`, label: 'Grok 4.7' })), { id: 'grok-5[context=256k]', label: 'Grok 5' },
      ]);
      update('agent', 'cursor');
      fixture.detectChanges();
      click(trigger);
      click(others()!);
      expect(items().map(item => item.querySelector('.gw-menu__label')?.textContent).sort()).toEqual([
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
      const selected = () => el.querySelector<HTMLElement>('#model-options [aria-selected="true"]');
      expect(selected()?.dataset['value']).toBe(equivalent);
      expect(summary()).toContain('Super Grok · High');
      expect(el.querySelector('.picker-main [role="switch"]')).toBeNull();
      update('options', [normal, quick].map(id => ({ id, label: 'Grok' })));
      update('effort', 'low');
      fixture.detectChanges();
      expect(selected()?.dataset['value']).toBe(saved);
      expect(summary()).toContain('· Low');
      expect(speed().checked).toBe(false);
      click(speed());
      expect(calls).toEqual([['picked', { model: quick, effort: 'low' }]]);
    });
  });

  describe('models', () => {
    it('offers the newest available Astra, Sol, Terra and Luna and keeps older picks searchable', () => {
      const ids = ['gpt-8.9-sol', 'gpt-7-luna', 'gpt-8.10-sol', 'gpt-8-astra', 'gpt-8-terra', 'gpt-8-mini', 'gpt-6-sol'];
      const models = ids.map(id => ({ id, label: id, favorite: id === 'gpt-8.9-sol' }));
      const { trigger, el, fixture, update, rows, others, click, type, key, field, level, levels } = render(models, ids[0]);
      update('agent', 'codex');
      fixture.detectChanges();
      const expected = ['gpt-8-astra', 'gpt-8.10-sol', 'gpt-8-terra', 'gpt-7-luna'];
      expect(trigger.textContent).toContain(ids[0]);
      click(trigger);
      expect(rows()).toEqual(['', ...expected, ids[0]]);
      click(others()!);
      expect(rows()).toEqual(['', ...expected, ids[0], 'gpt-8-mini', 'gpt-6-sol']);
      expect(el.querySelector('#model-options [aria-selected="true"]')?.textContent).toContain(ids[0]);
      type('sol');
      expect(rows()).toEqual(['', ...expected, ids[0], 'gpt-6-sol']);
      key(field(), 'Enter');
      expect(levels()?.getAttribute('aria-label')).toContain('gpt-6-sol');
      expect(document.activeElement).toBe(level(''));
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
      const { trigger, summary, rows, row, others, hint, click, level, update, fixture, calls } = render();
      update('defaultModel', 'run-large');
      update('savedEfforts', { 'run-large': 'low' });
      update('effort', 'high');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Large · High');
      click(trigger);
      expect(rows()).toEqual(['run-large', 'run-deep']);
      expect(row('run-large').getAttribute('aria-selected')).toBe('true');
      expect(hint('run-large')).toBe('High');
      click(row('run-large'));
      click(level('medium'));
      expect(calls).toEqual([['saved', { key: 'run-large', effort: 'medium' }], ['picked', { model: 'run-large', effort: 'medium' }]]);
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

    it('shows favorites, Default and the current selection first, and reveals other models on demand', () => {
      const { trigger, own, field, active, text, row, rows, others, click, level, calls } = render(options, 'run-large');
      click(trigger);
      expect([document.activeElement, active()]).toEqual([own, 'run-large']);
      expect(rows()).toEqual(['', 'run-deep', 'run-large']);
      expect(field()).toBeNull();
      expect(others()?.getAttribute('aria-expanded')).toBe('false');
      expect(text(others()!)).toBe('Other models 3');
      click(others()!);
      expect(others()?.getAttribute('aria-expanded')).toBe('true');
      expect(rows()).toEqual(['', 'run-deep', 'run-large', 'run-fast', 'run-balanced', 'run-small']);
      expect([document.activeElement, active(), field().placeholder]).toEqual([field(), 'run-fast', 'Search other models']);
      click(row('run-small'));
      click(level('low'));
      expect(calls.at(-1)).toEqual(['picked', { model: 'run-small', effort: 'low' }]);
      expect(document.activeElement).toBe(trigger);
      click(trigger);
      expect(others()?.getAttribute('aria-expanded')).toBe('false');
      expect(field()).toBeNull();
    });

    it('leaves Other models out when every model is at hand', () => {
      const { trigger, others, field, rows, click } = render(options.slice(0, 2).map(option => ({ ...option, favorite: true })));
      click(trigger);
      expect(rows()).toEqual(['', 'run-fast', 'run-deep']);
      expect([others(), field()]).toEqual([null, null]);
    });

    it('searches the labels and ids of the other models, keeps the levels closed meanwhile and reports no results', () => {
      const { trigger, field, active, key, type, click, row, rows, others, levels, el, calls } = render();
      click(trigger);
      click(others()!);
      click(row('run-deep'));
      type('  RUN-BA ');
      expect(levels()).toBeNull();
      expect(rows()).toEqual(['', 'run-deep', 'run-balanced']);
      expect(active()).toBe('run-balanced');
      type('zzz');
      expect(rows()).toEqual(['', 'run-deep']);
      expect(el.querySelector('[role="status"]')?.textContent).toBe('No other models match');
      expect(others()?.textContent).toContain('4');
      for (const name of ['Enter', 'ArrowRight']) key(field(), name);
      expect([document.activeElement, active(), levels()]).toEqual([field(), undefined, null]);
      click(el.querySelector<HTMLElement>('.gw-search__clear')!);
      expect([field().value, document.activeElement, active()]).toEqual(['', field(), 'run-fast']);
      key(field(), 'Escape');
      expect(document.activeElement).toBe(trigger);
      expect(calls).toEqual([]);
    });

    it('puts the search away with the other models and forgets it', () => {
      const { trigger, own, field, active, key, type, click, rows, others, speed, update } = render(options, 'run-deep');
      update('fastMode', false);
      click(trigger);
      click(others()!);
      type('small');
      click(others()!);
      expect(field()).toBeNull();
      expect([document.activeElement, active(), rows()]).toEqual([own, 'run-deep', ['', 'run-deep']]);
      click(others()!);
      expect(field().value).toBe('');
      expect(rows()).toHaveLength(6);
      // The keyboard stays on the button it pressed.
      others()!.focus();
      key(others(), 'Enter');
      click(others()!);
      expect(document.activeElement).toBe(others());
      click(others()!);
      type('large');
      key(field(), 'Escape');
      click(trigger);
      expect(field()).toBeNull();
      expect(speed().disabled).toBe(false);
    });

    it('collapses unranked catalogs for other agents and respects an explicitly empty favorites list', () => {
      const unranked = options.map(({ id, label }) => ({ id, label }));
      const { trigger, click, rows, update, fixture, others, field, type } = render(unranked);
      click(trigger);
      expect(rows()).toEqual(['', 'run-fast', 'run-deep', 'run-balanced']);
      click(others()!);
      type('small');
      update('accountId', 'account-b');
      update('options', unranked.map(model => ({ ...model, favorite: false })));
      fixture.detectChanges();
      expect(field()).toBeNull();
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
      click(row('saved-model'));
      click(level('high'));
      expect(calls.at(-1)).toEqual(['picked', { model: 'saved-model', effort: 'high' }]);
      click(trigger);
      click(row(''));
      click(level(''));
      expect(calls.at(-1)).toEqual(['picked', { model: '', effort: '' }]);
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
