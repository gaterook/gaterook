import { NgTemplateOutlet } from '@angular/common';
import { Component, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DevelopmentApi } from '../../core/api/development.api';
import { DesktopBridge, RunBrowserPick, RunBrowserState } from '../../core/desktop/desktop-bridge';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunBrowser, paneCovered } from './run-browser-panel';

@Component({
  imports: [GwRunBrowser, NgTemplateOutlet],
  template: `<gw-run-browser #panel [runId]="runId()" agent="Claude Code" (picked)="picks.push($event)" />
    <ng-container [ngTemplateOutlet]="panel.preview() ?? null" />`,
})
class Host {
  readonly runId = signal('run_1');
  readonly browser = viewChild.required(GwRunBrowser);
  readonly picks: RunBrowserPick[] = [];
}

const tab = (id: string, title: string, url: string) => ({ id, title, url, loading: false, crashed: false });
const STATE: RunBrowserState = {
  runId: 'run_1',
  tabs: [tab('t1', 'App', 'http://localhost:5173/'), tab('t2', 'Docs', 'https://example.com/')],
  current: 't1',
  owner: 'agent',
  dialog: null,
  canGoBack: false,
  canGoForward: false,
  selecting: false,
};

const rect = (x: number, y: number, width: number, height: number): DOMRect =>
  ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;

let desktop: Record<string, ReturnType<typeof vi.fn>>;
let frames: Map<number, FrameRequestCallback>;
let pushPick: (p: RunBrowserPick) => void = () => undefined;
let pushState: (s: RunBrowserState) => void;
let visible: (shown: boolean) => void;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
    observe() {
      visible = (isIntersecting) => this.callback([{ isIntersecting }]);
      visible(true);
    }
    disconnect() {}
  });
  frames = new Map();
  let frame = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frame, callback);
    return frame;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  desktop = {
    showRunBrowser: vi.fn().mockResolvedValue(STATE),
    runBrowserPreview: vi.fn().mockResolvedValue('/9j/2Q=='),
    runBrowserAction: vi.fn().mockResolvedValue(STATE),
    onRunBrowserState: vi.fn((cb: (s: RunBrowserState) => void) => {
      pushState = cb;
      return () => undefined;
    }),
    onRunBrowserPick: vi.fn((cb: (p: RunBrowserPick) => void) => {
      pushPick = cb;
      return () => undefined;
    }),
  };
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DesktopBridge, useValue: desktop },
      { provide: DevelopmentApi, useValue: { runBrowser: vi.fn().mockResolvedValue({ enabled: true, available: true, sites: [] }) } },
      { provide: ToastService, useValue: { show: vi.fn() } },
    ],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function make(): Promise<ComponentFixture<Host>> {
  const fixture = TestBed.createComponent(Host);
  fixture.detectChanges();
  await fixture.whenStable();
  // The tab creates the preview button. Its visibility starts a separate asynchronous capture.
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return fixture;
}

/** Runs the animation frames that wait now, and lets their calls to main finish. */
async function frame(fixture: ComponentFixture<Host>): Promise<void> {
  const waiting = [...frames.values()];
  frames.clear();
  for (const callback of waiting) callback(performance.now());
  await fixture.whenStable();
  fixture.detectChanges();
}

const button = (el: HTMLElement, name: string): HTMLButtonElement =>
  [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name)!;

it('opens the native page over the preview and returns focus to the preview on collapse', async () => {
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  const browser = fixture.componentInstance.browser();
  expect(desktop['showRunBrowser']).toHaveBeenCalledWith('run_1', null);
  expect(el.textContent).toContain('App');

  const image = el.querySelector('img')!;
  expect(image?.src).toBe('data:image/jpeg;base64,/9j/2Q==');
  const opener = image.closest('button')!;
  opener.focus();
  image.click();
  fixture.detectChanges();
  expect(browser.open()).toBe(true);
  const drawer = el.querySelector<HTMLDialogElement>('dialog.gw-drawer--resizable[open]')!;
  expect(drawer.querySelector('[role="toolbar"][aria-label="Browser"]')).not.toBeNull();
  expect(document.activeElement).toBe(button(el, 'Collapse the browser'));
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', { x: 0, y: 0, width: 0, height: 0 }, false);
  // Nothing changed: main hears of the pane again only after a second.
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenCalledTimes(2);

  drawer.setAttribute('data-resizing', '');
  const pane = vi.spyOn(el.querySelector<HTMLElement>('#tk-browser-pane')!, 'getBoundingClientRect');
  pane.mockReturnValue(rect(500, 60, 480, 550));
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', { x: 500, y: 60, width: 480, height: 550 }, true);
  drawer.removeAttribute('data-resizing');
  pane.mockReturnValue(rect(330, 60, 650, 550));
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', { x: 330, y: 60, width: 650, height: 550 }, false);

  button(el, 'Collapse the browser').click();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(browser.open()).toBe(false);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', null);
  expect(frames.size).toBe(0);
  expect(document.activeElement).toBe(opener);
  expect(el.querySelector('dialog[open]')).toBeNull();
});

