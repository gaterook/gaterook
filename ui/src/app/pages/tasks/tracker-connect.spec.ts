import { Component, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import {
  DevelopmentApi,
  SignInFlow,
  TrackerConnection,
  TrackerKind,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwTrackerConnect } from './tracker-connect';
import { KitKind } from './trackers.data';

const JIRA: TrackerKind = {
  kind: 'jira',
  label: 'Jira',
  capabilities: {} as TrackerKind['capabilities'],
  connectForm: {
    baseUrlHint: '',
    baseUrlRequired: true,
    fields: [
      { id: 'email', label: 'Email (Jira Cloud only)', kind: 'text', hint: null, required: false },
      {
        id: 'token',
        label: 'API token or personal access token',
        kind: 'secret',
        hint: null,
        required: true,
      },
    ],
    signIn: {
      available: true,
      label: 'Sign in with Atlassian',
      deployment: 'cloud',
      hint: 'Jira Cloud only.',
    },
  },
};
const GITHUB: TrackerKind = {
  kind: 'github',
  label: 'GitHub',
  capabilities: {} as TrackerKind['capabilities'],
  connectForm: {
    baseUrlHint: '',
    baseUrlRequired: false,
    fields: [
      {
        id: 'token',
        label: 'Fine-grained personal access token',
        kind: 'secret',
        hint: null,
        required: true,
      },
      {
        id: 'handOffLabel',
        label: 'Label to add at hand-off (optional)',
        kind: 'text',
        hint: null,
        required: false,
      },
      {
        id: 'org',
        label: 'Organization',
        kind: 'text',
        hint: 'The organization the token is for',
        required: true,
      },
    ],
    signIn: { available: true, label: 'Sign in with GitHub', deployment: 'cloud', hint: 'github.com only.' },
  },
};
const MADE = {
  id: 'tc_1',
  kind: 'jira',
  baseUrl: 'https://acme.atlassian.net',
  deployment: 'cloud',
} as TrackerConnection;
const SIGNED_IN = {
  id: 'tc_2',
  kind: 'github',
  baseUrl: 'https://api.github.com',
  auth: 'oauth',
} as TrackerConnection;
const FLOW: SignInFlow = {
  flowId: 'f1',
  kind: 'github',
  state: 'waiting',
  sites: [],
  connection: null,
  error: null,
};
const SITES = [
  { cloudId: 'c-acme', name: 'Acme', url: 'https://acme.atlassian.net' },
  { cloudId: 'c-labs', name: 'Acme Labs', url: 'https://acme-labs.atlassian.net' },
];
let kinds: TrackerKind[];

@Component({
  imports: [GwTrackerConnect],
  template: `<button id="opener" type="button">Connect</button
    ><gw-tracker-connect [kinds]="kinds" [taken]="taken" [hosts]="hosts" (connected)="made.push($event)" />`,
})
class Host {
  kinds: TrackerKind[] = kinds;
  taken = ['acme-atlassian-net'];
  hosts = ['acme.atlassian.net'];
  readonly made: { connection: TrackerConnection; kind: KitKind }[] = [];
  readonly dialog = viewChild.required(GwTrackerConnect);
}

let connect: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
let openDevelopmentSignIn: ReturnType<typeof vi.fn>;
let startSignIn: ReturnType<typeof vi.fn>;
let signInFlow: ReturnType<typeof vi.fn>;
let chooseSite: ReturnType<typeof vi.fn>;
let cancelSignIn: ReturnType<typeof vi.fn>;
let handlers: ((data: unknown) => void)[];

/** Lets the promises and the render after them run. */
async function settle(fixture: { whenStable(): Promise<unknown> }) {
  await fixture.whenStable();
  await new Promise((r) => setTimeout(r));
  await fixture.whenStable();
}

/** The core's `development.sign-in` event. */
async function emit(fixture: { whenStable(): Promise<unknown> }, data: unknown) {
  handlers.forEach((h) => h(data));
  await settle(fixture);
}

/** Sign in with Atlassian or GitHub. */
async function begin(fixture: { nativeElement: HTMLElement; whenStable(): Promise<unknown> }) {
  fixture.nativeElement.querySelector<HTMLButtonElement>('#tr-signin')!.click();
  await settle(fixture);
}

async function open(kind: KitKind | null, method: string | null = null) {
  const fixture = TestBed.createComponent(Host);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  fixture.componentInstance.dialog().open(kind, document.getElementById('opener'), method);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const field = (id: string) => el.querySelector<HTMLInputElement>(`#tr-f-${id}`)!;
  const type = async (id: string, value: string) => {
    field(id).value = value;
    field(id).dispatchEvent(new Event('input'));
    await fixture.whenStable();
  };
  const submit = async () => {
    el.querySelector<HTMLButtonElement>('#tr-connect-check')!.click();
    await fixture.whenStable();
    await new Promise((r) => setTimeout(r));
    await fixture.whenStable();
  };
  return { fixture, el, field, type, submit };
}

/** The labels a person sees: a hidden token form's aren't. */
const labels = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('.gw-dialog__body .gw-field > .gw-field__label'))
    .filter((l) => !l.closest('[hidden]'))
    .map((l) => l.textContent!.trim());
