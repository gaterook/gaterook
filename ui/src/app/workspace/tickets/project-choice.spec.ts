import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { TicketSettings } from './ticket-settings';
import type { Binding } from './tickets-store';

const keys = (n: number) => Array.from({ length: n }, (_, i) => 'P' + (i + 1));
const named = (scopes: string[]) => Object.fromEntries(scopes.map((s) => [s, s + ' team']));
const connected: Binding = {
  id: 'jira',
  provider: 'jira',
  host: 'example.atlassian.net',
  method: 'token',
  account: 'Demo Person',
  scopes: ['WEB', 'APP'],
  scopeNames: { WEB: 'Web shop', APP: 'Mobile' },
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const offered = (scopes: string[], more: Partial<Binding> = {}): Binding => ({
  ...connected,
  id: 'new',
  pending: true,
  replaces: 'jira',
  scopes,
  scopeNames: named(scopes),
  ...more,
});

describe('The choice of Jira projects', () => {
  let bindings: Binding[];
  beforeEach(() => {
    bindings = [];
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    window.workspace = {
      'integration.status': async () => ({ value: bindings }),
      'issue.list': async () => ({ value: { issues: [], partial: false } }),
    };
  });
  afterEach(() => {
    delete window.workspace;
  });

  /** Opens the window on an account and works with it like a person. */
  async function review(account: Binding) {
    const save = vi.fn(async (_: object) => ({ value: [connected] }) as object);
    window.workspace!['integration.result'] = save;
    const fixture = TestBed.createComponent(TicketSettings);
    await fixture.componentInstance.store.refresh();
    fixture.componentInstance.open('jira', 'review', account);
    fixture.detectChanges();
    const dialog: HTMLElement = fixture.nativeElement.querySelector('dialog');
    const boxes = () => [...dialog.querySelectorAll<HTMLInputElement>('[data-tracker-scope]')];
    const box = (key: string) => boxes().find((b) => b.dataset['trackerScope'] === key)!;
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-tracker-action="confirm"]')!;
    return {
      fixture,
      component: fixture.componentInstance,
      dialog,
      save,
      confirm,
      box,
      rows: () => boxes().map((b) => b.dataset['trackerScope']),
      ticked: () => boxes().flatMap((b) => (b.checked ? [b.dataset['trackerScope']] : [])),
      text: () => dialog.textContent!.replace(/\s+/g, ' '),
      click: (key: string) => {
        box(key).click();
        fixture.detectChanges();
      },
      search: (text: string) => {
        const field = dialog.querySelector<HTMLInputElement>('input[type=search]')!;
        field.value = text;
        field.dispatchEvent(new Event('input'));
        fixture.detectChanges();
      },
    };
  }

  it('finds projects by key and name and never hides one that is about to be connected', async () => {
    const view = await review(offered(['OPS', 'WEB', 'APP'], { scopeNames: { WEB: 'Web shop' } }));
    expect(view.ticked()).toEqual([]);
    expect(view.confirm.disabled).toBe(true);
    expect(view.text()).toContain('0 of 20 selected');
    view.click('APP');
    view.search('  SHOP web ');
    expect(view.rows()).toEqual(['WEB', 'APP']);
    expect(view.text()).toContain('1 found · 1 of 20 selected');
    expect(view.text()).toContain('Also selected');
    // It can be put back before the next search.
    view.click('APP');
    expect(view.rows()).toEqual(['WEB', 'APP']);
    view.click('APP');
    view.click('WEB');
    view.search('nothing');
    expect(view.text()).toContain('No project matches “nothing”.');
    expect(view.ticked()).toEqual(['WEB', 'APP']);
    // The desktop compares what is ticked in the window with what the window sends.
    view.confirm.click();
    expect(view.save).toHaveBeenCalledExactlyOnceWith({ id: 'new', scopes: ['WEB', 'APP'] });
    await view.fixture.whenStable();
  });

  it('takes twenty projects and not one more', async () => {
    const view = await review(offered(keys(22)));
    for (const key of keys(20)) view.click(key);
    expect(view.text()).toContain('20 of 20 selected');
    expect(view.box('P21').disabled).toBe(true);
    view.click('P3');
    expect(view.box('P21').disabled).toBe(false);
    view.click('P22');
    expect(view.ticked()).toEqual([...keys(20).filter((k) => k !== 'P3'), 'P22']);
  });

  it('needs no choice where there is only one project', async () => {
    const view = await review(offered(['WEB']));
    expect(view.ticked()).toEqual(['WEB']);
    expect(view.confirm.disabled).toBe(false);
  });

  it('keeps the connected projects with a new token and explains one that is gone', async () => {
    bindings = [connected];
    const view = await review(offered(['ART', 'WEB', 'ZOO']));
    expect(view.rows()).toEqual(['WEB', 'APP', 'ART', 'ZOO']);
    expect(view.ticked()).toEqual(['WEB']);
    expect(view.box('APP').disabled).toBe(true);
    expect(view.box('APP').closest('label')!.textContent).toContain('can no longer open it');
    view.click('ZOO');
    view.confirm.click();
    expect(view.save).toHaveBeenCalledExactlyOnceWith({ id: 'new', scopes: ['WEB', 'ZOO'] });
    await view.fixture.whenStable();
  });

  it('shows the connected projects at once and adds the others when they arrive', async () => {
    bindings = [connected];
    let arrive!: (reply: object) => void;
    const read = vi.fn(() => new Promise<object>((resolve) => (arrive = resolve)));
    window.workspace!['integration.scopes'] = read;
    const view = await review(connected);
    expect(read).toHaveBeenCalledExactlyOnceWith({ id: 'jira' });
    expect(view.rows()).toEqual(['WEB', 'APP']);
    expect(view.text()).toContain('Loading your other projects…');
    view.search('ops');
    expect(view.text()).not.toContain('No project matches');
    expect(view.ticked()).toEqual(['WEB', 'APP']);
    arrive({ value: { scopes: ['OPS', 'WEB'], scopeNames: named(['OPS', 'WEB']) } });
    await vi.waitFor(() => expect(view.component.selectedScopes).toEqual(['WEB']));
    view.fixture.detectChanges();
    expect(view.text()).not.toContain('Loading');
    expect(view.rows()).toEqual(['OPS', 'WEB', 'APP']);
    expect(view.ticked()).toEqual(['WEB']);
    view.click('OPS');
    view.search('');
    expect(view.rows()).toEqual(['WEB', 'APP', 'OPS']);
    view.confirm.click();
    expect(view.save).toHaveBeenCalledExactlyOnceWith({ id: 'jira', scopes: ['WEB', 'OPS'] });
    await view.fixture.whenStable();
  });

  it('lets a person change the selection when the others do not load, and try again', async () => {
    bindings = [connected];
    const read = vi
      .fn()
      .mockResolvedValueOnce({ error: 'AUTH_REQUIRED' })
      .mockResolvedValueOnce({ value: { scopes: ['APP', 'OPS', 'WEB'] } });
    window.workspace!['integration.scopes'] = read;
    const view = await review(connected);
    const alert = () => view.dialog.querySelector('[role="alert"]');
    await vi.waitFor(() => {
      view.fixture.detectChanges();
      expect(alert()!.textContent).toContain('Jira no longer accepts your API token.');
    });
    view.click('APP');
    expect(view.ticked()).toEqual(['WEB']);
    expect(view.confirm.disabled).toBe(false);
    [...view.dialog.querySelectorAll('button')]
      .find((b) => b.textContent!.trim() === 'Retry')!
      .click();
    await vi.waitFor(() => {
      view.fixture.detectChanges();
      expect(view.rows()).toEqual(['WEB', 'APP', 'OPS']);
    });
    expect(alert()).toBeNull();
    expect(view.ticked()).toEqual(['WEB']);
  });

  it('takes a key that a long list does not reach', async () => {
    bindings = [connected];
    const view = await review(offered(['ART', 'WEB'], { truncated: true }));
    // Nobody knows whether the account can still open APP, so the core finds out.
    expect(view.ticked()).toEqual(['WEB', 'APP']);
    expect(view.box('APP').disabled).toBe(false);
    expect(view.text()).toContain('Only part of the list is shown.');
    view.search('two words');
    expect(view.rows()).toEqual(['WEB', 'APP']);
    view.search('zoo');
    expect(view.rows()).toEqual(['ZOO', 'WEB', 'APP']);
    view.click('ZOO');
    view.search('');
    expect(view.rows()).toEqual(['WEB', 'APP', 'ZOO', 'ART']);
    expect(view.box('ZOO').closest('label')!.textContent).toContain('checks this key');
    view.save.mockResolvedValueOnce({ error: 'DENIED' });
    view.confirm.click();
    expect(view.save).toHaveBeenCalledExactlyOnceWith({
      id: 'new',
      scopes: ['WEB', 'APP', 'ZOO'],
    });
    await vi.waitFor(() => {
      view.fixture.detectChanges();
      expect(view.text()).toContain('Check that your account can open every selected project.');
    });
    expect(view.ticked()).toEqual(['WEB', 'APP', 'ZOO']);
  });

  it('leaves out the projects of another account on the same site', async () => {
    bindings = [connected];
    const view = await review(offered(['OPS', 'WEB'], { replaces: undefined, truncated: true }));
    expect(view.rows()).toEqual(['OPS', 'WEB']);
    expect(view.ticked()).toEqual([]);
    expect(view.box('WEB').disabled).toBe(true);
    const note = 'Already connected through Demo Person.';
    expect(view.box('WEB').closest('label')!.textContent).toContain(note);
    // The search takes keys that the list does not reach, but not this one.
    view.search('app');
    expect(view.box('APP').disabled).toBe(true);
    expect(view.text()).toContain(note);
    view.search('');
    view.click('OPS');
    view.confirm.click();
    expect(view.save).toHaveBeenCalledExactlyOnceWith({ id: 'new', scopes: ['OPS'] });
    await view.fixture.whenStable();
  });

  it('asks for the token again when the person took too long', async () => {
    const view = await review(offered(['WEB']));
    view.save.mockResolvedValueOnce({ error: 'EXPIRED' });
    view.confirm.click();
    await vi.waitFor(() => expect(view.component.mode).toBe('connect'));
    view.fixture.detectChanges();
    expect(view.text()).toContain('for only five minutes');
    expect(view.confirm.textContent).toContain('Continue');
    expect(view.confirm.dataset['trackerId']).toBeUndefined();
  });
});
