import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NamedTickets } from './named-tickets';
import { ticketNames } from './ticket-name';
import { TicketsStore, type Binding, type Issue } from './tickets-store';

const account = (id: string, over: Partial<Binding>): Binding => ({
  id,
  provider: 'jira',
  host: id + '.atlassian.net',
  account: 'Alex Morgan',
  scopes: ['PAY', 'WEB'],
  checked: '',
  pending: false,
  ...over,
});
const bindings = [
  account('acme', {}),
  account('git', {
    provider: 'github',
    host: 'github.com',
    scopes: ['acme/web', 'acme/API', 'other/web'],
  }),
];
const issue = (key: string, over: Partial<Issue> = {}): Issue => ({
  id: 'acme.1.' + key.split('-')[1],
  source: 'jira',
  scope: key.split('-')[0],
  key,
  title: 'Task ' + key,
  status: 'To Do',
  type: 'Task',
  phase: 'todo',
  revision: '1',
  ...over,
});

describe('A key or an address', () => {
  const urls = (text: string, all = bindings) => ticketNames(text, all).map(({ url }) => url);

  it('names a ticket of the chosen projects and repositories', () => {
    expect(ticketNames(' pay-9 ', bindings)).toEqual([
      {
        account: 'acme',
        scope: 'PAY',
        key: 'PAY-9',
        url: 'https://acme.atlassian.net/browse/PAY-9',
      },
    ]);
    for (const text of [
      'https://acme.atlassian.net/browse/PAY-9',
      'https://ACME.atlassian.net/browse/PAY-9?focusedCommentId=4#comment-4',
      'https://acme.atlassian.net/jira/software/c/projects/WEB/issues/PAY-9',
      'https://acme.atlassian.net/jira/software/projects/PAY/boards/3?selectedIssue=PAY-9',
    ])
      expect(urls(text)).toEqual(['https://acme.atlassian.net/browse/PAY-9']);
    expect(ticketNames('api#7', bindings)).toEqual([
      {
        account: 'git',
        scope: 'acme/API',
        key: 'API#7',
        url: 'https://github.com/acme/API/issues/7',
      },
    ]);
    expect(urls('acme/web#7')).toEqual(['https://github.com/acme/web/issues/7']);
    expect(urls('https://github.com/Acme/web/issues/7/')).toEqual([
      'https://github.com/acme/web/issues/7',
    ]);
  });

  it('can mean several tickets', () => {
    expect(urls('web#7')).toEqual([
      'https://github.com/acme/web/issues/7',
      'https://github.com/other/web/issues/7',
    ]);
    expect(urls('PAY-9', [...bindings, account('second', { scopes: ['PAY'] })])).toEqual([
      'https://acme.atlassian.net/browse/PAY-9',
      'https://second.atlassian.net/browse/PAY-9',
    ]);
  });

  it('names nothing as a part of a text, or in another project', () => {
    for (const text of [
      '',
      'PAY',
      'PAY-',
      'PAY-0',
      'PAY-9 retry',
      'OPS-9',
      'shop#7',
      '#7',
      'https://acme.atlassian.net/browse/OPS-9',
      'https://acme.atlassian.net/wiki/PAY-9',
      'https://else.atlassian.net/browse/PAY-9',
      'http://acme.atlassian.net/browse/PAY-9',
      'https://demo:word@acme.atlassian.net/browse/PAY-9',
      'https://github.com/acme/web/pull/7',
      'https://github.com/acme/shop/issues/7',
      'https://example.com/acme/web/issues/7',
    ])
      expect(urls(text), text).toEqual([]);
  });
});

