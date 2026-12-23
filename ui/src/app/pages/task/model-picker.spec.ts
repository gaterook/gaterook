import { TestBed } from '@angular/core/testing';
import { MenuService } from '../../kit/menu.service';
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
/** Too many other models for a plain list. */
const long: readonly AgentModelOption[] = [...options, ...Array.from({ length: 9 }, (_, index) => ({ id: `extra-${index}`, label: `Extra ${index}` }))];

const text = (element: Element | null) => element?.textContent?.replace(/\s+/g, ' ').trim();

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
  const find = <E extends HTMLElement = HTMLButtonElement>(selector: string) => el.querySelector<E>(selector);
  const list = (selector: string) => [...el.querySelectorAll<HTMLElement>(selector)];
  const trigger = find('#model')!;
  const menu = find('#model-menu')!;
  /** The rows that open the submenus. */
  const effort = () => find('[aria-controls="model-effort"]')!;
  const more = () => find('[aria-controls="model-more"]')!;
  const listed = () => list('#model-models [role="menuitemradio"]');
  /** The models at hand. */
  const rows = () => listed().map(row => row.dataset['value']);
  const others = () => list('#model-more :is([role="menuitemradio"], [role="option"])');
  /** The models behind More models. */
  const found = () => others().map(row => row.dataset['value']);
  const row = (model: string) => [...listed(), ...others()].find(item => item.dataset['value'] === model)!;
  const levels = () => list('#model-effort [role="menuitemradio"]');
  const offered = () => levels().map(level => level.dataset['value']);
  const level = (id: string) => levels().find(item => item.dataset['value'] === id)!;
  const speed = () => find('#model-menu [role="menuitemcheckbox"]')!;
  const ultra = () => find('#model-effort [role="menuitemcheckbox"]')!;
  /** Whether a mode is on, whether the model can have it, and what the line below its name says. */
  const mode = (item: Element) => [item.getAttribute('aria-checked'), !item.hasAttribute('aria-disabled'), text(item.querySelector('.gw-menu__hint'))];
  const field = () => find<HTMLInputElement>('#model-more [role="combobox"]')!;
  /** The other model that Enter picks. */
  const shaded = () => find('#' + field().getAttribute('aria-activedescendant'))?.dataset['value'];
  const open = () => list('.gw-menu').filter(panel => !panel.hidden).map(panel => panel.id);
  const at = () => document.activeElement as HTMLElement;
  const summary = () => text(trigger);
  const click = (button: HTMLElement) => { button.click(); fixture.detectChanges(); };
  const type = (query: string) => {
    field().value = query;
    field().dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
  };
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    at().dispatchEvent(event);
    fixture.detectChanges();
    return event;
  };
  const calls: [string, unknown][] = [];
  const picker = fixture.componentInstance;
  picker.modelPicked.subscribe(value => calls.push(['model', value]));
  picker.effortPicked.subscribe(value => calls.push(['effort', value]));
  picker.ultraPicked.subscribe(value => calls.push(['ultra', value]));
  picker.fastPicked.subscribe(value => calls.push(['fast', value]));
  return {
    fixture, el, trigger, menu, effort, more, listed, rows, found, row, levels, offered, level, speed, ultra, mode, field, shaded, open, at,
    summary, click, type, press, update, calls,
  };
}

