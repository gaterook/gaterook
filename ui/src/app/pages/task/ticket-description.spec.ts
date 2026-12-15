import { TestBed } from '@angular/core/testing';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { provideKitIcons } from '../../kit/icons';
import { GwTicketDescription, TicketPicture } from './ticket-description';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

async function render(text: string, picture?: TicketPicture, { pictureNames = false } = {}) {
  TestBed.configureTestingModule({
    providers: [provideKitIcons(), { provide: DesktopBridge, useValue: { openChatLink: vi.fn().mockResolvedValue(true) } }],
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

  it('shows a Jira smart link once and asks to open its full address on click (GR-75)', async () => {
    const url = 'https://example.test/deepsearch/demo?showProfiles=FULL_MATCH';
    const host = await render(`[${url}|${url}|smart-link]`, undefined, { pictureNames: true });
    const links = host.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(host.textContent).toBe(url);
    expect(links[0].href).toBe(url);

    const desktop = TestBed.inject(DesktopBridge);
    expect(desktop.openChatLink).not.toHaveBeenCalled();
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    links[0].dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(desktop.openChatLink).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('keeps labels and query parameters for smart links alongside ordinary Jira links', async () => {
    const host = await render([
      '* See [A &amp; B|https://example.test/?a=1&amp;b=2|smart-link] and [http://example.test/x|smart-link].',
      '* [Guide|https://example.test/guide] or [https://example.test/help]',
    ].join('\n'));
    expect([...host.querySelectorAll('li a')].map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['A & B', 'https://example.test/?a=1&b=2'],
      ['http://example.test/x', 'http://example.test/x'],
      ['Guide', 'https://example.test/guide'],
      ['https://example.test/help', 'https://example.test/help'],
    ]);
  });

  it('confirms the destination on middle click and leaves right click alone', async () => {
    const host = await render('[Guide|https://example.test/guide#intro|smart-link]');
    const link = host.querySelector('a')!;
    const desktop = TestBed.inject(DesktopBridge);
    const middle = new MouseEvent('auxclick', { button: 1, cancelable: true });
    const right = new MouseEvent('auxclick', { button: 2, cancelable: true });
    link.dispatchEvent(middle);
    link.dispatchEvent(right);
    expect(middle.defaultPrevented).toBe(true);
    expect(right.defaultPrevented).toBe(false);
    expect(desktop.openChatLink).toHaveBeenCalledExactlyOnceWith('https://example.test/guide#intro');
  });

  it('leaves unsafe, unsupported, escaped and code examples of links as text', async () => {
    const link = '[Guide|https://example.test/guide|smart-link]';
    const host = await render([
      '[File|file:///tmp/example|smart-link]', '[Script|javascript:alert(1)|smart-link]',
      '[Login|https://user@example.test/|smart-link]', '[Broken|https://:80|smart-link]',
      '[Slash|https://example.test/&#92;path|smart-link]', `[Long|https://example.test/${'x'.repeat(8192)}|smart-link]`,
      `[Long after encoding|https://example.test/${'é'.repeat(1400)}|smart-link]`,
      '[Other|https://example.test/|unknown]', '\\' + link, '{{' + link + '}}',
    ].join(' '));
    expect(host.querySelector('a')).toBeNull();
    expect(host.querySelector('code')?.textContent).toBe(link);
    expect(host.textContent).toContain('[Other|https://example.test/|unknown]');
  });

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