describe('The tickets that a search names', () => {
  const listed = issue('PAY-1');
  const resolve = vi.fn(async (_input: object): Promise<object> => ({ value: { id: '' } }));
  const get = vi.fn(async (_input: object): Promise<object> => ({ value: issue('PAY-9') }));
  let store: TicketsStore;

  beforeEach(async () => {
    window.workspace = {
      'integration.status': async () => ({ value: bindings }),
      'preferences.get': async () => ({ value: null }),
      'issue.fields': async () => ({ value: {} }),
      'issue.list': async (input) => ({
        value: { issues: 'id' in input && input.id === 'acme' ? [listed] : [], partial: false },
      }),
      'issue.resolve': resolve,
      'issue.get': get,
    };
    store = TestBed.inject(TicketsStore);
    await store.refresh();
  });
  afterEach(() => {
    delete window.workspace;
    resolve.mockReset().mockResolvedValue({ value: { id: '' } });
    get.mockClear();
  });

  function search(first = '') {
    const text = signal(first);
    const named = TestBed.runInInjectionContext(() => new NamedTickets(text));
    const type = (words: string) => {
      text.set(words);
      TestBed.tick();
    };
    type(first);
    const seen = () => named.all().map(({ key, issue: found, error }) => [key, found?.id, error]);
    return { named, type, seen };
  }
  const place = { id: 'acme.1.9', key: 'PAY-9', title: 'Task PAY-9' };
  const found = () => resolve.mockResolvedValue({ value: place });

  it('are asked for once the person stops typing, unless a list has them', async () => {
    found();
    const { type, seen } = search('PAY-1');
    expect(seen()).toEqual([['PAY-1', 'acme.1.1', undefined]]);
    type('https://acme.atlassian.net/browse/PAY-9');
    // It waits in its place until then.
    expect(seen()).toEqual([['PAY-9', undefined, undefined]]);
    await vi.waitFor(() => expect(seen()).toEqual([['PAY-9', 'acme.1.9', undefined]]));
    expect(resolve.mock.calls).toEqual([[{ url: 'https://acme.atlassian.net/browse/PAY-9' }]]);
    expect(get.mock.calls).toEqual([[{ id: 'acme.1.9' }]]);
    // The page of the ticket opens with what is here already.
    expect(store.detail('acme.1.9')?.title).toBe('Task PAY-9');
    type('');
    type('PAY-9');
    expect(seen()).toEqual([['PAY-9', 'acme.1.9', undefined]]);
    expect(resolve).toHaveBeenCalledOnce();
  });

  it('show their titles before they have been read', async () => {
    let answer!: (reply: object) => void;
    get.mockReturnValueOnce(new Promise((done) => (answer = done)));
    found();
    const { named } = search('PAY-9');
    const state = () => [named.sought().length, named.open().length, named.all()[0].place?.title];
    expect([state(), named.all()[0].source]).toEqual([[1, 1, undefined], 'Jira']);
    await named.locate();
    expect(state()).toEqual([0, 1, 'Task PAY-9']);
    const read = named.ask();
    answer({ error: 'UNAVAILABLE' });
    await read;
    // The place stays, so its page can open and say the same.
    expect(state()).toEqual([0, 0, 'Task PAY-9']);
    expect(named.failed()[0].error).toContain('Check the application and connection');
    await named.ask();
    expect([named.failed().length, named.issues()[0].id]).toEqual([0, 'acme.1.9']);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('are not there when the ticket system does not have them', async () => {
    const { named, type, seen } = search('PAY-404');
    // Nobody has to wait for the pause.
    await named.ask();
    expect(seen()).toEqual([]);
    expect(named.names()).toHaveLength(1);
    expect(get).not.toHaveBeenCalled();
    // Somebody can have created the ticket since.
    found();
    type('');
    type('PAY-404');
    expect(seen()).toEqual([['PAY-404', undefined, undefined]]);
    await named.ask();
    // A ticket that has moved is found by its earlier key.
    expect(seen()).toEqual([['PAY-404', 'acme.1.9', undefined]]);
  });

  it('say why there is no answer, and the next attempt asks again', async () => {
    resolve.mockResolvedValue({ error: 'AUTH_REQUIRED' });
    const { named, seen } = search('PAY-9');
    await named.ask();
    expect(seen()).toEqual([['PAY-9', undefined, 'Reconnect this account in Settings.']]);
    expect([named.failed().length, named.open().length]).toEqual([1, 0]);
    found();
    const again = named.ask();
    expect([named.failed().length, named.open().length]).toEqual([0, 1]);
    await again;
    expect(seen()).toEqual([['PAY-9', 'acme.1.9', undefined]]);
  });

  it('are those of the latest words', async () => {
    let answer!: (reply: object) => void;
    resolve.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { named, type, seen } = search('PAY-40');
    const asked = named.ask();
    void named.ask();
    type('PAY-404');
    answer({ error: 'UNAVAILABLE' });
    await asked;
    expect(seen()).toEqual([['PAY-404', undefined, undefined]]);
    expect(resolve).toHaveBeenCalledOnce();
    type('retry the webhooks');
    expect([seen(), named.names()]).toEqual([[], []]);
    await new Promise((done) => setTimeout(done, 350));
    // Nobody asks for words that are gone.
    expect(resolve).toHaveBeenCalledOnce();
  });
});
