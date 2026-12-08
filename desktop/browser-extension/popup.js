import {activeToken, parsePairingLink, post, validCommand} from './pairing.js';
import {actOnDocument, identifyDocument, readPreferences} from './tab.js';

const api = globalThis.browser ?? chrome;
const el = (id) => document.getElementById(id);
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
let selected, session, decision;

async function selectTab() {
  const [tab] = await api.tabs.query({currentWindow: true, active: true});
  if (!Number.isInteger(tab?.id)) throw new Error();
  const [frame] = await api.scripting.executeScript({target: {tabId: tab.id, frameIds: [0]}, func: identifyDocument});
  if (!frame?.documentId || frame.frameId !== 0 || !frame.result?.startsWith('https://')) throw new Error();
  return {tabId: tab.id, windowId: tab.windowId, documentId: frame.documentId, origin: frame.result};
}

function checkActive(s) {
  if (s !== session || s.abort.signal.aborted || Date.now() >= s.expires || document.hidden) {
    throw new Error('Sharing ended. Request a new link in GateRook.');
  }
}

// The browser targets a specific document even if navigation races the active-tab check.
async function run(s, func, args = []) {
  const [tab] = await api.tabs.query({windowId: selected.windowId, active: true});
  const win = await api.windows.get(selected.windowId);
  checkActive(s);
  if (!win.focused || tab?.id !== selected.tabId) throw new Error('The selected tab is no longer active.');
  const [result] = await api.scripting.executeScript({
    target: {tabId: selected.tabId, documentIds: [selected.documentId]}, func, args,
  });
  checkActive(s);
  if (result?.frameId !== 0 || result.documentId !== selected.documentId || result.error) {
    throw new Error('The selected page changed. Reopen the popup to share it.');
  }
  return result.result;
}

function stop(message) {
  const s = session;
  if (!s) return;
  session = null;
  s.abort.abort();
  clearTimeout(s.timer);
  // A missed stop on popup teardown is also covered by the desktop's short heartbeat deadline.
  if (s.attached) void post(s, 'stop', {}, undefined, true).catch(() => {});
  el('status').textContent = message;
  el('review').hidden = true;
  el('destination').textContent = '';
  el('stop').hidden = true;
  el('pair').hidden = false;
  el('code').value = '';
  el('preferences').checked = false;
  el('share').disabled = false;
  decision = undefined;
}

const req = (s, path, body) => post(s, path, body, s.abort.signal);
const act = (s, name, ref = null, destination = null) =>
  run(s, actOnDocument, [selected.origin, s.grant, name, ref, destination]);

async function reviewLink(s, ref) {
  const destination = await act(s, 'review', ref);
  if (!destination) return false;
  decision = undefined;
  el('destination').textContent = destination;
  el('review').hidden = false;
  el('decline').focus();
  try {
    while (decision === undefined) {
      await delay(550);
      checkActive(s);
      // Refresh the lease even while a person is reading the destination.
      if (await req(s, 'next', {}) !== null) throw new Error('GateRook changed the pending request.');
    }
    if (!decision) return false;
    s.navigating = true;
    const opened = await act(s, 'open_link', ref, destination) === true;
    s.navigating = opened;
    return opened;
  } finally {
    el('review').hidden = true;
    el('destination').textContent = '';
    decision = undefined;
  }
}

async function serve(s) {
  while (true) {
    checkActive(s);
    const command = await req(s, 'next', {});
    checkActive(s);
    if (!command) { await delay(250); continue; }
    if (!validCommand(command) || s.seen.has(command.id)) throw new Error('GateRook returned an invalid action.');
    s.seen.add(command.id);
    let result;
    if (command.action === 'open_link') {
      result = {ok: await reviewLink(s, command.ref)};
    } else if (command.action === 'links') {
      const links = await act(s, 'links');
      result = Array.isArray(links) ? {ok: true, links} : {ok: false};
    } else {
      result = {ok: await act(s, command.action) === true};
    }
    await req(s, 'result', {id: command.id, ...result});
    if (s.navigating) { stop('Link opened. Sharing ended.'); return; }
  }
}

async function start(event) {
  event.preventDefault();
  if (!selected || session) return;
  let connection;
  try { connection = parsePairingLink(el('code').value); }
  catch (error) { el('status').textContent = error.message; return; }
  el('code').value = '';
  const copy = el('preferences').checked;
  el('pair').hidden = true;
  el('stop').hidden = false;
  el('stop').focus();
  el('status').textContent = 'Connecting to the GateRook task…';
  const s = {...connection, grant: crypto.randomUUID(), abort: new AbortController(), seen: new Set(),
    expires: Date.now() + 120000, timer: setTimeout(() => stop('The two-minute tab grant expired.'), 120000)};
  session = s;
  try {
    if (await run(s, identifyDocument) !== selected.origin) throw new Error('Reopen the popup on the page to share.');
    const body = {origin: selected.origin};
    if (copy) {
      body.preferences = await run(s, readPreferences, [selected.origin]);
      if (!body.preferences || !Object.keys(body.preferences).length) {
        throw new Error('No supported theme or language cookie is available. You can share with the checkbox cleared.');
      }
    }
    const reply = await req(s, 'attach', body);
    s.token = activeToken(reply, s.token);
    s.attached = true;
    checkActive(s);
    el('status').textContent = copy ? 'Sharing this page. Preferences copied.' : 'Sharing this page.';
    await serve(s);
  } catch (error) {
    if (s === session) {
      stop(s.navigating ? 'Sharing ended before GateRook could confirm whether the link opened.'
        : error.message || 'Sharing ended. Request a new link in GateRook.');
    }
  }
}

el('pair').addEventListener('submit', start);
el('decline').addEventListener('click', () => { decision = false; });
el('open').addEventListener('click', () => { decision = true; });
el('stop').addEventListener('click', () => stop('Sharing stopped.'));
addEventListener('pagehide', () => stop('Sharing stopped.'));
document.addEventListener('visibilitychange', () => { if (document.hidden) stop('Sharing stopped.'); });
api.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId === selected?.tabId && session && !session.navigating && (change.url || change.status === 'loading')) {
    stop('The selected page changed. Reopen the popup to share it.');
  }
});

try {
  selected = await selectTab();
  el('site').textContent = selected.origin;
  el('share').disabled = false;
} catch {
  el('status').textContent = 'Open this popup on a shareable HTTPS page in Chromium 106+ or Firefox 153+.';
}
