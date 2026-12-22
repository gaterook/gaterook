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
    button(dialog, 'Enter token').click();
    await vi.waitFor(() => expect(component.mode).toBe('review'));
    expect(begin).toHaveBeenCalledExactlyOnceWith({
      provider: 'jira',
      host: 'example.atlassian.net',
      scope: '',
      email: 'demo@example.com',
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
    const token = { ...pending, scopes: ['APP', 'OPS', 'WEB'] };
    window.workspace!['integration.begin'] = async () => ({ value: [signedIn, token] });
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

  it.each([
    ['AUTH_REQUIRED', [], 'a token without scopes'],
    ['DENIED', [], 'your account can open a project there'],
    ['DENIED', [signedIn], 'disconnect this one first'],
    ['UNAVAILABLE', [], 'Unavailable'],
  ] as const)('says what helps after %s', async (error, before, message) => {
    bindings = [...before];
    window.workspace!['integration.begin'] = async () => ({ error });
    const { fixture, component, dialog } = await setup();
    component.open('jira', 'connect');
    Object.assign(component, { host: 'example', email: 'demo@example.com' });
    await component.confirm();
    fixture.detectChanges();
    expect(component.mode).toBe('connect');
    expect(dialog.querySelector('[role="alert"]')!.textContent).toContain(message);
  });
});