const check = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('#tr-connect-check')!;

beforeEach(() => {
  kinds = [JIRA, GITHUB];
  connect = vi.fn().mockResolvedValue(MADE);
  openExternal = vi.fn().mockResolvedValue(undefined);
  openDevelopmentSignIn = vi.fn().mockResolvedValue(undefined);
  startSignIn = vi.fn().mockResolvedValue(FLOW);
  signInFlow = vi.fn().mockResolvedValue(FLOW);
  chooseSite = vi.fn();
  cancelSignIn = vi.fn().mockResolvedValue(undefined);
  handlers = [];
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      {
        provide: DevelopmentApi,
        useValue: { connect, startSignIn, signInFlow, chooseSite, cancelSignIn },
      },
      { provide: DesktopBridge, useValue: { openExternal, openDevelopmentSignIn } },
      {
        provide: EventStream,
        useValue: {
          on: (type: string, h: (data: unknown) => void) => {
            if (type === 'development.sign-in') handlers.push(h);
            return () => (handlers = handlers.filter((x) => x !== h));
          },
        },
      },
    ],
  });
});
afterEach(() => (document.body.innerHTML = ''));

describe('Connect a ticket system', () => {
  it('starts on Jira Cloud with the kind in focus and offers Sign in with Atlassian first', async () => {
    const { el } = await open(null);
    const chosen = el.querySelector<HTMLInputElement>('input[name="tr-kind"]:checked')!;
    expect(chosen.value).toBe('jira-cloud');
    expect(document.activeElement).toBe(chosen);
    const signIn = el.querySelector<HTMLButtonElement>('#tr-signin')!;
    expect(signIn.textContent!.trim()).toBe('Sign in with Atlassian');
    expect(signIn.classList).toContain('gw-btn--primary');
    expect(signIn.getAttribute('aria-disabled')).toBeNull();
    expect(el.querySelector('#tr-signin-hint')!.textContent).toContain(
      'It completes through gaterook.com, which keeps nothing; the token stays on this computer.',
    );
    const toggle = el.querySelector<HTMLButtonElement>('#tr-use-token')!;
    expect(toggle.textContent!.trim()).toBe('Use an API token instead');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(labels(el)).toEqual(['Ticket system']);
    expect(check(el).hidden).toBe(true);
    expect(check(el).disabled).toBe(true);
  });

  it('opened for Jira Cloud or GitHub focuses its sign-in', async () => {
    const { el } = await open('github');
    expect(document.activeElement?.id).toBe('tr-signin');
    expect(el.querySelector('#tr-signin')!.textContent!.trim()).toBe('Sign in with GitHub');
    expect(el.querySelector('#tr-use-token')!.textContent!.trim()).toBe('Use a token instead');
  });

  it('Use an API token instead opens the token form, its first field in focus and Check and connect the primary action', async () => {
    const { fixture, el } = await open(null);
    el.querySelector<HTMLButtonElement>('#tr-use-token')!.click();
    await fixture.whenStable();
    expect(el.querySelector('#tr-use-token')!.getAttribute('aria-expanded')).toBe('true');
    expect(labels(el)).toEqual(['Ticket system', 'Site address', 'Atlassian account email', 'API token']);
    expect(document.activeElement?.id).toBe('tr-f-baseUrl');
    expect(el.querySelector('#tr-signin')!.classList).not.toContain('gw-btn--primary');
    expect(check(el).hidden).toBe(false);
    expect(el.querySelector<HTMLInputElement>('#tr-f-token')!.type).toBe('password');
    expect(el.querySelector('#tr-f-token-hint')!.textContent).toContain(
      'It goes only to your site, not through gaterook.com',
    );
  });

  it('opened for a kind without a sign-in focuses its first field', async () => {
    const { el } = await open('jira-dc');
    expect(el.querySelector('#tr-signin')).toBeNull();
    expect(labels(el)).toEqual(['Ticket system', 'Base URL', 'Personal access token']);
    expect(document.activeElement?.id).toBe('tr-f-baseUrl');
    expect(check(el).hidden).toBe(false);
  });

  it('opened for the token way in focuses the token form', async () => {
    const { el } = await open('github', 'token');
    expect(document.activeElement?.id).toBe('tr-f-token');
    expect(el.querySelector('#tr-f-token-hint')!.textContent).toContain(
      'It goes only to GitHub, not through gaterook.com',
    );
  });

  it('keeps Check and connect unavailable until every required field is filled', async () => {
    const { el, type, submit } = await open('jira-cloud', 'token');
    expect(check(el).getAttribute('aria-disabled')).toBe('true');
    await type('baseUrl', 'acme.atlassian.net');
    await type('email', 'alex@acme.example');
    expect(check(el).getAttribute('aria-disabled')).toBe('true');
    await submit();
    expect(connect).not.toHaveBeenCalled();
    await type('token', 'atl-t0k3n');
    expect(check(el).getAttribute('aria-disabled')).toBeNull();
  });

  it('connects Jira Cloud with https, a free name and the token in the fields, then forgets the token', async () => {
    const { fixture, el, field, type, submit } = await open('jira-cloud', 'token');
    await type('baseUrl', 'acme.atlassian.net');
    await type('email', ' alex@acme.example ');
    await type('token', 'atl-t0k3n');
    await submit();
    expect(connect).toHaveBeenCalledWith({
      kind: 'jira',
      name: 'acme-atlassian-net-2',
      baseUrl: 'https://acme.atlassian.net',
      allowPrivate: false,
      fields: { email: 'alex@acme.example', token: 'atl-t0k3n' },
    });
    expect(fixture.componentInstance.made).toEqual([{ connection: MADE, kind: 'jira-cloud' }]);
    expect(el.querySelector<HTMLDialogElement>('#tr-connect')!.open).toBe(false);
    expect(field('token')).toBeNull();
    expect(
      JSON.stringify(
        (fixture.componentInstance.dialog() as unknown as { values: () => unknown }).values(),
      ),
    ).not.toContain('atl-t0k3n');
  });

  it('shows the core’s refusal, marks the field and clears the token for the next try', async () => {
    connect.mockRejectedValue(
      new ApiError('unprocessable', 422, {
        title: 'Token refused',
        detail: 'Jira answered 401: check the email and the token.',
        field: '/fields/token',
      }),
    );
    const { el, field, type, submit } = await open('jira-dc');
    await type('baseUrl', 'https://jira.acme.internal');
    await type('token', 'pat-secret');
    await submit();
    expect(connect.mock.calls[0][0]).toMatchObject({
      kind: 'jira',
      baseUrl: 'https://jira.acme.internal',
      // A tracker of the company's own may be on its network: the core may reach private addresses for it.
      allowPrivate: true,
      fields: { token: 'pat-secret' },
    });
    const alert = el.querySelector('#tr-connect-error')!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('Token refused');
    expect(alert.textContent).toContain('Jira answered 401: check the email and the token.');
    expect(alert.textContent).not.toContain('pat-secret');
    expect(field('token').value).toBe('');
    expect(field('token').getAttribute('aria-invalid')).toBe('true');
    expect(field('token').getAttribute('aria-describedby')).toBe('tr-connect-error tr-f-token-hint');
    expect(el.querySelector<HTMLDialogElement>('#tr-connect')!.open).toBe(true);
    expect(check(el).getAttribute('aria-disabled')).toBe('true');
  });

  it('connects github.com without an address and asks a required field the kit doesn’t know in the core’s words', async () => {
    const { el, type, submit } = await open('github', 'token');
    expect(labels(el)).toEqual(['Ticket system', 'Fine-grained personal access token', 'Organization']);
    expect(el.textContent).toContain('Read, which GitHub adds by itself');
    await type('token', 'github_pat_1');
    await type('org', 'acme');
    await submit();
    expect(connect).toHaveBeenCalledWith({
      kind: 'github',
      name: 'github-com',
      baseUrl: '',
      allowPrivate: false,
      fields: { token: 'github_pat_1', org: 'acme' },
    });
  });

  it('connects a GitHub Enterprise Server by its host', async () => {
    const { el, type, submit } = await open('ghes');
    expect(el.querySelector('#tr-signin')).toBeNull();
    expect(el.querySelector('#tr-f-token-hint')!.textContent).toContain(
      'It goes only to your server, not through gaterook.com',
    );
    await type('baseUrl', 'github.acme.example');
    await type('token', 'ghes-pat');
    await type('org', 'acme');
    await submit();
    expect(connect.mock.calls[0][0]).toMatchObject({
      kind: 'github',
      name: 'github-acme-example',
      baseUrl: 'https://github.acme.example',
      allowPrivate: true,
    });
  });

  it('opens a provider’s token page through the desktop', async () => {
    const { el } = await open('github', 'token');
    el.querySelector<HTMLAnchorElement>('#tr-f-token-hint a')!.click();
    expect(openExternal).toHaveBeenCalledWith(
      'https://github.com/settings/personal-access-tokens/new',
    );
  });

  it('a refused page says so in a toast', async () => {
    openExternal.mockRejectedValue(new Error('GateRook opens only https links to documentation.'));
    const { el } = await open('jira-cloud', 'token');
    el.querySelector<HTMLAnchorElement>('#tr-f-token-hint a')!.click();
    await vi.waitFor(() =>
      expect(TestBed.inject(ToastService).toasts().at(-1)?.title).toBe('The page didn’t open'),
    );
  });
});

