import { Component, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DevelopmentApi } from '../../core/api/development.api';
import { DesktopBridge, RunBrowserPick, RunBrowserState } from '../../core/desktop/desktop-bridge';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunBrowser, paneCovered } from './run-browser-panel';

@Component({
  imports: [GwRunBrowser],
  template: `<gw-run-browser [runId]="runId()" agent="Claude Code" (picked)="picks.push($event)" />`,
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

beforeEach(() => {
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
    runBrowserAction: vi.fn().mockResolvedValue(STATE),
    onRunBrowserState: vi.fn(() => () => undefined),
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
  document.body.replaceChildren();
});

async function make(): Promise<ComponentFixture<Host>> {
  const fixture = TestBed.createComponent(Host);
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

it('folded, a card shows the agent\'s page; Open shows the column over which main places the page, Collapse folds it', async () => {
  const fixture = await make();
  const el: HTMLElement = fixture.nativeElement;
  const browser = fixture.componentInstance.browser();
  expect(desktop['showRunBrowser']).toHaveBeenCalledWith('run_1', null);
  expect(el.querySelector('gw-run-browser')?.hasAttribute('hidden')).toBe(false);
  expect(el.textContent).toContain('App');

  button(el, 'Open').click();
  fixture.detectChanges();
  expect(browser.open()).toBe(true);
  expect(el.querySelector('[role="toolbar"][aria-label="Browser"]')).not.toBeNull();
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', { x: 0, y: 0, width: 0, height: 0 }, false);
  // Nothing changed: main hears of the pane again only after a second.
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenCalledTimes(2);

  el.classList.add('gw-split--workspace');
  el.setAttribute('data-inspector-resizing', '');
  const pane = vi.spyOn(el.querySelector<HTMLElement>('#tk-browser-pane')!, 'getBoundingClientRect');
  pane.mockReturnValue(rect(500, 60, 480, 550));
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', { x: 500, y: 60, width: 480, height: 550 }, true);
  el.removeAttribute('data-inspector-resizing');
  pane.mockReturnValue(rect(330, 60, 650, 550));
  await frame(fixture);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', { x: 330, y: 60, width: 650, height: 550 }, false);

  button(el, 'Collapse the browser').click();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(browser.open()).toBe(false);
  expect(desktop['showRunBrowser']).toHaveBeenLastCalledWith('run_1', null);
  expect(frames.size).toBe(0);
  expect(button(el, 'Open')).toBeDefined();
});

it('without a page the card stays away', async () => {
  desktop['showRunBrowser'].mockResolvedValue(null);
  const fixture = await make();
  expect(fixture.nativeElement.querySelector('gw-run-browser').hasAttribute('hidden')).toBe(true);
});

it('View in browser opens the column at the tab of that page', async () => {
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

it('a picked element goes out only for this run', async () => {
  const fixture = await make();
  pushPick({ runId: 'run_2', tabId: 't1', ref: 'e1', label: 'button "Other"', url: 'https://example.com/' });
  pushPick({ runId: 'run_1', tabId: 't1', ref: 'e12', label: 'button "Save"', url: 'http://localhost:5173/settings' });
  expect(fixture.componentInstance.picks.map((p) => p.ref)).toEqual(['e12']);
});

it('another run\'s conversation folds the column and takes the page away', async () => {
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