it('keeps Open available without a picture and ignores a capture from the previous tab', async () => {
  let finish!: (image: string) => void;
  const first = new Promise<string>((resolve) => { finish = resolve; });
  desktop['runBrowserPreview'].mockReturnValueOnce(first).mockResolvedValueOnce(null);
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  expect(desktop['runBrowserPreview']).toHaveBeenCalledWith('run_1', 't1');
  pushState({ ...STATE, current: 't2' });
  await fixture.whenStable();
  finish('stale');
  await fixture.whenStable();
  fixture.detectChanges();
  expect(el.querySelector('img')).toBeNull();
  expect(el.textContent).toContain('Docs');
  el.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click();
  fixture.detectChanges();
  expect(el.querySelector('dialog[open]')).toBeTruthy();
});

for (const [loadError, message] of [
  [404, 'Page not found'], [503, 'Server error'], [-102, 'Connection refused'], [-118, 'Connection timed out'],
] as const) {
  it(`explains ${loadError} in the card and drawer, then restores the same tab on retry`, async () => {
    const failed = { ...STATE, tabs: [{ ...STATE.tabs[0]!, loadError }] };
    desktop['showRunBrowser'].mockResolvedValue(failed);
    const fixture = await make();
    const el: HTMLElement = fixture.nativeElement;
    const preview = el.querySelector<HTMLButtonElement>('.browser-preview')!;
    expect(preview.textContent).toContain(message);
    expect(preview.getAttribute('aria-label')).toContain(message);
    expect(preview.querySelector('img')).toBeNull();
    expect(desktop['runBrowserPreview']).not.toHaveBeenCalled();
    preview.click();
    fixture.detectChanges();
    await frame(fixture);
    const pane = el.querySelector<HTMLElement>('#tk-browser-pane')!;
    expect(pane.textContent).toContain(message);
    expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), true);
    if (loadError > 0) {
      expect(pane.textContent).toContain('HTTP ' + loadError);
      expect(preview.textContent).toContain('HTTP ' + loadError);
    } else {
      expect(button(pane, 'Show response')).toBeUndefined();
    }
    desktop['showRunBrowser'].mockResolvedValue(STATE);
    button(pane, 'Try again').click();
    await fixture.whenStable();
    await frame(fixture);
    expect(desktop['runBrowserAction']).toHaveBeenCalledExactlyOnceWith('run_1', 'reload', undefined);
    expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), false);
    expect(pane.textContent).not.toContain(message);
    button(el, 'Collapse the browser').click();
    await fixture.whenStable();
    expect(preview.querySelector('img')).toBeTruthy();
  });
}

it('allows inspection of an HTTP response without reloading or suppressing errors in another tab', async () => {
  const failed = { ...STATE, tabs: STATE.tabs.map(t => ({ ...t, loadError: 404 })) };
  desktop['showRunBrowser'].mockResolvedValue(failed);
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  await frame(fixture);
  button(el, 'Show response').click();
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), false);
  expect(desktop['runBrowserAction']).not.toHaveBeenCalled();
  button(el, 'Collapse the browser').click();
  await fixture.whenStable();
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  await frame(fixture);
  expect(el.querySelector('#tk-browser-pane')?.textContent).toContain('Page not found');
  button(el, 'Show response').click();
  await frame(fixture);
  const other = { ...failed, current: 't2' };
  desktop['showRunBrowser'].mockResolvedValue(other);
  pushState(other);
  await frame(fixture);
  expect(el.querySelector('#tk-browser-pane')?.textContent).toContain('Page not found');
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), true);
});

