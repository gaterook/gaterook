import { TestBed } from '@angular/core/testing';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { provideKitIcons } from '../../kit/icons';
import { GwTicketDescription, TicketPicture } from './ticket-description';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

async function render(text: string, picture?: TicketPicture, { pictureNames = false } = {}) {
  TestBed.configureTestingModule({
    providers: [provideKitIcons(), { provide: DesktopBridge, useValue: { openTrackerLink: vi.fn() } }],
  });
  const fixture = TestBed.createComponent(GwTicketDescription);
  fixture.componentRef.setInput('text', text);
  fixture.componentRef.setInput('jira', true);
  fixture.componentRef.setInput('rich', true);
  if (picture) fixture.componentRef.setInput('picture', picture);
  if (pictureNames) fixture.componentRef.setInput('pictureNames', true);
  fixture.detectChanges();
  await fixture.whenStable();
  return fixture.nativeElement as HTMLElement;
}

describe('A Jira text as the issue tab reads it', () => {
  const pictures: TicketPicture = (name) => name === 'screenshot-1.png' ? { url: PNG, alt: name } : undefined;

  it('shows the issue’s own picture where the text places it', async () => {
    const host = await render('!screenshot-1.png|thumbnail!Make editable all fields like on Jira', pictures);

    expect(host.querySelector('gw-attachment-image img')?.getAttribute('src')).toBe(PNG);
    // The picture opens full size from a button named after it, as in the chat.
    expect(host.querySelector('gw-attachment-image button')?.getAttribute('aria-label')).toBe('Preview screenshot-1.png');
    expect(host.textContent).toContain('Make editable all fields like on Jira');
    expect(host.textContent).not.toContain('!screenshot-1.png');
  });

  it('shows `!name!` without its options too, and a picture inside a list item', async () => {
    const host = await render('* Before !screenshot-1.png! after', pictures);

    expect(host.querySelector('li gw-attachment-image img')?.getAttribute('src')).toBe(PNG);
    expect(host.querySelector('li')!.textContent).toContain('Before');
  });

  it('keeps the markup as text for a picture the issue doesn’t have, an address, or an escape', async () => {
    const host = await render('!missing.png|thumbnail! and !https://example.test/x.png! and \\!kept\\! and Wow! Done!', pictures);

    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('!missing.png|thumbnail!');
    expect(host.textContent).toContain('!https://example.test/x.png!');
    expect(host.textContent).toContain('!kept!');
    expect(host.textContent).toContain('Wow! Done!');
  });

  it('keeps the markup as text when no pictures are given', async () => {
    const host = await render('!screenshot-1.png|thumbnail!Text');

    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('!screenshot-1.png|thumbnail!Text');
  });

  it('names a picture it doesn’t have instead of showing its markup, where asked to (GR-62)', async () => {
    const host = await render('!missing.png|thumbnail!Text and !screenshot-1.png!', pictures, { pictureNames: true });

    expect(host.querySelector('.picture-name')?.textContent).toBe('Picture: missing.png');
    expect(host.textContent).not.toContain('!missing.png');
    expect(host.querySelector('gw-attachment-image img')?.getAttribute('src')).toBe(PNG);
    expect(host.textContent).toContain('Text and');
  });
});
