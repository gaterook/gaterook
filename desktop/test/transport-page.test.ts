import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isTransportSender, routeTransportUrl, serveTransport, transportCsp, TRANSPORT_HTML } from '../src/main/transport-page.ts';
import { iceServers, signalPayload } from '../src/transport/protocol.ts';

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
    assert.deepEqual(signalPayload({ kind: 'candidate', candidate: 'candidate:1', mid: '0', index: 0 }),
      { kind: 'candidate', candidate: 'candidate:1', mid: '0', index: 0 });
    assert.deepEqual(signalPayload({ kind: 'candidate', candidate: '' }), { kind: 'candidate', candidate: '' });
    for (const junk of [null, 'offer', {}, { kind: 'offer' }, { kind: 'offer', sdp: '' }, { kind: 'offer', sdp: 'x'.repeat(12_001) },
      { kind: 'bye', sdp: 'v=0' }, { kind: 'candidate', candidate: 'c', index: 1.5 }, { kind: 'candidate', candidate: 'c', index: -1 },
      { kind: 'candidate', candidate: 'c', mid: 7 }, { kind: 'candidate', candidate: 'x'.repeat(1001) }]) {
      assert.equal(signalPayload(junk), null, JSON.stringify(junk));
    }
  });

  it('is a short list of STUN and TURN servers', () => {
    assert.deepEqual(iceServers([{ urls: ['turn:t.example:3478?transport=udp', 'https://x.example'], username: 'u', credential: 'c', extra: 1 },
      { urls: 'stun:s.example:3478' }, { urls: ['http://x.example'] }, 'junk', null]),
    [{ urls: ['turn:t.example:3478?transport=udp'], username: 'u', credential: 'c' }, { urls: ['stun:s.example:3478'] }]);
    assert.deepEqual(iceServers('stun:s.example'), []);
    assert.equal(iceServers(Array.from({ length: 20 }, () => ({ urls: ['stun:s.example'] }))).length, 8);
  });
});