it('replaces stale pixels with progress during a pending request and then with the failure', async () => {
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  const preview = el.querySelector<HTMLButtonElement>('.browser-preview')!;
  expect(preview.querySelector('img')).toBeTruthy();
  pushState({ ...STATE, tabs: [{ ...STATE.tabs[0]!, loading: true, waitingForResponse: true }] });
  await fixture.whenStable();
  expect(preview.textContent).toContain('Waiting for the server');
  expect(preview.querySelector('img')).toBeNull();
  preview.click();
  fixture.detectChanges();
  expect(el.querySelector('#tk-browser-pane')?.textContent).toContain('Waiting for the server');
  pushState({ ...STATE, tabs: [{ ...STATE.tabs[0]!, loadError: -105 }] });
  await fixture.whenStable();
  expect(el.querySelector('#tk-browser-pane')?.textContent).toContain('Server not found');
  expect(desktop['runBrowserPreview']).toHaveBeenCalledTimes(1);
});

it('drops an old picture on navigation and only refreshes a visible preview', async () => {
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  expect(el.querySelector('img')).toBeTruthy();
  visible(false);
  await fixture.whenStable();
  pushState({ ...STATE, tabs: [tab('t1', 'Settings', 'http://localhost:5173/settings')] });
  await fixture.whenStable();
  expect(el.querySelector('img')).toBeNull();
  expect(desktop['runBrowserPreview']).toHaveBeenCalledTimes(1);
  visible(true);
  await fixture.whenStable();
  expect(desktop['runBrowserPreview']).toHaveBeenCalledTimes(2);
  fixture.detectChanges();
  expect(el.querySelector('img')).toBeTruthy();
});

it('resizes the drawer at its left edge, rolls back cancellation and supports keyboard reset', async () => {
  let resized!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  const drawer = el.querySelector<HTMLDialogElement>('dialog[open]')!;
  const handle = drawer.querySelector<HTMLElement>('[role="separator"]')!;
  const width = () => drawer.style.getPropertyValue('--gw-drawer-width');
  drawer.style.minInlineSize = '400px';
  vi.spyOn(drawer, 'getBoundingClientRect').mockImplementation(() => rect(0, 0, parseFloat(width()) || 680, 700));
  Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
  const pointer = (type: string, clientX: number) => handle.dispatchEvent(
    new PointerEvent(type, { clientX, pointerId: 1, isPrimary: true, cancelable: true }));
  const key = (key: string) => handle.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
  expect(width()).toBe('');
  resized();
  fixture.detectChanges();
  expect(handle.getAttribute('aria-valuenow')).toBe('680');
  pointer('pointerdown', 340);
  expect(drawer.hasAttribute('data-resizing')).toBe(true);
  pointer('pointermove', 240);
  expect(width()).toBe('780px');
  fixture.detectChanges();
  expect(handle.getAttribute('aria-valuenow')).toBe('780');
  pointer('pointerup', 240);
  expect(drawer.hasAttribute('data-resizing')).toBe(false);
  pointer('pointerdown', 240);
  pointer('pointermove', 1200);
  expect(width()).toBe('400px');
  fixture.detectChanges();
  expect(handle.getAttribute('aria-valuenow')).toBe('400');
  pointer('pointercancel', 1200);
  expect(width()).toBe('780px');
  fixture.detectChanges();
  expect(handle.getAttribute('aria-valuenow')).toBe('780');
  key('ArrowLeft');
  expect(width()).toBe('812px');
  key('ArrowRight');
  expect(width()).toBe('780px');
  key('End');
  expect(width()).toBe(window.innerWidth + 'px');
  key('Home');
  expect(width()).toBe('400px');
  fixture.detectChanges();
  expect(handle.getAttribute('aria-valuenow')).toBe('400');
  key('Enter');
  expect(width()).toBe('');
});

it('parks the native page for a second modal but not for its own drawer, and stops on native close', async () => {
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  const drawer = el.querySelector<HTMLDialogElement>('dialog[open]')!;
  const modal = document.createElement('dialog');
  drawer.append(modal);
  modal.showModal();
  modal.setAttribute('data-gw-modal', '');
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), true);
  modal.close();
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), false);
  drawer.close();
  await fixture.whenStable();
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', null);
  expect(frames.size).toBe(0);
});

