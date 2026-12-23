import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraiConsole } from './grai-console';

describe('GRAI console', () => {
  const bounds = { x: 220, y: 40, width: 700, height: 600 };
  const call = vi.fn<NonNullable<Window['workspaceGrai']>>();
  let resize: () => void;
  let fail: (code: string) => void;
  let pair: (code: string) => void;
  let blur: () => void;
  const unsubscribe = vi.fn();

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [GraiConsole] });
    vi.stubGlobal('workspaceGrai', call.mockResolvedValue({ value: true }));
    vi.stubGlobal('onGraiFailure', (listener: typeof fail) => {
      fail = listener;
      return unsubscribe;
    });
    vi.stubGlobal('onGraiPairing', (listener: typeof pair) => {
      pair = listener;
      return unsubscribe;
    });
    vi.stubGlobal('onGraiBlur', (listener: typeof blur) => {
      blur = listener;
      return unsubscribe;
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(handler: () => void) {
          resize = handler;
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect(bounds),
    );
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unsubscribe.mockClear();
    call.mockReset();
  });

  function setup(state = 'ready') {
    const f = TestBed.createComponent(GraiConsole);
    f.componentRef.setInput('status', { state, count: 0, message: 'Check the GRAI installation.' });
    f.detectChanges();
    return f;
  }

  it('opens the native console for access recovery and keeps the session across status changes', async () => {
    const f = setup('authorization');
    await f.whenStable();
    expect(call.mock.calls).toEqual([['show', bounds, '']]);
    f.componentRef.setInput('status', { state: 'ready', count: 2, message: 'Ready' });
    f.detectChanges();
    resize();
    expect(call).toHaveBeenCalledTimes(1);
    const sidebar = document.createElement('aside');
    sidebar.id = 'gw-sidebar';
    const sidebarLink = document.createElement('a');
    sidebarLink.href = '#grai';
    sidebar.append(sidebarLink);
    document.body.append(sidebar);
    try {
      const viewport = f.nativeElement.querySelector('#web-page');
      expect(f.nativeElement.querySelector('header, button, a')).toBeNull();
      expect(viewport.tabIndex).toBe(0);
      viewport.focus();
      expect(call).toHaveBeenLastCalledWith('focus');
      blur();
      expect(document.activeElement).toBe(sidebarLink);
    } finally {
      sidebar.remove();
    }
    f.destroy();
    expect(call).toHaveBeenLastCalledWith('close');
    expect(unsubscribe).toHaveBeenCalledTimes(3);
  });

  it('opens one request, and the next page of GRAI in the same view', async () => {
    const f = TestBed.createComponent(GraiConsole);
    f.componentRef.setInput('status', { state: 'ready', count: 0, message: 'Ready' });
    f.componentRef.setInput('heading', 'Review request');
    f.componentRef.setInput('target', 'run/Q1');
    f.detectChanges();
    await f.whenStable();
    expect(call.mock.calls).toEqual([['show', bounds, 'run/Q1']]);
    expect(f.nativeElement.querySelector('h1').textContent).toBe('Review request');
    let finish!: () => void;
    call.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ value: true }))),
    );
    f.componentRef.setInput('target', '');
    f.detectChanges();
    // The view is not closed, so GRAI needs no other sign-in.
    expect(call.mock.calls.slice(1)).toEqual([['show', bounds, '']]);
    f.detectChanges();
    expect(f.nativeElement.textContent).toContain('Opening GRAI…');
    finish();
    await vi.waitFor(() => {
      f.detectChanges();
      expect(f.nativeElement.textContent.trim()).toBe('Review request');
    });
  });

  it('hides behind dialogs and fits beside an expanded sidebar while resizing', async () => {
    const dialog = document.createElement('dialog');
    const sidebar = document.createElement('aside');
    sidebar.id = 'gw-sidebar';
    let edge = 220;
    sidebar.getBoundingClientRect = () => new DOMRect(0, 0, edge, 640);
    document.body.append(dialog, sidebar);
    try {
      const f = setup();
      await f.whenStable();
      expect(call).toHaveBeenLastCalledWith('show', bounds, '');
      dialog.showModal();
      await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith('hide'));
      edge = 240;
      dialog.close();
      resize();
      expect(call).toHaveBeenLastCalledWith('show', { ...bounds, x: 240, width: 680 }, '');
      edge = 220;
      vi.spyOn(
        f.componentInstance.viewport().nativeElement,
        'getBoundingClientRect',
      ).mockReturnValue(new DOMRect(bounds.x, bounds.y, 618.5, 500.3));
      resize();
      expect(call).toHaveBeenLastCalledWith('show', { ...bounds, width: 618, height: 500 }, '');
    } finally {
      dialog.remove();
      sidebar.remove();
    }
  });

  it('clears development pairing on failure and ignores a late reply from a failed load', async () => {
    let finish!: () => void;
    call.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ value: true }))),
    );
    const f = setup();
    pair('123456');
    f.detectChanges();
    expect(f.nativeElement.textContent).toContain('123456');
    fail('CANCELLED');
    finish();
    await f.whenStable();
    expect(f.nativeElement.textContent).not.toContain('123456');
    expect(f.nativeElement.textContent).toContain('cancelled');
    resize();
    expect(call).toHaveBeenLastCalledWith('hide');
    f.nativeElement.querySelector('.studio-web-start button').click();
    expect(call).toHaveBeenLastCalledWith('reload', bounds, '');
    await f.whenStable();
    expect(f.nativeElement.querySelector('[role="alert"]')).toBeNull();
  });

  it('asks for a supported GRAI release and does not retry or open an external browser on its own', async () => {
    call.mockResolvedValueOnce({ error: 'INCOMPATIBLE' });
    const f = setup();
    await vi.waitFor(() => expect(f.nativeElement.textContent).toContain('Update GRAI'));
    resize();
    expect(call.mock.calls).toEqual([['show', bounds, ''], ['hide']]);
  });

  it('names the installation or update that GateRook is waiting for', () => {
    const f = TestBed.createComponent(GraiConsole);
    f.componentRef.setInput('status', { state: 'checking', count: 0, message: 'Installing GRAI…' });
    f.componentRef.setInput('checking', true);
    f.detectChanges();
    expect(f.nativeElement.querySelector('[role="status"]').textContent.trim()).toBe('Installing GRAI…');
    expect(f.nativeElement.querySelector('button')).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('retries local discovery when offline and closes if GRAI becomes unavailable', () => {
    const f = setup('offline');
    const retry = vi.fn();
    f.componentInstance.retry.subscribe(retry);
    expect(f.nativeElement.textContent).toContain('Check the GRAI installation.');
    f.nativeElement.querySelector('.studio-web-start button').click();
    expect(retry).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
    f.componentRef.setInput('status', { state: 'ready', count: 2, message: 'Ready' });
    f.detectChanges();
    expect(call).toHaveBeenLastCalledWith('show', bounds, '');
    f.componentRef.setInput('status', { state: 'offline', count: 0, message: 'Offline' });
    f.detectChanges();
    expect(call).toHaveBeenLastCalledWith('close');
  });
});
