// What the hidden transport page is made of (docs/teams.md §10): one document that loads one script, served from
// `app://transport/` in a session of its own. Nothing else exists at that origin, and the page may reach nothing:
// its CSP has no source for anything but that script, and Trusted Types refuse every DOM sink.

export const TRANSPORT_ORIGIN = 'app://transport';
export const TRANSPORT_URL = `${TRANSPORT_ORIGIN}/`;

/** The page: no content, one script. */
export const TRANSPORT_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>GateRook transport</title>'
  + '<script src="transport.js"></script></head><body></body></html>';

export function transportCsp(): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
}

export type TransportRoute = 'page' | 'script' | 'not-found';

/** Where a URL of the transport session leads: the page, its script, or nowhere. */
export function routeTransportUrl(raw: string): TransportRoute {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not-found';
  }
  if (url.protocol !== 'app:' || url.host !== 'transport' || url.username !== '' || url.password !== ''
      || url.search !== '' || url.hash !== '') {
    return 'not-found';
  }
  if (url.pathname === '/' || url.pathname === '/index.html') return 'page';
  return url.pathname === '/transport.js' ? 'script' : 'not-found';
}

/** The answer to a request of the transport session; `script` is the built renderer script. */
export function serveTransport(raw: string, method: string, script: () => Promise<string>): Promise<Response> | Response {
  const route = method === 'GET' ? routeTransportUrl(raw) : 'not-found';
  const headers = (type: string): Headers => new Headers({
    'Content-Type': type,
    'Content-Security-Policy': transportCsp(),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  if (route === 'page') return new Response(TRANSPORT_HTML, { status: 200, headers: headers('text/html; charset=utf-8') });
  if (route === 'script') {
    return script().then((text) => new Response(text, { status: 200, headers: headers('text/javascript; charset=utf-8') }),
      () => new Response(null, { status: 404, headers: headers('text/plain; charset=utf-8') }));
  }
  return new Response(null, { status: 404, headers: headers('text/plain; charset=utf-8') });
}

/** Whether an IPC message comes from the transport page itself: its top frame, showing its own origin. */
export function isTransportSender(sender: { readonly frameUrl: string | undefined; readonly isMainFrame: boolean;
  readonly isTransportPage: boolean }): boolean {
  if (!sender.isTransportPage || !sender.isMainFrame || typeof sender.frameUrl !== 'string') return false;
  return routeTransportUrl(sender.frameUrl) === 'page';
}
