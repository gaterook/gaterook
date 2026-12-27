import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../../kit/announcer';
import { Toasts } from '../../kit/toast';
import { workspaceIcons } from '../icons';
import { AccessBanner, BrowserSettings, WorkspaceBrowser } from './browser';
import { PaneLayout } from './pane-resize';

const state = {
  enabled: true,
  unavailable: null,
  profiles: [{ id: 'example', browser: 'Example', profile: 'Test' }],
  sites: [],
  excluded: ['hidden.example'],
  blocked: [] as string[],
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
    expect(call.mock.calls.map(([name]) => name)).toEqual(['settings', 'blocked', 'sites']);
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
      expect(call.mock.calls.map(([name]) => name)).toEqual(['settings', 'blocked']);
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
    expect(call.mock.calls.map(([name]) => name)).toEqual(['settings', 'blocked', 'profiles', 'sites', 'excludeSite']);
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
    pane.banner().connect().close();
    await pane.action('new');
    expect(call).toHaveBeenCalledWith('new', { runId: 'r1' });
    f.detectChanges();
    expect(f.nativeElement.querySelector('[aria-current="page"]').textContent).toContain('Welcome');
    const edge = f.nativeElement.querySelector('[role="separator"]');
    for (const [key, width] of [
      ['End', 65],
      ['ArrowLeft', 65],
      ['Home', 35],
      ['ArrowLeft', 37],
      ['Enter', 53],
    ] as const) {
      edge.dispatchEvent(new KeyboardEvent('keydown', { key }));
      f.detectChanges();
      expect(edge.getAttribute('aria-valuenow')).toBe(String(width));
    }
    f.destroy();
    expect(call).toHaveBeenLastCalledWith('hide', { runId: 'r1' });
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
      const split = TestBed.inject(PaneLayout).split;
      split.set(60);
      first.nativeElement.querySelector('[data-web="size"]').click();
      expect(first.componentInstance.phone()).toBe(true);
      first.destroy();
      const again = show();
      expect(split()).toBe(60);
      expect(again.componentInstance.phone()).toBe(true);
      again.destroy();
      const other = show('r2');
      expect(split()).toBe(60);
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

    describe('for agents', () => {
      const address = 'http://localhost:4200/orders';
      /** What the desktop answers. A page comes with the rule that covers it. */
      let answers: Record<string, (data: Record<string, string>) => object | Promise<object>>;
      let blocked: string[];
      let say: ReturnType<typeof vi.spyOn>;
      const desktop = vi.fn(async (name: string, data: object): Promise<object> =>
        name in answers
          ? answers[name](data as Record<string, string>)
          : { value: page({ address, rule: blocked.find((domain) => domain === 'localhost') ?? '' }) },
      );
      beforeEach(() => {
        blocked = [];
        answers = {
          shareState: () => ({ value: null }),
          blocked: () => ({ value: { blocked } }),
          block: ({ site }) => ({ value: { blocked: (blocked = [...blocked, new URL(site).hostname]) } }),
          unblock: ({ domain }) => ({ value: { blocked: (blocked = blocked.filter((d) => d !== domain)) } }),
        };
        desktop.mockClear();
        vi.stubGlobal('workspaceBrowser', desktop);
        say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      });
      async function open() {
        const f = show();
        const shell = f.nativeElement.closest('.beside') as HTMLElement;
        shell.classList.add('gw-shell');
        f.componentRef.setInput('agent', 'claude-desktop');
        const settled = (check: () => void) =>
          vi.waitFor(() => {
            f.detectChanges();
            check();
          });
        const button = () => shell.querySelector<HTMLButtonElement>('#web-site-access');
        const dialog = () => shell.querySelector<HTMLDialogElement>('dialog[open]');
        await f.componentInstance.action('show', { x: 1, y: 60, width: 300, height: 300 });
        f.detectChanges();
        return { f, pane: f.componentInstance, settled, button, dialog };
      }
      const text = (el?: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();

      it('closes the site of the page with one press, and opens it only within a click that names the rule', async () => {
        const { f, settled, button, dialog } = await open();
        expect(text(button())).toBe('Block for agents');
        expect(button()!.getAttribute('aria-label')).toBe('Block localhost for agents');
        button()!.click();
        expect(desktop).toHaveBeenLastCalledWith('block', { site: address });
        await settled(() => expect(text(button())).toBe('Unblock for agents'));
        expect(dialog(), 'nobody is asked').toBeNull();
        expect(document.activeElement).toBe(button());
        expect(say).toHaveBeenLastCalledWith('Agents can no longer use localhost.');
        // The desktop accepts only a click on a button that names this rule.
        expect({ ...button()!.dataset }).toEqual({ web: 'unblock', unblockSite: 'localhost' });
        button()!.click();
        expect(desktop, 'within the click').toHaveBeenLastCalledWith('unblock', { domain: 'localhost' });
        await settled(() => expect(text(button())).toBe('Block for agents'));
        expect(document.activeElement).toBe(button());
        expect(say).toHaveBeenLastCalledWith('Agents can use localhost again.');
        f.destroy();
      });

      it('names the domain that covers the page, and has nothing to block on a blank tab', async () => {
        const { f, pane, button } = await open();
        desktop.mockResolvedValueOnce({ value: page({ address: 'https://login.bank.example/', rule: 'bank.example' }) });
        await pane.action('reload');
        f.detectChanges();
        expect(button()!.getAttribute('aria-label')).toBe('Unblock bank.example for agents');
        // A rule for this host would close every page of this computer, and the page needs none.
        desktop.mockResolvedValueOnce({ value: page({ address: 'http://127.0.0.1:4999/', decides: true }) });
        await pane.action('reload');
        f.detectChanges();
        expect([button(), text(f.nativeElement.querySelector('.studio-web-bottom > :first-child'))]).toEqual([null, 'Closed to agents']);
        desktop.mockResolvedValueOnce({ value: page({ address: '' }) });
        await pane.action('new');
        f.detectChanges();
        expect(button()).toBeNull();
        expect(text(f.nativeElement.querySelector('#web-page'))).toContain('Agents can use every site here that you haven’t blocked.');
        f.destroy();
      });

      it('keeps the list under the options, where a domain or an address goes in and each one comes out', async () => {
        blocked = ['bank.example'];
        const { f, pane, settled, dialog } = await open();
        blocked = ['bank.example', 'shop.example'];
        pane.showOptions();
        const tags = () => [...dialog()!.querySelectorAll('.gw-tag__label')].map(text);
        await settled(() => expect(tags()).toEqual(['bank.example', 'shop.example']));
        const field = () => dialog()!.querySelector<HTMLInputElement>('#options-block')!;
        const add = (value: string) => {
          field().value = value;
          field().dispatchEvent(new Event('input'));
          field().form!.dispatchEvent(new Event('submit', { cancelable: true }));
        };
        const problem = () => text(dialog()!.querySelector('#options-block-error'));
        answers['block'] = () => ({ error: 'DOMAIN' });
        add('bank');
        await settled(() => expect(problem()).toBe('Enter a domain or an address, such as bank.example.'));
        expect(field().value).toBe('bank');
        answers['block'] = () => ({ value: { blocked, by: 'bank.example' } });
        add('https://login.bank.example/');
        await settled(() => expect(problem()).toBe('Already blocked by bank.example.'));
        answers['block'] = () => ({ value: { blocked: (blocked = [...blocked, 'mail.example']) } });
        add('https://mail.example/inbox');
        expect(desktop).toHaveBeenLastCalledWith('block', { site: 'https://mail.example/inbox' });
        await settled(() => expect(tags()).toHaveLength(3));
        expect([problem(), field().value, document.activeElement]).toEqual([undefined, '', field()]);
        const remove = dialog()!.querySelector<HTMLButtonElement>('[aria-label="Unblock shop.example"]')!;
        expect({ ...remove.dataset }).toEqual({ unblockSite: 'shop.example' });
        remove.click();
        expect(desktop, 'within the click').toHaveBeenLastCalledWith('unblock', { domain: 'shop.example' });
        await settled(() => expect(tags()).toEqual(['bank.example', 'mail.example']));
        expect(document.activeElement).toBe(field());
        f.destroy();
      });

      it('never shows a site as blocked or open when it is not', async () => {
        const { f, pane, settled, button } = await open();
        const alert = () => text(f.nativeElement.querySelector('[role="alert"]'));
        answers['block'] = () => ({ error: 'LIMIT' });
        button()!.click();
        await settled(() => expect(alert()).toBe('The list is full. Remove a site first.'));
        expect(text(button())).toBe('Block for agents');
        blocked = ['localhost'];
        await pane.action('reload');
        f.detectChanges();
        answers['unblock'] = () => ({ error: 'DENIED' });
        button()!.click();
        await settled(() => expect(alert()).toBeTruthy());
        expect(text(button())).toBe('Unblock for agents');
        f.destroy();
      });

      it('names GateRook itself where an agent tests it, and takes that page back', async () => {
        const own = page({ own: true, address: 'app://gw/', tabs: [{ id: 't1', title: 'Tasks · GateRook · cbb59071', own: true }] });
        answers['show'] = () => ({ value: own });
        answers['leave'] = () => ({ value: null });
        const { f, pane, settled, button } = await open();
        expect(pane.address().nativeElement.value).toBe('GateRook');
        expect(f.nativeElement.querySelector('.studio-web-tab').textContent).toContain('Tasks · GateRook · cbb59071');
        expect(button()!.getAttribute('aria-label')).toBe('Revoke access for Claude Desktop to this GateRook');
        button()!.click();
        expect(desktop).toHaveBeenLastCalledWith('leave', { runId: 'r1' });
        await settled(() => expect(say).toHaveBeenLastCalledWith('Claude Desktop can no longer use this GateRook.'));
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
