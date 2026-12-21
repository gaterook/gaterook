import { TestBed } from '@angular/core/testing';
import type { AgentModelOption } from '../../core/api/development.api';
import { provideKitIcons } from '../../kit/icons';
import { GwModelPicker } from './model-picker';

const options: readonly AgentModelOption[] = [
  { id: 'run-fast', label: 'Fast' },
  { id: 'run-deep', label: 'Deep', favorite: true },
  { id: 'run-balanced', label: 'Balanced' },
  { id: 'run-small', label: 'Small' },
  { id: 'run-large', label: 'Large' },
];

function render(models = options, selected = '') {
  TestBed.configureTestingModule({ providers: [provideKitIcons()] });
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
  const field = el.querySelector<HTMLInputElement>('[role="combobox"]')!;
  const rows = () => [...el.querySelectorAll<HTMLElement>('[role="option"]')].map(row => row.dataset['value']);
  const others = () => el.querySelector<HTMLButtonElement>('button.other-models');
  const click = (button: HTMLElement) => { button.click(); fixture.detectChanges(); };
  const type = (text: string) => {
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
  };
  const key = (element: HTMLElement, key: string) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    fixture.detectChanges();
  };
  const picked = vi.fn();
  fixture.componentInstance.picked.subscribe(picked);
  return { fixture, el, trigger, field, rows, others, click, type, key, update, picked };
}

