import { TestBed } from '@angular/core/testing';
import { provideKitIcons } from '../../kit/icons';
import { GwAttachmentImage } from './attachment-image';
import { GwImageGallery } from './image-gallery';

describe('Attachment image preview', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps one image pixel per screen pixel at 100% as the display changes', async () => {
    const retina = new EventTarget();
    vi.stubGlobal('devicePixelRatio', 2);
    vi.stubGlobal('matchMedia', (query: string) => query === '(resolution: 2dppx)' ? retina : new EventTarget());
    TestBed.configureTestingModule({ providers: [provideKitIcons()] });
    const fixture = TestBed.createComponent(GwAttachmentImage);
    fixture.componentRef.setInput('src', 'screenshot.png');
    fixture.componentRef.setInput('name', 'Screenshot.png');
    const host = fixture.nativeElement as HTMLElement;
    const click = async (label: string) => {
      host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
      await fixture.whenStable();
    };
    await fixture.whenStable();

    await click('Preview Screenshot.png');
    const image = host.querySelector<HTMLImageElement>('dialog img')!;
    expect(image.style.zoom).toBe('');
    await click('View image at 100%');
    expect(image.style.zoom).toBe('0.5');

    vi.stubGlobal('devicePixelRatio', 1.25);
    retina.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(image.style.zoom).toBe('0.8');

    await click('Fit image to window');
    expect(image.style.zoom).toBe('');
  });
});

describe('Task image gallery', () => {
  const pictures = ['First', 'Second', 'Third'].map(name => ({ name, src: name.toLowerCase() + '.png' }));

  async function render() {
    TestBed.configureTestingModule({ providers: [provideKitIcons()] });
    const fixture = TestBed.createComponent(GwImageGallery);
    fixture.componentRef.setInput('images', pictures);
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const click = async (label: string) => {
      button(label).click();
      await fixture.whenStable();
    };
    const dialog = () => host.querySelector<HTMLDialogElement>('dialog[open]')!;
    return { fixture, host, button, click, dialog };
  }

  it('opens the chosen thumbnail, cycles in both directions, and returns focus to that thumbnail', async () => {
    const { fixture, host, button, click, dialog } = await render();
    expect(host.querySelectorAll('[aria-label="Image gallery"] button')).toHaveLength(3);
    const opener = button('Preview Second');
    opener.focus();
    await click('Preview Second');
    expect(dialog().querySelector('img')?.alt).toBe('Second');
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe('2 of 3');
    await click('Next image');
    expect(dialog().querySelector('img')?.alt).toBe('Third');
    const key = async (key: string) => {
      dialog().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await fixture.whenStable();
    };
    await key('ArrowRight');
    expect(dialog().querySelector('img')?.alt).toBe('First');
    await key('ArrowLeft');
    expect(dialog().querySelector('img')?.alt).toBe('Third');
    await click('Previous image');
    expect(dialog().querySelector('img')?.alt).toBe('Second');
    await click('Close preview');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('skips unavailable pictures and keeps the chosen slide as the message grows', async () => {
    const { fixture, host, button, click, dialog } = await render();
    button('Preview Second').querySelector('img')!.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(button('Preview Second')).toBeNull();
    expect(host.querySelector('.gw-tag')?.textContent).toContain('Second');
    await click('Preview First');
    await click('Next image');
    expect(dialog().querySelector('img')?.alt).toBe('Third');
    fixture.componentRef.setInput('images', [...pictures.map(image => ({ ...image })), { name: 'Fourth', src: 'fourth.png' }]);
    await fixture.whenStable();
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe('3 of 4');
    expect(button('Preview Second')).toBeNull();
    await click('Next image');
    expect(dialog().querySelector('img')?.alt).toBe('Fourth');
    dialog().querySelector('img')!.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(dialog().querySelector('img')?.alt).toBe('First');
    expect(button('Preview Fourth')).toBeNull();
    fixture.componentRef.setInput('images', [{ name: 'Other run', src: 'other-run.png' }]);
    await fixture.whenStable();
    expect(host.querySelector('dialog')).toBeNull();
  });
});
