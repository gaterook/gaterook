import { TestBed } from '@angular/core/testing';
import { provideKitIcons } from '../../kit/icons';
import { GwAttachmentImage } from './attachment-image';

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
