// The script of the hidden transport page (docs/teams.md §10): the browser's WebRTC stack behind `TransportPeers`,
// and the two functions the transport preload exposes. This page has no network of its own (its CSP allows nothing,
// its session refuses every request): what leaves the computer from here are the peer connections it is told to make.
import { TransportPeers, type RtcConnectionLike, type RtcRuntime } from './peers.ts';
import type { TransportCommand, TransportReport } from './protocol.ts';

interface Bridge {
  post(report: TransportReport): void;
  onCommand(listener: (command: TransportCommand) => void): void;
}

const bridge = (globalThis as unknown as { gwTransport?: Bridge }).gwTransport;
if (bridge) {
  const runtime: RtcRuntime = {
    certificate: () => RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' } as EcKeyGenParams),
    // The structural types of peers.ts name only what is used of the DOM's.
    connection: (configuration) => new RTCPeerConnection({
      iceServers: configuration.iceServers.map((s) => ({ urls: [...s.urls],
        ...(s.username === undefined ? {} : { username: s.username }),
        ...(s.credential === undefined ? {} : { credential: s.credential }) })),
      iceTransportPolicy: configuration.iceTransportPolicy,
      bundlePolicy: configuration.bundlePolicy,
      certificates: configuration.certificates as RTCCertificate[],
    }) as unknown as RtcConnectionLike,
    sha256: (data) => crypto.subtle.digest('SHA-256', data),
  };
  const peers = new TransportPeers(runtime, (report) => bridge.post(report));
  bridge.onCommand((command) => peers.command(command));
  bridge.post({ t: 'ready' });
}
