import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Org, TeamInbox, TeamsApi, TeamsStatus } from '../api/teams.api';
import { DesktopBridge } from '../desktop/desktop-bridge';
import { EventStream } from '../events/event-stream';
import { CoreStore } from './core.store';
import { INBOX_REFRESH_MS, TeamsStore, initials, providerName } from './teams.store';

describe('initials', () => {
  it('takes the first letters of two words of a name', () => {
    expect(initials('Alice Martin')).toBe('AM');
    expect(initials('bob')).toBe('BO');
  });

  it('reads an address up to its @', () => {
    expect(initials('alice.martin@acme.example')).toBe('AM');
    expect(initials('bob@acme.example')).toBe('BO');
  });

  it('never leaves the avatar empty', () => {
    expect(initials('')).toBe('?');
  });
});

describe('providerName', () => {
  it('names the providers as people know them', () => {
    expect(providerName('google')).toBe('Google');
    expect(providerName('entra')).toBe('Microsoft');
    expect(providerName(null)).toBe('your identity provider');
  });
});

describe('TeamsStore', () => {
  let world: { status: TeamsStatus; inbox: TeamInbox; reads: number; signOut: () => Promise<void> };
  let desktopFails: string | null;

  function status(state: string, revalidateBy: string | null = null): TeamsStatus {
    return {
      providers: ['google'],
      account: { id: 'ac_alex', provider: 'google', email: 'alex@acme.example', name: 'Alex Morgan', organization: 'acme.example', state, signedInAt: '2026-10-13T08:00:00Z', revalidateBy },
      device: { id: 'dev_alex', accountLabel: 'alex@acme.example', provider: 'google' },
    };
  }

  function inbox(count: number): TeamInbox {
    return { requests: [], windows: [], invitations: [], joins: [], proxies: [], count, complete: true };
  }

  /** Lets the store's effects run and the reads they start answer, a few rounds: one read leads to the next. */
  async function settle(): Promise<void> {
    for (let round = 0; round < 4; round++) {
      TestBed.tick();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    }
    TestBed.tick();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    world = { status: status('signed-in'), inbox: inbox(2), reads: 0, signOut: () => Promise.resolve() };
    desktopFails = null;
    const api: Partial<TeamsApi> = {
      status: () => (world.reads++, Promise.resolve(world.status)),
      inbox: () => Promise.resolve(world.inbox),
      orgs: () => Promise.resolve([]),
      signOut: () => world.signOut(),
      startSignIn: (provider) => Promise.resolve({ id: 'tsi_abc123def456', state: 'waiting', provider, message: null, email: null }),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: TeamsApi, useValue: api },
        { provide: EventStream, useValue: { on: () => () => undefined } },
        { provide: CoreStore, useValue: { running: signal(true) } },
        { provide: DesktopBridge, useValue: { openTeamSignIn: () => (desktopFails ? Promise.reject(new Error(desktopFails)) : Promise.resolve()) } },
      ],
    });
  });
  afterEach(() => vi.useRealTimers());

  it('looks again at who is signed in, so a session the Team Service ended shows as signed out', async () => {
    const store = TestBed.inject(TeamsStore);
    await settle();
    expect(store.signedIn()).toBe(true);
    expect(store.waiting()).toBe(2);
    world.status = status('session-ended');
    await vi.advanceTimersByTimeAsync(INBOX_REFRESH_MS);
    await settle();
    expect(store.signedIn()).toBe(false);
    expect(store.previous()).toBe('alex@acme.example');
    expect(store.waiting()).toBe(0);
    const reads = world.reads;
    await vi.advanceTimersByTimeAsync(INBOX_REFRESH_MS * 2);
    expect(world.reads).toBe(reads);
  });

  it('publishes newly joined companies in the sidebar and discards older reads and former accounts', async () => {
    const store = TestBed.inject(TeamsStore);
    const api = TestBed.inject(TeamsApi);
    let finish: (companies: Org[]) => void = () => {};
    vi.spyOn(api, 'orgs').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await settle();
    const org: Org = { id: 'org-one', name: 'Engineering', kind: 'group', role: 'admin', allowExternal: false,
      version: '1', sources: [], members: [], teams: [], memberCount: 1, memberLimit: 5, followed: true, key: null, invitations: [] };
    store.rememberCompanies('ac_alex', [org, { ...org, id: 'discoverable', role: null }]);
    finish([]);
    await settle();
    expect(store.companies()).toEqual([{ id: org.id, name: org.name }]);
    world.status = { ...world.status, account: { ...world.status.account!, id: 'ac_sam' } };
    await store.refresh();
    store.rememberCompanies('ac_alex', [org]);
    expect(store.companies()).toEqual([]);
  });

  it('drops pending decisions and delayed inbox responses when another account signs in', async () => {
    const store = TestBed.inject(TeamsStore);
    const api = TestBed.inject(TeamsApi);
    await settle();
    let finishFirst!: (value: TeamInbox) => void;
    vi.spyOn(api, 'inbox').mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    const previous = store.refreshInbox(true);
    world.status = { ...world.status, account: { ...world.status.account!, id: 'ac_sam' } };
    world.inbox = inbox(1);
    await store.refresh();
    expect(store.inbox()).toBeNull();
    await settle();
    expect(store.waiting()).toBe(1);
    finishFirst(inbox(7));
    await previous;
    expect(store.waiting()).toBe(1);
  });

  it('clears the pending browser confirmation and share details on account switch', async () => {
    const store = TestBed.inject(TeamsStore);
    await settle();
    await store.confirmInBrowser({ id: 'tsi_test', state: 'waiting', provider: 'google', message: null, email: null },
      { title: 'Internal reports', host: 'host@example.test' });
    world.status = { ...world.status, account: { ...world.status.account!, id: 'ac_sam' } };
    await store.refresh();
    expect(store.confirmation()).toBeNull();
    expect(store.confirmationFor()).toBeNull();
    expect(store.confirmationEnded()).toBeNull();
  });

  it('ignores an older account status delivered after sign-out', async () => {
    const store = TestBed.inject(TeamsStore);
    const api = TestBed.inject(TeamsApi);
    await settle();
    let finishFirst!: (value: TeamsStatus) => void;
    vi.spyOn(api, 'status').mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    const previous = store.refresh();
    world.status = { ...world.status, account: null };
    await store.refresh();
    finishFirst(status('signed-in'));
    await previous;
    expect(store.signedIn()).toBe(false);
    expect(store.inbox()).toBeNull();
  });

  it('keeps a fresh inbox when a slower request returns after a decision', async () => {
    const store = TestBed.inject(TeamsStore);
    const api = TestBed.inject(TeamsApi);
    await settle();
    let finishFirst!: (value: TeamInbox) => void;
    vi.spyOn(api, 'inbox').mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    const previous = store.refreshInbox();
    world.inbox = inbox(0);
    await store.refreshInbox(true);
    finishFirst(inbox(2));
    await previous;
    expect(store.waiting()).toBe(0);
  });

  it('an account its identity provider no longer confirms still shares until its deadline', async () => {
    world.status = status('revalidation-failed', '2026-10-22T17:30:00Z');
    const store = TestBed.inject(TeamsStore);
    await settle();
    expect(store.signedIn()).toBe(true);
    expect(store.signInAgainBy()).toBe('2026-10-22T17:30:00Z');
    expect(store.waiting()).toBe(2);
    world.status = status('signed-in');
    await store.refresh();
    expect(store.signInAgainBy()).toBeNull();
  });

  it('says whether signing out happened, and why not', async () => {
    const store = TestBed.inject(TeamsStore);
    await settle();
    world.signOut = () => Promise.reject(new Error('The core is locked.'));
    expect(await store.signOut(true)).toBe(false);
    expect(store.error()).toBe('The core is locked.');
    expect(store.signedIn()).toBe(true);
    world.signOut = () => (world.status = { ...status('signed-in'), account: null }, Promise.resolve());
    expect(await store.signOut()).toBe(true);
    expect(store.error()).toBeNull();
    expect(store.signedIn()).toBe(false);
  });

  it('a sign-in page that couldn’t be opened is said in the desktop’s words and leaves no sign-in waiting', async () => {
    world.status = { ...status('signed-in'), account: null };
    const store = TestBed.inject(TeamsStore);
    await settle();
    desktopFails = 'GateRook opens only Google’s or Microsoft’s sign-in page.';
    await store.start('google');
    expect(store.error()).toBe('GateRook opens only Google’s or Microsoft’s sign-in page.');
    expect(store.signIn()).toBeNull();
  });
});
