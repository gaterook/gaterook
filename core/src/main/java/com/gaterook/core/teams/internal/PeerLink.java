package com.gaterook.core.teams.internal;

import java.util.function.Consumer;

/**
 * What carries one peer session's messages (docs/teams.md §10): a WebRTC data channel in the desktop's sandboxed
 * transport renderer, which sees only ciphertext, or a pipe in tests. Each {@code send} is one handshake message or one
 * sealed frame; the link keeps their order and boundaries and never looks inside.
 */
public interface PeerLink {

  /**
   * Hands a message to the link, which queues it and returns: a session calls this while it holds its own lock, so
   * that frames leave in the order they were sealed. An implementation therefore never blocks here for the other
   * side, and never calls back into the session (its receiver, {@code close}) before it returns.
   */
  void send(byte[] message);

  /** Where the link delivers what arrives, in order, one message per call. */
  void onReceive(Consumer<byte[]> receiver);

  /** Called once when the link closes from the other side or fails. */
  void onClose(Consumer<String> closed);

  void close(String reason);
}
