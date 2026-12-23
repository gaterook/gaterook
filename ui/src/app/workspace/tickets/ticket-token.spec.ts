import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceIcons } from '../icons';
import { SourceNotes } from './source-notes';
import { TicketSettings } from './ticket-settings';
import type { Binding } from './tickets-store';

const signedIn: Binding = {
  id: 'jira',
  provider: 'jira',
  host: 'example.atlassian.net',
  method: 'signin',
  account: 'Demo Person',
  scopes: ['WEB', 'APP'],
  checked: '2026-01-01T00:00:00Z',
  pending: false,
};
const pending: Binding = { ...signedIn, id: 'new', method: 'token', pending: true };
const token = 'demo-token';
/** The text as a person reads it, whatever the lines of the template. */
const plain = (element: Element) => element.textContent!.replace(/\s+/g, ' ');

describe('Jira with an API token', () => {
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

  async function setup(compact = false) {
    const fixture = TestBed.createComponent(TicketSettings);
    fixture.componentRef.setInput('browserAuth', true);
    fixture.componentRef.setInput('compact', compact);
    await fixture.componentInstance.store.refresh();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const card = (name: string) => root.querySelector<HTMLElement>(`[data-system="${name}"]`)!;
    const button = (within: HTMLElement, text: string) =>
      [...within.querySelectorAll('button')].find((b) => b.textContent!.trim() === text)!;
    const dialog = root.querySelector<HTMLDialogElement>('dialog')!;
    const fill = (label: string, value: string) => {
      const row = [...dialog.querySelectorAll('label')].find((l) => l.textContent!.includes(label));
      const input = row!.querySelector('input')!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    return { fixture, component: fixture.componentInstance, root, card, button, dialog, fill };
  }

  it('never offers the browser sign-in, and GitHub keeps both ways', async () => {
    const { root, card, button } = await setup();
    const signIns = [...root.querySelectorAll<HTMLElement>('[data-tracker-action="signin"]')];
    expect(signIns.map((b) => b.dataset['trackerProvider'])).toEqual(['github']);
    expect(root.textContent).not.toContain('Sign in with Atlassian');
    expect(card('Jira').querySelectorAll('.gw-btn--primary')).toHaveLength(1);
    expect(button(card('Jira'), 'Use API token').className).toContain('gw-btn--primary');
    expect(button(card('GitHub'), 'Use token')).toBeTruthy();
  });

  it('opens the form right away on the first page and links to the page for tokens', async () => {
    const { fixture, component, card, dialog } = await setup(true);
    card('GitHub').querySelector('button')!.click();
    fixture.detectChanges();
    expect(component.mode).toBe('choose');
    component.dialog().close();
    card('Jira').querySelector('button')!.click();
    fixture.detectChanges();
    expect(component.mode).toBe('connect');
    const link = dialog.querySelector('a')!;
    expect(link.textContent).toContain('Create an API token');
    expect(link.href).toBe('https://id.atlassian.com/manage-profile/security/api-tokens');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noreferrer');
    const hint = dialog.querySelector('#' + link.getAttribute('aria-describedby'))!;
    expect(plain(hint)).toContain('not the one with scopes');
    component.dialog().close();
    component.open('github', 'connect');
    fixture.detectChanges();
    expect(dialog.querySelector('a')).toBeNull();
  });

  it.each([
    'example',
    ' Example.atlassian.net ',
    'https://example.atlassian.net/browse/WEB-12?filter=1',
  ])('accepts %j as the site and then offers the projects of the account', async (site) => {
    const begin = vi.fn(async () => ({ value: [pending] }));
    window.workspace!['integration.begin'] = begin;
    const { fixture, component, card, button, dialog, fill } = await setup();
    button(card('Jira'), 'Use API token').click();
    fixture.detectChanges();
    await fixture.whenStable();
    fill('Jira Cloud site', site);
    fill('Atlassian email', 'demo@example.com ');
    fixture.detectChanges();
    expect(dialog.textContent).not.toContain('Repositories');
    const next = button(dialog, 'Continue');
    expect(next.disabled).toBe(true);
    fill('API token', ` ${token}\n`);
    fixture.detectChanges();
    next.click();
    await vi.waitFor(() => expect(component.mode).toBe('review'));
    expect(begin).toHaveBeenCalledExactlyOnceWith({
      provider: 'jira',
      host: 'example.atlassian.net',
      scope: '',
      email: 'demo@example.com',
      token,
    });
    fixture.detectChanges();
    expect(dialog.querySelectorAll('[data-tracker-scope]')).toHaveLength(2);
    expect(dialog.querySelectorAll(':checked')).toHaveLength(0);
  });

  it('explains the shared limit to a person who is signed in and takes over their projects', async () => {
    bindings = [signedIn];
    const { fixture, component, card, button, dialog } = await setup();
    const jira = card('Jira');
    expect(jira.textContent).toContain('shares one hourly limit');
    expect(jira.textContent).not.toContain('Sign in');
    expect(jira.querySelector('.gw-btn--primary')).toBe(button(jira, 'Use API token'));
    expect(button(jira, 'Disconnect')).toBeTruthy();
    button(jira, 'Manage projects').click();
    fixture.detectChanges();
    expect(plain(dialog)).toContain('Use an API token to choose other projects.');
    component.dialog().close();
    button(jira, 'Use API token').click();
    expect(component.host).toBe('example.atlassian.net');
    const offer = { ...pending, replaces: 'jira', scopes: ['APP', 'OPS', 'WEB'] };
    window.workspace!['integration.begin'] = async () => ({ value: [signedIn, offer] });
    component.email = 'demo@example.com';
    await component.confirm();
    expect(component.selectedScopes).toEqual(['WEB', 'APP']);
  });

  it('shows a connected token without a word about the sign-in', async () => {
    bindings = [{ ...signedIn, method: 'token' }];
    const { card, button } = await setup();
    const jira = card('Jira');
    expect(jira.textContent).not.toContain('shares one hourly limit');
    expect(jira.textContent).not.toContain('Atlassian sign-in');
    expect(jira.querySelector('.gw-btn--primary')).toBeNull();
    expect(button(jira, 'Replace token')).toBeTruthy();
  });

  it('says that a token is no longer accepted and leads to a new one', async () => {
    bindings = [{ ...signedIn, method: 'token' }];
    window.workspace!['issue.list'] = async () => ({ error: 'AUTH_REQUIRED' });
    const { fixture, component, card, button } = await setup();
    const jira = card('Jira');
    const state = () => jira.querySelector('.gw-status')!.textContent!.trim();
    expect(state()).toBe('Token refused');
    expect(plain(jira)).toContain('It may have expired or been revoked.');
    expect(jira.querySelector('.gw-btn--primary')).toBe(button(jira, 'Replace token'));
    const notes = TestBed.createComponent(SourceNotes);
    notes.detectChanges();
    const note: HTMLElement = notes.nativeElement;
    expect(plain(note)).toContain('Jira no longer accepts your API token.');
    expect(note.querySelector('a')!.getAttribute('href')).toBe('#settings');
    // Another try with the same token helps nobody, and a link would lead away from a window.
    expect(note.querySelector('button')).toBeNull();
    notes.componentRef.setInput('short', true);
    notes.detectChanges();
    expect(note.querySelector('a, button')).toBeNull();
    window.workspace!['issue.list'] = async () => ({ value: { issues: [], partial: false } });
    await component.store.refresh();
    fixture.detectChanges();
    expect(state()).toBe('Connected');
  });

  it('closes with Escape, except while it checks the token', async () => {
    const { fixture, component, dialog } = await setup();
    const escape = () => dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    component.connect('jira');
    fixture.detectChanges();
    // An event handler of a template that returns false would keep the window open.
    expect(escape()).toBe(true);
    component.busy.set(true);
    expect(escape()).toBe(false);
  });

  it('puts the cursor into the first field that the person has to fill in', async () => {
    bindings = [
      {
        ...signedIn,
        id: 'github',
        provider: 'github',
        host: 'github.com',
        scopes: ['demo/web'],
        method: 'token',
      },
    ];
    const { fixture, component, card, button, dialog } = await setup();
    document.body.append(fixture.nativeElement);
    const field = () => dialog.querySelector('[autofocus]')?.getAttribute('name');
    button(card('GitHub'), 'Replace token').click();
    // The window waits for its content.
    expect(dialog.open).toBe(false);
    fixture.detectChanges();
    expect(dialog.open).toBe(true);
    expect(field()).toBe('token');
    component.dismiss();
    component.connect('github');
    fixture.detectChanges();
    [...dialog.querySelectorAll('button')]
      .find((b) => b.textContent!.includes('personal access token'))!
      .click();
    fixture.detectChanges();
    expect(field()).toBe('scope');
    expect(document.activeElement!.getAttribute('name')).toBe('scope');
  });

  it('takes the token in the same form and does not keep it there', async () => {
    const begin = vi.fn(async (_: object): Promise<object> => ({ error: 'AUTH_REQUIRED' }));
    window.workspace!['integration.begin'] = begin;
    const { fixture, component, card, button, dialog, fill } = await setup();
    button(card('Jira'), 'Use API token').click();
    fixture.detectChanges();
    await fixture.whenStable();
    const field = () => dialog.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(field().autocomplete).toBe('off');
    fill('Jira Cloud site', 'example');
    fill('Atlassian email', 'demo@example.com');
    fill('API token', token);
    fixture.detectChanges();
    // Enter in a field presses this button, and the desktop looks for what it says about the call.
    const next = button(dialog, 'Continue');
    expect([next.type, next.form]).toEqual(['submit', field().form]);
    expect(next.dataset).toMatchObject({ trackerAction: 'token', trackerProvider: 'jira' });
    expect(next.dataset['trackerId']).toBeUndefined();
    next.click();
    // The desktop accepts the call only during the click.
    expect(begin).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(component.error()).toContain('did not accept'));
    // A wrong email needs no other token.
    expect(component.token).toBe(token);
    begin.mockResolvedValueOnce({ value: [pending] });
    await component.confirm();
    expect([component.mode, component.token]).toEqual(['review', '']);
    component.open('jira', 'connect');
    component.token = token;
    component.dialog().close();
    await vi.waitFor(() => expect(component.token).toBe(''));
  });

  it('keeps several accounts apart and gives a new token to the one that asks for it', async () => {
    const first: Binding = { ...signedIn, method: 'token' };
    const second = {
      ...first,
      id: 'second',
      host: 'second.atlassian.net',
      account: 'Other Person',
    };
    bindings = [first, second];
    const begin = vi.fn(async (_: object) => ({ value: bindings }));
    const disconnect = vi.fn(async (_: object) => ({ value: [first] }));
    window.workspace!['integration.begin'] = begin;
    window.workspace!['integration.disconnect'] = disconnect;
    const { fixture, component, root, card, button, dialog } = await setup();
    const account = (id: string) => root.querySelector<HTMLElement>(`[data-account="${id}"]`)!;
    expect(plain(card('Jira'))).toContain('2 accounts connected');
    expect(plain(account('jira'))).toContain('Demo Person Connected example.atlassian.net');
    expect(plain(account('second'))).toContain('Other Person Connected second.atlassian.net');
    const choices = [...root.querySelectorAll('#default-system option')];
    expect(choices.map((o) => o.textContent!.trim())).toEqual([
      'Jira · example.atlassian.net',
      'Jira · second.atlassian.net',
    ]);

    button(account('second'), 'Replace token').click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(plain(dialog)).toContain('Sign in as Other Person with an API token');
    expect(component.host).toBe('second.atlassian.net');
    Object.assign(component, { email: 'other@example.com', token });
    const next = dialog.querySelector<HTMLButtonElement>('[data-tracker-action="token"]')!;
    expect(next.dataset['trackerId']).toBe('second');
    await component.confirm();
    expect(begin).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'second' }));
    component.dialog().close();

    button(card('Jira'), 'Add account').click();
    fixture.detectChanges();
    expect([component.mode, component.host]).toEqual(['connect', '']);
    expect(next.dataset['trackerId']).toBeUndefined();
    Object.assign(component, { host: 'third', email: 'demo@example.com', token });
    await component.confirm();
    expect(begin.mock.lastCall![0]).not.toHaveProperty('id');
    component.dialog().close();

    bindings = [first];
    button(account('second'), 'Disconnect').click();
    await component.confirm();
    expect(disconnect).toHaveBeenLastCalledWith({ id: 'second' });
    fixture.detectChanges();
    expect(plain(card('Jira'))).toContain('1 account connected');
    expect(root.querySelector('#default-system')).toBeNull();
  });

  it.each([
    ['AUTH_REQUIRED', 'a token without scopes'],
    ['DENIED', 'your account can open a project there'],
    ['INVALID_INPUT', 'Copy the whole token'],
    ['OTHER_ACCOUNT', 'use “Add account”'],
    ['UNAVAILABLE', 'Unavailable'],
  ] as const)('says what helps after %s', async (error, message) => {
    window.workspace!['integration.begin'] = async () => ({ error });
    const { fixture, component, dialog } = await setup();
    component.open('jira', 'connect');
    Object.assign(component, { host: 'example', email: 'demo@example.com', token });
    await component.confirm();
    fixture.detectChanges();
    expect(component.mode).toBe('connect');
    expect(dialog.querySelector('[role="alert"]')!.textContent).toContain(message);
  });
});
