package com.gaterook.core.teams;

import com.gaterook.core.platform.EventBus;
import com.gaterook.core.teams.internal.GrantEnds;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.core.teams.internal.Revocations;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What this home does with the Team Service's events (docs/teams.md §2, §9). The service is an untrusted
 * intermediary, so an event is one of three things:
 *
 * <ul>
 *   <li>a <b>signed statement</b> this home can verify with a key it pinned itself (a revocation by the device that
 *       shared, or by the recipient device of a grant this home gave; a device removal by the device itself or by
 *       another pinned device of the same account): it ends grants here, for good;</li>
 *   <li>a <b>hint to look</b> (a request arrived, a request was decided, a grant changed): this home reads what
 *       waits again and verifies each thing as it always does;</li>
 *   <li>a <b>claim it can't verify</b> (the service ended a grant, an admin removed a member): nothing is ended on
 *       it. A host closes the open sessions of the grant concerned, which the service could cut off anyway by no
 *       longer arranging them, and a session that comes back is checked against this home's own table as before.</li>
 * </ul>
 */
@Component
class TeamReactions {

  private static final Logger log = LoggerFactory.getLogger(TeamReactions.class);
  /** The event that makes the app's page read what waits for the person again. */
  static final String INBOX = "team.inbox";
  private static final Set<String> REVOCATION_MEMBERS = Set.of("share", "reason", "grants");
  /** Pages of revocations read at one connection: enough for years of them, and an end for a list that never ends. */
  private static final int MAX_CATCH_UP = 100;

  private final com.gaterook.core.teams.internal.OrgLogs logs;
  private final TeamEvents events;
  private final ReceivedShares received;
  private final TeamInbox inbox;
  private final Proxies proxies;
  private final ShareStore store;
  private final TeamPins pins;
  private final TeamAccounts accounts;
  private final GrantEnds ends;
  private final PeerSessions hostSessions;
  private final RemoteSessions remoteSessions;
  private final Revocations revocations;
  private final com.gaterook.core.teams.internal.RemovalEvidence evidence;
  private final EventBus bus;
  private final Clock clock;
  private volatile long revocationCursor;
  /**
   * The work an event starts that asks the Team Service runs off the realtime channel's own thread, one at a time per
   * kind: a flood of events costs a flag, not a request each.
   */
  private final java.util.concurrent.atomic.AtomicBoolean syncing = new java.util.concurrent.atomic.AtomicBoolean();
  private volatile boolean syncAgain;
  private final java.util.concurrent.atomic.AtomicBoolean catchingUp = new java.util.concurrent.atomic.AtomicBoolean();
  private final java.util.concurrent.atomic.AtomicBoolean checkingSession =
      new java.util.concurrent.atomic.AtomicBoolean();
  private final Set<String> refreshing = java.util.concurrent.ConcurrentHashMap.newKeySet();

  TeamReactions(TeamEvents events, ReceivedShares received, TeamInbox inbox, ShareStore store, TeamPins pins,
      TeamAccounts accounts, GrantEnds ends, PeerSessions hostSessions, RemoteSessions remoteSessions,
      Revocations revocations, com.gaterook.core.teams.internal.RemovalEvidence evidence, EventBus bus, Clock clock,
      com.gaterook.core.teams.internal.OrgLogs logs, Proxies proxies) {
    this.proxies = proxies;
    this.logs = logs;
    this.evidence = evidence;
    this.events = events;
    this.received = received;
    this.inbox = inbox;
    this.store = store;
    this.pins = pins;
    this.accounts = accounts;
    this.ends = ends;
    this.hostSessions = hostSessions;
    this.remoteSessions = remoteSessions;
    this.revocations = revocations;
    this.bus = bus;
    this.clock = clock;
    for (String type : List.of("request.created", "invitation.created", "invitation.updated",
        "org-invitation.created", "org-invitation.updated", "member.changed", "org.changed", "team.changed",
        "policy.changed",
        "proxy.designated", "proxy.changed", "share.updated", "org.proposal", "org.admission", "org.abandoned")) {
      events.on(type, data -> look());
    }
    events.on("request.decided", this::requestDecided);
    events.on("grant.updated", this::grantUpdated);
    events.on("revocation", this::revocation);
    events.on("device.revoked", this::deviceRevoked);
    events.on("share.version", this::shareVersion);
    events.on("session.revoked", data -> sessionRevoked());
    events.onConnected(this::catchUpSoon);
  }

