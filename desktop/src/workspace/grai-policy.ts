import type { Rectangle } from 'electron';

export function graiSession(value: unknown) {
  const { url, pid } = (value ?? {}) as { url?: unknown; pid?: unknown };
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fffffff) return;
  if (typeof url !== 'string') return;
  const match = /^(http:\/\/127\.0\.0\.1:([1-9]\d{3,4}))\/t\/([a-f0-9]{64})$/.exec(url);
  if (!match || Number(match[2]) < 1024 || Number(match[2]) > 65535) return;
  return { origin: match[1]!, ticket: match[3]!, pid };
}

// The view stays while the window shows the page of GRAI or of one request in it.
export function graiRoute(page: string, address: string) {
  return address.startsWith(page) && /^(?:\/request\/[\w-]{1,64})?$/.test(address.slice(page.length));
}

// Where GRAI shows what the window asks for: all of GRAI, or a request as "run/request". Only the
// core knows the handle of a request, and it tells it only while that run waits for the decision.
// For any other request the list of approvals opens.
export async function graiPlace(
  target: string,
  call: (method: 'private.run.request', params: { id: string; request: string }) => Promise<unknown>,
) {
  if (!target) return '/console';
  const [, id, request] = /^([\w-]{1,64})\/([\w-]{1,64})$/.exec(target) ?? [];
  if (!id || !request) return '/approvals';
  const handle = await call('private.run.request', { id, request }).catch(() => undefined);
  return typeof handle === 'string' && /^ap_[\w-]{1,125}$/.test(handle)
    ? '/approvals?id=' + handle
    : '/approvals';
}

// The view may display GRAI pages, never raw API responses or a caller-supplied sign-in link.
export function graiPage(origin: string, address: string) {
  const url = URL.parse(address);
  return (
    !!url &&
    url.origin === origin &&
    !url.username &&
    !url.password &&
    /^\/(?:console|connect|approvals|sharing|connections\/[a-zA-Z0-9_.:-]+)$/.test(url.pathname)
  );
}

export function graiRequest(
  origin: string,
  address: string,
  resource: string,
  method: string,
  signingIn: boolean,
) {
  if (resource === 'mainFrame')
    return (
      method === 'GET' && (graiPage(origin, address) || (signingIn && address === origin + '/desktop-signin'))
    );
  const url = URL.parse(address);
  if (!url || url.origin !== origin || url.username || url.password) return false;
  if (resource === 'xhr') return url.pathname.startsWith('/api/');
  return (
    ['image', 'font', 'other'].includes(resource) &&
    method === 'GET' &&
    (url.pathname.startsWith('/assets/') || url.pathname === '/favicon.ico')
  );
}

// Keep the workspace sidebar and title bar outside the native view at every zoom level.
export function graiBounds(
  value: unknown,
  width: number,
  height: number,
  zoom: number,
): Rectangle | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const bounds = value as Record<string, unknown>;
  if (Object.keys(bounds).length !== 4) return;
  const r = {} as Rectangle;
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const n = bounds[key];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) return;
    r[key] = Math.round(n * zoom);
  }
  if (
    r.x < 48 * zoom ||
    r.y < Math.max(40, Math.round(40 * zoom)) ||
    r.width < 20 ||
    r.height < 20 ||
    r.x + r.width > width + 1 ||
    r.y + r.height > height + 1
  )
    return;
  return r;
}
