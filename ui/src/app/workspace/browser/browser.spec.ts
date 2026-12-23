import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../../kit/announcer';
import { Toasts } from '../../kit/toast';
import { workspaceIcons } from '../icons';
import { AccessBanner, BrowserSettings, WebPeek, WorkspaceBrowser } from './browser';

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
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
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

  it('refuses a domain at its field and keeps the keyboard there', async () => {
    let excluded = state.excluded;
    const call = vi.fn(async (name: string, data: { domain?: string }) => {
      if (name === 'exclude' || name === 'excludeSite') excluded = [...excluded, data.domain!];
      const rows = sites.map((r) => ({ ...r, excluded: excluded.includes(r.site) }));
      return { value: name === 'sites' ? rows : { ...state, excluded, profileSites: rows } };
    });
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(BrowserSettings);
    document.body.append(f.nativeElement);
    try {
      const settings = f.componentInstance;
      const idle = async () => {
        await vi.waitFor(() => expect(settings.busy()).toBe(false));
        f.detectChanges();
        await f.whenStable();
      };
      f.detectChanges();
      await idle();
      const { element } = settings.dialog();
      const add = async (prefix: string, value: string) => {
        const input: HTMLInputElement = f.nativeElement.querySelector(`#${prefix}-domain`);
        input.value = value;
        input.dispatchEvent(new Event('input'));
        f.detectChanges();
        const before = f.nativeElement.querySelector(`#${prefix}-domain-error`);
        input.form!.dispatchEvent(new Event('submit', { cancelable: true }));
        await idle();
        expect(before).toBeNull();
        expect(document.activeElement).toBe(input);
        return f.nativeElement.querySelector(`#${prefix}-domain-error`)?.textContent ?? '';
      };
      for (const wrong of ['', 'com', 'https://bank.example', 'bank.example/login', 'bank.example:443'])
        expect(await add('web', wrong)).toBe('Enter a domain without a protocol or path.');
      expect(await add('web', 'sub.HIDDEN.example.')).toBe('Already excluded by hidden.example.');
      expect(call.mock.calls.map(([name]) => name)).toEqual(['settings']);
      f.nativeElement.querySelector('#web-domain').focus();
      for (const right of ['LocalHost', 'nothidden.example']) {
        expect(await add('web', right)).toBe('');
        expect(call).toHaveBeenLastCalledWith('exclude', { domain: right.toLowerCase() });
      }

      settings.start();
      await idle();
      expect(element.open).toBe(true);
      expect(element.querySelector<HTMLInputElement>('#signin-domain')!.value).toBe('');
      settings.profile.set('example');
      await settings.act('sites');
      await idle();
      expect(await add('signin', 'com')).toBe('Enter a domain without a protocol or path.');
      expect(f.nativeElement.querySelector('#web-domain-error')).toBeNull();
      // The row keeps its place, its button does not.
      const row = element.querySelector<HTMLButtonElement>('[data-exclude-site="second.example"]')!;
      row.focus();
      row.click();
      await idle();
      expect(row.isConnected).toBe(false);
      expect(document.activeElement?.id).toBe('signin-domain');
    } finally {
      f.destroy();
      f.nativeElement.remove();
    }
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
    expect(call).toHaveBeenLastCalledWith('excludeSite', {
      profile: 'example',
      domain: 'second.example',
    });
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

  it('closes the choice of what to share with Escape, except while it works', () => {
    vi.stubGlobal('workspaceBrowser', async () => ({ value: null }));
    const f = TestBed.createComponent(AccessBanner);
    f.componentRef.setInput('runId', 'chat');
    f.detectChanges();
    const escape = () => f.componentInstance.connect().element.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(escape()).toBe(true);
    f.componentInstance.working.set(true);
    expect(escape()).toBe(false);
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
          value: {
            kind: 'app',
            agent: 'Codex',
            label: 'Reader',
            expires: Date.now() + 90000,
            connected: true,
          },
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
      value: {
        current: 'one',
        tabs: [{ id: 'one', title: 'Welcome' }],
        address: 'https://example.org/',
      },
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

  it('keeps the page of a closed browser one click away, for the run on screen only', async () => {
    const pages: Record<string, object> = {
      r1: {
        current: 'b',
        tabs: [{ id: 'b', title: 'Refund RF-2048' }],
        address: 'https://example.org/r',
      },
      r2: { closed: true },
    };
    const call = vi.fn(async (_name: string, { runId }: { runId: string }) => ({
      value: pages[runId],
    }));
    vi.stubGlobal('workspaceBrowser', call);
    const f = TestBed.createComponent(WebPeek);
    const show = vi.fn();
    f.componentInstance.show.subscribe(show);
    const ready = vi.fn();
    f.componentInstance.ready.subscribe(ready);
    f.componentRef.setInput('runId', 'r1');
    const settled = (check: () => void) =>
      vi.waitFor(() => {
        f.detectChanges();
        check();
      });
    const card = () => f.nativeElement.querySelector('button');
    await settled(() => expect(card()?.textContent).toContain('Refund RF-2048'));
    expect(card().textContent).toContain('Browser · example.org');
    card().click();
    expect(show).toHaveBeenCalledOnce();
    // An agent opened another page in the meantime.
    pages['r1'] = { ...pages['r1'], failed: true };
    f.componentRef.setInput('revision', 2);
    await settled(() => expect(card()?.textContent).toContain('Page unavailable'));
    // The card was there all the time.
    expect(ready).toHaveBeenCalledOnce();
    f.componentRef.setInput('runId', 'r2');
    await settled(() => expect(card()).toBeNull());
    expect(call.mock.calls.every(([name]) => name === 'status')).toBe(true);
  });

  describe('beside a conversation', () => {
    const tabs = [
      { id: 'one', title: 'Orders' },
      { id: 'two', title: 'Refunds' },
    ];
    const page = (over: object = {}) => ({
      current: 'one',
      tabs,
      address: 'https://example.org/',
      ...over,
    });
    let reply: object;
    let call: ReturnType<typeof vi.fn<(name: string, data: object) => Promise<{ value: object }>>>;
    beforeEach(() => {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {}
          disconnect() {}
        },
      );
      reply = page();
      call = vi.fn(async () => ({ value: reply }));
      vi.stubGlobal('workspaceBrowser', call);
    });
    afterEach(() => document.querySelectorAll('.beside').forEach((el) => el.remove()));
    function beside<T extends HTMLElement>(el: T) {
      el.classList.add('beside');
      document.body.append(el);
      return el;
    }
    function show(runId = 'r1') {
      const f = TestBed.createComponent(WorkspaceBrowser);
      const pane = beside(document.createElement('div')).appendChild(document.createElement('aside'));
      pane.append(f.nativeElement);
      f.componentRef.setInput('runId', runId);
      f.detectChanges();
      return f;
    }
    const frame = () => new Promise((done) => requestAnimationFrame(done));

    it('comes back as wide as it was, with the page size of each run', () => {
      const first = show();
      first.componentInstance.resize(60);
      first.nativeElement.querySelector('[data-web="size"]').click();
      expect(first.componentInstance.phone()).toBe(true);
      first.destroy();
      const again = show();
      expect(again.componentInstance.split()).toBe(60);
      expect(again.componentInstance.phone()).toBe(true);
      again.destroy();
      const other = show('r2');
      expect(other.componentInstance.split()).toBe(60);
      expect(other.componentInstance.phone()).toBe(false);
      other.destroy();
    });

    it('moves the focus only for what the person does inside it', async () => {
      const prompt = beside(document.createElement('textarea'));
      prompt.focus();
      const f = show();
      const pane = f.componentInstance;
      reply = page({ current: 'two', address: '' });
      await pane.action('show', { x: 1, y: 60, width: 300, height: 300 });
      await frame();
      expect(document.activeElement).toBe(prompt);
      f.detectChanges();
      reply = page();
      f.nativeElement.querySelector('[aria-label="Close Refunds"]').focus();
      await pane.action('close', { tab: 'two' });
      f.detectChanges();
      await frame();
      expect((document.activeElement as HTMLElement).title).toBe('Orders');
      f.nativeElement.querySelector('[data-web="new"]').focus();
      reply = page({
        current: 'three',
        tabs: [...tabs, { id: 'three', title: 'New tab' }],
        address: '',
      });
      await pane.action('new');
      f.detectChanges();
      await frame();
      expect(document.activeElement?.id).toBe('web-url');
      f.destroy();
    });

    it('stops a selection with Escape from the message box, except under a dialog', async () => {
      const f = show();
      reply = page({ selecting: true });
      await f.componentInstance.action('select');
      call.mockClear();
      const escape = () => {
        const event = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      };
      const dialog = beside(document.createElement('dialog'));
      dialog.setAttribute('open', '');
      expect(escape()).toBe(false);
      dialog.remove();
      reply = page();
      expect(escape()).toBe(true);
      await vi.waitFor(() => expect(f.componentInstance.state()?.selecting).toBeFalsy());
      expect(call).toHaveBeenCalledWith('select', { runId: 'r1' });
      expect(escape()).toBe(false);
      f.destroy();
    });

    it('imports cookies over the conversation, with the site in front first', async () => {
      // The rest of Settings is out of reach here.
      const answers: Record<string, unknown> = {
        profiles: state,
        sites,
        import: { sites: 2, cookies: 2, storage: 4, storageError: null, unreadable: 0 },
        shareState: null,
      };
      // The person closes the question that the desktop asks before it excludes a domain.
      let refused = '';
      const desktop = vi.fn(async (name: string) =>
        name === refused
          ? { error: 'CANCELLED' }
          : name === 'settings'
            ? { error: 'DENIED' }
            : { value: name in answers ? answers[name] : reply },
      );
      vi.stubGlobal('workspaceBrowser', desktop);
      reply = page({ address: 'https://app.second.example/orders' });
      const f = show();
      const shell = f.nativeElement.closest('.beside');
      shell.classList.add('gw-shell');
      const pane = f.componentInstance;
      const settings = vi.fn();
      pane.settings.subscribe(settings);
      const settled = (check: () => void) =>
        vi.waitFor(() => {
          f.detectChanges();
          check();
        });
      const idle = () => settled(() => expect(pane.importer().busy()).toBe(false));
      const notice = () => f.nativeElement.querySelector('.studio-web-notice');
      const dialog = () => shell.querySelector(':scope > dialog[open]');
      await pane.action('show', { x: 1, y: 60, width: 300, height: 300 });
      // The desktop accepts the request only while the click on a marked button lasts.
      const start = (button: HTMLButtonElement) => {
        expect(button.dataset['web']).toBe('import');
        desktop.mockClear();
        button.click();
        expect(desktop).toHaveBeenCalledWith('profiles', {});
      };
      start(f.nativeElement.querySelector('.studio-web-bottom [data-web="import"]'));
      await settled(() => expect(dialog()?.textContent).toContain('Browser profile'));
      pane.importer().dialog().close();
      await settled(() => expect(dialog()).toBeNull());
      pane.showOptions();
      start(dialog().querySelector('.gw-toolbar .gw-btn:has([lucideIcon="cookie"])'));
      await settled(() => expect(dialog()?.textContent).toContain('Browser profile'));
      expect(pane.options().element.open).toBe(false);
      const select = dialog().querySelector('select');
      select.value = 'example';
      select.dispatchEvent(new Event('change'));
      await settled(() => expect(dialog().querySelectorAll('#signin-sites li')).toHaveLength(3));
      expect(dialog().querySelector('#signin-sites li').textContent).toMatch(/second\.example\s*Current site/);
      refused = 'exclude';
      await pane.importer().act('exclude', { domain: 'bank.example' });
      f.detectChanges();
      expect(dialog().querySelector('[role="alert"]')).toBeNull();
      refused = '';
      const primary = () => dialog().querySelector('.gw-btn--primary') as HTMLButtonElement;
      expect(primary().dataset['importProfile']).toBeUndefined();
      desktop.mockClear();
      primary().click();
      f.detectChanges();
      expect(primary().dataset['importProfile']).toBe('example');
      // The second click of a double click on Review lands on Import.
      primary().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
      expect(desktop).not.toHaveBeenCalled();
      // The desktop accepts the import only while the click lasts.
      primary().click();
      expect(desktop).toHaveBeenLastCalledWith('import', { profile: 'example' });
      await idle();
      expect(dialog()).toBeNull();
      const toasts = () =>
        TestBed.inject(Toasts)
          .all()
          .map(({ title }) => title);
      expect(toasts()).toEqual(['Imported sign-ins for 2 sites']);
      expect(notice()).toBeNull();
      // What could not be copied stays on screen until the person has read it.
      answers['import'] = { sites: 0, cookies: 0, storage: 0, storageError: 'LOCKED', unreadable: 3 };
      const again = pane.importer();
      again.profile.set('example');
      await again.act('import');
      f.detectChanges();
      expect(toasts()).toHaveLength(1);
      expect(notice().textContent).toContain(
        'No sign-ins were imported. Skipped 3 unreadable cookies. Some local storage was unavailable.',
      );
      expect(notice().getAttribute('role')).toBe('status');
      notice().querySelector('button').click();
      f.detectChanges();
      expect(notice()).toBeNull();
      expect(settings).not.toHaveBeenCalled();
      f.destroy();
      expect(shell.querySelector('dialog')).toBeNull();
    });

    describe('for the agent of the run', () => {
      const here = 'http://localhost:4200';
      /** What the desktop answers. A page always comes with the sites that are allowed now. */
      let answers: Record<string, () => object | Promise<object>>;
      let sites: string[];
      let say: ReturnType<typeof vi.spyOn>;
      const desktop = vi.fn(async (name: string, _data: object): Promise<object> =>
        name in answers ? answers[name]() : { value: page({ address: here + '/orders', sites }) },
      );
      beforeEach(() => {
        sites = [];
        answers = {
          shareState: () => ({ value: null }),
          site: () => ({ value: { agent: 'claude-desktop', connected: true } }),
          siteAllow: () => ({ value: (sites = [here]) }),
          siteRevoke: () => ({ value: (sites = []) }),
        };
        desktop.mockClear();
        vi.stubGlobal('workspaceBrowser', desktop);
        say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      });
      async function open(inputs: object = { connected: true, account: 'dev@acme.example' }) {
        const f = show();
        const shell = f.nativeElement.closest('.beside') as HTMLElement;
        shell.classList.add('gw-shell');
        for (const [name, value] of Object.entries({ agent: 'claude-desktop', ...inputs }))
          f.componentRef.setInput(name, value);
        const settled = (check: () => void) =>
          vi.waitFor(() => {
            f.detectChanges();
            check();
          });
        const button = () => shell.querySelector<HTMLButtonElement>('#web-site-access');
        const dialog = () => shell.querySelector<HTMLDialogElement>('dialog[open]');
        const confirm = () => dialog()!.querySelector<HTMLButtonElement>('.gw-btn--primary');
        await f.componentInstance.action('show', { x: 1, y: 60, width: 300, height: 300 });
        f.detectChanges();
        const ask = async () => {
          button()!.click();
          await settled(() => expect(dialog()).toBeTruthy());
        };
        return { f, pane: f.componentInstance, settled, button, dialog, confirm, ask };
      }
      const text = (el?: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();

      it('allows the exact site after a question that names the app and the account', async () => {
        const { f, settled, button, dialog, confirm, ask } = await open();
        expect(text(button())).toBe('Allow agent');
        expect(button()!.getAttribute('aria-label')).toBe('Allow agent access to ' + here);
        await ask();
        expect(desktop).toHaveBeenCalledWith('site', { runId: 'r1', origin: here });
        expect(text(dialog()!.querySelector('h2'))).toBe('Allow access to this site?');
        expect(text(dialog())).toContain(
          here +
            ' Claude Desktop · dev@acme.example can use this site and its imported sign-in for this run.' +
            ' You can keep browsing and revoke access at any time.',
        );
        expect(sites).toEqual([]);
        // The desktop accepts only a click on a button that names the site and the run.
        expect({ ...confirm()!.dataset }).toEqual({ allowSite: here, runId: 'r1' });
        confirm()!.click();
        expect(desktop, 'within the click').toHaveBeenLastCalledWith('siteAllow', {
          runId: 'r1',
          origin: here,
        });
        await settled(() => expect(text(button())).toBe('Revoke access'));
        expect(dialog()).toBeNull();
        expect(button()!.getAttribute('aria-label')).toBe('Revoke access for Claude Desktop to ' + here);
        expect(document.activeElement).toBe(button());
        expect(say).toHaveBeenLastCalledWith(`Claude Desktop can use ${here} for this run.`);
        button()!.click();
        expect(desktop).toHaveBeenLastCalledWith('siteRevoke', { runId: 'r1', origin: here });
        await settled(() => expect(text(button())).toBe('Allow agent'));
        expect(dialog()).toBeNull();
        expect(document.activeElement).toBe(button());
        expect(say).toHaveBeenLastCalledWith(`Claude Desktop can no longer use ${here}.`);
        f.destroy();
      });

      it('lists every allowed site and takes each one back, whatever page is open', async () => {
        const other = 'http://localhost:4300';
        sites = [here, other];
        answers['siteRevoke'] = () => ({ value: (sites = [here]) });
        const { f, pane, settled, button, dialog } = await open();
        pane.showOptions();
        const rows = () =>
          [...dialog()!.querySelectorAll('[data-web="revoke"]')].map((el) => el.getAttribute('aria-label'));
        expect(rows()).toEqual(['Remove access to ' + here, 'Remove access to ' + other]);
        dialog()!.querySelector<HTMLButtonElement>(`[aria-label="Remove access to ${other}"]`)!.click();
        expect(desktop).toHaveBeenLastCalledWith('siteRevoke', { runId: 'r1', origin: other });
        await settled(() => expect(pane.state()!.sites).toEqual([here]));
        expect(dialog()).toBeNull();
        expect(text(button())).toBe('Revoke access');
        sites = [];
        await pane.action('reload');
        f.detectChanges();
        pane.showOptions();
        expect(text(dialog())).toContain('No sites allowed. Open a page and choose Allow agent to grant access.');
        f.destroy();
      });

      it('has nothing to allow on a blank tab', async () => {
        const { f, pane, button } = await open();
        desktop.mockResolvedValueOnce({ value: page({ address: '', sites: [here] }) });
        await pane.action('new');
        f.detectChanges();
        expect(button()).toBeNull();
        f.destroy();
      });

      it.each([
        ['STALE', 'Site access expired', 'Check the current tab and connected AI account before allowing access.'],
        ['DENIED', 'Site access unavailable', 'Open the page in this run and choose Allow agent again.'],
        ['APPROVALS', 'Site access unavailable', 'You approve what agents do in GRAI on this page'],
        ['LIMIT', 'Too many allowed sites', 'Remove a site under Browser options'],
        ['UNAVAILABLE', 'Site access unavailable', 'Nothing was allowed. Try again.'],
      ])('explains %s instead of allowing', async (error, title, reason) => {
        answers['siteAllow'] = () => ({ error });
        const { f, settled, button, dialog, confirm, ask } = await open();
        await ask();
        confirm()!.click();
        await settled(() => expect(text(dialog()?.querySelector('h2'))).toBe(title));
        expect(text(dialog())).toContain(reason);
        expect(confirm()).toBeNull();
        expect(text(button())).toBe('Allow agent');
        f.destroy();
      });

      it('sends the person to the AI apps while the account of the run is not connected', async () => {
        const { f, dialog, ask } = await open({ connected: false });
        await ask();
        expect(text(dialog()!.querySelector('h2'))).toBe('Connect an AI app first');
        expect(dialog()!.querySelector('a')!.getAttribute('href')).toBe('#settings/apps');
        expect(desktop.mock.calls.some(([name]) => name === 'site')).toBe(false);
        f.destroy();
        // The page may not know yet that the account is gone.
        answers['site'] = () => ({ value: { agent: 'codex', connected: false } });
        const late = await open({ connected: true, agent: 'codex' });
        await late.ask();
        await late.settled(() => expect(text(late.dialog()!.querySelector('h2'))).toBe('Connect an AI app first'));
        late.f.destroy();
      });

      it('asks for an app that does not tell its account', async () => {
        const { f, dialog, ask } = await open({ connected: true, agent: 'codex' });
        await ask();
        expect(text(dialog())).toContain('Codex can use this site and its imported sign-in for this run.');
        f.destroy();
      });

      it('takes the access back when the question closes before the answer', async () => {
        let answer!: () => void;
        answers['siteAllow'] = () => new Promise((done) => (answer = () => done({ value: (sites = [here]) })));
        const { f, pane, settled, button, dialog, confirm, ask } = await open();
        await ask();
        confirm()!.click();
        confirm()!.click();
        expect(desktop.mock.calls.filter(([name]) => name === 'siteAllow')).toHaveLength(1);
        pane.access().close();
        answer();
        await settled(() => expect(desktop.mock.calls.some(([name]) => name === 'siteRevoke')).toBe(true));
        await settled(() => expect(pane.state()!.sites).toEqual([]));
        expect([text(button()), dialog()]).toEqual(['Allow agent', null]);
        f.destroy();
      });

      it('answers a question only with what belongs to it', async () => {
        const held: ((reply: object) => void)[] = [];
        answers['site'] = answers['siteAllow'] = () => new Promise((done) => held.push(done));
        const { f, pane, settled, dialog, confirm, ask } = await open();
        const title = () => text(dialog()?.querySelector('h2'));
        await ask();
        pane.access().close();
        await ask();
        held.shift()!({ value: { agent: 'claude-desktop', connected: false } });
        held.shift()!({ value: { agent: 'claude-desktop', connected: true } });
        await settled(() => expect(title()).toBe('Allow access to this site?'));
        // The person said no while the first approval was on its way, and asks again.
        confirm()!.click();
        pane.access().close();
        await ask();
        held.shift()!({ value: (sites = [here]) });
        await settled(() => expect(desktop.mock.calls.some(([name]) => name === 'siteRevoke')).toBe(true));
        await settled(() => expect(pane.state()!.sites).toEqual([]));
        expect(title()).toBe('Allow access to this site?');
        held.shift()!({ value: { agent: 'claude-desktop', connected: true } });
        // A late failure of an approval that the person gave up opens nothing.
        await settled(() => expect(pane.allowing()).toBe(false));
        confirm()!.click();
        pane.access().close();
        held.shift()!({ error: 'UNAVAILABLE' });
        await settled(() => expect(pane.allowing()).toBe(false));
        expect(dialog()).toBeNull();
        f.destroy();
      });

      it('never shows access as ended when it is not', async () => {
        sites = [here];
        answers['siteRevoke'] = () => ({ error: 'DENIED' });
        const { f, settled, button } = await open();
        button()!.click();
        await settled(() => expect(f.nativeElement.querySelector('[role="alert"]')).toBeTruthy());
        expect(text(button())).toBe('Revoke access');
        f.destroy();
      });
    });

    it('names the source of an imported sign-in and gives way when browsers are off', async () => {
      const f = show();
      reply = page({ imported: 'Example · Work' });
      await f.componentInstance.action('reload');
      f.detectChanges();
      const options = () => f.nativeElement.querySelector('dialog[aria-labelledby="browser-options-title"]');
      expect(options().textContent).toContain('Imported sign-in · Example · Work');
      const off = vi.fn();
      f.componentInstance.off.subscribe(off);
      reply = { off: true };
      await f.componentInstance.action('reload');
      expect(off).toHaveBeenCalledOnce();
      call.mockClear();
      await f.componentInstance.action('reload');
      expect(call).not.toHaveBeenCalled();
      f.destroy();
    });
  });
});
