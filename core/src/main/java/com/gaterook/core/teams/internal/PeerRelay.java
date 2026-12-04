package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.GspSession;
import java.time.Instant;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * One session this home relays for two other members of an organization (docs/teams.md §6, proxies): whatever arrives
 * on one leg goes out on the other, in order, unopened. GSP/1 is end to end between the two devices, so a relay holds
 * no key and sees only ciphertext and its size; it can drop a session, never read or change one. It refuses messages
 * larger than a handshake message or a sealed frame can be, and ends the session past its byte budget.
 */
public final class PeerRelay implements AutoCloseable {

  /** The largest message either leg may send: a handshake message or one sealed frame. */
  static final int MAX_MESSAGE = Math.max(Gsp.MAX_HANDSHAKE_BYTES,
      GspSession.HEADER_BYTES + GspSession.MAX_PLAINTEXT + GspSession.TAG_BYTES);
  /** Bytes one relayed session may carry before it ends (both directions together). */
  static final long BUDGET = 1L << 30;

  private final String session;
  private final String org;
  private final PeerLink a;
  private final PeerLink b;
  private final long budget;
  private final AtomicLong carried = new AtomicLong();
  private final AtomicBoolean closed = new AtomicBoolean();
  private final Instant since;
  private volatile String closedReason;

  private PeerRelay(String session, String org, PeerLink a, PeerLink b, long budget, Instant since) {
    this.session = session;
    this.org = org;
    this.a = a;
    this.b = b;
    this.budget = budget;
    this.since = since;
  }

  /** Starts relaying between {@code a} and {@code b}. */
  static PeerRelay start(String session, String org, PeerLink a, PeerLink b, long budget, Instant since) {
    PeerRelay r = new PeerRelay(session, org, a, b, budget, since);
    a.onReceive(m -> r.carry(m, b));
    b.onReceive(m -> r.carry(m, a));
    a.onClose(reason -> r.close("One side left: " + reason));
    b.onClose(reason -> r.close("One side left: " + reason));
    return r;
  }

  public String session() {
    return session;
  }

  public String org() {
    return org;
  }

  public long carried() {
    return carried.get();
  }

  public Instant since() {
    return since;
  }

  public boolean open() {
    return !closed.get();
  }

  public String closedReason() {
    return closedReason;
  }

  private void carry(byte[] message, PeerLink to) {
    if (closed.get()) {
      return;
    }
    if (message.length > MAX_MESSAGE) {
      close("A message larger than GSP/1 allows");
      return;
    }
    if (carried.addAndGet(message.length) > budget) {
      close("The relayed session reached its budget");
      return;
    }
    to.send(message);
  }

  /** Stops relaying and closes both legs. */
  public void close(String reason) {
    if (closed.compareAndSet(false, true)) {
      closedReason = reason;
      a.close(reason);
      b.close(reason);
    }
  }

  @Override
  public void close() {
    close("Stopped relaying");
  }
}
