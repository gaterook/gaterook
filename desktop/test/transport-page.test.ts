import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isTransportSender, routeTransportUrl, serveTransport, transportCsp, TRANSPORT_HTML } from '../src/main/transport-page.ts';
import { closeCode, iceServers, signalPayload, usableCandidate } from '../src/transport/protocol.ts';

describe('the transport page', () => {
  it('is one document and one script, and nothing else exists at its origin', async () => {
    assert.equal(routeTransportUrl('app://transport/'), 'page');
    assert.equal(routeTransportUrl('app://transport/index.html'), 'page');
    assert.equal(routeTransportUrl('app://transport/transport.js'), 'script');
    for (const url of ['app://gw/', 'app://transport/api/health', 'app://transport/internal/peer/transport', 'app://transport/../main.cjs',
      'app://transport/transport.js?x=1', 'app://transport/#x', 'app://user@transport/', 'https://transport/', 'app://transport.evil/',
      'file:///etc/passwd', 'not a url']) {
      assert.equal(routeTransportUrl(url), 'not-found', url);
    }
    const page = await serveTransport('app://transport/', 'GET', () => Promise.resolve('script'));
    assert.equal(page.status, 200);
    assert.equal(await page.text(), TRANSPORT_HTML);
    assert.equal(page.headers.get('content-security-policy'), transportCsp());
    const script = await serveTransport('app://transport/transport.js', 'GET', () => Promise.resolve('"the script"'));
    assert.equal(await script.text(), '"the script"');
    assert.match(String(script.headers.get('content-type')), /^text\/javascript/);
    assert.equal((await serveTransport('app://transport/', 'POST', () => Promise.resolve(''))).status, 404);
    assert.equal((await serveTransport('app://transport/other.js', 'GET', () => Promise.resolve(''))).status, 404);
    assert.equal((await serveTransport('app://transport/transport.js', 'GET', () => Promise.reject(new Error('gone')))).status, 404);
  });

  it('may load its script and reach nothing', () => {
    const csp = transportCsp();
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /trusted-types 'none'/);
    assert.doesNotMatch(csp, /unsafe|connect-src|https?:/);
    assert.doesNotMatch(TRANSPORT_HTML, /<script>|on\w+=|style=/, 'nothing inline');
  });

  it('is heard only from its own top frame', () => {
    const ok = { frameUrl: 'app://transport/', isMainFrame: true, isTransportPage: true };
    assert.equal(isTransportSender(ok), true);
    assert.equal(isTransportSender({ ...ok, isTransportPage: false }), false);
    assert.equal(isTransportSender({ ...ok, isMainFrame: false }), false);
    assert.equal(isTransportSender({ ...ok, frameUrl: undefined }), false);
    assert.equal(isTransportSender({ ...ok, frameUrl: 'app://gw/' }), false);
    assert.equal(isTransportSender({ ...ok, frameUrl: 'app://transport/transport.js' }), false);
    assert.equal(isTransportSender({ ...ok, frameUrl: 'about:blank' }), false);
  });
});

describe('what crosses the transport\'s boundaries', () => {
  it('is a signal of a known shape, or nothing', () => {
    assert.deepEqual(signalPayload({ kind: 'offer', sdp: 'v=0', more: 1 }), { kind: 'offer', sdp: 'v=0' });
    assert.deepEqual(signalPayload({ kind: 'candidate', candidate: 'candidate:1 1 udp 1 203.0.113.7 9 typ host', mid: '0', index: 0 }),
      { kind: 'candidate', candidate: 'candidate:1 1 udp 1 203.0.113.7 9 typ host', mid: '0', index: 0 });
    assert.deepEqual(signalPayload({ kind: 'candidate', candidate: '' }), { kind: 'candidate', candidate: '' });
    for (const junk of [null, 'offer', {}, { kind: 'offer' }, { kind: 'offer', sdp: '' }, { kind: 'offer', sdp: 'x'.repeat(12_001) },
      { kind: 'bye', sdp: 'v=0' }, { kind: 'candidate', candidate: 'c', index: 1.5 }, { kind: 'candidate', candidate: 'c', index: -1 },
      { kind: 'candidate', candidate: 'c', mid: 7 }, { kind: 'candidate', candidate: 'x'.repeat(1001) },
      { kind: 'candidate', candidate: 'candidate:1' }]) {
      assert.equal(signalPayload(junk), null, JSON.stringify(junk));
    }
  });

  it('is a candidate this computer may try: UDP to an address written out, or a browser\'s own .local name', () => {
    const c = (address: string, transport = 'udp') => `candidate:842163049 1 ${transport} 1677729535 ${address} 54321 typ srflx raddr 0.0.0.0 rport 0`;
    for (const ok of ['203.0.113.7', '192.168.1.20', '10.1.2.3', '2001:db8::1', 'fe80::1', '::ffff:198.51.100.2',
      '0f4c5e7a-1b2c-4d3e-8f90-123456789abc.local']) {
      assert.equal(usableCandidate(c(ok)), true, ok);
    }
    for (const no of ['127.0.0.1', '127.8.8.8', '0.0.0.0', '224.0.0.251', '255.255.255.255', '::1', '::', 'ff02::fb',
      '::ffff:127.0.0.1', 'db.internal.example', 'printer.local', 'localhost', '999.1.1.1', '1.2.3']) {
      assert.equal(usableCandidate(c(no)), false, no);
    }
    assert.equal(usableCandidate(c('203.0.113.7', 'tcp')), false, 'no TCP');
    assert.equal(usableCandidate('candidate:1 1 udp 1 203.0.113.7 0 typ host'), false, 'no port 0');
    assert.equal(usableCandidate('candidate:1 1 udp 1 203.0.113.7 70000 typ host'), false);
    assert.equal(usableCandidate('not a candidate'), false);
    assert.deepEqual(signalPayload({ kind: 'candidate', candidate: c('127.0.0.1') }), null);
    assert.deepEqual(signalPayload({ kind: 'candidate', candidate: '' }), { kind: 'candidate', candidate: '' });
  });

  it('closes for a reason the core words itself', () => {
    assert.equal(closeCode('stuck'), 'stuck');
    assert.equal(closeCode('<b>call evil.example</b>'), 'closed');
    assert.equal(closeCode(undefined), 'closed');
  });

  it('is a short list of STUN and TURN servers', () => {
    assert.deepEqual(iceServers([{ urls: ['turn:t.example:3478?transport=udp', 'https://x.example'], username: 'u', credential: 'c', extra: 1 },
      { urls: 'stun:s.example:3478' }, { urls: ['http://x.example'] }, 'junk', null]),
    [{ urls: ['turn:t.example:3478?transport=udp'], username: 'u', credential: 'c' }, { urls: ['stun:s.example:3478'] }]);
    assert.deepEqual(iceServers('stun:s.example'), []);
    assert.equal(iceServers(Array.from({ length: 20 }, () => ({ urls: ['stun:s.example'] }))).length, 8);
  });
});