describe('Model and effort picker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  describe('chooses a model and its effort', () => {
    it('lists the models at hand, and the levels of the selected one behind Effort', () => {
      const { trigger, effort, more, listed, rows, row, offered, level, open, at, summary, click, update, fixture, el } = render(favored, 'run-deep');
      update('effort', 'high');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Deep · High');
      expect([trigger.classList.contains('gw-btn--ghost'), trigger.getAttribute('aria-haspopup')]).toEqual([true, 'menu']);
      click(trigger);
      expect([open(), at()]).toEqual([['model-menu'], row('run-deep')]);
      expect(rows()).toEqual(['', 'run-deep', 'run-large']);
      expect(listed().map(item => text(item.querySelector('.gw-menu__label')))).toEqual(['Default model', 'Deep', 'Large']);
      expect(listed().map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
      expect([text(effort()), text(more())]).toEqual(['Effort High', 'More models']);
      expect(el.querySelector('#model-menu [role="menuitemcheckbox"]')).toBeNull();
      click(effort());
      expect([open(), at()]).toEqual([['model-menu', 'model-effort'], level('high')]);
      expect(offered()).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect(level('high').getAttribute('aria-checked')).toBe('true');
    });

    it('picks a model with one click, closes and returns the focus', () => {
      const { trigger, click, row, calls, open, at, summary, update, fixture } = render(favored, 'run-deep');
      update('effort', 'high');
      fixture.detectChanges();
      click(trigger);
      click(row('run-large'));
      expect(calls).toEqual([['model', 'run-large']]);
      expect([open(), at()]).toEqual([[], trigger]);
      // The page has not taken it yet.
      expect([row('run-deep'), row('run-large')].map(item => item.getAttribute('aria-checked'))).toEqual(['true', 'false']);
      update('value', 'run-large');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Large · High');
      expect([row('run-deep'), row('run-large')].map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'true']);
    });

    it('takes a level for the selected model and closes', () => {
      const { trigger, effort, click, level, calls, open, at, update, fixture } = render(options, 'run-deep');
      update('effort', 'high');
      fixture.detectChanges();
      click(trigger);
      click(effort());
      click(level('max'));
      expect(calls).toEqual([['effort', 'max']]);
      expect([open(), at()]).toEqual([[], trigger]);
      expect(level('max').getAttribute('aria-checked')).toBe('false');
    });

    it('lists the levels by name alone and says nothing of a level that the app chooses', () => {
      const { effort, levels, level, summary, update, fixture } = render(options, 'run-deep');
      expect(levels().map(text)).toEqual(['Default', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
      expect([summary(), text(effort()), level('').getAttribute('aria-checked')]).toEqual(['Model: Deep', 'Effort Default', 'true']);
      update('effort', 'max');
      fixture.detectChanges();
      expect([summary(), text(effort())]).toEqual(['Model and effort: Deep · Max', 'Effort Max']);
    });

    it('offers each model its own levels, and no Effort for a model without them', () => {
      const { trigger, effort, offered, level, open, at, click, update, fixture, summary, el } = render(options, 'run-deep');
      update('effortLevels', ['low', 'minimal']);
      update('modelEfforts', { 'run-large': ['high'], 'run-small': [], 'run-balanced': null });
      fixture.detectChanges();
      click(trigger);
      click(effort());
      expect(offered()).toEqual(['', 'low', 'minimal']);
      expect(text(level('minimal'))).toBe('Minimal');
      update('value', 'run-large');
      fixture.detectChanges();
      expect(offered()).toEqual(['', 'high']);
      for (const model of ['run-small', 'run-balanced']) {
        update('value', model);
        fixture.detectChanges();
        expect([effort(), el.querySelector('#model-effort')]).toEqual([null, null]);
      }
      // The levels went while they were open. Their menu stays, and the keys with it.
      expect([open(), summary()]).toEqual([['model-menu'], 'Model: Balanced']);
      expect(at()).toBe(document.body);
    });

    it('lets a level that the model no longer offers go back to Default', () => {
      const { trigger, effort, click, level, offered, at, update, fixture, calls } = render(options, 'run-deep');
      update('effortLevels', []);
      fixture.detectChanges();
      expect(effort()).toBeNull();
      update('effort', 'high');
      fixture.detectChanges();
      expect(text(effort())).toBe('Effort High');
      click(trigger);
      click(effort());
      expect([offered(), at(), level('').getAttribute('aria-checked')]).toEqual([[''], level(''), 'false']);
      click(level(''));
      expect(calls).toEqual([['effort', '']]);
    });

    it('keeps the choice when the person only browses or dismisses the menu', () => {
      const { fixture, trigger, more, press, click, calls, open } = render(options, 'run-deep');
      click(trigger);
      press('ArrowDown');
      press('ArrowRight');
      press('ArrowDown');
      press('Escape');
      press('Escape');
      expect(open()).toEqual([]);
      click(trigger);
      click(more());
      document.body.click();
      fixture.detectChanges();
      expect([open(), trigger.getAttribute('aria-expanded')]).toEqual([[], 'false']);
      expect(calls).toEqual([]);
    });

    it('closes when the conversation, the account or the right to change it goes', () => {
      const { fixture, trigger, more, update, click, open, at, row } = render(options);
      const changes: [string, unknown][] = [['contextId', 'second/0'], ['accountId', 'account-b'], ['disabled', true]];
      update('contextId', 'first/0');
      fixture.detectChanges();
      for (const [name, value] of changes) {
        click(trigger);
        click(more());
        expect(open()).toEqual(['model-menu', 'model-more']);
        update(name, value);
        fixture.detectChanges();
        expect([name, open(), trigger.getAttribute('aria-expanded')]).toEqual([name, [], 'false']);
      }
      update('disabled', false);
      fixture.detectChanges();
      click(trigger);
      expect([open(), at()]).toEqual([['model-menu'], row('')]);
    });

    it('asks for the models once per opening', () => {
      const { fixture, trigger, more, click } = render(options);
      let opened = 0;
      fixture.componentInstance.opened.subscribe(() => opened++);
      expect(opened).toBe(0);
      click(trigger);
      click(more());
      click(more());
      expect(opened).toBe(1);
      click(trigger);
      click(trigger);
      expect(opened).toBe(2);
    });
  });

  describe('by keyboard', () => {
    it('walks through the models, Effort, More models and Fast mode', () => {
      const { trigger, effort, more, speed, row, at, press, click, update } = render(favored, 'run-deep');
      update('fastMode', false);
      trigger.focus();
      press('ArrowDown');
      expect(at()).toBe(row('run-deep'));
      const down = ['run-large', effort(), more(), speed(), '', 'run-deep'].map(stop => typeof stop === 'string' ? row(stop) : stop);
      for (const stop of down) {
        press('ArrowDown');
        expect(at()).toBe(stop);
      }
      press('End');
      expect(at()).toBe(speed());
      press('Home');
      expect(at()).toBe(row(''));
      press('ArrowUp');
      expect(at()).toBe(speed());
      press('Escape');
      expect(at()).toBe(trigger);
      press('ArrowUp');
      // The menu starts at the model in use whichever way it opens.
      expect(at()).toBe(row('run-deep'));
      click(document.body);
    });

    it('enters the levels at the one in use and comes back to Effort', () => {
      const { trigger, effort, level, open, at, press, click, update } = render(options, 'run-deep');
      update('effort', 'high');
      click(trigger);
      press('ArrowRight');
      expect(open()).toEqual(['model-menu']);
      for (const back of ['ArrowLeft', 'Escape']) {
        effort().focus();
        press('ArrowRight');
        expect(at()).toBe(level('high'));
        press('ArrowDown');
        press('ArrowDown');
        expect(at()).toBe(level('max'));
        press(back);
        expect([open(), at()]).toEqual([['model-menu'], effort()]);
      }
    });

    it('picks one of the first nine models by its digit', () => {
      const models = Array.from({ length: 11 }, (_, index) => ({ id: `run-${index}`, label: `Run ${index}`, favorite: index > 0 }));
      const { trigger, listed, open, press, click, calls } = render(models, 'run-3');
      const digits = listed().map(row => row.getAttribute('aria-keyshortcuts'));
      expect(digits).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', null, null]);
      expect(listed().map(row => text(row.querySelector('kbd')) ?? null)).toEqual(digits);
      expect(press('2').defaultPrevented).toBe(false);
      click(trigger);
      press('0');
      press('2', { metaKey: true });
      expect([open(), calls]).toEqual([['model-menu'], []]);
      press('2');
      expect([open(), calls]).toEqual([[], [['model', 'run-1']]]);
    });
  });

  describe('More models', () => {
    it('is a plain list of up to ten models', () => {
      const { trigger, more, found, row, open, at, click, press, calls, el } = render([...options, ...long.slice(5, 11)], 'run-large');
      expect([found(), more().getAttribute('aria-haspopup')]).toEqual([[], 'menu']);
      click(trigger);
      click(more());
      const names = ['run-fast', 'run-balanced', 'run-small', 'extra-0', 'extra-1', 'extra-2', 'extra-3', 'extra-4', 'extra-5'];
      expect([found(), at(), el.querySelector('#model-more input')]).toEqual([names, row('run-fast'), null]);
      expect(el.querySelector('#model-more [aria-keyshortcuts]')).toBeNull();
      press('End');
      expect(at()).toBe(row('extra-5'));
      click(more());
      expect([open(), at()]).toEqual([['model-menu'], more()]);
      click(more());
      click(row('run-small'));
      expect([open(), at(), calls]).toEqual([[], trigger, [['model', 'run-small']]]);
      // Its rows go with the menu.
      expect(found()).toEqual([]);
    });

    it('is left out when every model is at hand', () => {
      const { trigger, more, rows, click, el } = render(options.slice(0, 2).map(option => ({ ...option, favorite: true })));
      click(trigger);
      expect(rows()).toEqual(['', 'run-fast', 'run-deep']);
      expect([more(), el.querySelector('#model-more')]).toEqual([null, null]);
    });

    it('comes with a search over the names and ids of a longer one', () => {
      const { trigger, more, rows, found, field, shaded, at, click, type, press, calls, el } = render(long);
      const empty = () => !el.querySelector<HTMLElement>('#model-more [role="status"]')!.hidden;
      expect(more().getAttribute('aria-haspopup')).toBe('dialog');
      click(trigger);
      click(more());
      expect([at(), found().length, shaded(), empty()]).toEqual([field(), 13, 'run-fast', false]);
      expect([field().placeholder, field().getAttribute('aria-label')]).toEqual(['Search models', 'Search models by name or ID']);
      press('ArrowUp');
      expect([at(), shaded()]).toEqual([field(), 'extra-8']);
      press('ArrowDown');
      expect(shaded()).toBe('run-fast');
      press('ArrowDown');
      type('  RUN-BA ');
      expect([found(), shaded()]).toEqual([['run-balanced'], 'run-balanced']);
      type('extra 7');
      expect(found()).toEqual(['extra-7']);
      // The models at hand stay out of it.
      type('deep');
      expect([found(), empty(), field().hasAttribute('aria-activedescendant')]).toEqual([[], true, false]);
      expect(text(el.querySelector('#model-more [role="status"]'))).toBe('No matching models');
      for (const key of ['Enter', 'ArrowDown']) expect(press(key).defaultPrevented).toBe(true);
      expect([at(), rows(), calls]).toEqual([field(), ['', 'run-deep'], []]);
      click(el.querySelector<HTMLElement>('.gw-search__clear')!);
      expect([field().value, at(), shaded(), found().length]).toEqual(['', field(), 'run-fast', 13]);
      type('extra');
      press('ArrowDown');
      press('Enter');
      expect([at(), calls]).toEqual([trigger, [['model', 'extra-1']]]);
    });

    it('leaves the keys of a text to the search, and takes none that is held or still composes', () => {
      const { trigger, more, field, shaded, open, at, click, type, press, calls } = render(long);
      click(trigger);
      click(more());
      type('extra');
      field().setSelectionRange(2, 2);
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', ' ', '1']) expect(press(key).defaultPrevented).toBe(false);
      field().setSelectionRange(0, 0);
      expect(press('ArrowLeft', { repeat: true }).defaultPrevented).toBe(false);
      // Enter must not reach the form around the picker.
      expect(press('Enter', { repeat: true }).defaultPrevented).toBe(true);
      for (const key of ['ArrowDown', 'Enter', 'Escape']) press(key, { isComposing: true });
      expect([open(), at(), shaded(), calls]).toEqual([['model-menu', 'model-more'], field(), 'extra-0', []]);
      press('ArrowLeft');
      expect([open(), at()]).toEqual([['model-menu'], more()]);
    });

    it('starts with an empty search each time, however it was left', () => {
      const { trigger, more, field, shaded, found, open, at, click, type, press, el } = render(long, 'run-deep');
      click(trigger);
      const leave = [
        () => click(more()), () => click(el.querySelector<HTMLElement>('#model-more [data-gw-menu-back]')!), () => press('Escape'),
        () => { press('Escape'); press('Escape'); click(trigger); }, () => { click(trigger); click(trigger); },
      ];
      for (const back of leave) {
        click(more());
        expect([field().value, found().length, shaded()]).toEqual(['', 13, 'run-fast']);
        type('extra');
        press('ArrowDown');
        back();
        expect(open()).toEqual(['model-menu']);
      }
      click(more());
      press('Escape');
      expect(at()).toBe(more());
    });

    it('is measured again with its models, but not while a search shortens it', () => {
      const { trigger, more, click, type, update, fixture } = render(long, 'run-deep');
      click(trigger);
      click(more());
      const place = vi.spyOn(TestBed.inject(MenuService), 'place');
      type('extra');
      expect(place).not.toHaveBeenCalled();
      update('note', 'The account did not answer.');
      fixture.detectChanges();
      expect(place).toHaveBeenCalledTimes(1);
      update('options', [...long, { id: 'late', label: 'Late' }]);
      fixture.detectChanges();
      expect(place).toHaveBeenCalledTimes(2);
    });
  });

  describe('modes', () => {
    const models = [
      { id: 'claude-opus-9', label: 'Opus 9', supportsFast: true, supportsUltra: true },
      { id: 'claude-sonnet-9', label: 'Sonnet 9', supportsFast: false },
    ];

    it('say what they do, or why the selected model has none', () => {
      const { trigger, summary, click, speed, ultra, mode, update, fixture, calls } = render(models, 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', true);
      update('ultraMode', false);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Opus 9 · Fast');
      click(trigger);
      expect(text(speed().querySelector('.gw-menu__label'))).toBe('Fast modeFaster answers, more usage.');
      expect(mode(speed())).toEqual(['true', true, 'Faster answers, more usage.']);
      expect(text(ultra())).toContain('Ultracode');
      expect(mode(ultra())).toEqual(['false', true, 'For large coding tasks. Claude plans the work and shares it among helpers.']);

      update('value', 'claude-sonnet-9');
      update('fastMode', null);
      update('ultraMode', null);
      fixture.detectChanges();
      expect(mode(speed())).toEqual(['false', false, 'Not available for Sonnet 9.']);
      expect(mode(ultra())).toEqual(['false', false, 'Not available for Sonnet 9.']);
      click(speed());
      expect(calls).toEqual([]);

      update('agent', 'codex');
      update('checkingModes', true);
      fixture.detectChanges();
      expect(mode(ultra())).toEqual(['false', false, 'Checking Sonnet 9…']);
      update('value', 'claude-opus-9');
      update('ultraMode', true);
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Opus 9 · Ultra mode');
      expect(text(ultra())).toContain('Ultra mode');
      expect(mode(ultra())).toEqual(['true', true, 'For large coding tasks. Codex may share the work among helpers.']);
    });

    it('end their menus and keep them open', () => {
      const { trigger, effort, click, speed, ultra, open, update, fixture, calls, el } = render(models.slice(0, 1), 'claude-opus-9');
      update('agent', 'claude-code');
      update('fastMode', false);
      update('ultraMode', false);
      fixture.detectChanges();
      const last = (panel: string) => [...el.querySelectorAll(`#${panel} .gw-menu__item`)].at(-1);
      expect([last('model-menu'), last('model-effort')]).toEqual([speed(), ultra()]);
      click(trigger);
      click(speed());
      click(effort());
      click(ultra());
      expect(calls).toEqual([['fast', true], ['ultra', true]]);
      expect(open()).toEqual(['model-menu', 'model-effort']);
      // The switch shows what the page has taken.
      expect(ultra().getAttribute('aria-checked')).toBe('false');
      update('ultraMode', true);
      fixture.detectChanges();
      expect(ultra().getAttribute('aria-checked')).toBe('true');
      click(ultra());
      expect(calls.at(-1)).toEqual(['ultra', false]);
    });

    it('stay behind Effort for a model without levels, as long as it has an ultra mode', () => {
      const { trigger, effort, levels, ultra, at, click, update, fixture } = render(models, 'claude-opus-9');
      update('agent', 'claude-code');
      update('effortLevels', []);
      update('ultraMode', false);
      fixture.detectChanges();
      expect([text(effort()), levels()]).toEqual(['Effort', []]);
      click(trigger);
      click(effort());
      expect(at()).toBe(ultra());
      update('value', 'claude-sonnet-9');
      update('ultraMode', null);
      fixture.detectChanges();
      expect(effort()).toBeNull();
    });

    it('are left out for an account without either', () => {
      const { trigger, click, el } = render();
      click(trigger);
      expect(el.querySelector('[role="menuitemcheckbox"]')).toBeNull();
    });
  });

  describe('Cursor variants', () => {
    const slow = 'gemini-4-neon[context=300k,reasoning_effort=high]';
    const fast = 'gemini-4-neon[context=300k,reasoning_effort=high,fast=true]';

    it('lists one row for both speeds and resolves the exact variant', () => {
      const { fixture, trigger, summary, rows, found, row, effort, more, speed, mode, level, click, update, calls } = render([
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
      expect(text(row(slow).querySelector('.gw-menu__label'))).toBe('Gemini 4 Neon');
      expect(row(slow).title).toBe('Gemini 4 Neon (300k, High)');
      expect(row(slow).getAttribute('aria-checked')).toBe('true');
      expect([text(effort()), text(level('')), level('').getAttribute('aria-checked')]).toEqual(['Effort High', 'Default (High)', 'true']);
      expect(mode(speed())).toEqual(['false', true, 'Faster answers, more usage.']);
      click(speed());
      expect(calls.pop()).toEqual(['model', fast]);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      update('value', fast);
      fixture.detectChanges();
      expect(speed().getAttribute('aria-checked')).toBe('true');
      expect(summary()).toBe('Model and effort: Gemini 4 Neon · High · Fast');
      expect(rows()).toEqual([fast, 'composer-3[]']);
      click(effort());
      click(level('low'));
      expect(calls.splice(0)).toEqual([['effort', 'low']]);
      click(trigger);
      click(speed());
      expect(calls.pop()).toEqual(['model', slow]);
      click(more());
      expect(found()).toEqual(['composer-2[]']);
      click(row('composer-3[]'));
      update('value', 'composer-3[]');
      fixture.detectChanges();
      expect(mode(speed())).toEqual(['false', false, 'Not available for Composer 3.']);
    });

    it('shows the speed of a variant that comes at one speed only', () => {
      const { trigger, summary, speed, mode, click, update, fixture, calls } = render([{ id: fast, label: 'Gemini 4 Neon' }, { id: 'grok-5', label: 'Grok 5' }], fast);
      update('agent', 'cursor');
      update('fastMode', true);
      fixture.detectChanges();
      click(trigger);
      expect(mode(speed())).toEqual(['true', false, 'Not available for Gemini 4 Neon.']);
      click(speed());
      expect([summary(), calls]).toEqual(['Model and effort: Gemini 4 Neon · High · Fast', []]);
    });

    it('offers a fast variant in the search that only it answers', () => {
      const models = [fast, slow, 'composer-3[]', ...Array.from({ length: 12 }, (_, index) => `kimi-k${index + 1}`)].map(id => ({ id, label: id }));
      const { trigger, more, found, row, click, type, update, fixture } = render(models);
      update('agent', 'cursor');
      update('value', 'composer-3[]');
      fixture.detectChanges();
      click(trigger);
      click(more());
      type('neon fast');
      expect(found()).toEqual([fast]);
      expect(text(row(fast))).toBe('Gemini 4 Neon (300k, High, Fast)');
      type('kimi k1');
      expect(found()).toEqual(expect.arrayContaining(['kimi-k10']));
      update('value', fast);
      fixture.detectChanges();
      type('neon fast');
      expect(found()).toEqual([]);
    });

    it('names what tells a variant from the others of its model, and no more', () => {
      const variants = ['context=256k,reasoning_effort=high', 'context=256k,reasoning_effort=low', 'context=1m,reasoning_effort=high'];
      const { el, trigger, more, click, update, fixture } = render([
        ...variants.map(settings => ({ id: `grok-4.7[${settings}]`, label: 'Grok 4.7' })), { id: 'grok-5[context=256k]', label: 'Grok 5' },
      ]);
      update('agent', 'cursor');
      fixture.detectChanges();
      click(trigger);
      click(more());
      const names = [...el.querySelectorAll(':is(#model-models, #model-more) [role="menuitemradio"] .gw-menu__label')].map(text);
      expect(names.sort()).toEqual(['Default model', 'Grok 4.7 (1m)', 'Grok 4.7 (256k, High)', 'Grok 4.7 (256k, Low)', 'Grok 5']);
    });

    it('marks the saved selection after a catalog refresh and switches the matching effective variant', () => {
      const saved = 'grok-4.7[reasoning=high,context=256k,fast=false]';
      const equivalent = 'grok-4.7[context=256k,fast=false,reasoning=high]';
      const normal = 'grok-4.7[context=256k,reasoning=low,fast=false]';
      const quick = 'grok-4.7[fast=true,reasoning=low,context=256k]';
      const { el, fixture, trigger, summary, click, speed, update, calls } = render([{ id: equivalent, label: 'Super Grok' }], saved);
      update('agent', 'cursor');
      click(trigger);
      const selected = () => el.querySelector<HTMLElement>('#model-models [aria-checked="true"]')?.dataset['value'];
      expect(selected()).toBe(equivalent);
      expect(summary()).toContain('Super Grok · High');
      expect(speed()).toBeNull();
      update('options', [normal, quick].map(id => ({ id, label: 'Grok' })));
      update('effort', 'low');
      fixture.detectChanges();
      expect(selected()).toBe(saved);
      expect(summary()).toContain('· Low');
      expect(speed().getAttribute('aria-checked')).toBe('false');
      click(speed());
      expect(calls).toEqual([['model', quick]]);
    });
  });

  describe('models', () => {
    it('offers the newest available Astra, Sol, Terra and Luna and keeps older picks behind More models', () => {
      const ids = ['gpt-8.9-sol', 'gpt-7-luna', 'gpt-8.10-sol', 'gpt-8-astra', 'gpt-8-terra', 'gpt-8-mini', 'gpt-6-sol'];
      const models = ids.map(id => ({ id, label: id, favorite: id === 'gpt-8.9-sol' }));
      const { trigger, fixture, update, rows, row, found, more, click, calls } = render(models, ids[0]);
      update('agent', 'codex');
      fixture.detectChanges();
      expect(trigger.textContent).toContain(ids[0]);
      click(trigger);
      expect(rows()).toEqual(['', 'gpt-8-astra', 'gpt-8.10-sol', 'gpt-8-terra', 'gpt-7-luna', ids[0]]);
      expect(row(ids[0]).getAttribute('aria-checked')).toBe('true');
      click(more());
      expect(found()).toEqual(['gpt-8-mini', 'gpt-6-sol']);
      click(row('gpt-6-sol'));
      expect(calls).toEqual([['model', 'gpt-6-sol']]);
    });

    it('ranks Claude aliases by their displayed versions alongside pinned models', () => {
      const { trigger, fixture, update, rows, found, more, click } = render([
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
      click(more());
      expect(found()).toEqual(['claude-opus-6-9-20261001', 'sonnet', 'unrelated']);
    });

    it('orders the newest Cursor releases by family and keeps all the others behind More models', () => {
      const expected = [
        'grok-5.10', 'claude-fable-7-1', 'claude-opus-8', 'gpt-7.10-astra', 'gpt-7-sol',
        'gemini-5-neon', 'gemini-5.1-carbon', 'composer-4', 'deepseek-v5-flash',
      ];
      const older = [
        'gemini-5-hydrogen', 'gpt-7.9-astra', 'grok-5.9', 'gemini-5-carbon', 'gpt-6.9-sol',
        'claude-fable-6-12', 'claude-opus-7-9', 'gemini-4-neon', 'kimi-k4', 'grok-5.10[fast=true]', 'grok-5.8',
      ];
      const { trigger, fixture, update, rows, found, more, click, type } = render(
        older.concat([...expected].reverse()).map(id => ({ id, label: id })),
      );
      update('agent', 'cursor');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['', ...expected]);
      click(more());
      expect(found()).toEqual(older);
      type('hydrogen');
      expect([rows(), found()]).toEqual([['', ...expected], ['gemini-5-hydrogen']]);
    });

    it('offers one Cursor variant per family and uses preferences within the newest version', () => {
      const { trigger, fixture, update, rows, found, more, click } = render([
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
      click(more());
      expect(found()).toEqual(['auto', 'composer-2', 'claude-4.6-sonnet-high', 'claude-sonnet-5-5-medium']);
    });

    it('shows the model the account uses by default under its own name and picks it by its id', () => {
      const { trigger, summary, rows, found, row, more, click, update, fixture, calls } = render();
      update('defaultModel', 'run-large');
      update('effort', 'high');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Large · High');
      click(trigger);
      expect(rows()).toEqual(['run-large', 'run-deep']);
      expect(row('run-large').getAttribute('aria-checked')).toBe('true');
      click(row('run-large'));
      expect(calls).toEqual([['model', 'run-large']]);
      update('value', 'run-deep');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['run-large', 'run-deep']);
      click(more());
      expect(found()).toEqual(['run-fast', 'run-balanced', 'run-small']);
    });

    it('keeps the default among the newest models of its provider, and offers Default while nobody names it', () => {
      const models = [{ id: 'opus', label: 'Opus 6' }, { id: 'sonnet', label: 'Sonnet 6' }, { id: 'claude-opus-5', label: 'Opus 5' }];
      const { trigger, summary, rows, click, update, fixture } = render(models);
      update('agent', 'claude-code');
      update('defaultModel', 'sonnet');
      fixture.detectChanges();
      click(trigger);
      expect(rows()).toEqual(['opus', 'sonnet']);
      expect(summary()).toBe('Model: Sonnet 6');
      update('defaultModel', 'withdrawn');
      fixture.detectChanges();
      expect(rows()).toEqual(['', 'opus', 'sonnet']);
      expect(summary()).toBe('Model: Default model');
      update('effort', 'low');
      fixture.detectChanges();
      expect(summary()).toBe('Model and effort: Default model · Low');
    });

    it('collapses unranked catalogs for other agents and respects an explicitly empty favorites list', () => {
      const unranked = options.map(({ id, label }) => ({ id, label }));
      const { trigger, rows, found, more, open, click, update, fixture } = render(unranked);
      click(trigger);
      expect(rows()).toEqual(['', 'run-fast', 'run-deep', 'run-balanced']);
      click(more());
      update('options', unranked.map(model => ({ ...model, favorite: false })));
      fixture.detectChanges();
      expect(rows()).toEqual(['']);
      expect([open(), found()]).toEqual([['model-menu', 'model-more'], options.map(option => option.id)]);
    });

    it('keeps a chosen model and its levels at hand while the catalog loads and when it stays empty', () => {
      const { trigger, menu, effort, click, fixture, row, rows, update, level, calls } = render([], 'saved-model');
      const status = () => text(menu.querySelector('[role="status"]'));
      update('loading', true);
      fixture.detectChanges();
      expect(trigger.textContent).toContain('saved-model');
      expect(trigger.getAttribute('aria-busy')).toBeNull();
      expect(trigger.querySelector('.gw-spinner')).toBeNull();
      click(trigger);
      expect(status()).toBe('Loading models…');
      update('loading', false);
      update('note', 'The account did not offer models.');
      fixture.detectChanges();
      expect(status()).toBe('The account did not offer models.');
      expect(rows()).toEqual(['', 'saved-model']);
      click(effort());
      click(level('high'));
      click(trigger);
      click(row(''));
      expect(calls).toEqual([['effort', 'high'], ['model', '']]);
    });

    it('offers a withdrawn model of a running conversation, but not of a strict catalog', () => {
      const { trigger, click, row, rows, update, fixture } = render(options, 'withdrawn');
      click(trigger);
      expect(rows()).toEqual(['', 'run-deep', 'withdrawn']);
      expect(row('withdrawn').getAttribute('aria-checked')).toBe('true');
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
      const { trigger, menu, click, fixture, update } = render(options, 'run-deep');
      const status = () => text(menu.querySelector('[role="status"]'));
      expect(trigger.hasAttribute('title')).toBe(false);
      update('hint', 'Changes apply after this turn');
      update('note', 'The account did not answer.');
      update('loading', true);
      fixture.detectChanges();
      expect(trigger.title).toBe('Changes apply after this turn');
      click(trigger);
      expect(status()).toBeUndefined();
      update('loading', false);
      fixture.detectChanges();
      expect(status()).toBe('The account did not answer.');
    });
  });
});
