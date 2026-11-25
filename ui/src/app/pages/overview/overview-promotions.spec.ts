import { TestBed } from '@angular/core/testing';
import { DesktopBridge, OverviewPromotion } from '../../core/desktop/desktop-bridge';
import { Announcer } from '../../kit/announcer';
import { provideKitIcons } from '../../kit/icons';
import { OverviewPromotions } from './overview-promotions';

const NOW = Date.parse('2026-11-25T12:00:00Z');
const DISMISSED = 'gw-overview-promos-dismissed';
const iso = (offset: number) => new Date(NOW + offset).toISOString();
function campaign(id: string, changes: Partial<OverviewPromotion> = {}): OverviewPromotion {
  return {
    id, title: `Message ${id}`, description: 'See the project', actionLabel: 'Open the project',
    icon: 'star', startsAt: iso(-1), endsAt: iso(120_000), ...changes,
  };
}

function mount(read: () => Promise<readonly OverviewPromotion[]>, options = { reducedMotion: false }) {
  const media = Object.assign(new EventTarget(), { matches: options.reducedMotion });
  vi.stubGlobal('matchMedia', () => media);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const open = vi.fn().mockResolvedValue(undefined);
  const announce = vi.fn();
  TestBed.configureTestingModule({ providers: [
    provideKitIcons(), { provide: DesktopBridge, useValue: { promotionsAvailable: true, getPromotions: read, openPromotion: open } },
    { provide: Announcer, useValue: { announce } },
  ] });
  const fixture = TestBed.createComponent(OverviewPromotions);
  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  const update = async () => { await Promise.resolve(); fixture.detectChanges(); };
  const heading = () => host.querySelector('h2')?.textContent;
  fixture.detectChanges();
  return { fixture, host, media, hidden, button, update, heading, open, announce };
}

describe('Overview promotions', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); localStorage.removeItem(DISMISSED); });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.removeItem(DISMISSED);
  });

  it('offers only eligible campaigns, renders copy as text, and sends only the selected ID to the desktop', async () => {
    const h = mount(async () => [
      campaign('old', { endsAt: iso(0) }), campaign('next', { startsAt: iso(1) }),
      campaign('1', { startsAt: iso(0), title: '<em>GateRook</em>' }),
    ]);
    await h.update();
    expect(h.heading()).toBe('<em>GateRook</em>');
    expect(h.host.querySelector('em, a[href], [aria-label="Message controls"]')).toBeNull();
    h.host.querySelector<HTMLButtonElement>('.gw-getting-started__action')!.click();
    expect(h.open).toHaveBeenCalledWith('1');
    h.button('Hide promotions').click();
    await h.update();
    expect(h.host.hidden).toBe(true);
    expect(localStorage.getItem(DISMISSED)).toBe('true');
  });

  it('keeps dismissed promotions hidden across visits without making a request', async () => {
    localStorage.setItem(DISMISSED, 'true');
    const read = vi.fn().mockResolvedValue([campaign('1')]);
    const h = mount(read);
    await h.update();
    expect(h.host.hidden).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('rotates silently every eight seconds, pauses on hover and focus, and announces manual browsing', async () => {
    const h = mount(async () => [campaign('1'), campaign('2'), campaign('3')]);
    await h.update();
    await vi.advanceTimersByTimeAsync(8000); await h.update();
    expect(h.heading()).toBe('Message 2');
    expect(h.announce).not.toHaveBeenCalled();
    h.host.dispatchEvent(new Event('mouseenter'));
    await vi.advanceTimersByTimeAsync(8000); await h.update();
    expect(h.heading()).toBe('Message 2');
    h.button('Next message').focus();
    h.host.dispatchEvent(new Event('mouseleave'));
    await vi.advanceTimersByTimeAsync(8000); await h.update();
    expect(h.heading()).toBe('Message 2');
    h.button('Previous message').click(); await h.update();
    expect(h.heading()).toBe('Message 1');
    h.button('Previous message').click(); await h.update();
    expect(h.heading()).toBe('Message 3');
    expect(h.announce).toHaveBeenLastCalledWith('Message 3 of 3. Message 3');
    h.button('Next message').blur();
    await vi.advanceTimersByTimeAsync(8000); await h.update();
    expect(h.heading()).toBe('Message 1');
  });

  it('honors reduced motion, shows embedded PNG thumbnails, and falls back to icons when absent or broken', async () => {
    const picture = 'data:image/png;base64,iVBORw0KGgo=';
    const h = mount(async () => [
      campaign('1', { illustration: picture }), campaign('2', { illustration: 'https://example.test/promo.svg' }),
      campaign('3', { illustration: picture + 'AAAA' }),
    ], { reducedMotion: true });
    await h.update();
    await vi.advanceTimersByTimeAsync(16_000); await h.update();
    expect(h.heading()).toBe('Message 1');
    const image = h.host.querySelector('img')!;
    expect(image.alt).toBe('');
    expect(image.getAttribute('src')).toBe(picture);
    image.dispatchEvent(new Event('error')); await h.update();
    expect(h.host.querySelector('img')).toBeNull();
    expect(h.host.querySelector('.gw-icon-tile svg')).toBeTruthy();
    h.button('Next message').click(); await h.update();
    expect(h.host.querySelector('img')).toBeNull();
    h.button('Next message').click(); await h.update();
    expect(h.host.querySelector('img')?.getAttribute('src')).toBe(picture + 'AAAA');
  });

  it('expires a campaign on its exact deadline and picks up a newly scheduled campaign on refresh', async () => {
    const read = vi.fn<() => Promise<readonly OverviewPromotion[]>>()
      .mockResolvedValueOnce([campaign('1', { endsAt: iso(2000) })])
      .mockResolvedValueOnce([campaign('2', { startsAt: iso(60_000) })])
      .mockRejectedValueOnce(new Error('offline'));
    const h = mount(read);
    await h.update();
    expect(h.host.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(2000); await h.update();
    expect(h.host.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(58_000); await h.update();
    expect(h.heading()).toBe('Message 2');
    await vi.advanceTimersByTimeAsync(60_000); await h.update();
    expect(h.host.hidden).toBe(true);
  });

  it('fetches again when visible and discards an older response still in flight', async () => {
    let resolveSlow!: (value: readonly OverviewPromotion[]) => void;
    const slow = new Promise<readonly OverviewPromotion[]>(resolve => { resolveSlow = resolve; });
    const read = vi.fn<() => Promise<readonly OverviewPromotion[]>>().mockReturnValueOnce(slow)
      .mockResolvedValue([campaign('fresh')]);
    const h = mount(read);
    h.hidden.mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange'));
    h.hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange')); await h.update();
    expect(h.heading()).toBe('Message fresh');
    resolveSlow([campaign('stale')]); await h.update();
    expect(h.heading()).toBe('Message fresh');
  });
});
