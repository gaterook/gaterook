import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import type { AppAsked, Question } from '../model';
import { AppRequest } from './app-request';
import { AppPane, AppWindow } from './app-window';
import { Computer, pointerPlace, type AppInUse, type ComputerState } from './computer';
import { ComputerSettings } from './computer-settings';

type Listener = (news: object) => void;
const both = { control: true, screen: true };
const place = { width: 800, height: 600, left: 0, top: 0, across: 1, down: 1 };

describe('Apps that agents use', () => {
  let app: AppInUse | null;
  let permissions: typeof both;
  let refuse: string;
  let tell: Listener;
  const call = vi.fn(async (action: string, _data: object): Promise<object> => {
    if (refuse) return { error: refuse };
    if (action === 'state') return { value: { app, permissions } };
    if (action === 'permissions') permissions = both;
    return { value: ['question', 'permissions'].includes(action) ? permissions : null };
  });
  const calls = (action: string) => call.mock.calls.filter(([name]) => name === action).map(([, data]) => data);

  beforeEach(() => {
    app = null;
    permissions = both;
    refuse = '';
    call.mockClear();
    vi.stubGlobal('workspaceComputer', call);
    vi.stubGlobal('onWorkspaceComputer', (listener: Listener) => {
      tell = listener;
      return () => undefined;
    });
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('request', () => {
    const editor: AppAsked = { name: 'TextEdit', bundleId: 'com.apple.TextEdit', level: 'full' };
    async function ask(apps: AppAsked[], fields: Partial<Question> = {}) {
      vi.useFakeTimers();
      const f = TestBed.createComponent(AppRequest);
      const question = { id: 'apps', title: 'Use it?', options: ['Deny', 'Allow for run', 'Always allow'], reason: 'I check the report.', apps, ...fields };
      f.componentRef.setInput('question', question);
      f.componentRef.setInput('runId', 'run');
      f.componentRef.setInput('agent', 'Codex');
      const answered = vi.fn();
      f.componentInstance.answered.subscribe(answered);
      const draw = async (ms = 0) => {
        f.detectChanges();
        await vi.advanceTimersByTimeAsync(ms);
        f.detectChanges();
      };
      await draw();
      const el = f.nativeElement as HTMLElement;
      const button = (label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
      return { f, el, draw, button, answered, text: () => el.textContent!.replace(/\s+/g, ' ') };
    }

    it('says who asks, for which apps, what they could do there and why', async () => {
      const { text, el, button } = await ask([
        editor,
        { name: 'Terminal', level: 'click', kind: 'commands' },
        { name: 'Viewer <b>', level: 'view', unsigned: true, path: '/Users/example/Viewer.app' },
      ]);
      expect(text()).toContain('Allow Codex to use 3 apps?');
      expect(text()).toContain('Codex: “I check the report.”');
      expect(text()).toContain('TextEdit Can look, click and type');
      expect(text()).toContain('Can look, click and scroll. It runs commands, so nothing is typed there');
      expect(text()).toContain('Viewer <b> Can only look at its windows');
      expect(text()).toContain('No known developer has signed it, so it is allowed for this run only /Users/example/Viewer.app');
      expect(el.querySelector('b')).toBeNull();
      // The desktop takes only a press on the button that names this question, this run and the answer.
      expect(el.id).toBe('app-access');
      expect({ ...button('Always allow').dataset }).toEqual({ appAnswer: 'always', questionId: 'apps', runId: 'run' });
      expect({ ...button('Allow for run').dataset }).toEqual({ appAnswer: 'run', questionId: 'apps', runId: 'run' });
    });

    it('shows which of several apps with one name it is', async () => {
      const { text } = await ask([{ ...editor, name: 'GateRook', path: '/Applications/GateRook.app' }]);
      expect(text()).toContain('GateRook Can look, click and type /Applications/GateRook.app');
      expect(text()).not.toContain('No known developer');
    });

    it('tells a second copy of GateRook from the window in front of the person', async () => {
      const { text } = await ask([
        { name: 'GateRook', level: 'full', kind: 'agents', unsigned: true, path: '/Users/example/build/GateRook.app', copy: true },
      ]);
      expect(text()).toContain('Allow Codex to use a second copy of GateRook?');
      expect(text()).toContain('It has data of its own, and this window stays yours');
      expect(text()).toContain('It acts with your accounts, and Codex can give it orders');
      // GateRook starts its own build, so neither its place nor its missing signature tells the person anything.
      expect(text()).not.toContain('No known developer');
      expect(text()).not.toContain('/Users/example');
    });

    it('says what an agent can do on the page of this GateRook, which needs nothing of macOS', async () => {
      permissions = { control: false, screen: false };
      const { text, button, draw } = await ask([{ name: 'GateRook', level: 'full', page: true }], { options: ['Deny', 'Allow for run'] });
      await draw(800);
      expect(text()).toContain('Allow Codex to use this GateRook?');
      expect(text()).toContain('It opens in Browser with your accounts, tasks and chats. This window stays yours');
      expect(text()).toContain('Codex asks before it changes a ticket. It can’t send messages, answer, merge, delete or change settings');
      expect(text()).toContain('Codex and its model provider see what is on this page.');
      expect(text()).not.toMatch(/macOS|Can look, click and type|Always allow/);
      expect({ ...button('Allow for run').dataset }).toEqual({ appAnswer: 'run', questionId: 'apps', runId: 'run' });
    });

    it('takes no press that was meant for what was there before', async () => {
      const { button, draw, answered } = await ask([editor]);
      expect(calls('question')).toEqual([{ runId: 'run', question: 'apps' }]);
      button('Allow for run').click();
      await draw(740);
      button('Allow for run').click();
      expect(calls('answer')).toEqual([]);
      await draw(20);
      button('Allow for run').click();
      button('Allow for run').click();
      await draw();
      expect(calls('answer')).toEqual([{ runId: 'run', question: 'apps', choice: 'run' }]);
      expect(answered).toHaveBeenCalledTimes(1);
    });

    it('leads to macOS first when it does not allow this yet', async () => {
      permissions = { control: false, screen: true };
      const { button, draw, text } = await ask([editor]);
      await draw(800);
      expect(text()).toContain('Turn on Window control for GateRook');
      expect(button('Allow for run')).toBeUndefined();
      expect(button('Always allow')).toBeUndefined();
      expect(button('Deny').disabled).toBe(false);
      button('Review permissions').click();
      await draw();
      expect(button('Allow for run').disabled).toBe(false);
      expect(calls('answer')).toEqual([]);
    });

    it('offers to allow for good only what the core offers, and says when an answer was not taken', async () => {
      const { button, draw, text, answered } = await ask([editor], { options: ['Deny', 'Allow for run'] });
      expect(button('Always allow')).toBeUndefined();
      await draw(800);
      refuse = 'STALE';
      button('Deny').click();
      await draw();
      expect(text()).toContain('The agent no longer waits for this answer.');
      expect(answered).not.toHaveBeenCalled();
      refuse = '';
      button('Deny').click();
      await draw();
      expect(calls('answer').at(-1)).toEqual({ runId: 'run', question: 'apps', choice: 'deny' });
      expect(answered).toHaveBeenCalledTimes(1);
    });
  });

  describe('window', () => {
    async function show(type: typeof AppWindow | typeof AppPane, runId = 'run') {
      const f = TestBed.createComponent<AppWindow | AppPane>(type);
      f.componentRef.setInput('runId', runId);
      if (type === AppPane) f.componentRef.setInput('agent', 'Codex');
      const draw = async () => {
        f.detectChanges();
        await Promise.resolve();
        await f.whenStable();
        f.detectChanges();
      };
      await draw();
      return { f, draw, el: f.nativeElement as HTMLElement };
    }

    it('shows the icon of the app, and says when its window was closed until the turn is over', async () => {
      const { el, draw } = await show(AppWindow);
      const labels = () => [...el.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
      const notes = { name: 'TextEdit', title: 'Notes', window: 7 };
      tell({ run: 'run', app: notes });
      await draw();
      const mark = () => el.querySelector('.studio-preview-mark')!;
      expect(mark().querySelector('img')).toBeNull();
      expect(mark().querySelector('svg')).toBeTruthy();
      tell({ run: 'run', frame: 'BBBB', place });
      tell({ run: 'run', app: { ...notes, icon: 'data:image/png;base64,ICON' } });
      await draw();
      expect(mark().querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,ICON');
      const picture = () => el.querySelector('.studio-preview-picture > img');
      expect(picture()!.getAttribute('src')).toContain('BBBB');
      expect(labels()).toEqual(['Stop access', 'Show window', 'Show beside the chat']);
      tell({ run: 'run', app: null, closed: true });
      await draw();
      const card = el.querySelector('section')!;
      expect(card.textContent).toContain('Window closed');
      expect(card.hasAttribute('data-past')).toBe(true);
      expect(card.classList).not.toContain('gw-card--interactive');
      expect(picture()!.getAttribute('src')).toContain('BBBB');
      // The access to the app outlives its window.
      expect(labels()).toEqual(['Stop access']);
      // Coming back to GateRook asks the desktop again, which knows of no window any more.
      window.dispatchEvent(new Event('focus'));
      await draw();
      expect(el.querySelector('section')).toBeTruthy();
      expect(TestBed.inject(Computer).app('run')).toBeNull();
      tell({ run: 'run', app: { ...notes, window: 8 } });
      await draw();
      expect(picture()).toBeNull();
      expect(labels()).toHaveLength(3);
      tell({ run: 'run', app: null, closed: true });
      tell({ run: 'run', app: null });
      await draw();
      expect(el.querySelector('section')).toBeNull();
    });

    it('shows the live picture and the pointer of its own run, until the agent lets go of the window', async () => {
      const { el, draw } = await show(AppWindow);
      expect(el.querySelector('section')).toBeNull();
      tell({ run: 'run', app: { name: 'TextEdit', title: 'Notes', window: 7 } });
      await draw();
      expect(el.querySelector('h2')!.textContent).toContain('TextEdit');
      expect(el.querySelector('img')).toBeNull();
      tell({ run: 'other', frame: 'AAAA', place });
      await draw();
      expect(el.querySelector('img')).toBeNull();
      tell({ run: 'run', frame: 'BBBB', place });
      tell({ run: 'run', pointer: { x: 0.25, y: 0.5, words: 'Clicking' } });
      await draw();
      expect(el.querySelector('img')!.getAttribute('src')).toBe('data:image/jpeg;base64,BBBB');
      expect(el.querySelector('p')!.textContent).toBe('Live · Notes');
      // Only the large picture has room for the pointer.
      expect(el.querySelector('.studio-app-pointer')).toBeNull();
      const pane = await show(AppPane);
      const pointer = pane.el.querySelector<HTMLElement>('.studio-app-pointer')!;
      expect(pointer.textContent).toBe('Clicking');
      expect(pointer.style.getPropertyValue('inset-inline-start')).toBe('25%');
      pane.f.destroy();
      // Another window has nothing of the one before.
      tell({ run: 'run', app: { name: 'TextEdit', title: 'Second', window: 8 } });
      await draw();
      expect(el.querySelector('img')).toBeNull();
      tell({ run: 'run', app: null });
      await draw();
      expect(el.querySelector('section')).toBeNull();
    });

    it('keeps nothing of a run whose page was closed', async () => {
      app = { name: 'TextEdit', title: 'Notes', window: 7 };
      const { f } = await show(AppWindow);
      const computer = TestBed.inject(Computer);
      expect(computer.app('run')).toBeTruthy();
      f.destroy();
      expect(computer.app('run')).toBeNull();
      app = null;
      const again = await show(AppWindow);
      expect(again.el.querySelector('section')).toBeNull();
    });

    it('takes no old answer over newer news', async () => {
      let answer!: (value: object) => void;
      call.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const { el, draw } = await show(AppWindow);
      tell({ run: 'run', app: { name: 'Preview', title: '', window: 9 } });
      answer({ value: { app: null, permissions } });
      await draw();
      expect(el.textContent).toContain('Preview');
    });

    it('brings the window to the front, ends the access and moves beside the chat', async () => {
      app = { name: 'TextEdit', title: 'Notes', window: 7 };
      const { f, el, draw } = await show(AppWindow);
      const press = async (label: string) => {
        const all = [...el.querySelectorAll('button')];
        all.find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === label)!.click();
        await draw();
      };
      await press('Show window');
      expect(calls('front')).toEqual([{ runId: 'run' }]);
      refuse = 'STALE';
      await press('Show window');
      expect(el.querySelector('[role=alert]')!.textContent).toContain('could not show this window');
      refuse = '';
      const computer = TestBed.inject(Computer);
      (f.componentInstance as AppWindow).beside.subscribe(() => computer.place('run', true));
      await press('Show beside the chat');
      expect(el.querySelector('section')).toBeNull();
      expect(computer.beside('run')).toBe(true);
      const pane = await show(AppPane);
      expect(pane.el.textContent!.replace(/\s+/g, ' ')).toContain('Codex works here in the background');
      [...pane.el.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Stop access')!.click();
      await pane.draw();
      expect(calls('stop')).toEqual([{ runId: 'run' }]);
      // The place beside the chat is free again, and takes the next window of this run.
      expect(computer.beside('run')).toBe(false);
      tell({ run: 'run', app: { name: 'Preview', title: '', window: 9 } });
      expect(computer.beside('run')).toBe(true);
    });

    it('asks for pictures only while one is on screen, and the next one keeps its own', async () => {
      app = { name: 'TextEdit', title: 'Notes', window: 7 };
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 500 });
      try {
        const { f, draw } = await show(AppWindow);
        await draw();
        const small = { runId: 'run', side: 480, fps: 2 };
        const large = { runId: 'run', side: 640, fps: 4 };
        expect(calls('watch')).toEqual([small]);
        const pane = await show(AppPane);
        TestBed.inject(Computer).place('run', true);
        await draw();
        expect(calls('watch')).toEqual([small, large]);
        pane.f.destroy();
        expect(calls('watch').at(-1)).toEqual({ runId: 'run', side: 0 });
        f.destroy();
      } finally {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    });

    it('asks for no picture of a card that is out of sight, and for few with little motion', async () => {
      let see!: (inside: boolean) => void;
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(news: (all: { isIntersecting: boolean }[]) => void) {
            see = (isIntersecting) => news([{ isIntersecting }]);
          }
          observe() {}
          disconnect() {}
        },
      );
      app = { name: 'TextEdit', title: 'Notes', window: 7 };
      const { draw } = await show(AppWindow);
      expect(calls('watch')).toEqual([]);
      see(true);
      await draw();
      see(false);
      await draw();
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      see(true);
      await draw();
      const [side, fps] = [480, 2];
      expect(calls('watch')).toEqual([{ runId: 'run', side, fps }, { runId: 'run', side: 0 }, { runId: 'run', side, fps: 0.5 }]);
      // Another window takes the place of GateRook.
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
      await draw();
      expect(calls('watch').at(-1)).toEqual({ runId: 'run', side: 0 });
      hidden.mockRestore();
    });

    it('keeps the pointer and its words inside the picture', () => {
      const wide = { ...place, left: 0.1, across: 0.8 };
      expect(pointerPlace({ x: 0.5, y: 0.5, words: 'Typing' }, wide)).toEqual({ left: 50, top: 50, words: 'Typing', start: false, above: false });
      expect(pointerPlace({ x: 1, y: 0.95, words: 'Typing' }, wide)).toMatchObject({ left: 90, start: true, above: true });
      expect(pointerPlace({ x: 9, y: -9, words: '' }, place)).toMatchObject({ left: 100, top: 0 });
      expect(pointerPlace(null, place)).toBeNull();
      expect(pointerPlace({ x: 0, y: 0, words: '' }, undefined)).toBeNull();
    });
  });

  describe('settings', () => {
    const state: ComputerState = {
      on: true,
      permissions: { control: true, screen: false },
      apps: [{ id: 'one', agent: 'codex', name: 'TextEdit', bundleId: 'com.apple.TextEdit', level: 'full' }],
    };
    async function open(answers: Record<string, unknown>) {
      call.mockImplementation(async (action) => (answers[action] instanceof Error ? { error: (answers[action] as Error).message } : { value: answers[action] }));
      const f = TestBed.createComponent(ComputerSettings);
      const draw = async () => {
        await new Promise((done) => setTimeout(done));
        f.detectChanges();
      };
      f.detectChanges();
      await draw();
      return { el: f.nativeElement as HTMLElement, draw };
    }
    afterEach(() => call.mockReset());

    it('shows what macOS allows and takes back an app that was allowed for good', async () => {
      const { el, draw } = await open({ settings: state, forget: { ...state, apps: [] } });
      const text = () => el.textContent!.replace(/\s+/g, ' ');
      expect(text()).toContain('Window control on · Screen Recording off');
      expect(text()).toContain('TextEdit Always allowed for Codex. Can look, click and type');
      el.querySelector<HTMLButtonElement>('[aria-label="Remove TextEdit for Codex"]')!.click();
      await draw();
      expect(call).toHaveBeenLastCalledWith('forget', { id: 'one' });
      expect(text()).not.toContain('TextEdit');
    });

    it('turns the use of apps off only when the desktop has done it', async () => {
      const answers: Record<string, unknown> = { settings: state, toggle: new Error('CANCELLED') };
      const { el, draw } = await open(answers);
      const box = el.querySelector<HTMLInputElement>('#computer-on')!;
      box.click();
      await draw();
      expect(call).toHaveBeenLastCalledWith('toggle', { on: false });
      expect(box.checked).toBe(true);
      expect(el.querySelector('[role=alert]')).toBeNull();
      answers['toggle'] = { ...state, on: false };
      box.click();
      await draw();
      expect(box.checked).toBe(false);
      answers['toggle'] = new Error('UNAVAILABLE');
      box.click();
      await draw();
      expect(el.querySelector('[role=alert]')!.textContent).toContain('Could not change this');
      expect(box.checked).toBe(false);
    });

    it('has nothing to show on a system without the use of apps', async () => {
      const { el } = await open({ settings: null });
      expect(el.textContent!.trim()).toBe('');
    });
  });
});
