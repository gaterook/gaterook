import {excludedDomains, excludingDomain, normalizeDomain, readExclusions, removeInvalidExclusions, setDomainExcluded} from './import-exclusions.js';
import {activeToken, parsePairingLink, post, validCommand} from './pairing.js';
import {actOnDocument, identifyDocument, readPreferences} from './tab.js';

const api = globalThis.browser ?? chrome;
const el = (id) => document.getElementById(id);
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
let selected, session, decision;
let exclusionSaveFailed = false;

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
async function run(s, func, args = [], mayRun) {
  const [tab] = await api.tabs.query({windowId: selected.windowId, active: true});
  const win = await api.windows.get(selected.windowId);
  checkActive(s);
  if (!win.focused || tab?.id !== selected.tabId) throw new Error('The selected tab is no longer active.');
  if (mayRun && !mayRun()) return undefined;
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

function importAllowed() {
  if (exclusionSaveFailed || !el('preferences').checked || el('preferences').disabled) return false;
  try { return !excludingDomain(selected.origin, excludedDomains(localStorage)); }
  catch { return false; }
}

function updateExclusions() {
  let reason = 'Cookie import is unavailable because the exclusions could not be read.';
  el('exclude-current').disabled = true;
  el('repair-exclusions').hidden = true;
  el('exclusion-list').replaceChildren();
  try {
    const {domains, invalidKeys} = readExclusions(localStorage);
    for (const domain of domains) {
      const row = document.createElement('li');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove ' + domain);
      remove.addEventListener('click', () => {
        if (editExclusion(domain, false)) el('excluded-domain').focus();
      });
      row.append(domain, remove);
      el('exclusion-list').append(row);
    }
    const blocked = selected && excludingDomain(selected.origin, domains);
    reason = blocked ? 'Cookie import is excluded for ' + blocked + ' and its subdomains.' : '';
    el('exclude-current').disabled = !selected || !!blocked;
    if (invalidKeys.length) {
      reason = 'Remove the invalid entries in Cookie import exclusions to enable import.';
      el('repair-exclusions').hidden = false;
    }
  } catch { /* Tab sharing is still available if the profile's exclusion list cannot be read. */ }
  if (exclusionSaveFailed) reason = 'Cookie import is paused until your change to the exclusions can be saved.';
  el('import-policy').textContent = reason;
  el('import-policy').hidden = !reason;
  el('preferences').disabled = !selected || !!reason;
  if (el('preferences').disabled) el('preferences').checked = false;
}

function editExclusion(value, exclude) {
  let domain;
  try { domain = normalizeDomain(value); }
  catch (error) {
    el('exclusion-status').textContent = error.message;
    return false;
  }
  try {
    setDomainExcluded(localStorage, domain, exclude);
    exclusionSaveFailed = false;
    updateExclusions();
    el('exclusion-status').textContent = (exclude ? 'Excluded ' : 'Removed ') + domain + '.';
    return true;
  } catch {
    exclusionSaveFailed = true;
    el('exclusion-status').textContent = 'The exclusion could not be saved in this browser profile.';
    updateExclusions();
    return false;
  }
}

async function start(event) {
  event.preventDefault();
  if (!selected || session) return;
  let connection;
  try { connection = parsePairingLink(el('code').value); }
  catch (error) { el('status').textContent = error.message; return; }
  el('code').value = '';
  const copy = el('preferences').checked && !el('preferences').disabled;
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
      const values = await run(s, readPreferences, [selected.origin], importAllowed);
      // A person may exclude this domain in another popup while the browser is reading the preferences.
      if (values !== undefined && importAllowed()) {
        if (!values || !Object.keys(values).length) {
          throw new Error('No supported theme or language cookie is available. You can share with the checkbox cleared.');
        }
        body.preferences = values;
      }
    }
    const reply = await req(s, 'attach', body);
    s.token = activeToken(reply, s.token);
    s.attached = true;
    checkActive(s);
    if (body.preferences) {
      el('status').textContent = 'Sharing this page. The selected site preferences were sent to GateRook.';
    } else {
      el('status').textContent = copy || el('preferences').disabled
        ? 'Sharing this page. Cookie import was skipped.' : 'Sharing this page.';
    }
    await serve(s);
  } catch (error) {
    if (s === session) {
      stop(s.navigating ? 'Sharing ended before GateRook could confirm whether the link opened.'
        : error.message || 'Sharing ended. Request a new link in GateRook.');
    }
  }
}

el('repair-exclusions').addEventListener('click', () => {
  try {
    removeInvalidExclusions(localStorage);
    exclusionSaveFailed = false;
    el('exclusion-status').textContent = 'Removed invalid exclusions.';
    el('excluded-domain').focus();
  } catch {
    exclusionSaveFailed = true;
    el('exclusion-status').textContent = 'The exclusions could not be updated in this browser profile.';
  }
  updateExclusions();
});
el('exclude-current').addEventListener('click', () => {
  if (selected) editExclusion(new URL(selected.origin).hostname, true);
});
function addDomain() {
  if (editExclusion(el('excluded-domain').value, true)) el('excluded-domain').value = '';
}
el('exclude-domain').addEventListener('click', addDomain);
el('excluded-domain').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); addDomain(); }
});
addEventListener('storage', updateExclusions);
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
updateExclusions();
