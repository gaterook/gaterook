// The extension's popup owns these keys. A separate key per domain lets popups edit different rules concurrently.
const prefix = 'gaterook.cookieImport.exclude.';

export function normalizeDomain(input) {
  const invalid = () => new Error('Enter a domain such as example.com, without a scheme, port or path.');
  if (typeof input !== 'string') throw invalid();
  const raw = input.trim();
  if (!raw || /[\s\p{Cc}\p{Cf}/\\@?#%*]/u.test(raw) || (raw.includes(':') && !/^\[[a-f0-9:.]+\]$/i.test(raw))) throw invalid();
  let host;
  try { host = new URL('https://' + raw).hostname.replace(/\.$/, ''); }
  catch { throw invalid(); }
  if (host.startsWith('[') && host.endsWith(']')) return host;
  if (host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) throw invalid();
  if (/^[0-9.]+$/.test(host) && raw.replace(/\.$/, '') !== host) throw invalid();
  return host;
}

export function readExclusions(storage) {
  const domains = [], invalidKeys = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const domain = key.slice(prefix.length);
    let canonical = false;
    try { canonical = normalizeDomain(domain) === domain; }
    catch { /* A damaged rule requires an explicit repair before another import. */ }
    if (canonical && storage.getItem(key) === '1') domains.push(domain);
    else invalidKeys.push(key);
  }
  return {domains: domains.sort(), invalidKeys};
}

export function excludedDomains(storage) {
  const {domains, invalidKeys} = readExclusions(storage);
  if (invalidKeys.length) throw new Error('Invalid cookie import exclusion.');
  return domains;
}

export function removeInvalidExclusions(storage) {
  for (const key of readExclusions(storage).invalidKeys) storage.removeItem(key);
}

export function excludingDomain(origin, domains) {
  const site = new URL(origin);
  if (site.protocol !== 'https:' || site.origin !== origin) throw new Error('Choose an HTTPS page.');
  const host = normalizeDomain(site.hostname);
  if (host.startsWith('[') || /^[0-9.]+$/.test(host)) return domains.includes(host) ? host : null;
  return domains.find(domain => host === domain || host.endsWith('.' + domain)) ?? null;
}

export function setDomainExcluded(storage, domain, excluded) {
  const key = prefix + normalizeDomain(domain);
  if (excluded) storage.setItem(key, '1');
  else storage.removeItem(key);
}
