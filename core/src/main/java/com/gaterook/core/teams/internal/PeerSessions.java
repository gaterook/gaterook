package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.ProtocolException;
import java.security.SecureRandom;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;

/**
 * The peer sessions of this home (docs/teams.md §10). A host answers a session for a grant it holds as source,
 * bound to the grant's recipient device as this home pinned it; revoking a grant closes its sessions at once. The
 * transport (WebRTC through the desktop, or a pipe in tests) hands each session a {@link PeerLink}.
 */
@Component
public class PeerSessions implements DisposableBean {

  private final ShareStore store;
  private final TeamPins pins;
  private final TeamAccounts accounts;
  private final PeerIngress ingress;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, List<PeerSession>> byGrant = new ConcurrentHashMap<>();

  public PeerSessions(ShareStore store, TeamPins pins, TeamAccounts accounts, PeerIngress ingress) {
    this.store = store;
    this.pins = pins;
    this.accounts = accounts;
    this.ingress = ingress;
  }

  /**
   * Answers a teammate's session for {@code grantId} at rendezvous {@code session}: the grant must be live here, as
   * source, and the other end must prove the recipient device's pinned key.
   *
   * @throws IllegalStateException when this home holds no such usable grant
   */
  public PeerSession respond(String session, String grantId, String localDtls, String remoteDtls, PeerLink link) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "source".equals(x.role()) && store.usable(x))
        .orElseThrow(() -> new IllegalStateException("No live grant " + grantId));
    Gsp.Params params = new Gsp.Params(accounts.key(), null, session, g.id(), Gsp.Purpose.REMOTE,
        g.counterpartDevice(), (device, certificate) -> pins.key(device).orElseThrow(() ->
            new ProtocolException("unknown-device", "The other device isn't pinned here")), localDtls, remoteDtls,
        random);
    PeerSession s = PeerSession.respond(params, link, ingress::handle);
    byGrant.computeIfAbsent(g.id(), k -> new CopyOnWriteArrayList<>()).add(s);
    return s;
  }

  /** Closes every session of {@code grantId}: its grant ended. */
  public void closeAll(String grantId, String reason) {
    List<PeerSession> sessions = byGrant.remove(grantId);
    if (sessions != null) {
      sessions.forEach(s -> s.close(reason));
    }
  }

  /** The live sessions of a grant, for the Remote access page. */
  public int open(String grantId) {
    List<PeerSession> sessions = byGrant.get(grantId);
    return sessions == null ? 0 : (int) sessions.stream().filter(PeerSession::open).count();
  }

  @Override
  public void destroy() {
    byGrant.values().forEach(list -> list.forEach(s -> s.close("GateRook stopped")));
    byGrant.clear();
  }
}
