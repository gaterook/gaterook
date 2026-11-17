package com.gaterook.core.teams.internal;

import java.util.function.Consumer;

/**
 * What carries one peer session's messages (docs/teams.md §10): a WebRTC data channel in the desktop's sandboxed
 * transport renderer, which sees only ciphertext, or a pipe in tests. Each {@code send} is one handshake message or one
 * sealed frame; the link keeps their order and boundaries and never looks inside.
 */
public interface PeerLink {

  void send(byte[] message);

  /** Where the link delivers what arrives, in order, one message per call. */
  void onReceive(Consumer<byte[]> receiver);

  /** Called once when the link closes from the other side or fails. */
  void onClose(Consumer<String> closed);

  void close(String reason);
}
