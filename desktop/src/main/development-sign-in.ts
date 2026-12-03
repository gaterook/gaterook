// Connecting an issue tracker by signing in (Development › Trackers): "Sign in with Atlassian" and "Sign in with
// GitHub" in the person's own browser. The renderer names a sign-in by its id only; main asks its core for that
// sign-in's authorization page and opens it after checking it is the provider's, so no page sees the sign-in's state.
// Nothing here needs Electron.
import { callCoreOk } from './core-client.ts';
import type { CoreEndpoint } from './proxy.ts';
import { coreProblem } from './team-sign-in.ts';

/** A tracker sign-in id as the core makes them (`Ids.next("dsi_")`), or null. */
export function developmentSignInId(id: unknown): string | null {
  return typeof id === 'string' && /^dsi_[a-z0-9]{12}$/.test(id) ? id : null;
}

/** The authorization pages main opens, as origin and path. */
const AUTHORIZATION_PAGES = new Set(['https://auth.atlassian.com/authorize', 'https://github.com/login/oauth/authorize']);

/**
 * The page to open, normalized, or null: Atlassian's or GitHub's authorization page with any query (the exact origin,
 * so no other port), without credentials or a fragment, at most 8 KB. With `allowLoopback` (a development build only),
 * also plain `http` to this computer at any port: a stand-in provider of the tests.
 */
export function developmentSignInPage(raw: unknown, allowLoopback = false): string | null {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return null;
  if (AUTHORIZATION_PAGES.has(url.origin + url.pathname)) return url.toString();
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (allowLoopback && url.protocol === 'http:' && loopback) return url.toString();
  return null;
}

/**
 * The authorization page of tracker sign-in `id`, as the core names it and as this module allows it to be opened.
 * `allowLoopback`: a development build, whose tests may run a stand-in provider on this computer.
 */
export async function developmentSignInUrl(core: CoreEndpoint | null, id: unknown, allowLoopback = false): Promise<string> {
  const signIn = developmentSignInId(id);
  if (!signIn) throw new Error('Unknown sign-in');
  if (!core) throw new Error('The core isn’t running. Wait for it to start, then try again.');
  let answer: { url?: unknown } | null;
  try {
    answer = await callCoreOk<{ url?: unknown } | null>(core, 'GET', `/internal/development-sign-ins/${signIn}/authorization`);
  } catch (e) {
    throw new Error(coreProblem(e, 'GateRook’s core didn’t answer. Try again.'));
  }
  const page = developmentSignInPage(answer?.url, allowLoopback);
  if (!page) throw new Error('GateRook opens only Atlassian’s or GitHub’s sign-in page.');
  return page;
}

/** Whether a core event ends the browser's part of a tracker sign-in: the window comes forward then. */
export function developmentSignInEnded(type: string, data: unknown): boolean {
  if (type !== 'development.sign-in' || typeof data !== 'object' || data === null) return false;
  const d = data as Record<string, unknown>;
  return typeof d['flowId'] === 'string' && (d['state'] === 'done' || d['state'] === 'failed' || d['state'] === 'choose-site');
}