describe('Account model picker', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('opens Effort from the model list and restores focus on Back or selection', () => {
    const { fixture, trigger, el, update, click, key, picked } = render(options, 'run-deep');
    update('effort', 'high');
    const efforts = vi.fn();
    fixture.componentInstance.effortPicked.subscribe(efforts);
    fixture.detectChanges();
    expect(trigger.textContent).toContain('Deep');
    expect(trigger.textContent).toContain('High');
    click(trigger);
    const entry = el.querySelector<HTMLButtonElement>('[aria-controls="model-effort"]')!;
    key(entry, 'ArrowRight');
    const panel = el.querySelector<HTMLElement>('#model-effort')!;
    expect(panel.querySelector('[aria-selected="true"]')).toBe(document.activeElement);
    expect(document.activeElement?.textContent).toContain('High');
    key(document.activeElement as HTMLElement, 'ArrowLeft');
    expect(document.activeElement).toBe(entry);
    expect(entry.getAttribute('aria-expanded')).toBe('false');
    click(entry);
    click(el.querySelector<HTMLElement>('#model-effort [data-value="xhigh"]')!);
    expect(efforts).toHaveBeenCalledWith('xhigh');
    expect(picked).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    update('effort', 'xhigh');
    fixture.detectChanges();
    expect(trigger.textContent).toContain('Extra high');
  });

  it('navigates from the models through Fast to Effort and keeps the submenu’s arrow keys within its own panel', () => {
    const { fixture, trigger, el, update, click, key, picked } = render(options, 'run-deep');
    const fastPicked = vi.fn();
    fixture.componentInstance.fastPicked.subscribe(fastPicked);
    update('agent', 'codex');
    update('fastMode', false);
    update('ultraMode', true);
    click(trigger);
    const lastModel = el.querySelector<HTMLElement>('#model-options [role="option"]:last-child')!;
    const speed = el.querySelector<HTMLInputElement>('.picker-main [role="switch"]')!;
    const entry = el.querySelector<HTMLButtonElement>('[aria-controls="model-effort"]')!;
    lastModel.focus();
    key(lastModel, 'ArrowDown');
    expect(document.activeElement).toBe(speed);
    key(speed, 'ArrowDown');
    expect(document.activeElement).toBe(entry);
    key(entry, 'ArrowUp');
    expect(document.activeElement).toBe(speed);
    speed.labels![0].click();
    expect(fastPicked).toHaveBeenCalledExactlyOnceWith(true);
    expect(picked).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    key(entry, 'ArrowRight');
    const ultra = el.querySelector<HTMLInputElement>('#model-effort [role="switch"]')!;
    key(document.activeElement as HTMLElement, 'End');
    expect(document.activeElement).toBe(ultra);
    key(ultra, 'ArrowDown');
    expect(document.activeElement).toBe(el.querySelector('#model-effort [role="option"]'));
    key(document.activeElement as HTMLElement, 'Escape');
    expect(document.activeElement).toBe(entry);
  });

  it('returns to the model list when the Back button is clicked and removed from the document', () => {
    const { trigger, el, click, picked } = render();
    click(trigger);
    const entry = el.querySelector<HTMLButtonElement>('[aria-controls="model-effort"]')!;
    click(entry);
    click(el.querySelector<HTMLButtonElement>('#model-effort .effort-back')!);
    expect(el.querySelector('#model-effort')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(entry);
    click(el.querySelector<HTMLElement>('#model-options [data-value="run-deep"]')!);
    expect(picked).toHaveBeenCalledWith('run-deep');
  });

  it('switches Cursor Fast mode with the exact offered variant while displaying a short model name', () => {
    const slow = 'gemini-4-neon[context=300k,reasoning_effort=high]';
    const fast = 'gemini-4-neon[context=300k,reasoning_effort=high,fast=true]';
    const { fixture, trigger, el, update, click, picked } = render([{ id: slow, label: slow }, { id: fast, label: fast }]);
    update('agent', 'cursor');
    update('defaultModel', slow);
    click(trigger);
    expect(trigger.querySelector('.effort-value')?.textContent).toBe('High');
    expect(el.querySelector('#model-effort')).toBeNull();
    const toggle = el.querySelector<HTMLInputElement>('.picker-main [role="switch"]')!;
    expect(toggle.labels?.[0].textContent).toContain('Fast mode');
    expect(toggle.checked).toBe(false);
    click(toggle);
    expect(picked).toHaveBeenCalledWith(fast);
    update('value', fast);
    fixture.detectChanges();
    expect(toggle.checked).toBe(true);
    expect(trigger.textContent).not.toContain('reasoning_effort');
    click(toggle);
    expect(picked).toHaveBeenLastCalledWith(slow);
    click(el.querySelector<HTMLElement>('[aria-controls="model-effort"]')!);
    expect(el.querySelector('#model-effort [aria-selected="true"]')?.textContent).toContain('Default (High)');
    expect(el.querySelector('#model-effort [role="switch"]')).toBeNull();
  });

  it('marks the saved Cursor selection after a catalog refresh and switches the matching effective variant', () => {
    const saved = 'grok-4.7[reasoning=high,context=256k,fast=false]';
    const equivalent = 'grok-4.7[context=256k,fast=false,reasoning=high]';
    const normal = 'grok-4.7[context=256k,reasoning=low,fast=false]';
    const fast = 'grok-4.7[fast=true,reasoning=low,context=256k]';
    const { el, fixture, trigger, click, update, picked } = render([{ id: equivalent, label: 'Super Grok' }], saved);
    update('agent', 'cursor');
    click(trigger);
    const selected = () => el.querySelector<HTMLElement>('#model-options [aria-selected="true"]');
    expect(selected()?.dataset['value']).toBe(equivalent);
    expect(trigger.textContent).toContain('Super Grok');
    expect(trigger.textContent).toContain('High');
    update('options', [normal, fast].map(id => ({ id, label: 'Grok' })));
    update('effort', 'low');
    fixture.detectChanges();
    expect(selected()?.dataset['value']).toBe(saved);
    expect(trigger.querySelector('.effort-value')?.textContent).toBe('Low');
    const speed = el.querySelector<HTMLInputElement>('.picker-main [role="switch"]')!;
    expect(speed.checked).toBe(false);
    click(speed);
    expect(picked).toHaveBeenCalledWith(fast);
  });

  it('closes both panels when the conversation changes on the same account', () => {
    const { fixture, trigger, el, update, click } = render(options);
    update('contextId', 'first/0');
    click(trigger);
    click(el.querySelector<HTMLElement>('[aria-controls="model-effort"]')!);
    update('contextId', 'second/0');
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('#model-effort')).toBeNull();
    click(trigger);
    expect(el.querySelector('[aria-controls="model-effort"]')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('offers the newest available Astra, Sol, Terra and Luna and keeps older picks searchable', () => {
    const ids = ['gpt-8.9-sol', 'gpt-7-luna', 'gpt-8.10-sol', 'gpt-8-astra', 'gpt-8-terra', 'gpt-8-mini'];
    const models = ids.map(id => ({ id, label: id, favorite: id === 'gpt-8.9-sol' }));
    const { trigger, el, fixture, update, rows, others, click, type, key, field, picked } = render(models, ids[0]);
    update('agent', 'codex');
    update('recentIds', [ids[0]]);
    fixture.detectChanges();

    const expected = ['gpt-8-astra', 'gpt-8.10-sol', 'gpt-8-terra', 'gpt-7-luna'];
    const shortcuts = () => [...el.querySelectorAll<HTMLElement>('[aria-label="Latest models"] button')];
    expect(shortcuts().map(button => button.dataset['value'])).toEqual(expected);
    expect(trigger.textContent).toContain(ids[0]);
    click(trigger);
    expect(rows()).toEqual(['', ...expected, ids[0]]);
    click(others()!);
    expect(rows()).toEqual(['', ...expected, ids[0], 'gpt-8-mini']);
    expect(el.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(ids[0]);
    type('8.9');
    key(field, 'Enter');
    expect(picked).toHaveBeenCalledWith(ids[0]);

    update('options', [{ id: 'gpt-9-sol', label: 'Sol 9' }]);
    fixture.detectChanges();
    expect(shortcuts().map(button => button.textContent?.trim())).toEqual(['Sol 9']);
    click(shortcuts()[0]);
    expect(picked).toHaveBeenLastCalledWith('gpt-9-sol');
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

  it('orders the newest Cursor releases by family and keeps all other models in search and Other models', () => {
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
    type('hydrogen');
    expect(rows()).toEqual(['gemini-5-hydrogen']);
    type('');
    click(others()!);
    expect(rows()).toEqual(['', ...expected, ...more]);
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

  it('shows favorites, Default and the current selection first, and reveals other models on demand', () => {
    const { trigger, el, field, rows, others, click, picked } = render(options, 'run-large');
    click(trigger);
    expect(document.activeElement).toBe(field);
    expect(rows()).toEqual(['', 'run-deep', 'run-large']);
    expect(el.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain('Large');
    expect(others()?.getAttribute('aria-expanded')).toBe('false');
    click(others()!);
    expect(others()?.getAttribute('aria-expanded')).toBe('true');
    expect(rows()).toEqual(['', 'run-deep', 'run-large', 'run-fast', 'run-balanced', 'run-small']);
    expect(el.querySelector('#' + field.getAttribute('aria-activedescendant'))?.textContent).toContain('Fast');
    click(el.querySelector<HTMLElement>('[data-value="run-small"]')!);
    expect(picked).toHaveBeenCalledWith('run-small');
    expect(document.activeElement).toBe(trigger);
    click(trigger);
    expect(others()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('searches every label and id and supports keyboard selection, dismissal and no results', () => {
    const { trigger, field, key, type, rows, others, el, picked } = render();
    key(trigger, 'ArrowDown');
    type('  RUN-BA ');
    expect(rows()).toEqual(['run-balanced']);
    expect(others()).toBeNull();
    key(field, 'Enter');
    expect(picked).toHaveBeenCalledWith('run-balanced');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    key(trigger, 'ArrowUp');
    type('zzz');
    expect(rows()).toEqual([]);
    expect(el.textContent).toContain('No matching models.');
    key(field, 'Enter');
    expect(picked).toHaveBeenCalledTimes(1);
    type('');
    key(field, 'ArrowDown');
    expect(field.getAttribute('aria-activedescendant')).toBe('model-option-1');
    key(field, 'Escape');
    expect(document.activeElement).toBe(trigger);
    expect(picked).toHaveBeenCalledTimes(1);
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
    expect(field.value).toBe('');
    expect(others()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toEqual(['']);
  });

  it('offers up to three available, distinct recent models directly under the closed field', () => {
    const { el, trigger, fixture, update, click, picked } = render(options, 'run-small');
    const recent = () => [...el.querySelectorAll<HTMLButtonElement>('[aria-label="Recently used models"] button')];
    expect(recent()).toEqual([]);
    update('recentIds', ['missing', 'run-large', 'run-large', 'run-small', '', 'run-deep']);
    fixture.detectChanges();
    expect(recent().map(button => button.textContent?.trim())).toEqual(['Large', 'Small', 'Default']);
    expect(recent().every(button => button.type === 'button' && !button.closest('[hidden]'))).toBe(true);
    expect(recent()[1].getAttribute('aria-pressed')).toBe('true');
    click(recent()[2]);
    expect(picked).toHaveBeenCalledWith('');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    update('recentIds', []);
    fixture.detectChanges();
    expect(el.querySelector('[aria-label="Recently used models"]')).toBeNull();
  });

  it('offers compact shortcuts inside the popup and searches each model once', () => {
    const { el, fixture, trigger, update, click, picked, type, rows } = render();
    update('compact', true);
    update('recentIds', ['run-large', 'run-deep']);
    fixture.detectChanges();
    const recent = () => el.querySelector<HTMLElement>('[aria-label="Recently used models"]');
    expect(recent()?.closest('[hidden]')).toBe(el.querySelector('[role="dialog"]'));
    click(trigger);
    expect(rows()).toEqual(['', 'run-deep']);
    type('large');
    expect(recent()).toBeNull();
    expect(rows()).toEqual(['run-large']);
    type('');
    const shortcut = recent()!.querySelector<HTMLButtonElement>('button')!;
    expect(shortcut.type).toBe('button');
    click(shortcut);
    expect(picked).toHaveBeenCalledExactlyOnceWith('run-large');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps a chosen model visible without a loading indicator and offers Default during an error', () => {
    const { trigger, el, click, fixture, rows, update, picked } = render([], 'saved-model');
    update('compact', true);
    update('loading', true);
    fixture.detectChanges();
    expect(trigger.textContent).toContain('saved-model');
    expect(trigger.getAttribute('aria-busy')).toBeNull();
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    expect(trigger.querySelector('svg[lucideIcon="sparkles"]')).not.toBeNull();
    click(trigger);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Loading models');
    update('loading', false);
    update('note', 'The account did not offer models.');
    fixture.detectChanges();
    expect(trigger.querySelector('.gw-spinner')).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('The account did not offer models.');
    expect(rows()).toEqual(['']);
    click(el.querySelector<HTMLElement>('[data-value=""]')!);
    expect(picked).toHaveBeenCalledWith('');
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
});