  /** Another account, or none: revocations are read again from the start of the new account's list. */
  @org.springframework.context.event.EventListener
  void onTeamSessionChanged(com.gaterook.core.teams.internal.TeamSessionChanged e) {
    revocationCursor = 0;
  }

  /**
   * An organization's history moved here, or stopped being trusted: what waits may have changed with it (a host
   * request, a proposal that was appended, a member who joined), so the page reads again. Heard after this home
   * verified and stored the entries, never on the Team Service's notice alone.
   */
  @org.springframework.context.event.EventListener
  void onOrgChanged(com.gaterook.core.teams.internal.OrgLogs.Changed e) {
    look();
  }

  /** Something waits, or stopped waiting: the page reads the inbox again, from the Team Service. */
  private void look() {
    inbox.invalidate();
    bus.publish(INBOX, TeamsJson.object());
  }

  /** A request of this device was answered: an approval is fetched and verified, a denial stops the waiting. */
  private void requestDecided(JsonNode data) {
    String state = data.path("state").asString("");
    if (state.equals("approved")) {
      takeApprovals();
    } else {
      received.decided(data.path("id").asString(""), state);
    }
    look();
  }

  /**
   * The service says a grant changed. For one this home received, approvals are read again. For one this home gave
   * that the service no longer serves, the open sessions close: nothing is ended on the service's word.
   */
  private void grantUpdated(JsonNode data) {
    String id = data.path("id").asString("");
    String state = data.path("state").asString("");
    Optional<TeamGrantEntity> grant = store.grant(id);
    if (grant.isEmpty() || "recipient".equals(grant.get().role())) {
      takeApprovals();
    } else if (!state.equals("live") && !state.isEmpty()) {
      hostSessions.closeAll(id, "GateRook's team service no longer arranges this share for you");
    }
    look();
  }

  private void revocation(JsonNode data) {
    revocation(data, true);
  }

  /** A signed revocation: it counts for the grants whose counterpart device signed it. */
  private void revocation(JsonNode data, boolean notify) {
    String jws = data.path("jws").asString("");
    Statements.Statement s;
    try {
      s = verified(jws, Statements.Type.REVOCATION, REVOCATION_MEMBERS);
    } catch (ProtocolException | IllegalArgumentException e) {
      s = null;
    }
    if (s == null) {
      // Signed by a device this home never pinned (an admin's), or not signed at all.
      unverifiedRevocation(data);
      try {
        JsonNode hint = TeamsJson.parseObject(Jws.parse(jws, Statements.MAX_CHARS).payload(), Statements.MAX_CHARS,
            "The reported revocation");
        for (TeamGrantEntity g : store.grantsOf(hint.path("share").asString(""))) {
          JsonNode named = hint.path("grants");
          if ("source".equals(g.role()) && ("all".equals(named.asString("")) || named.isArray()
              && java.util.stream.StreamSupport.stream(named.spliterator(), false).anyMatch(n -> g.id().equals(n.asString())))) {
            hostSessions.closeAll(g.id(), "The Team Service reports this grant as revoked");
          }
        }
      } catch (ProtocolException | IllegalArgumentException ignored) {
        // Unreadable hints carry no authority.
      }
      if (notify) {
        look();
      }
      return;
    }
    String signer = s.signer();
    if (logs.trusted(s.org()).filter(state -> state.removed(signer)).isPresent()) {
      unverifiedRevocation(data);
      return;
    }
    JsonNode named = s.payload().path("grants");
    boolean all = named.isString() && "all".equals(named.stringValue());
    if (all) {
      // The share's host stopped it: whatever this home asked for of it waits for nobody now.
      received.stopped(s.payload().path("share").asString(""), s.signer());
    }
    for (TeamGrantEntity g : store.grantsOf(s.payload().path("share").asString(""))) {
      boolean concerned = all;
      for (JsonNode n : named) {
        concerned |= g.id().equals(n.asString(""));
      }
      if (!concerned || !"live".equals(g.state()) || !s.org().equals(g.orgId())
          || s.issuedAt().isBefore(g.createdAt())) {
        continue;
      }
      if (!s.signer().equals(g.counterpartDevice()) && !canRevoke(s, g)) {
        if ("source".equals(g.role())) hostSessions.closeAll(g.id(), "The Team Service reports this grant as revoked");
        continue;
      }
      if ("recipient".equals(g.role())) {
        // The device that shared says it no longer does.
        received.end(g, "source-revoked", s.id());
      } else {
        // The recipient's own device removed what it was given.
        Optional<TeamShareEntity> share = store.share(g.shareId());
        if (share.isPresent()) {
          ends.end(share.get(), g, "The recipient removed “" + share.get().title() + "”");
        }
      }
    }
    if (notify) {
      look();
    }
  }

