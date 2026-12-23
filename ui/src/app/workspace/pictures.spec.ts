import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from './icons';
import { PictureFile, Pictures, PictureTile, PictureViewer } from './pictures';

const PART = 3;
/** Answers as the core does: Base64 parts of the picture that the request names. */
const parts =
  (bytes: string, type = 'image/png') =>
  async (input: object) => {
    const { from } = input as { from: number };
    return { value: { type, size: bytes.length, data: btoa(bytes.slice(from, from + PART)) } };
  };

describe('Pictures', () => {
  const read = vi.fn<(input: object) => Promise<{ value?: object; error?: string }>>();
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    read.mockReset();
    read.mockImplementation(parts('0123456789'));
    window.workspace = { 'context.picture': read, 'run.picture': read };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });

  it('puts the parts of a picture together and reads it once for every place that shows it', async () => {
    const pictures = TestBed.inject(Pictures);
    const file = pictures.of('p1');
    await Promise.all([file.load(), pictures.of('p1').load()]);
    expect(file.src()).toBe('data:image/png;base64,' + btoa('0123456789'));
    expect(read.mock.calls.map(([input]) => input)).toEqual([
      { id: 'p1', from: 0 },
      { id: 'p1', from: 3 },
      { id: 'p1', from: 6 },
      { id: 'p1', from: 9 },
    ]);
  });

  it('shows no picture that changes while it is read, and tries again in another place', async () => {
    const file = new PictureFile('run.picture', { id: 'r1', path: 'shot.png' });
    read.mockImplementationOnce(parts('0123456789'));
    read.mockImplementationOnce(parts('01234'));
    await file.load();
    expect(file.src()).toBeNull();
    await file.load();
    expect(file.src()).toContain('data:image/png');
    read.mockImplementation(async () => ({ error: 'DENIED' }));
    const denied = new PictureFile('run.picture', { id: 'r1', path: 'secret.png' });
    await denied.load();
    expect(denied.src()).toBeNull();
  });

  it('reads a picture only when it comes near and keeps the place of a tile until then', async () => {
    let near: (entries: { isIntersecting: boolean }[]) => void = () => {};
    const observer = { observe: vi.fn(), disconnect: vi.fn() };
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(function (callback: typeof near) {
        near = callback;
        return observer;
      }),
    );
    const fixture = TestBed.createComponent(PictureTile);
    const file = new PictureFile('context.picture', { id: 'p1' });
    fixture.componentRef.setInput('name', 'Screenshot.png');
    fixture.componentRef.setInput('file', file);
    const view = vi.fn();
    fixture.componentInstance.view.subscribe(view);
    fixture.detectChanges();
    const button = (fixture.nativeElement as HTMLElement).querySelector('button')!;
    expect(observer.observe).toHaveBeenCalledWith(fixture.nativeElement);
    near([{ isIntersecting: false }]);
    expect(read).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    near([{ isIntersecting: true }]);
    await vi.waitFor(() => expect(file.src()).toBeTruthy());
    fixture.detectChanges();
    expect(button.getAttribute('aria-label')).toBe('View Screenshot.png');
    expect(button.querySelector('img')!.src).toBe(file.src());
    button.click();
    expect(view).toHaveBeenCalledOnce();
  });

  it('names a picture that can’t be shown', async () => {
    read.mockImplementation(async () => ({ error: 'FILE_CHANGED' }));
    const fixture = TestBed.createComponent(PictureTile);
    const file = new PictureFile('context.picture', { id: 'p1' });
    fixture.componentRef.setInput('name', 'Screenshot.png');
    fixture.componentRef.setInput('file', file);
    fixture.detectChanges();
    await vi.waitFor(() => expect(file.src()).toBeNull());
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelector('button')).toBeNull();
    expect(host.textContent!.trim()).toBe('Screenshot.png');
  });

  async function open(names: readonly string[], start = 0) {
    const files = names.map((id) => new PictureFile('context.picture', { id }));
    const fixture = TestBed.createComponent(PictureViewer);
    const host: HTMLElement = fixture.nativeElement;
    document.body.append(host);
    const pictures = names.map((name, i) => ({ name, file: files[i] }));
    fixture.componentRef.setInput('pictures', pictures);
    fixture.componentRef.setInput('start', start);
    const closed = vi.fn();
    fixture.componentInstance.closed.subscribe(closed);
    fixture.detectChanges();
    const dialog = host.querySelector('dialog')!;
    await vi.waitFor(() => expect(dialog.open).toBe(true));
    const settle = async () => {
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(dialog.querySelector('.gw-picture-viewer__canvas')!.children).toHaveLength(1);
      });
    };
    await settle();
    const status = () => dialog.querySelector('[role="status"]')?.textContent;
    const key = async (name: string, init: KeyboardEventInit = {}) => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: name, cancelable: true, ...init }));
      await settle();
    };
    const press = async (label: string) => {
      [...dialog.querySelectorAll('button')]
        .find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === label)!
        .click();
      await settle();
    };
    return { dialog, closed, status, key, press };
  }

  it('leads through the pictures of a message and shows them at their own size', async () => {
    vi.stubGlobal('devicePixelRatio', 2);
    const { dialog, status, key, press } = await open(['a.png', 'b.png', 'c.png'], 1);
    const image = () => dialog.querySelector('img')!;
    expect([dialog.getAttribute('aria-label'), image().alt, status()]).toEqual([
      'b.png',
      'b.png',
      '2 of 3',
    ]);
    await press('100%');
    expect(image().style.zoom).toBe('0.5');
    expect(dialog.querySelector('.gw-picture-viewer__stage')!.getAttribute('tabindex')).toBe('0');
    await key('ArrowRight');
    expect([image().alt, image().style.zoom, status()]).toEqual(['c.png', '', '3 of 3']);
    await key('ArrowRight');
    expect(image().alt).toBe('a.png');
    await key('ArrowLeft', { metaKey: true });
    expect(image().alt).toBe('a.png');
    await press('Previous picture');
    expect(image().alt).toBe('c.png');
  });

  it('closes with a click beside the picture, not on it', async () => {
    const { dialog, closed, status } = await open(['a.png']);
    expect(status()).toBeUndefined();
    dialog.querySelector('img')!.click();
    expect(dialog.open).toBe(true);
    dialog.querySelector<HTMLElement>('.gw-picture-viewer__canvas')!.click();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(dialog.open).toBe(false);
  });
});
