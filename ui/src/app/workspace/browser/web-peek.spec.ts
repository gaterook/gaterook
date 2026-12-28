import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { WebPeek } from './web-peek';

describe('Card of a page', () => {
  const orders = { tab: 'one', host: 'shop.example', title: 'Orders' };
  let cards: Record<string, object | null>;
  let refuse: string;
  let tell: (news: object) => void;
  /** Moves the card into sight or out of it. */
  let see: (inside: boolean) => void;
  const call = vi.fn(async (name: string, data: Record<string, unknown>): Promise<object> => {
    if (refuse === name) return { error: 'STALE' };
    return { value: name === 'card' ? (cards[String(data['runId'])] ?? null) : null };
  });
  const calls = (name: string) => call.mock.calls.filter(([action]) => action === name).map(([, data]) => data);

  beforeEach(() => {
    cards = { run: orders };
    refuse = '';
    call.mockClear();
    vi.stubGlobal('workspaceBrowser', call);
    vi.stubGlobal('onWorkspaceBrowser', (listener: typeof tell) => {
      tell = listener;
      return () => (tell = () => undefined);
    });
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
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function open() {
    const f = TestBed.createComponent(WebPeek);
    f.componentRef.setInput('runId', 'run');
    f.componentRef.setInput('live', true);
    const [ready, show] = [vi.fn(), vi.fn()];
    f.componentInstance.ready.subscribe(ready);
    f.componentInstance.show.subscribe(show);
    const draw = async () => {
      f.detectChanges();
      await new Promise((done) => setTimeout(done));
      f.detectChanges();
    };
    await draw();
    const el = f.nativeElement as HTMLElement;
    return {
      f,
      draw,
      ready,
      show,
      text: () => el.querySelector('section')?.textContent!.replace(/\s+/g, ' ').trim(),
      find: (selector: string) => el.querySelector<HTMLElement>(selector),
      picture: () => el.querySelector('.studio-preview-picture > img')?.getAttribute('src'),
      labels: () => [...el.querySelectorAll('button')].map((b) => b.getAttribute('aria-label')),
    };
  }

  it('follows the agent from page to page, for the run on screen only', async () => {
    const { f, draw, ready, text, find, picture } = await open();
    expect(text()).toBe('shop.example Built-in browser');
    expect(find('h2')!.title).toBe('Orders');
    expect(picture()).toBeUndefined();
    tell({ run: 'run', picture: 'AAAA' });
    tell({ run: 'other', picture: 'BBBB' });
    tell({ run: 'other', card: null });
    await draw();
    expect(picture()).toBe('data:image/jpeg;base64,AAAA');
    // The next page of the same tab takes the place of this one with its own picture.
    tell({ run: 'run', card: { ...orders, title: 'Refunds', icon: 'data:image/png;base64,ICON' } });
    await draw();
    expect(picture()).toContain('AAAA');
    expect(find('h2 img')!.getAttribute('src')).toBe('data:image/png;base64,ICON');
    // Another tab has nothing of it.
    tell({ run: 'run', card: { tab: 'two', host: 'docs.example', title: 'Guide' } });
    await draw();
    expect(text()).toBe('docs.example Built-in browser');
    expect(picture()).toBeUndefined();
    expect(find('h2 img')).toBeNull();
    // There was a card all the time.
    expect(ready).toHaveBeenCalledOnce();
    cards = { second: { ...orders, host: 'second.example' } };
    f.componentRef.setInput('runId', 'second');
    await draw();
    expect(text()).toBe('second.example Built-in browser');
    tell({ run: 'second', card: null });
    await draw();
    expect(find('section')).toBeNull();
  });

  it('says when its page does not load, and shows a page of GateRook as such', async () => {
    const { draw, text, picture, labels } = await open();
    expect(labels()).toEqual(['Open in your browser', 'Show beside the chat']);
    tell({ run: 'run', picture: 'AAAA' });
    tell({ run: 'run', card: { ...orders, failed: true } });
    await draw();
    expect(text()).toBe('shop.example Page unavailable');
    expect(picture()).toBeUndefined();
    expect(labels()).toEqual(['Show beside the chat']);
    tell({ run: 'run', card: { tab: 'own', host: '', title: 'Home · GateRook · 4f2c9a1b' } });
    await draw();
    expect(text()).toBe('GateRook Built-in browser');
    expect(labels()).toEqual(['Show beside the chat']);
  });

  it('has no card for a page that ended together with the agent that served it', async () => {
    const { f, draw, find, text } = await open();
    tell({ run: 'run', card: { ...orders, host: 'localhost:5391', failed: true } });
    await draw();
    // The application can still come back while the agent works.
    expect(text()).toBe('localhost:5391 Page unavailable');
    f.componentRef.setInput('live', false);
    await draw();
    expect(find('section')).toBeNull();
    tell({ run: 'run', card: { ...orders, host: 'localhost:5391' } });
    await draw();
    expect(text()).toBe('localhost:5391 Built-in browser');
    tell({ run: 'run', card: { ...orders, failed: true } });
    await draw();
    expect(text()).toBe('shop.example Page unavailable');
  });

  it('names the browser of the person for a shared tab, which has no picture and nothing to press', async () => {
    const { draw, text, find, labels } = await open();
    see(true);
    await draw();
    tell({ run: 'run', card: { host: 'mail.example', title: 'https://mail.example', shared: 'Chrome' } });
    await draw();
    expect(text()).toBe('mail.example Chrome on your computer');
    expect(labels()).toEqual([]);
    expect(find('.gw-card--interactive, .gw-card__actions, .studio-preview-mark')).toBeNull();
    expect(calls('watch').at(-1)).toMatchObject({ seen: false });
    tell({ run: 'run', card: { host: 'mail.example', title: 'https://mail.example', shared: '' } });
    await draw();
    expect(text()).toBe('mail.example Your browser');
  });

  it('wants pictures only while the card is in sight, and tells when the run has ended', async () => {
    const { f, draw } = await open();
    expect(calls('watch')).toEqual([]);
    see(true);
    await draw();
    const wanted = { runId: 'run', seen: true, live: true, calm: false };
    expect(calls('watch')).toEqual([wanted]);
    // News of the page change nothing in that.
    tell({ run: 'run', card: { ...orders, title: 'Refunds' } });
    tell({ run: 'run', picture: 'AAAA' });
    await draw();
    expect(calls('watch')).toHaveLength(1);
    f.componentRef.setInput('live', false);
    await draw();
    expect(calls('watch').at(-1)).toEqual({ ...wanted, live: false });
    see(false);
    await draw();
    expect(calls('watch').at(-1)).toMatchObject({ runId: 'run', seen: false });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    see(true);
    await draw();
    expect(calls('watch').at(-1)).toEqual({ ...wanted, live: false, calm: true });
    f.destroy();
    expect(calls('watch').at(-1)).toMatchObject({ runId: 'run', seen: false });
  });

  it('leads to its own page, and out of GateRook only with the press itself', async () => {
    const { draw, show, find } = await open();
    find('[data-web="show"]')!.click();
    expect(calls('tab')).toEqual([{ runId: 'run', tab: 'one' }]);
    await draw();
    expect(show).toHaveBeenCalledOnce();
    // The desktop takes only the press on the button that names this page and this run.
    const outside = find('[data-web="outside"]')!;
    expect({ ...outside.dataset }).toEqual({ web: 'outside', runId: 'run', pageTab: 'one' });
    refuse = 'outside';
    outside.click();
    expect(calls('outside')).toEqual([{ runId: 'run', tab: 'one' }]);
    await draw();
    expect(find('[role=alert]')!.textContent).toBe('Your browser could not open this page.');
    refuse = '';
    outside.click();
    await draw();
    expect(find('[role=alert]')).toBeNull();
    expect(show).toHaveBeenCalledOnce();
  });
});
