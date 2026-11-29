import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/api-error';
import { Org, TeamInbox, TeamsApi, TeamsStatus } from '../api/teams.api';
import { DesktopBridge } from '../desktop/desktop-bridge';
import { EventStream } from '../events/event-stream';
import { CoreStore } from './core.store';
import { INBOX_REFRESH_MS, SIGN_IN_REFRESH_MS, TeamsStore, initials, providerName } from './teams.store';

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
    return { requests: [], windows: [], invitations: [], proxies: [], count, complete: true };
  }

  function verificationError(state: 'pending' | 'required'): ApiError {
    const problem = { type: 'urn:gaterook:teams:revalidation-' + state };
    return new ApiError('conflict', 409, problem, problem);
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

  it('reads ongoing Microsoft verification locally, waits for a slow read and reloads once on recovery', async () => {
    const api = TestBed.inject(TeamsApi);
    world.status = { ...world.status, providers: ['google', 'entra'],
      account: { ...world.status.account!, provider: 'entra', verificationPending: true,
        revalidateBy: new Date(Date.now() + 3600000).toISOString() } };
    const inboxRead = vi.spyOn(api, 'inbox');
    const directory = vi.spyOn(api, 'orgs');
    const browser = vi.spyOn(api, 'startSignIn');
    const store = TestBed.inject(TeamsStore);
    await settle();
    expect(store.verifyingSignIn()).toBe(true);
    expect(store.previousProvider()).toBe('entra');
    const orgReads = directory.mock.calls.length;
    world.status = { ...world.status, account: { ...world.status.account! } };
    await vi.advanceTimersByTimeAsync(SIGN_IN_REFRESH_MS);
    await settle();
    expect(store.signInRevision()).toBe(0);
    expect(store.verifyingSignIn()).toBe(true);
    expect(directory).toHaveBeenCalledTimes(orgReads);

    let finish!: (value: TeamsStatus) => void;
    const read = vi.spyOn(api, 'status').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(3 * SIGN_IN_REFRESH_MS);
    expect(read).toHaveBeenCalledTimes(1);
    finish({ ...world.status, account: { ...world.status.account!, verificationPending: false, revalidateBy: null } });
    await settle();
    expect(store.verifyingSignIn()).toBe(false);
    expect(store.signInAgainBy()).toBeNull();
    expect(store.signInRevision()).toBe(1);
    expect(inboxRead.mock.calls.filter(([fresh]) => fresh)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3 * SIGN_IN_REFRESH_MS);
    expect(read).toHaveBeenCalledTimes(1);
    expect(browser).not.toHaveBeenCalled();
  });

  it('ends the verification as soon as a Team Service read is answered, without waiting for the next poll', async () => {
    world.status = { ...world.status, providers: ['google', 'entra'],
      account: { ...world.status.account!, provider: 'entra', verificationPending: true } };
    const store = TestBed.inject(TeamsStore);
    await settle();
    expect(store.verifyingSignIn()).toBe(true);
    const reads = world.reads;

    // The core verified the account while serving a read: the status says so at once.
    world.status = { ...world.status, account: { ...world.status.account!, verificationPending: false } };
    await store.refreshInbox();
    await settle();
    expect(world.reads).toBe(reads + 1);
    expect(store.verifyingSignIn()).toBe(false);
    expect(store.signInRevision()).toBe(1);

    // Signed in and verified, reads don't look at the status again.
    await store.refreshInbox();
    await settle();
    expect(world.reads).toBe(reads + 1);
  });

  it('keeps a newer refusal over an earlier status read and gives required sign-in priority over silent retries', async () => {
    const store = TestBed.inject(TeamsStore);
    const api = TestBed.inject(TeamsApi);
    await settle();
    let finish!: (value: TeamsStatus) => void;
    vi.spyOn(api, 'status').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const previous = store.refresh();
    store.handleRevalidation(verificationError('pending'));
    world.status = { ...world.status, account: { ...world.status.account!, verificationPending: false } };
    finish(world.status);
    await previous;
    expect(store.verifyingSignIn()).toBe(true);
    store.handleRevalidation(verificationError('required'));
    store.handleRevalidation(verificationError('pending'));
    await store.refresh();
    expect(store.verifyingSignIn()).toBe(false);
    expect(store.signInAgainBy()).toBe('');
    expect(store.signInRevision()).toBe(0);
  });

  it('stops silent verification without reporting recovery when the account changes or must sign in', async () => {
    const store = TestBed.inject(TeamsStore);
    await settle();
    store.handleRevalidation(verificationError('pending'));
    world.status = { ...world.status, account: { ...world.status.account!, id: 'ac_jo', verificationPending: false } };
    await store.refresh();
    expect(store.verifyingSignIn()).toBe(false);
    expect(store.signInRevision()).toBe(0);
    store.handleRevalidation(verificationError('pending'));
    world.status = { ...world.status, account: { ...world.status.account!, state: 'revalidation-failed' } };
    await store.refresh();
    expect(store.verifyingSignIn()).toBe(false);
    expect(store.signInAgainBy()).toBe('');
    expect(store.signInRevision()).toBe(0);
  });

  it('requires an updated future deadline for recovery on older cores without a verification flag', async () => {
    world.status = status('signed-in', new Date(Date.now() + 300000).toISOString());
    const store = TestBed.inject(TeamsStore);
    await settle();
    store.handleRevalidation(verificationError('pending'));
    await store.refresh();
    expect(store.verifyingSignIn()).toBe(true);
    world.status = status('signed-in', new Date(Date.now() + 30000).toISOString());
    await store.refresh();
    expect(store.verifyingSignIn()).toBe(true);
    world.status = status('signed-in', new Date(Date.now() + 3600000).toISOString());
    await store.refresh();
    expect(store.verifyingSignIn()).toBe(false);
    expect(store.signInRevision()).toBe(1);
  });

  it('finishes a browser sign-in after a missed event and allows a new flow if the old one expired', async () => {
    const api = TestBed.inject(TeamsApi);
    const store = TestBed.inject(TeamsStore);
    const flow = { id: 'tsi_abc123def456', state: 'waiting', provider: 'entra', message: null, email: null };
    const read = vi.fn().mockResolvedValueOnce(flow).mockResolvedValueOnce({ ...flow, state: 'signed-in' })
      .mockRejectedValueOnce(new ApiError('not-found', 404, { detail: 'The sign-in has expired.' }));
    Object.assign(api, { signIn: read });
    await settle();
    store.handleRevalidation(verificationError('required'));
    await store.start('entra', 'same');
    await settle();
    await vi.advanceTimersByTimeAsync(2 * SIGN_IN_REFRESH_MS);
    await settle();
    expect(store.signIn()).toBeNull();
    expect(store.signInAgainBy()).toBeNull();
    expect(store.signInRevision()).toBe(1);
    await store.start('entra', 'same');
    await settle();
    await vi.advanceTimersByTimeAsync(SIGN_IN_REFRESH_MS);
    await settle();
    expect(store.signIn()).toBeNull();
    expect(store.error()).toBe('The sign-in has expired.');
    await vi.advanceTimersByTimeAsync(2 * SIGN_IN_REFRESH_MS);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps the interactive requirement if a browser completion is followed by a failed or refused status check', async () => {
    const api = TestBed.inject(TeamsApi);
    const store = TestBed.inject(TeamsStore);
    Object.assign(api, { signIn: async () => ({ id: 'tsi_abc123def456', state: 'signed-in', provider: 'entra', message: null, email: null }) });
    await settle();
    store.handleRevalidation(verificationError('required'));
    await store.start('entra', 'same');
    await settle();
    vi.spyOn(api, 'status').mockRejectedValueOnce(new Error('Core is restarting.'));
    await vi.advanceTimersByTimeAsync(SIGN_IN_REFRESH_MS);
    await settle();
    expect(store.signInAgainBy()).toBe('');
    expect(store.signInRevision()).toBe(0);
    await store.start('entra', 'same');
    await settle();
    world.status = status('revalidation-failed');
    await vi.advanceTimersByTimeAsync(SIGN_IN_REFRESH_MS);
    await settle();
    expect(store.signInAgainBy()).toBe('');
    expect(store.signInRevision()).toBe(0);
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