  private boolean canRevoke(Statements.Statement s, TeamGrantEntity grant) {
    String team = com.gaterook.core.teams.internal.CopyLeases.team(grant);
    if (!java.util.Objects.equals(team, s.team())) return false;
    var state = logs.trusted(grant.orgId()).orElse(null);
    if (state == null || state.removed(s.signer())) return false;
    String actor = state.attested(s.signer(), clock.instant()).map(a -> a.account())
        .orElseGet(() -> pins.account(s.signer()).orElse(null));
    if (actor == null) return false;
    String source = "source".equals(grant.role()) ? accounts.current().map(TeamAccounts.Account::accountKey)
        .orElse(null) : grant.counterpartAccount();
    return actor.equals(source) || state.admin(actor) || team != null && "admin".equals(state.teamRole(team, actor));
  }

  /** A revocation this home can't verify: a host closes the sessions of the grants it names, and ends nothing. */
  private void unverifiedRevocation(JsonNode data) {
    for (JsonNode n : data.path("grants")) {
      store.grant(n.asString("")).filter(g -> "source".equals(g.role())).ifPresent(g ->
          hostSessions.closeAll(g.id(), "GateRook's team service reports this share as revoked"));
    }
  }

  /**
   * A device was removed from its account. It counts when the device says so itself, or when another device of the
   * same account does: one this home pinned for that account, or one whose certificate came with the notice and
   * verifies with the identity provider's keys ({@link com.gaterook.core.teams.internal.RemovalEvidence}). Then
   * nothing that device signs is trusted here again, and the grants with it end. A device this home never pinned has
   * nothing here to end.
   */
  private void deviceRevoked(JsonNode data) {
    String device = data.path("device").asString("");
    Optional<String> account = pins.account(device);
    Statements.Statement s = account.flatMap(a -> evidence.removal(data.path("statement").asString(""), device, a,
        pins.key(device).orElse(null), data.get("certificates"))).orElse(null);
    if (s == null || !pins.revokePinned(device)) {
      look();
      return;
    }
    for (TeamGrantEntity g : store.grants("recipient")) {
      if (device.equals(g.counterpartDevice()) && "live".equals(g.state())) {
        received.end(g, "device-removed", s.id());
      }
    }
    for (TeamGrantEntity g : store.grants("source")) {
      if (device.equals(g.counterpartDevice()) && "live".equals(g.state())) {
        store.share(g.shareId()).ifPresent(share -> {
          revocations.ending(share, g.id(), "device-removed",
              () -> ends.end(share, g, "The computer “" + share.title() + "” was shared with was removed"));
        });
      }
    }
    look();
  }

  /** The host announced a new version of a share: its catalog is fetched over the session that is open. */
  private void shareVersion(JsonNode data) {
    String share = data.path("share").asString("");
    for (TeamGrantEntity g : store.grantsOf(share)) {
      // A share in use is read again whenever its version rises (§6), with or without a session open now; one fetch
      // per grant at a time, however often the service announces a version.
      if ("recipient".equals(g.role()) && "live".equals(g.state()) && "remote".equals(g.mode())
          && (g.connectionId() != null || remoteSessions.connected(g.id())) && refreshing.add(g.id())) {
        Thread.ofVirtual().name("peer-catalog-" + g.id()).start(() -> {
          try {
            remoteSessions.refresh(g.id(), Duration.ofSeconds(20));
          } catch (RuntimeException e) {
            log.debug("The new catalog of grant {} wasn't fetched: {}", g.id(), e.getMessage());
          } finally {
            refreshing.remove(g.id());
          }
        });
      }
    }
  }

