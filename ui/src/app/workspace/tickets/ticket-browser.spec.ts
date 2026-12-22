import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Announcer } from '../../kit/announcer';
import { workspaceIcons } from '../icons';
import { TicketSettings } from './ticket-settings';
import type { Binding } from './tickets-store';

const github: Binding = {
  id: 'active',
  provider: 'github',
  host: 'github.com',
  method: 'token',
  account: 'demo',
  scopes: ['team/ui'],
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const jira: Binding = {
  ...github,
  id: 'first',
  provider: 'jira',
  method: 'signin',
  host: 'first.atlassian.net',
  scopes: ['WEB'],
  scopeNames: { WEB: 'Web team' },
  pending: true,
};

async function setup(compact = false, signIns: Binding['provider'][] = ['jira', 'github']) {
  const fixture = TestBed.createComponent(TicketSettings);
  // The browser sign-in to Jira is kept, but not offered.
  fixture.componentInstance.signIns = signIns;
  fixture.componentRef.setInput('browserAuth', true);
  fixture.componentRef.setInput('compact', compact);
  await fixture.componentInstance.store.refresh();
  fixture.detectChanges();
  const root: HTMLElement = fixture.nativeElement;
  const button = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!;
  return { fixture, component: fixture.componentInstance, root, button };
}

describe('Browser access to ticket systems', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [workspaceIcons()] });
    window.workspace = {
      'integration.status': async () => ({ value: [github] }),
      'issue.list': async () => ({ value: { issues: [], partial: false } }),
    };
  });
  afterEach(() => {
    delete window.workspace;
  });

  it('reviews one Jira site at a time and sends only the selected projects from that site', async () => {
    const second = {
      ...jira,
      id: 'second',
      host: 'second.atlassian.net',
      scopes: Array.from({ length: 21 }, (_, n) => 'TEAM' + n),
      truncated: true,
    };
    const begin = vi.fn(async () => ({ value: [github, jira, second] }));
    const result = vi.fn(async () => ({ value: [github] }));
    window.workspace!['integration.begin'] = begin;
    window.workspace!['integration.result'] = result;
    const { fixture, root, button } = await setup();
    expect(root.textContent).toContain('private repositories');
    expect(root.textContent).toContain('offline access');
    button('[data-tracker-action="signin"][data-tracker-provider="jira"]').click();
    expect(begin).toHaveBeenCalledExactlyOnceWith({ provider: 'jira', method: 'signin' });
    await vi.waitFor(() => expect(root.querySelector('dialog select')).toBeTruthy());
    const confirm = button('dialog [data-tracker-action="confirm"]');
    expect(confirm.dataset['trackerId']).toBe('first');
    expect(confirm.disabled).toBe(true);
    expect(root.querySelector('dialog')!.textContent).toContain('Web team');
    button('[data-tracker-scope="WEB"]').click();
    fixture.detectChanges();
    expect(confirm.disabled).toBe(false);
    const sites = root.querySelector<HTMLSelectElement>('dialog select')!;
    sites.value = second.id;
    sites.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(confirm.dataset['trackerId']).toBe('second');
    expect(confirm.disabled).toBe(true);
    expect(root.textContent).toContain('Only part of the list');
    const scopes = root.querySelectorAll<HTMLInputElement>('dialog input[data-tracker-scope]');
    expect(scopes).toHaveLength(21);
    expect(Array.from(scopes).some((box) => box.checked)).toBe(false);
    for (let i = 19; i >= 0; i--) scopes[i].click();
    fixture.detectChanges();
    expect(scopes[20].disabled).toBe(true);
    scopes[0].click();
    fixture.detectChanges();
    expect(scopes[20].disabled).toBe(false);
    scopes[20].click();
    fixture.detectChanges();
    confirm.click();
    expect(result).toHaveBeenCalledExactlyOnceWith({
      id: 'second',
      scopes: second.scopes.slice(1),
    });
    await fixture.whenStable();
  });

  it('cancels immediately while waiting, ignores late replies and keeps the linked token', async () => {
    let finish!: (reply: { value: Binding[] }) => void;
    const pending = new Promise<{ value: Binding[] }>((resolve) => (finish = resolve));
    const cancel = vi.fn(async () => ({ value: [github] }));
    window.workspace!['integration.begin'] = () => pending;
    window.workspace!['integration.cancel'] = cancel;
    const { fixture, button, component } = await setup();
    button('[data-tracker-action="signin"][data-tracker-provider="github"]').click();
    fixture.detectChanges();
    expect(component.waiting()).toBe(true);
    component.store.busy.set(true);
    button('dialog [data-tracker-action="cancel"][data-tracker-provider="github"]').click();
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ provider: 'github' });
    await fixture.whenStable();
    finish({ value: [github, { ...github, id: 'new', pending: true, method: 'signin' }] });
    await new Promise((resolve) => setTimeout(resolve));
    expect(component.store.bindings()).toEqual([github]);
    expect(component.store.pending()).toEqual([]);
    expect(component.waiting()).toBe(false);
    expect(component.current).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['a first connection', [], jira, 'review', 'Jira Cloud connected'],
    [
      'another token',
      [github],
      { ...github, id: 'new', pending: true },
      'review',
      'GitHub token replaced',
    ],
    [
      'a sign-in instead of a token',
      [github],
      { ...github, id: 'new', pending: true, method: 'signin' },
      'review',
      'GitHub Issues connected',
    ],
    ['another selection', [github], github, 'review', 'GitHub repositories updated'],
    ['the end of a connection', [github], github, 'disconnect', 'GitHub Issues disconnected'],
  ] as const)(
    'tells a person who cannot see the page about %s',
    async (_what, before, binding, mode, news) => {
      const say = vi.spyOn(TestBed.inject(Announcer), 'announce');
      let reply: object = { error: 'UNAVAILABLE' };
      const answer = async () => reply as { value: Binding[] };
      window.workspace!['integration.status'] = async () => ({ value: before });
      window.workspace!['integration.result'] = answer;
      window.workspace!['integration.disconnect'] = answer;
      const { component } = await setup();
      component.open(binding.provider, mode, binding);
      component.selectedScopes = [...binding.scopes];
      await component.confirm();
      expect(component.error()).toBeTruthy();
      expect(say).not.toHaveBeenCalled();
      reply = { value: [] };
      await component.confirm();
      // The region that is read out sits outside the closed window.
      expect(component.dialog().isOpen()).toBe(false);
      expect(say).toHaveBeenCalledExactlyOnceWith(news);
    },
  );

  it('withdraws a browser login if navigation destroys the settings view', async () => {
    const cancel = vi.fn(async () => ({ value: [github] }));
    window.workspace!['integration.begin'] = async () => ({ value: [github, jira] });
    window.workspace!['integration.cancel'] = cancel;
    const { fixture, component } = await setup();
    const login = component.signIn('jira');
    fixture.destroy();
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ provider: 'jira' });
    await login;
    expect(component.store.pending()).toEqual([]);
    expect(component.store.bindings()).toEqual([github]);
  });

  it('never cancels a grant being confirmed when the view changes', async () => {
    const active = { ...jira, pending: false };
    const cancel = vi.fn(async () => ({ value: [] }));
    const result = vi.fn(async () => ({ value: [active] }));
    window.workspace!['integration.result'] = result;
    window.workspace!['integration.cancel'] = cancel;
    window.workspace!['integration.status'] = async () => ({ value: [active] });
    const { fixture, component } = await setup();
    component.open('jira', 'review', jira);
    component.toggle('WEB');
    const confirmation = component.confirm();
    fixture.destroy();
    await confirmation;
    expect(result).toHaveBeenCalledExactlyOnceWith({ id: 'first', scopes: ['WEB'] });
    expect(cancel).not.toHaveBeenCalled();
    expect(component.store.bindings()).toEqual([active]);
  });

  it.each([
    ['EXPIRED', 'timed out'],
    ['CANCELLED', 'cancelled'],
  ])(
    'offers retry after %s from the browser and releases the whole pending grant',
    async (error, message) => {
      const begin = vi
        .fn()
        .mockResolvedValueOnce({ error })
        .mockResolvedValue({ value: [github, jira] });
      const cancel = vi.fn(async () => ({ value: [github] }));
      window.workspace!['integration.begin'] = begin;
      window.workspace!['integration.cancel'] = cancel;
      const { fixture, root, button, component } = await setup(true);
      button('[data-system="Jira"] button').click();
      fixture.detectChanges();
      expect(begin).not.toHaveBeenCalled();
      const login = 'dialog button[data-tracker-action="signin"][data-tracker-provider="jira"]';
      button(login).click();
      await vi.waitFor(() =>
        expect(root.querySelector('dialog [role="alert"]')?.textContent).toContain(message),
      );
      button(login).click();
      await vi.waitFor(() => expect(component.mode).toBe('review'));
      fixture.detectChanges();
      expect(component.selectedScopes).toEqual([]);
      button('dialog [data-tracker-action="cancel"]').click();
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ provider: 'jira' });
      await fixture.whenStable();
    },
  );
});