describe('Connect a ticket system: signing in in the browser', () => {
  it('offers a sign-in only when the core has one for the kind', async () => {
    kinds = [{ ...JIRA, connectForm: { ...JIRA.connectForm, signIn: null } }, GITHUB];
    const { el } = await open('jira-cloud');
    expect(el.querySelector('#tr-signin')).toBeNull();
    expect(el.querySelector('#tr-use-token')).toBeNull();
    expect(labels(el)).toEqual(['Ticket system', 'Site address', 'Atlassian account email', 'API token']);
    expect(document.activeElement?.id).toBe('tr-f-baseUrl');
  });

  it('waits for the browser with Cancel in focus, and GitHub is connected when the sign-in is done', async () => {
    const { fixture, el } = await open('github');
    await begin(fixture);
    expect(startSignIn).toHaveBeenCalledWith('github');
    expect(el.querySelector('.gw-dialog__body [role="status"]')!.textContent!.trim()).toBe(
      'Finish signing in in your browser…',
    );
    expect(el.textContent).toContain(
      "Sign in to GitHub there and choose Authorize to let GateRook read and write your tickets and pull requests. GateRook goes on by itself when you're done.",
    );
    // The desktop opens the page from the flow's id, and again from Open the sign-in again.
    expect(openDevelopmentSignIn).toHaveBeenCalledWith('f1');
    el.querySelector<HTMLButtonElement>('#tr-reopen')!.click();
    await settle(fixture);
    expect(openDevelopmentSignIn).toHaveBeenCalledTimes(2);
    expect(el.querySelector('input[name="tr-kind"]')).toBeNull();
    expect(check(el)).toBeNull();
    expect(document.activeElement?.id).toBe('tr-back');

    signInFlow.mockResolvedValue({ ...FLOW, state: 'done', connection: SIGNED_IN, accountName: 'Alex Morgan' });
    await emit(fixture, { flowId: 'another', state: 'done' });
    expect(signInFlow).not.toHaveBeenCalled();
    await emit(fixture, { flowId: 'f1', state: 'done' });
    expect(signInFlow).toHaveBeenCalledWith('f1');
    expect(fixture.componentInstance.made).toEqual([
      { connection: SIGNED_IN, kind: 'github', accountName: 'Alex Morgan' },
    ]);
    expect(el.querySelector<HTMLDialogElement>('#tr-connect')!.open).toBe(false);
    expect(cancelSignIn).not.toHaveBeenCalled();
  });

  it('asks which Jira site to connect, and one already connected can’t be chosen', async () => {
    const labsConnection = { ...MADE, id: 'tc_3', baseUrl: 'https://acme-labs.atlassian.net' };
    startSignIn.mockResolvedValue({
      ...FLOW,
      kind: 'jira',
      state: 'choose-site',
      sites: SITES,
      accountName: 'Alex Morgan',
    });
    chooseSite.mockResolvedValue({ ...FLOW, kind: 'jira', state: 'done', connection: labsConnection });
    const { fixture, el } = await open('jira-cloud');
    await begin(fixture);
    expect(startSignIn).toHaveBeenCalledWith('jira');
    expect(el.querySelector('.gw-alert--success')!.textContent!.trim()).toBe(
      'Signed in with Atlassian as Alex Morgan.',
    );
    expect(el.querySelector('legend')!.textContent).toBe('Choose a site');
    const sites = Array.from(el.querySelectorAll<HTMLInputElement>('input[name="tr-site"]'));
    expect(sites.map((r) => r.closest('label')!.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'acme.atlassian.net Acme · already connected',
      'acme-labs.atlassian.net Acme Labs',
    ]);
    expect(sites[0].getAttribute('aria-disabled')).toBe('true');
    expect(sites[1].checked).toBe(true);
    expect(document.activeElement).toBe(sites[1]);
    expect(el.querySelector('#tr-sites-hint')!.textContent).toBe(
      'Your Atlassian account has 2 Jira sites. Tasks lists the tickets of the one you choose; to list the other one too, connect it the same way.',
    );
    const connectSite = el.querySelector<HTMLButtonElement>('#tr-site-connect')!;
    expect(connectSite.textContent!.trim()).toBe('Connect acme-labs.atlassian.net');
    connectSite.click();
    await settle(fixture);
    expect(chooseSite).toHaveBeenCalledWith('f1', 'c-labs');
    expect(fixture.componentInstance.made).toEqual([
      { connection: labsConnection, kind: 'jira-cloud', accountName: null },
    ]);
  });

  it('Cancel goes back to the sign-in and the core forgets it', async () => {
    const { fixture, el } = await open('github');
    await begin(fixture);
    el.querySelector<HTMLButtonElement>('#tr-back')!.click();
    await settle(fixture);
    expect(cancelSignIn).toHaveBeenCalledWith('f1');
    expect(el.querySelector('input[name="tr-kind"]:checked')).not.toBeNull();
    expect(document.activeElement?.id).toBe('tr-signin');
    // Its late news changes nothing.
    signInFlow.mockResolvedValue({ ...FLOW, state: 'done', connection: SIGNED_IN });
    await emit(fixture, { flowId: 'f1', state: 'done' });
    expect(fixture.componentInstance.made).toEqual([]);
  });

  it('a failed sign-in shows the core’s message under the sign-in', async () => {
    const { fixture, el } = await open('github');
    await begin(fixture);
    signInFlow.mockResolvedValue({
      ...FLOW,
      state: 'failed',
      error: 'GitHub refused the sign-in: access_denied.',
    });
    await emit(fixture, { flowId: 'f1', state: 'failed' });
    const alert = el.querySelector('#tr-signin-error')!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent!.trim()).toBe('GitHub refused the sign-in: access_denied.');
    expect(el.querySelector('#tr-signin')!.getAttribute('aria-describedby')).toBe(
      'tr-signin-error tr-signin-hint',
    );
    expect(document.activeElement?.id).toBe('tr-signin');
    expect(cancelSignIn).not.toHaveBeenCalled();
  });

  it('a sign-in the core can’t start says why', async () => {
    startSignIn.mockRejectedValue(
      new ApiError('not-available', 503, {
        title: 'Sign-in unavailable',
        detail: 'This build has no GitHub app.',
      }),
    );
    const { fixture, el } = await open('github');
    await begin(fixture);
    const alert = el.querySelector('#tr-signin-error')!;
    expect(alert.textContent).toContain('Sign-in unavailable');
    expect(alert.textContent).toContain('This build has no GitHub app.');
  });

  it('a sign-in page that doesn’t open ends the sign-in and says what the desktop says', async () => {
    openDevelopmentSignIn.mockRejectedValue(
      new Error('Sign in with Atlassian or GitHub in the GateRook desktop app.'),
    );
    const { fixture, el } = await open('github');
    await begin(fixture);
    expect(cancelSignIn).toHaveBeenCalledWith('f1');
    expect(el.querySelector('input[name="tr-kind"]:checked')).not.toBeNull();
    const alert = el.querySelector('#tr-signin-error')!;
    expect(alert.textContent).toContain('The sign-in didn’t start');
    expect(alert.textContent).toContain('Sign in with Atlassian or GitHub in the GateRook desktop app.');
    expect(document.activeElement?.id).toBe('tr-signin');
  });

  it('a page that doesn’t open again keeps the wait and says why', async () => {
    const { fixture, el } = await open('github');
    await begin(fixture);
    openDevelopmentSignIn.mockRejectedValue(new Error('GateRook could not open the sign-in page. Try again.'));
    el.querySelector<HTMLButtonElement>('#tr-reopen')!.click();
    await settle(fixture);
    expect(el.querySelector('#tr-signin-error')!.textContent!.trim()).toBe(
      'GateRook could not open the sign-in page. Try again.',
    );
    expect(el.querySelector('#tr-back')).not.toBeNull();
    expect(cancelSignIn).not.toHaveBeenCalled();
  });

  it('closing the dialog stops the wait', async () => {
    const { fixture, el } = await open('github');
    await begin(fixture);
    el.querySelector<HTMLButtonElement>('.gw-dialog__close')!.click();
    await settle(fixture);
    expect(cancelSignIn).toHaveBeenCalledWith('f1');
    expect(handlers).toEqual([]);
  });
});
