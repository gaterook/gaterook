import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BrowserAccessRefused, BrowserSignIns, CookieImportResult, DesktopBridge, ProfileSite } from '../../core/desktop/desktop-bridge';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwBrowserSignIns } from './browser-sign-ins';

const PROFILES = [
  { id: 'chrome:Default', browser: 'Google Chrome', profile: 'Person 1' },
  { id: 'firefox:abc.default', browser: 'Firefox', profile: 'default' },
];
const MAC_BLOCKED = 'macOS doesn’t let GateRook read the data of Google Chrome. In System Settings, open Privacy & Security, then Files & Folders, '
  + 'and turn on Google Chrome under GateRook. Then try again.';
const SITES: ProfileSite[] = [
  { site: 'github.com', cookies: 12, storage: 3, imported: false, excluded: false },
  { site: 'bank.example', cookies: 3, storage: 0, imported: false, excluded: true },
  { site: 'atlassian.net', cookies: 1, storage: 0, imported: true, excluded: false },
  { site: 'notes.example', cookies: 0, storage: 1, imported: false, excluded: false },
];

describe('Sign-ins from your browser', () => {
  let fixture: ComponentFixture<GwBrowserSignIns>;
  let root: HTMLElement;
  let state: BrowserSignIns;
  let desktop: Record<string, ReturnType<typeof vi.fn>>;
  let toasts: ToastService;
  const text = (e: Element | null) => e?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const button = (label: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => text(b) === label || b.getAttribute('aria-label') === label)!;
  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
    fixture.detectChanges();
  }
  async function create(): Promise<void> {
    fixture = TestBed.createComponent(GwBrowserSignIns);
    root = fixture.nativeElement;
    document.body.appendChild(root);
    await settle();
  }
  async function openWith(profile: string): Promise<HTMLDialogElement> {
    button('Import cookies…').click();
    await settle();
    const dialog = root.querySelector<HTMLDialogElement>('dialog')!;
    const select = dialog.querySelector<HTMLSelectElement>('select')!;
    select.value = profile;
    select.dispatchEvent(new Event('change'));
    await settle();
    return dialog;
  }

  beforeEach(async () => {
    state = { unavailable: null, profiles: PROFILES, sites: [{ site: 'atlassian.net', from: 'Google Chrome · Person 1', importedAt: '2026-12-01T10:00:00.000Z', cookies: 1, storage: 0 }], excluded: ['bank.example'] };
    desktop = {
      browserSignIns: vi.fn(async () => state),
      profileSites: vi.fn(async () => SITES),
      importCookies: vi.fn(async (): Promise<CookieImportResult> => ({ sites: 1, cookies: 12, storage: 3, storageError: null, unreadable: 2, state: { ...state, sites: [...state.sites, { site: 'github.com', from: 'Google Chrome · Person 1', importedAt: '2026-12-11T10:00:00.000Z', cookies: 12, storage: 3 }] } })),
      removeImportedSites: vi.fn(async () => ({ ...state, sites: [] })),
      excludeDomain: vi.fn(async (d: string, on: boolean) => ({ ...state, excluded: on ? [...state.excluded, d] : state.excluded.filter((x) => x !== d) })),
      openBrowserAccessSettings: vi.fn(async () => undefined),
    };
    TestBed.configureTestingModule({ providers: [provideKitIcons(), { provide: DesktopBridge, useValue: desktop }] });
    TestBed.inject(AriaDisabledGuard).install();
    toasts = TestBed.inject(ToastService);
    vi.spyOn(toasts, 'show');
    await create();
  });
  afterEach(() => {
    fixture.destroy();
    document.body.innerHTML = '';
  });

  it('lists imported sites and domains never imported, and removes them', async () => {
    expect(text(root.querySelector('[aria-labelledby="st-signins-t"]'))).toContain('atlassian.net');
    expect(text(root.querySelector('[aria-label="Domains never imported"]'))).toContain('bank.example');

    button('Remove the sign-ins of atlassian.net').click();
    await settle();
    expect(desktop['removeImportedSites']).toHaveBeenCalledWith(['atlassian.net']);
    expect(text(root)).toContain('None imported.');

    button('Allow importing bank.example').click();
    await settle();
    expect(desktop['excludeDomain']).toHaveBeenCalledWith('bank.example', false);
    expect(root.querySelector('[aria-label="Domains never imported"]')).toBeNull();
  });

  it('adds a domain to the list never imported', async () => {
    const input = root.querySelector<HTMLInputElement>('#st-signins-never')!;
    input.value = ' mail.example ';
    input.dispatchEvent(new Event('input'));
    await settle();
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(desktop['excludeDomain']).toHaveBeenCalledWith('mail.example', true);
    expect(input.value).toBe('');
    expect(text(root.querySelector('[aria-label="Domains never imported"]'))).toContain('mail.example');
  });

  it('imports the chosen sites of a profile, never the excluded ones', async () => {
    button('Import cookies…').click();
    await settle();
    const dialog = root.querySelector<HTMLDialogElement>('dialog')!;
    expect(dialog.open).toBe(true);
    const select = dialog.querySelector<HTMLSelectElement>('select')!;
    expect([...select.options].map((o) => o.text)).toEqual(['Choose a profile', 'Google Chrome · Person 1', 'Firefox · default']);
    expect(desktop['profileSites']).not.toHaveBeenCalled();

    select.value = 'chrome:Default';
    select.dispatchEvent(new Event('change'));
    await settle();
    expect(desktop['profileSites']).toHaveBeenCalledWith('chrome:Default');
    const boxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    // Excluded sites come last and can't be picked.
    expect(boxes.map((b) => b.value)).toEqual(['github.com', 'atlassian.net', 'notes.example', 'bank.example']);
    expect(boxes[3]!.disabled).toBe(true);
    // What each site has, without a kind it has none of.
    const label = (site: string) => text(dialog.querySelector(`input[value="${site}"]`)!.closest('label'));
    expect(label('github.com')).toBe('github.com · 12 cookies · 3 Local Storage items');
    expect(label('atlassian.net')).toBe('atlassian.net · 1 cookie · imported');
    expect(label('notes.example')).toBe('notes.example · 1 Local Storage item');

    button('Select all').click();
    await settle();
    expect(button('Import 3 sites')).toBeTruthy();
    boxes[1]!.click();
    boxes[2]!.click();
    await settle();
    button('Import 1 site').click();
    await settle();
    expect(desktop['importCookies']).toHaveBeenCalledWith('chrome:Default', ['github.com']);
    expect(dialog.open).toBe(false);
    expect(toasts.show).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: 'Sign-ins imported',
      body: '12 cookies and 3 Local Storage items of 1 site from Google Chrome · Person 1. 2 cookies are protected by the browser and stayed there.' }));
    expect(text(root.querySelector('[aria-labelledby="st-signins-t"]'))).toContain('github.com');
  });

  it('puts a site on the list never imported from the dialog', async () => {
    const dialog = await openWith('chrome:Default');
    button('Never import github.com').click();
    await settle();
    expect(desktop['excludeDomain']).toHaveBeenCalledWith('github.com', true);
    expect(dialog.querySelector<HTMLInputElement>('input[value="github.com"]')!.disabled).toBe(true);
    expect(text(root.querySelector('[aria-label="Domains never imported"]'))).toContain('github.com');
  });

  it('shows why an import fails and keeps the dialog open', async () => {
    desktop['importCookies']!.mockRejectedValue(new Error('Google Chrome keeps its cookies locked while it runs. Quit Google Chrome, then try again.'));
    const dialog = await openWith('chrome:Default');
    dialog.querySelector<HTMLInputElement>('input[value="github.com"]')!.click();
    await settle();
    button('Import 1 site').click();
    await settle();
    expect(dialog.open).toBe(true);
    expect(text(dialog.querySelector('[role="alert"]'))).toBe('Google Chrome keeps its cookies locked while it runs. Quit Google Chrome, then try again.');
    // The import button is the way to try again: the sites stay, and so does the choice. Settings change nothing here.
    expect(button('Try again')).toBeUndefined();
    expect(button('Open System Settings')).toBeUndefined();
    expect(button('Import 1 site')).toBeTruthy();
  });

  it('says what to turn on when macOS refuses an import, and opens Files & Folders', async () => {
    desktop['importCookies']!.mockRejectedValue(new BrowserAccessRefused(MAC_BLOCKED, 'Google Chrome', 'GateRook'));
    const dialog = await openWith('chrome:Default');
    dialog.querySelector<HTMLInputElement>('input[value="github.com"]')!.click();
    await settle();
    button('Import 1 site').click();
    await settle();
    const alert = dialog.querySelector('[role="alert"]')!;
    expect(text(alert.querySelector('.gw-alert__title'))).toBe('macOS doesn’t let GateRook read Google Chrome’s data');
    // The steps come first, the button after them.
    expect([...alert.querySelectorAll('ol > li')].map(text)).toEqual([
      'Choose Open System Settings. It opens Privacy & Security › Files & Folders.',
      'Expand GateRook and turn on Google Chrome.',
      'Come back and choose Import.',
    ]);
    const open = button('Open System Settings');
    expect(alert.querySelector('ol')!.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button('Try again')).toBeUndefined();
    open.click();
    await settle();
    expect(desktop['openBrowserAccessSettings']).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector('[role="status"]')).toBeNull();
    expect(button('Import 1 site')).toBeTruthy();
  });

  it('names the app that started a development run, and says where to go when System Settings doesn\'t open', async () => {
    desktop['profileSites']!.mockRejectedValueOnce(new BrowserAccessRefused(MAC_BLOCKED, 'Brave Browser', null));
    desktop['openBrowserAccessSettings']!.mockRejectedValueOnce(new Error('Open System Settings from the GateRook window.'));
    const dialog = await openWith('chrome:Default');
    const alert = dialog.querySelector('[role="alert"]')!;
    expect(text(alert.querySelectorAll('ol > li')[1]!)).toBe('Expand the app you started GateRook from, such as your terminal or code editor, and turn on Brave Browser.');
    expect(text(alert.querySelectorAll('ol > li')[2]!)).toBe('Come back and choose Try again.');
    button('Open System Settings').click();
    await settle();
    expect(text(alert.querySelector('[role="status"]'))).toBe('System Settings didn’t open. Open it from the Apple menu, then Privacy & Security › Files & Folders.');
    // Reading again clears the note with the refusal.
    button('Try again').click();
    await settle();
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(dialog.querySelector('[role="status"]')).toBeNull();
  });

  it('says why a profile\'s sites couldn\'t be read, without a spinner left turning, and reads them again', async () => {
    desktop['profileSites']!.mockRejectedValueOnce(new BrowserAccessRefused(MAC_BLOCKED, 'Google Chrome', 'GateRook'));
    desktop['profileSites']!.mockRejectedValueOnce(new BrowserAccessRefused(MAC_BLOCKED, 'Google Chrome', 'GateRook'));
    const dialog = await openWith('chrome:Default');
    expect(text(dialog.querySelector('[role="alert"]'))).toContain('Expand GateRook and turn on Google Chrome.');
    expect(dialog.querySelector('[aria-label="Reading the profile’s sites"]')).toBeNull();
    // Still refused: the keyboard stays on Try again.
    button('Try again').click();
    await settle();
    expect(document.activeElement).toBe(button('Try again'));
    expect(dialog.querySelector('input[type=checkbox]')).toBeNull();

    button('Try again').click();
    await settle();
    expect(desktop['profileSites']).toHaveBeenCalledTimes(3);
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(dialog.querySelectorAll('input[type=checkbox]').length).toBe(4);
    expect(document.activeElement).toBe(dialog.querySelector('select'));

    // Another profile starts afresh.
    desktop['profileSites']!.mockRejectedValueOnce(new Error('Firefox kept changing its cookies while GateRook read them. Try again.'));
    const select = dialog.querySelector<HTMLSelectElement>('select')!;
    select.value = 'firefox:abc.default';
    select.dispatchEvent(new Event('change'));
    await settle();
    expect(text(dialog.querySelector('[role="alert"]'))).toContain('Firefox kept changing');
    select.value = 'chrome:Default';
    select.dispatchEvent(new Event('change'));
    await settle();
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(button('Try again')).toBeUndefined();
  });

  it('looks for the browsers again when they couldn\'t be listed', async () => {
    desktop['browserSignIns']!.mockRejectedValueOnce(new Error('GateRook couldn\'t do that with your browser\'s sign-ins.'));
    button('Import cookies…').click();
    await settle();
    const dialog = root.querySelector<HTMLDialogElement>('dialog')!;
    expect(text(dialog.querySelector('[role="alert"]'))).toContain('couldn\'t do that');
    expect(dialog.querySelector('[aria-label="Looking for browsers"]')).toBeNull();
    const retry = button('Try again');
    retry.focus();
    retry.click();
    await settle();
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect([...dialog.querySelector<HTMLSelectElement>('select')!.options].map((o) => o.text)).toEqual(['Choose a profile', 'Google Chrome · Person 1', 'Firefox · default']);
    expect(document.activeElement).toBe(dialog.querySelector('select'));
  });

  it('says why imports are unavailable and refuses to import', async () => {
    state = { ...state, unavailable: 'GateRook can’t protect imported sign-ins on this computer.' };
    fixture.destroy();
    await create();
    expect(text(root)).toContain('can’t protect imported sign-ins');
    const dialog = await openWith('chrome:Default');
    dialog.querySelector<HTMLInputElement>('input[value="github.com"]')!.click();
    await settle();
    const go = button('Import 1 site');
    expect(go.getAttribute('aria-disabled')).toBe('true');
    go.click();
    await settle();
    expect(desktop['importCookies']).not.toHaveBeenCalled();
  });

  it('imports the cookies when the profile\'s Local Storage can\'t be read, and says why it wasn\'t', async () => {
    desktop['importCookies']!.mockResolvedValue({ sites: 1, cookies: 12, storage: 0, unreadable: 0, state,
      storageError: 'Google Chrome keeps its Local Storage locked while it runs. Quit Google Chrome, then try again.' });
    const dialog = await openWith('chrome:Default');
    dialog.querySelector<HTMLInputElement>('input[value="github.com"]')!.click();
    await settle();
    button('Import 1 site').click();
    await settle();
    expect(dialog.open).toBe(false);
    expect(toasts.show).toHaveBeenCalledWith({ tone: 'warning', title: 'Sign-ins imported',
      body: '12 cookies of 1 site from Google Chrome · Person 1. Google Chrome keeps its Local Storage locked while it runs. Quit Google Chrome, then try again.' });
  });

  it('says nothing was imported when no cookie or Local Storage could be read', async () => {
    desktop['importCookies']!.mockResolvedValue({ sites: 0, cookies: 0, storage: 0, unreadable: 4, storageError: null, state });
    const dialog = await openWith('chrome:Default');
    dialog.querySelector<HTMLInputElement>('input[value="notes.example"]')!.click();
    await settle();
    button('Import 1 site').click();
    await settle();
    expect(toasts.show).toHaveBeenCalledWith({ tone: 'warning', title: 'Nothing imported',
      body: 'No cookie or Local Storage of the chosen sites could be read. 4 cookies are protected by the browser and stayed there.' });
  });
});
