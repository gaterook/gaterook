import { isApiError } from '../../core/api/api-error';
import {
  DevelopmentApi,
  SignInFlow,
  TrackerConnection,
  trackerHost,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { EventStream } from '../../core/events/event-stream';
import { ToastService } from '../../kit/toast.service';

/** The kit's four kinds of tracker. The core knows two (`jira`, `github`) and tells Cloud from Data Center itself. */
export type KitKind = 'jira-cloud' | 'jira-dc' | 'github' | 'ghes';

/** Include the connection name when several accounts use the same ticket system and host. */
export function trackerChoices(connections: readonly TrackerConnection[]) {
  const trackers = connections.map(c => ({ c, github: c.kind === 'github', label: `${c.label} · ${trackerHost(c.baseUrl)}` }));
  return trackers.map(tracker => ({
    ...tracker,
    label: trackers.some(other => other !== tracker && other.label === tracker.label)
      ? `${tracker.label} · ${tracker.c.name}` : tracker.label,
  }));
}

export interface KitKindInfo {
  readonly id: KitKind;
  readonly kind: 'jira' | 'github';
  /** In toasts and captions: "Jira Cloud connected". */
  readonly name: string;
  /** On the cards that choose a kind. */
  readonly title: string;
  readonly icon: string;
  readonly description: string;
}

export const KIT_KINDS: readonly KitKindInfo[] = [
  {
    id: 'jira-cloud',
    kind: 'jira',
    name: 'Jira Cloud',
    title: 'Jira Cloud',
    icon: 'cloud',
    description: 'A site at atlassian.net, with sign-in or an API token',
  },
  {
    id: 'jira-dc',
    kind: 'jira',
    name: 'Jira Data Center',
    title: 'Jira Data Center or Server',
    icon: 'server',
    description: "Your company's own Jira, with a token",
  },
  {
    id: 'github',
    kind: 'github',
    name: 'GitHub',
    title: 'GitHub',
    icon: 'circle-dot',
    description: 'Tickets on github.com, with sign-in or a token',
  },
  {
    id: 'ghes',
    kind: 'github',
    name: 'GitHub Enterprise Server',
    title: 'GitHub Enterprise Server',
    icon: 'building-2',
    description: "Your company's own GitHub, with a token",
  },
];

export function kitKindInfo(id: KitKind): KitKindInfo {
  return KIT_KINDS.find((k) => k.id === id)!;
}

export function isKitKind(value: unknown): value is KitKind {
  return KIT_KINDS.some((k) => k.id === value);
}

/** Which of the kit's kinds a connection is. */
export function kitKind(c: Pick<TrackerConnection, 'kind' | 'deployment' | 'baseUrl'>): KitKind {
  if (c.kind === 'jira') return c.deployment === 'cloud' ? 'jira-cloud' : 'jira-dc';
  return trackerHost(c.baseUrl) === 'github.com' ? 'github' : 'ghes';
}

/** "a, b and c". */
export function listOf(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** An address as typed (`github.example.com`) with the https the core requires. */
export function withScheme(typed: string): string {
  const text = typed.trim();
  return !text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
}

/** A connection name the core accepts (`acme-atlassian-net`) that no other connection has. */
export function connectionName(host: string, taken: readonly string[]): string {
  let base = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(base)) base = `tracker-${base}`.replace(/-+$/, '');
  base = base.slice(0, 36).replace(/-+$/, '');
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base}-${n}`;
  return name;
}

export const NO_ANSWER = 'The core didn’t answer. Try again.';
export const SIGN_IN_ENDED = 'The sign-in ended before it finished. Start it again.';
const SIGN_IN_POLL_MS = 3000;

/**
 * Follows a sign-in in the browser by the core's `development.sign-in` events, and every few seconds in case one was
 * missed. A flow the core no longer knows (it expired, the core restarted) ends as failed; a core that doesn't answer
 * is asked again. Returns the stop: nothing is read or reported after it.
 */
export function followSignIn(
  api: DevelopmentApi,
  events: EventStream,
  flowId: string,
  update: (flow: SignInFlow) => void,
): () => void {
  let stopped = false;
  let asked = 0;
  let shown = 0;
  const read = async (): Promise<void> => {
    const n = ++asked;
    let next: SignInFlow;
    try {
      next = await api.signInFlow(flowId);
    } catch (e) {
      if (!isApiError(e) || e.kind !== 'not-found') return;
      next = { flowId, kind: '', state: 'failed', sites: [], connection: null, error: SIGN_IN_ENDED };
    }
    // An older answer that arrives after a newer one would take the dialog back a step.
    if (stopped || n < shown) return;
    shown = n;
    update(next);
  };
  const off = events.on('development.sign-in', (e) => {
    if (e?.flowId === flowId) void read();
  });
  const timer = setInterval(() => void read(), SIGN_IN_POLL_MS);
  return () => {
    stopped = true;
    off();
    clearInterval(timer);
  };
}

/** The core's problem as a title and a sentence; never anything typed into a form. */
export function problem(
  e: unknown,
  fallbackTitle: string,
): { readonly title: string; readonly detail: string } {
  return isApiError(e)
    ? { title: e.title, detail: e.detail }
    : { title: fallbackTitle, detail: NO_ANSWER };
}

/**
 * Opens a page of a tracker connection's own site (a ticket, its project) in the browser: the desktop opens it only at
 * the origin the core keeps for that connection. Its refusals are sentences to show as they are.
 */
export async function openTrackerPage(
  desktop: DesktopBridge,
  toasts: ToastService,
  connectionId: string,
  url: string,
): Promise<void> {
  try {
    await desktop.openTrackerLink(connectionId, url);
  } catch (e) {
    toasts.show({
      tone: 'danger',
      title: 'The page didn’t open',
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Opens a provider's page (where to create a token) in the browser through the desktop's external-link path, which
 * decides what may open; only web addresses are handed to it.
 */
export async function openOutside(
  desktop: DesktopBridge,
  toasts: ToastService,
  url: string,
): Promise<void> {
  let page: URL | null = null;
  try {
    page = new URL(url);
  } catch {
    page = null;
  }
  try {
    if (!page || (page.protocol !== 'https:' && page.protocol !== 'http:'))
      throw new Error('This isn’t a web address.');
    await desktop.openExternal(page.toString());
  } catch (e) {
    toasts.show({
      tone: 'danger',
      title: 'The page didn’t open',
      body: e instanceof Error ? e.message : String(e),
    });
  }
}