  /** The service says this home's session ended: the next request finds out for itself. */
  private void sessionRevoked() {
    if (!checkingSession.compareAndSet(false, true)) {
      return;
    }
    Thread.ofVirtual().name("team-session-check").start(() -> {
      try {
        accounts.call("GET", "/v1/me", null);
      } catch (RuntimeException e) {
        // A session that ended says so there, and the sign-in state follows.
      } finally {
        checkingSession.set(false);
      }
    });
  }

  private void catchUpSoon() {
    if (!catchingUp.compareAndSet(false, true)) {
      return;
    }
    Thread.ofVirtual().name("team-catch-up").start(() -> {
      try {
        catchUp();
      } finally {
        catchingUp.set(false);
      }
    });
  }

  /** After every connection: what was decided or revoked while this home wasn't listening. */
  private void catchUp() {
    for (var followed : logs.followed()) {
      try {
        if (followed.trusted()) proxies.acceptOwnDesignation(followed.org());
      } catch (RuntimeException e) {
        log.debug("This computer could not finish its own host designation: {}", e.toString());
      }
    }
    try {
      received.sync();
    } catch (RuntimeException e) {
      log.debug("Approvals couldn't be read from the Team Service: {}", e.toString());
    }
    try {
      for (int page = 0; page < MAX_CATCH_UP; page++) {
        JsonNode answer = accounts.call("GET", "/v1/revocations?after=" + revocationCursor, null);
        JsonNode items = answer == null ? null : answer.path("items");
        if (items == null || !items.isArray() || items.isEmpty()) {
          break;
        }
        for (JsonNode item : items) {
          ObjectNode data = TeamsJson.object().put("jws", item.path("jws").asString(""));
          revocation(data, false);
        }
        long next = answer.path("next").asLong(revocationCursor);
        if (next <= revocationCursor) {
          break;
        }
        revocationCursor = next;
      }
    } catch (RuntimeException e) {
      log.debug("Revocations couldn't be read from the Team Service: {}", e.toString());
    }
    look();
  }

  /** Reads approvals again, off the channel's thread; a request while one reads makes it read once more. */
  private void takeApprovals() {
    syncAgain = true;
    if (!syncing.compareAndSet(false, true)) {
      return;
    }
    Thread.ofVirtual().name("team-approvals").start(() -> {
      try {
        while (syncAgain) {
          syncAgain = false;
          try {
            received.sync();
          } catch (RuntimeException e) {
            log.debug("Approvals couldn't be read from the Team Service: {}", e.toString());
          }
        }
      } finally {
        syncing.set(false);
      }
      if (syncAgain) {
        takeApprovals();
      }
    });
  }

  /**
   * A statement of {@code type} signed by a device this home knows by itself: its own, or one it pinned. Anything
   * else is {@code null}: the Team Service's word alone.
   */
  private Statements.Statement verified(String jws, Statements.Type type, Set<String> members) {
    if (jws.isEmpty()) {
      return null;
    }
    String signer = Jws.parse(jws, Statements.MAX_CHARS).kid();
    ECPublicKey key = null;
    try {
      if (signer.equals(accounts.key().id())) {
        key = accounts.key().publicKey();
      }
    } catch (RuntimeException e) {
      // No device key here: only pinned devices count.
    }
    if (key == null) {
      key = pins.key(signer).orElse(null);
    }
    if (key == null && type == Statements.Type.REVOCATION && !pins.recorded(signer)) {
      JsonNode hint = TeamsJson.parseObject(Jws.parse(jws, Statements.MAX_CHARS).payload(), Statements.MAX_CHARS,
          "The revocation");
      key = logs.trusted(hint.path("org").asString("")).flatMap(s -> s.attested(signer, clock.instant()))
          .map(a -> a.key()).orElse(null);
    }
    if (key == null) {
      return null;
    }
    ECPublicKey trusted = key;
    return Statements.verify(jws, type, d -> d.equals(signer) ? trusted : null, members, clock.instant());
  }
}