it('without a page the card stays away', async () => {
  desktop['showRunBrowser'].mockResolvedValue(null);
  const fixture = await make();
  expect(fixture.nativeElement.querySelector('.gw-card, dialog')).toBeNull();
  expect(desktop['runBrowserPreview']).not.toHaveBeenCalled();
});

it('View in browser opens the drawer at the tab of that page', async () => {
  const fixture = await make();
  fixture.componentInstance.browser().openAt('t2');
  fixture.detectChanges();
  await frame(fixture);
  expect(desktop['runBrowserAction']).toHaveBeenCalledWith('run_1', 'select-tab', 't2');
});

it('View in browser opens a page again once its tab has closed, and selects it while another tab shows it', async () => {
  const fixture = await make();
  const browser = fixture.componentInstance.browser();
  browser.openAt('t7', 'https://provenbase.com/');
  fixture.detectChanges();
  await frame(fixture);
  expect(desktop['runBrowserAction']).toHaveBeenCalledWith('run_1', 'open', 'https://provenbase.com/');

  desktop['runBrowserAction'].mockClear();
  browser.openAt('t7', 'https://example.com/');
  await frame(fixture);
  expect(desktop['runBrowserAction'].mock.calls).toEqual([['run_1', 'select-tab', 't2']]);

  desktop['runBrowserAction'].mockClear();
  browser.openAt('t8', 'about:blank');
  await frame(fixture);
  expect(desktop['runBrowserAction']).not.toHaveBeenCalled();
});

it('a page opens again when main has no browser for the run, as after a restart, but not while the browser is off', async () => {
  desktop['showRunBrowser'].mockResolvedValue(null);
  const fixture = await make();
  fixture.componentInstance.browser().openAt('t1', 'https://provenbase.com/');
  fixture.detectChanges();
  await frame(fixture);
  expect(desktop['runBrowserAction']).toHaveBeenCalledWith('run_1', 'open', 'https://provenbase.com/');

  desktop['runBrowserAction'].mockClear();
  const api = TestBed.inject(DevelopmentApi) as unknown as Record<string, ReturnType<typeof vi.fn>>;
  api['runBrowser'].mockResolvedValue({ enabled: false, available: true, sites: [] });
  fixture.componentInstance.browser().openAt('t1', 'https://provenbase.com/');
  await frame(fixture);
  expect(desktop['runBrowserAction']).not.toHaveBeenCalled();
});

it('the address bar opens what the person typed, and Select element toggles picking', async () => {
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  const address = el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  expect(address.value).toBe('http://localhost:5173/');
  address.value = ' localhost:3000 ';
  address.form!.dispatchEvent(new Event('submit', { cancelable: true }));
  await fixture.whenStable();
  expect(desktop['runBrowserAction']).toHaveBeenCalledWith('run_1', 'navigate', 'localhost:3000');

  const select = button(el, 'Select element');
  expect(select.getAttribute('aria-pressed')).toBe('false');
  select.click();
  await fixture.whenStable();
  expect(desktop['runBrowserAction']).toHaveBeenCalledWith('run_1', 'select-element', undefined);
});

it('lists the run\'s dev servers, and Stop stops one that runs', async () => {
  const server = { id: 's1', name: 'web', port: 5173, url: 'http://localhost:5173/', exitCode: null };
  const api = TestBed.inject(DevelopmentApi) as unknown as Record<string, ReturnType<typeof vi.fn>>;
  api['runBrowser'].mockResolvedValue({ enabled: true, available: true, sites: [], servers: [
    { ...server, state: 'running' }, { ...server, id: 's0', name: 'api', port: 8080, state: 'ended', exitCode: 1 }] });
  api['stopBrowserServer'] = vi.fn().mockResolvedValue(undefined);
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  fixture.componentInstance.browser().openAt();
  await fixture.whenStable();
  fixture.detectChanges();
  const list = el.querySelector('[aria-labelledby="tk-browser-servers"]')!;
  expect([...list.querySelectorAll('li')].map((li) => li.textContent?.replace(/\s+/g, ' ').trim()))
    .toEqual(['web :5173 Running Stop', 'api :8080 Ended (1)']);
  button(el, 'Stop web').click();
  await fixture.whenStable();
  expect(api['stopBrowserServer']).toHaveBeenCalledWith('run_1', 's1');
});

