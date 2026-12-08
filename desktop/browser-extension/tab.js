// These functions execute in the extension's isolated world of the top-level document.
// Their arguments never contain a pairing or active session token.
export function identifyDocument() {
  return location.protocol === 'https:' && document.visibilityState === 'visible' ? location.origin : null;
}

export async function readPreferences(expectedOrigin) {
  if (location.origin !== expectedOrigin || document.visibilityState !== 'visible') return null;
  if (!globalThis.cookieStore?.get) return null;
  const preferences = {};
  const allowed = {theme: ['light', 'dark', 'system'], language: ['en', 'es', 'fr', 'de', 'ru', 'it', 'pt']};
  for (const [name, values] of Object.entries(allowed)) {
    const cookie = await cookieStore.get(name);
    if (!cookie || cookie.name !== name || !values.includes(cookie.value)) continue;
    // Some browsers expose only name and value. When more scope is available, never widen it.
    if (cookie.hostOnly === false || (cookie.domain && cookie.domain !== location.hostname)) continue;
    if (cookie.path && cookie.path !== '/') continue;
    if (cookie.partitioned || cookie.secure === false || cookie.sameSite === 'none') continue;
    preferences[name] = cookie.value;
  }
  return preferences;
}

export function actOnDocument(origin, grant, action, ref, reviewedUrl) {
  if (location.origin !== origin || document.visibilityState !== 'visible' || window.top !== window) return null;
  if (action === 'up' || action === 'down') {
    window.scrollBy({top: (action === 'up' ? -1 : 1) * window.innerHeight * 0.8, behavior: 'instant'});
    return true;
  }
  if (action === 'top' || action === 'bottom') {
    window.scrollTo({top: action === 'top' ? 0 : document.scrollingElement?.scrollHeight, behavior: 'instant'});
    return true;
  }

  function visibleLabel(anchor) {
    if (!anchor?.isConnected || anchor.hasAttribute('download')) return null;
    const visibility = {checkOpacity: true, checkVisibilityCSS: true};
    if (!anchor.checkVisibility?.(visibility)) return null;
    // innerText includes transparent and off-screen descendants. Use only text boxes belonging to
    // the visible, unobscured element at their on-screen coordinates.
    const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const parts = [];
    for (let count = 0, node; (node = walker.nextNode()); count++) {
      if (count >= 64) return null;
      const owner = node.parentElement;
      if (!owner?.checkVisibility(visibility)) continue;
      const style = getComputedStyle(owner);
      const transparent = /(?:transparent|rgba\([^)]*,\s*0(?:\.0+)?\s*\)|\/\s*0(?:\.0+)?%?\s*\))/;
      if (transparent.test(style.color) || transparent.test(style.webkitTextFillColor)) continue;
      range.selectNodeContents(node);
      const boxes = Array.from(range.getClientRects());
      if (!boxes.length || !boxes.every(box => {
        if (box.width < 2 || box.height < 6 || box.left < 0 || box.top < 0
            || box.right > innerWidth || box.bottom > innerHeight) return false;
        const y = (box.top + box.bottom) / 2;
        return [box.left + 1, (box.left + box.right) / 2, box.right - 1]
          .every(x => document.elementFromPoint(x, y) === owner);
      })) continue;
      const part = node.data.trim();
      if (part.length > 100 || /[\p{Cc}\p{Cf}]/u.test(part)) return null;
      if (part) parts.push(part);
    }
    const raw = parts.join(' ');
    if (!raw || raw.length > 100) return null;
    // A link labeled with a URL, query, email or token is unsuitable as a public task reference.
    if (/[/:?&=@#\\]|\w\.\w|[a-z0-9_-]{24,}/i.test(raw)) return null;
    const label = raw.replace(/\s+/gu, ' ');
    let url;
    try { url = new URL(anchor.href); } catch { return null; }
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password || url.href.length > 2048) {
      return null;
    }
    return {label, url: url.href};
  }

  // This state lives in the extension's world, never on a DOM attribute or in page storage.
  let links = globalThis.__gateRookTabLinks;
  if (action === 'links') {
    if (links?.grant !== grant) {
      links = {grant, counter: 0, byElement: new WeakMap(), latest: new Map()};
      globalThis.__gateRookTabLinks = links;
    }
    links.latest.clear();
    const visible = [];
    const anchors = document.links;
    for (let i = 0; i < Math.min(anchors.length, 1024) && visible.length < 30; i++) {
      const anchor = anchors[i];
      if (anchor.localName !== 'a') continue;
      const link = visibleLabel(anchor);
      if (!link) continue;
      let entry = links.byElement.get(anchor);
      if (!entry || entry.url !== link.url || entry.label !== link.label) {
        if (links.counter === 99999) break;
        entry = {...link, ref: 'l' + ++links.counter};
        links.byElement.set(anchor, entry);
      }
      links.latest.set(entry.ref, anchor);
      visible.push({ref: entry.ref, label: entry.label});
    }
    return visible;
  }

  if (links?.grant !== grant || (action !== 'review' && action !== 'open_link')) return null;
  const anchor = links.latest.get(ref);
  const known = anchor && links.byElement.get(anchor);
  const current = visibleLabel(anchor);
  if (!known || current?.url !== known.url || current.label !== known.label) return null;
  if (action === 'review') return current.url;
  if (current.url !== reviewedUrl) return null;
  delete globalThis.__gateRookTabLinks;
  location.assign(current.url);
  return true;
}
