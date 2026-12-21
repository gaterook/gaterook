import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { provideKitIcons } from '../../kit/icons';
import { AccessBanner, BrowserSettings, WorkspaceBrowser } from './browser';

const state = {
  enabled: true,
  unavailable: null,
  profiles: [{ id: 'example', browser: 'Example', profile: 'Test' }],
  sites: [],
  excluded: ['hidden.example'],
  computer: null,
};
const sites = ['first.example', 'second.example', 'hidden.example'].map((site, i) => ({
  site,
  cookies: 1,
  storage: 2,
  excluded: i === 2,
  imported: i === 1,
}));

describe('Workspace browser', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideKitIcons()] });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('keeps every eligible site in review while filtering, and never imports until confirmed', async () => {
    const call = vi.fn(async (action: string) => ({ value: action === 'sites' ? sites : state }));
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(BrowserSettings);
    f.detectChanges();
    await f.whenStable();
    const settings = f.componentInstance;
    await vi.waitFor(() => expect(settings.state()).toEqual(state));
    settings.profile.set('example');
    await settings.act('sites');
    settings.query.set('first');
    expect(settings.visible().map((s) => s.site)).toEqual(['first.example']);
    settings.review.set(true);
    f.detectChanges();
    const rows = f.nativeElement.querySelectorAll('#signin-review li') as NodeListOf<HTMLElement>;
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('New');
    expect(rows[1].textContent).toContain('Replace');
    expect(call.mock.calls.map(([name]) => name)).toEqual(['settings', 'sites']);
    settings.review.set(false);
    expect(settings.query()).toBe('first');
  });

  it('marks exclusions in place without rereading the profile or losing the filter', async () => {
    const call = vi.fn(async (name: string, _data: object) => {
      if (name === 'sites') return { value: sites };
      if (name === 'excludeSite') {
        return {
          value: {
            ...state,
            excluded: [...state.excluded, 'second.example'],
            profileSites: sites.map((r) =>
              r.site === 'second.example' ? { ...r, excluded: true, imported: false } : r,
            ),
          },
        };
      }
      return { value: state };
    });
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(BrowserSettings);
    f.detectChanges();
    await f.whenStable();
    const settings = f.componentInstance;
    await vi.waitFor(() => expect(settings.state()).toEqual(state));
    await settings.act('profiles');
    f.detectChanges();
    await f.whenStable();
    expect(settings.dialog().isOpen()).toBe(true);
    settings.profile.set('example');
    await settings.act('sites');
    f.detectChanges();
    const dialog = settings.dialog().element;
    const list = dialog.querySelector('#signin-sites')!;
    expect(list.children).toHaveLength(3);
    expect(list.lastElementChild?.textContent).toContain('Excluded');
    settings.query.set('second');
    f.detectChanges();
    const row = list.firstElementChild!;
    row.querySelector<HTMLButtonElement>('[data-exclude-site="second.example"]')!.click();
    await f.whenStable();
    f.detectChanges();
    expect(call).toHaveBeenLastCalledWith('excludeSite', { profile: 'example', domain: 'second.example' });
    expect(call.mock.calls.map(([name]) => name)).toEqual(['settings', 'profiles', 'sites', 'excludeSite']);
    expect(settings.query()).toBe('second');
    expect(list.firstElementChild).toBe(row);
    expect(row.querySelector('.gw-fg-danger')?.textContent).toContain('second.example');
    expect(row.querySelector('.gw-badge--danger')?.textContent).toContain('Excluded');
    expect(row.textContent).not.toContain('Imported');
    expect(row.querySelector('button')).toBeNull();
    expect(dialog.querySelector('[aria-label="Remove exclusion for second.example"]')).toBeTruthy();
    expect(dialog.querySelector('#signin-count')?.textContent).toBe('1 site');
    settings.review.set(true);
    f.detectChanges();
    expect(dialog.querySelectorAll('#signin-review li')).toHaveLength(1);
    expect(dialog.querySelector('#signin-review')?.textContent).toContain('first.example');
  });

  it('checks domain boundaries and rejects a duplicate rule before invoking the desktop', async () => {
    const call = vi.fn(async () => ({ value: state }));
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(BrowserSettings);
    f.detectChanges();
    await f.whenStable();
    const settings = f.componentInstance;
    await vi.waitFor(() => expect(settings.state()).toEqual(state));
    settings.exclude('sub.HIDDEN.example.');
    expect(settings.error()).toContain('already excluded');
    settings.exclude('https://other.example');
    expect(settings.error()).toContain('protocol');
    expect(call).toHaveBeenCalledTimes(1);
    settings.exclude('nothidden.example');
    expect(call).toHaveBeenLastCalledWith('exclude', { domain: 'nothidden.example' });
  });

  it('keeps Stop available while collapsed and isolates the banner by run', async () => {
    const call = vi.fn(async (name: string, payload: { runId: string }) => ({
      value:
        name === 'shareState' && payload.runId === 'one'
          ? {
              kind: 'tab',
              agent: 'Example',
              label: 'https://preview.example',
              connected: true,
              expires: Date.now() + 60000,
            }
          : null,
    }));
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(AccessBanner);
    f.componentRef.setInput('runId', 'one');
    f.detectChanges();
    await f.componentInstance.refresh();
    f.detectChanges();
    expect(f.nativeElement.querySelector('[data-web="stop-share"]').textContent).toContain('Stop sharing');
    f.componentRef.setInput('runId', 'two');
    f.detectChanges();
    expect(f.nativeElement.textContent).not.toContain('preview.example');
    f.componentRef.setInput('runId', 'one');
    f.detectChanges();
    await f.componentInstance.refresh();
    await f.componentInstance.stop();
    expect(call).toHaveBeenLastCalledWith('revoke', { runId: 'one' });
    expect(f.componentInstance.share()).toBeNull();
  });

  it('requires a deliberate app choice, then shows Stop access in the chat', async () => {
    let permissions = false;
    let shared = false;
    const call = vi.fn(async (name: string, _payload: object) => {
      if (name === 'permissions') permissions = true;
      if (name === 'access') return { value: { agent: 'Codex', mac: true, permissions } };
      if (name === 'apps') return { value: [{ id: 'opaque', name: 'Reader', bundleId: 'example.reader' }] };
      if (name === 'allow') shared = true;
      if (name === 'revoke') shared = false;
      if (name === 'shareState' && shared)
        return {
          value: { kind: 'app', agent: 'Codex', label: 'Reader', expires: Date.now() + 90000, connected: true },
        };
      return { value: null };
    });
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(AccessBanner);
    f.componentRef.setInput('runId', 'chat');
    f.componentRef.setInput('requested', true);
    f.detectChanges();
    const el = f.nativeElement as HTMLElement;
    const primary = () => el.querySelector<HTMLButtonElement>('dialog .gw-btn--primary')!;
    const step = async (button: HTMLButtonElement) => {
      button.click();
      await vi.waitFor(() => expect(f.componentInstance.working()).toBe(false));
      f.detectChanges();
    };
    expect(call.mock.calls.every(([name]) => name === 'shareState')).toBe(true);
    await step(el.querySelector<HTMLButtonElement>('[data-web="review-app"]')!);
    expect(call).toHaveBeenCalledWith('access', { runId: 'chat', requested: true });
    expect(el.querySelector('[name="web-method"]')).toBeNull();
    const consent = el.querySelector('dialog[open]')?.textContent?.replace(/\s+/g, ' ');
    expect(consent).toContain('You approve each pointer move, click, double-click, scroll, drag and button press');
    expect(consent).toContain('Typing plain text into the focused editable field also requires approval each time');
    expect(consent).toContain('You review each screenshot before sharing it');
    expect(consent).toContain('Codex and its model provider receive button labels and approved screenshots');
    expect(primary().textContent).toContain('Review permissions');
    expect(permissions).toBe(false);
    await step(primary());
    expect(call.mock.calls.filter(([name]) => name === 'access')).toEqual([
      ['access', { runId: 'chat', requested: true }],
      ['access', { runId: 'chat', requested: true }],
    ]);
    await step(primary());
    expect(primary().disabled).toBe(true);
    const select = el.querySelector('select')!;
    select.value = 'opaque';
    select.dispatchEvent(new Event('change'));
    f.detectChanges();
    expect(primary().disabled).toBe(false);
    await step(primary());
    expect(call).toHaveBeenCalledWith('allow', { runId: 'chat', choice: 'opaque' });
    expect(el.querySelector('dialog[open]')).toBeNull();
    expect(el.querySelector('[data-web="stop-share"]')?.textContent).toContain('Stop access');
    await f.componentInstance.stop();
    expect(shared).toBe(false);
  });

  it('drops a stale native app list when the request expires and never reuses a cancelled review', async () => {
    let finish!: (result: { value: object[] }) => void;
    const list = new Promise<{ value: object[] }>((resolve) => {
      finish = resolve;
    });
    const call = vi.fn(async (name: string) => {
      if (name === 'access') return { value: { agent: 'Codex', mac: true, permissions: true } };
      if (name === 'apps') return list;
      if (name === 'allow') return { error: 'WINDOW' };
      return { value: null };
    });
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(AccessBanner);
    f.componentRef.setInput('runId', 'chat');
    f.componentRef.setInput('requested', true);
    f.detectChanges();
    const banner = f.componentInstance;
    await banner.open();
    const loading = banner.requestAccess('apps');
    f.componentRef.setInput('requested', false);
    f.detectChanges();
    finish({ value: [{ id: 'opaque', name: 'Reader', bundleId: 'example.reader' }] });
    await loading;
    expect(banner.connect().element.open).toBe(false);
    expect(banner.choices()).toEqual([]);
    f.componentRef.setInput('requested', true);
    f.detectChanges();
    await banner.open();
    await banner.requestAccess('apps');
    banner.selection.set('opaque');
    await banner.requestAccess('allow');
    expect(banner.sharing()).toBeNull();
    expect(banner.choices()).toEqual([]);
    expect(banner.reason()).toContain('visible, unprotected window');
    await banner.requestAccess('access');
    expect(banner.sharing()?.agent).toEqual('Codex');
  });

  it('binds every call to the run and adjusts the pane using the keyboard', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const call = vi.fn(async () => ({
      value: { current: 'one', tabs: [{ id: 'one', title: 'Welcome' }], address: 'https://example.org/' },
    }));
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(WorkspaceBrowser);
    f.componentRef.setInput('runId', 'r1');
    f.detectChanges();
    const pane = f.componentInstance;
    await pane.banner().open();
    expect(call).toHaveBeenCalledWith('access', { runId: 'r1' });
    expect(pane.banner().method()).toBe('tab');
    pane.banner().connect().close();
    await pane.action('new');
    expect(call).toHaveBeenCalledWith('new', { runId: 'r1' });
    f.detectChanges();
    expect(f.nativeElement.querySelector('[aria-current="page"]').textContent).toContain('Welcome');
    for (const [key, width] of [
      ['End', 65],
      ['ArrowLeft', 65],
      ['Home', 35],
      ['ArrowLeft', 37],
      ['Enter', 53],
    ] as const) {
      pane.key(new KeyboardEvent('keydown', { key }));
      expect(pane.split()).toBe(width);
    }
    f.destroy();
    expect(call).toHaveBeenLastCalledWith('hide', { runId: 'r1' });
  });
});