it('mentions an element only for this run and keeps the person in control until collapse', async () => {
  const fixture = await make();
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  await frame(fixture);
  pushState({ ...STATE, owner: 'person' });
  pushPick({ runId: 'run_2', tabId: 't1', ref: 'e1', label: 'button "Other"', url: 'https://example.com/' });
  expect(fixture.componentInstance.browser().open()).toBe(true);
  pushPick({ runId: 'run_1', tabId: 't1', ref: 'e12', label: 'button "Save"', url: 'http://localhost:5173/settings' });
  fixture.detectChanges();
  expect(fixture.componentInstance.browser().open()).toBe(true);
  expect(fixture.nativeElement.textContent).toContain('Element selected');
  expect(button(fixture.nativeElement, 'Give back')).toBeTruthy();
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), false);
  expect(fixture.componentInstance.picks.map((p) => p.ref)).toEqual(['e12']);
});

it('Escape stops picking before it can close the drawer', async () => {
  const fixture = await make();
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  pushState({ ...STATE, selecting: true });
  const drawer = fixture.nativeElement.querySelector('dialog[open]');
  expect(drawer.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false);
  expect(desktop['runBrowserAction']).toHaveBeenCalledWith('run_1', 'select-element', undefined);
  await fixture.whenStable();
  expect(drawer.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(true);
});

it('hides the native page immediately on destroy even if main has not answered the first placement', async () => {
  const fixture = await make();
  let finish!: (state: RunBrowserState) => void;
  desktop['showRunBrowser'].mockReturnValueOnce(new Promise<RunBrowserState>((resolve) => { finish = resolve; }));
  fixture.componentInstance.browser().openAt('t2');
  fixture.detectChanges();
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', expect.anything(), false);
  fixture.destroy();
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', null);
  finish(STATE);
  await Promise.resolve();
  expect(desktop['showRunBrowser']).toHaveBeenCalledTimes(3);
  expect(desktop['runBrowserAction']).not.toHaveBeenCalled();
});

it('does not reopen a missing tab if the drawer closed before the browser status arrived', async () => {
  const fixture = await make();
  const browser = fixture.componentInstance.browser();
  browser.openAt('t7', 'https://example.com/closed');
  browser.collapse();
  await fixture.whenStable();
  expect(desktop['runBrowserAction']).not.toHaveBeenCalled();
});

it('another run\'s conversation folds the drawer and takes the page away', async () => {
  const fixture = await make();
  fixture.componentInstance.browser().openAt();
  fixture.detectChanges();
  await frame(fixture);
  fixture.componentInstance.runId.set('run_2');
  fixture.detectChanges();
  await fixture.whenStable();
  expect(fixture.componentInstance.browser().open()).toBe(false);
  expect(desktop['showRunBrowser']).toHaveBeenCalledWith('run_1', null);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_2', null);
});

it('the page waits aside while the pane is out of sight, a modal is open, or a toast or a menu lies over it', () => {
  document.body.innerHTML = '<main><div id="pane"></div></main><div class="gw-toast-region"></div>';
  const boxes: Record<string, DOMRect> = { main: rect(0, 40, 1000, 700) };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxes[this.id || this.tagName.toLowerCase()] ?? rect(0, 0, 0, 0);
  });
  const pane = document.getElementById('pane')!;
  expect(paneCovered(pane, rect(500, 60, 480, 600))).toBe(false);
  expect(paneCovered(pane, rect(500, 20, 480, 600))).toBe(true);
  expect(paneCovered(pane, rect(500, 60, 480, 700))).toBe(true);

  const toast = document.createElement('div');
  toast.id = 'toast';
  document.querySelector('.gw-toast-region')!.append(toast);
  boxes['toast'] = rect(0, 700, 100, 30);
  expect(paneCovered(pane, rect(500, 60, 480, 600))).toBe(false);
  boxes['toast'] = rect(700, 56, 300, 80);
  expect(paneCovered(pane, rect(500, 60, 480, 600))).toBe(true);
  toast.remove();

  const modal = document.createElement('dialog');
  modal.setAttribute('open', '');
  modal.setAttribute('data-gw-modal', '');
  document.body.append(modal);
  expect(paneCovered(pane, rect(500, 60, 480, 600))).toBe(true);
});
