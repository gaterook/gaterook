import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AssistStore, type AssistView } from '../assist/assist-store';
import { workspaceIcons } from '../icons';
import { LabelMenu } from './label-menu';

const options = (...names: string[]) => names.map((name) => ({ id: name, name }));

/** The menu of a form that keeps what the person marks. */
function menu(inputs: { options: ReturnType<typeof options>; chosen?: string[]; open?: boolean }) {
  const fixture = TestBed.createComponent(LabelMenu);
  document.body.append(fixture.nativeElement);
  const set = (name: string, value: unknown) => fixture.componentRef.setInput(name, value);
  for (const [name, value] of Object.entries({ chosen: [], ...inputs })) set(name, value);
  const sent: string[][] = [];
  fixture.componentInstance.changed.subscribe((labels) => {
    sent.push(labels);
    set('chosen', labels);
  });
  fixture.detectChanges();
  const host: HTMLElement = fixture.nativeElement;
  const [trigger, field] = [host.querySelector('button')!, host.querySelector('input')!];
  const act = (what: () => void) => {
    what();
    fixture.detectChanges();
  };
  return {
    sent,
    rows: () => [...host.querySelectorAll('[role="option"]')].map((row) => row.textContent!.replace(/\s+/g, ' ').trim()),
    marked: () => [...host.querySelectorAll('[aria-selected="true"]')].map((row) => row.getAttribute('data-value')),
    cursor: () => host.querySelector('[data-cursor]')?.getAttribute('data-value'),
    text: () => host.querySelector('#value-labels')!.textContent,
    note: () => host.querySelector('.gw-menu__note')!.textContent,
    shown: () => !host.querySelector<HTMLElement>('#ticket-labels')!.hidden,
    toggle: () => act(() => trigger.click()),
    press: (value: string) => act(() => host.querySelector<HTMLElement>(`[data-value="${value}"]`)!.click()),
    type: (value: string) =>
      act(() => {
        field.value = value;
        field.dispatchEvent(new Event('input'));
      }),
    key: (key: string) => act(() => field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))),
    field,
  };
}
const assist = (view?: Partial<AssistView>) => TestBed.inject(AssistStore).view.set(view as AssistView | undefined);

describe('The labels of a ticket', () => {
  beforeEach(() => TestBed.configureTestingModule({ providers: [workspaceIcons()] }));
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
  });

  it('marks several of them without a row that moves under the pointer', () => {
    const m = menu({ options: options('web', 'api', 'Mobile'), chosen: ['web'], open: true });
    expect(m.text()).toBe('web');
    m.toggle();
    expect(m.rows()).toEqual(['web', 'api', 'Mobile']);
    m.press('Mobile');
    m.press('web');
    expect([m.shown(), m.rows(), m.marked(), m.text()]).toEqual([true, ['web', 'api', 'Mobile'], ['Mobile'], 'Mobile']);
    m.toggle();
    m.toggle();
    expect(m.rows()).toEqual(['Mobile', 'api', 'web']);
  });

  it('finds a label with the keyboard, and the next one is typed from the start', () => {
    const m = menu({ options: options('needs-review', 'needs-design', 'web'), open: true });
    m.toggle();
    m.type('needs REV');
    expect([m.rows(), m.cursor()]).toEqual([['needs-review', 'Add “needs-REV”'], 'needs-review']);
    m.key('Enter');
    expect([m.sent, m.shown(), m.field.value]).toEqual([[['needs-review']], true, '']);
    m.key('ArrowUp');
    expect(m.cursor()).toBe('web');
    m.key('Enter');
    expect(m.text()).toBe('needs-review, web');
  });

  it('adds a new one as a single word, but no second spelling of one that is there', () => {
    const m = menu({ options: options('Checkout'), open: true });
    m.toggle();
    m.type('checkout');
    expect(m.rows()).toEqual(['Checkout']);
    m.type('  on   hold ');
    expect(m.rows()).toEqual(['Add “on-hold”']);
    m.key('Enter');
    // It stands among the others from then on, and can go again.
    expect([m.sent, m.rows(), m.marked()]).toEqual([[['on-hold']], ['on-hold', 'Checkout'], ['on-hold']]);
    m.press('on-hold');
    expect([m.rows(), m.text()]).toEqual([['on-hold', 'Checkout'], 'None']);
  });

  it('offers only what the tracker has where it takes no new ones', () => {
    assist({ ready: true, on: true, level: 'autopilot', source: 'label' });
    const m = menu({ options: options('bug') });
    m.toggle();
    expect(m.rows()).toEqual(['bug']);
    m.type('autopilot');
    expect([m.rows(), m.note()]).toEqual([[], 'No matching labels']);
    m.key('Enter');
    expect(m.sent).toEqual([]);
  });

  it('offers the label for Autopilot while the person marks its tickets, also before its first use', () => {
    const m = menu({ options: options('api', 'web'), chosen: ['web'], open: true });
    m.toggle();
    expect(m.rows()).toEqual(['web', 'api']);
    for (const [view, there] of [
      [{ ready: true, on: false, level: 'autopilot', source: 'label' }, true],
      [{ ready: true, on: true, level: 'autopilot', source: 'mine' }, false],
      [{ ready: true, on: true, level: 'merge', source: 'label' }, false],
      [{ ready: false, on: false, level: 'autopilot', source: 'label' }, false],
    ] as const) {
      assist(view);
      m.type('');
      expect(m.rows()).toEqual(there ? ['web', 'autopilot For Autopilot', 'api'] : ['web', 'api']);
    }
  });

  it('shows a hundred at once and says how to find the others', () => {
    const m = menu({ options: options(...Array.from({ length: 130 }, (_, i) => 'label-' + String(i).padStart(3, '0'))), open: true });
    m.toggle();
    expect([m.rows().length, m.note()]).toEqual([100, 'Type to find more']);
    m.type('129');
    expect([m.rows(), m.note()]).toEqual([['label-129', 'Add “129”'], '']);
  });
});
