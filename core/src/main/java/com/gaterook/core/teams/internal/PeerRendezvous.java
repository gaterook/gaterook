package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Sets up the channel of a peer session between two computers (docs/teams.md §10): the Team Service makes a
 * rendezvous for a live grant, issues short-lived TURN credentials and relays the two devices' signaling over its
 * realtime channel; the desktop's transport makes the WebRTC data channel. The recipient of remote access asks, the
 * host answers.
 *
 * <p>Nothing here is trusted with a session: the rendezvous only says where to try. Who is at the other end is
 * settled by the GSP/1 handshake that follows, against the device key this home pinned, and that handshake binds the
 * rendezvous id and the DTLS fingerprints of the channel made here. A rendezvous the Team Service invents costs a
 * connection attempt that fails; they are few at a time and short-lived.
 */
@Component
public class PeerRendezvous implements PeerCarrier, DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(PeerRendezvous.class);
  /** How long a rendezvous has to open its channel. */
  static final Duration OPENING = Duration.ofSeconds(30);
  /** Rendezvous this home answers at once while their channels open, in all and for one grant. */
  private static final int ANSWERING = 8;
  private static final int ANSWERING_PER_GRANT = 2;
  /** Signals of the other device taken for one rendezvous: an offer or an answer and its candidates are a handful. */
  private static final int MAX_SIGNALS = 200;
  /** Declines and session ends that wait to be told to the service; more lapse there by themselves. */
  private static final int DECLINING = 256;
  private static final int MAX_ICE_SERVERS = 8;
  private static final Pattern RENDEZVOUS = Pattern.compile("ps_[A-Za-z0-9_-]{22}");
  /** How long a rendezvous lasts when the service doesn't say: its TURN credentials' ten minutes. */
  private static final Duration RENDEZVOUS_LIFE = Duration.ofMinutes(10);
  /** How long no rendezvous is asked for after the service said there were too many. */
  private static final Duration REFUSED_PAUSE = Duration.ofSeconds(60);
  /** {@code stun:}, {@code turn:} or {@code turns:} with a host name or IPv4 address, a port and a transport. */
  private static final Pattern ICE_URL = Pattern.compile(
      "(stun|turn|turns):([A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?(\\?transport=(udp|tcp))?");

  /**
   * A channel that is open now.
   *
   * @param initiator whether this home asked for it or answered
   * @param host      whether this home is the source of the grant (it serves a share, or sends a copy's package) or
   *                  its recipient
   * @param relayed   whether its current path uses the TURN relay (or the transport did not classify the path)
   */
  public record Open(String session, String grant, boolean initiator, boolean host, boolean relayed, Instant since) {}

  /** The channels between this computer and teammates' that are open now. */
  public List<Open> channels() {
    return List.copyOf(open.values());
  }

  /** A rendezvous whose channel this home opens or holds. */
  private static final class Pending {
    final String session;
    final String grant;
    final String peerDevice;
    final boolean initiator;
    /** Whether this home is the grant's source: it answers remote access, or starts a transfer. */
    final boolean host;
    /** When the rendezvous, and with it its TURN credentials, runs out. */
    final Instant expiresAt;
    final long startedNanos = System.nanoTime();
    final CompletableFuture<Channel> opened = new CompletableFuture<>();
    /** Signals of the other device taken for this rendezvous. */
    final java.util.concurrent.atomic.AtomicInteger signals = new java.util.concurrent.atomic.AtomicInteger();
    /** Why the other side, or the service, declined it before its channel opened; {@code null} while it didn't. */
    volatile String declinedBecause;
    volatile boolean localDescription;
    volatile boolean remoteDescription;
    volatile String org;
    volatile String team;
    volatile String route;
    final AtomicReference<PathPreference> selectedPath = new AtomicReference<>(PathPreference.AUTO);
    volatile boolean routeClosed;

    Pending(String session, String grant, String peerDevice, boolean initiator, boolean host, Instant expiresAt) {
      this.session = session;
      this.grant = grant;
      this.peerDevice = peerDevice;
      this.initiator = initiator;
      this.host = host;
      this.expiresAt = expiresAt;
    }
  }

  private final TeamAccounts accounts;
  private final TeamEvents events;
  private final DesktopTransport transport;
  private final PeerSessions hostSessions;
  private final GrantGate gate;
  private final ShareStore store;
  private final TeamsConfig config;
  private final Map<String, Pending> pending = new ConcurrentHashMap<>();
  /** The channels that are open now, by rendezvous: what a session runs over until either side closes it. */
  private final Map<String, Open> open = new ConcurrentHashMap<>();
  private final Clock clock;
  /** Until when the Team Service takes no rendezvous of this account: it said so (too many at once). */
  private volatile Instant refusedUntil = Instant.EPOCH;
  private final ScheduledExecutorService sweeper = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual()
      .name("peer-rendezvous").factory());
  /**
   * Where the service is told that a rendezvous is declined or a session is over (docs/teams.md §10): in order, a
   * bounded number waiting. Each one frees the place the session holds among the open sessions of the account that
   * started it, so none is dropped while there is room.
   */
  private final java.util.concurrent.ExecutorService declines = new java.util.concurrent.ThreadPoolExecutor(1, 1, 0,
      TimeUnit.MILLISECONDS, new java.util.concurrent.ArrayBlockingQueue<>(DECLINING),
      Thread.ofVirtual().name("peer-decline").factory(), new java.util.concurrent.ThreadPoolExecutor.DiscardPolicy());
  /**
   * This side's signals for the Team Service, sent in order on a thread of their own: the desktop's reports, frames of
   * every session among them, never wait for the service.
   */
  private final java.util.concurrent.ExecutorService signalling = new java.util.concurrent.ThreadPoolExecutor(1, 1, 0,
      TimeUnit.MILLISECONDS, new java.util.concurrent.ArrayBlockingQueue<>(1024),
      Thread.ofVirtual().name("peer-signals").factory(), new java.util.concurrent.ThreadPoolExecutor.DiscardPolicy());
  /** Where an opened channel is answered with its session: one virtual thread each, never the transport's. */
  private final java.util.concurrent.ExecutorService answerers = Executors.newThreadPerTaskExecutor(
      Thread.ofVirtual().name("peer-answer").factory());

  private final CopyTransfers transfers;
  private final OrgLogs logs;

  public PeerRendezvous(TeamAccounts accounts, TeamEvents events, DesktopTransport transport,
      PeerSessions hostSessions, GrantGate gate, ShareStore store, TeamsConfig config, RemoteSessions remote,
      CopyTransfers transfers, Clock clock, OrgLogs logs) {
    this.logs = logs;
    this.clock = clock;
    this.accounts = accounts;
    this.events = events;
    this.transport = transport;
    this.hostSessions = hostSessions;
    this.gate = gate;
    this.store = store;
    this.config = config;
    this.transfers = transfers;
    remote.carrier(this);
    transport.onResumed(() -> sweeper.execute(() -> {
      events.resumed();
      remote.checkChannels();
      hostSessions.checkChannels();
    }));
    transfers.carrier(this::openTransfer);
    events.on("signal", this::signal);
    events.on("peer-session.requested", this::requested);
    events.on("peer-session.declined", this::declined);
    sweeper.scheduleWithFixedDelay(this::sweep, 5, 5, TimeUnit.SECONDS);
  }

  @Override
  public boolean ready() {
    return events.connected() && transport.attached();
  }

  /** The recipient's side: asks the Team Service for a rendezvous with the host and opens its channel. */
  @Override
  public Channel open(TeamGrantEntity grant, Duration timeout) {
    return open(grant, timeout, PathPreference.AUTO);
  }

  @Override
  public Channel open(TeamGrantEntity grant, Duration timeout, PathPreference preference) {
    return initiate(grant, "remote", timeout, preference);
  }

  /**
   * The source's side of a copy (docs/teams.md §8): asks the Team Service for a rendezvous with the recipient's device
   * of a copy grant, to carry its package.
   */
  public Channel openTransfer(TeamGrantEntity grant, Duration timeout) {
    if (!"source".equals(grant.role()) || !"copy".equals(grant.mode())) {
      throw new PeerUnavailable("failed", "Only the source of a copy sends its package.");
    }
    return initiate(grant, "transfer", timeout, PathPreference.AUTO);
  }

  private Channel initiate(TeamGrantEntity grant, String purpose, Duration timeout, PathPreference preference) {
    Duration budget = timeout.compareTo(OPENING) < 0 ? timeout : OPENING;
    long deadline = System.nanoTime() + budget.toNanos();
    String who = RemoteSessions.who(grant);
    if (!budget.isPositive() || Thread.currentThread().isInterrupted()) {
      throw new PeerUnavailable("not-sent", "The connection request ended before it left this computer.");
    }
    if (!transport.attached()) {
      throw new PeerUnavailable("no-transport", "Reaching " + who + "'s GateRook takes the GateRook desktop app on "
          + "this computer.");
    }
    if (clock.instant().isBefore(refusedUntil)) {
      // Asking again would only be refused again, and count against the account once more.
      throw new PeerUnavailable("team-service", "Too many connections were asked for in a short time. Try again in "
          + "a few minutes.");
    }
    JsonNode view;
    try {
      view = accounts.call("POST", "/v1/peer-sessions", TeamsJson.object().put("grant", grant.id())
          .put("purpose", purpose));
    } catch (TeamServiceClient.Failure f) {
      if (f.status() == 429) {
        refusedUntil = clock.instant().plus(REFUSED_PAUSE);
      }
      throw unavailable(f, grant, who);
    } catch (RuntimeException e) {
      throw new PeerUnavailable("signed-out", "Sign in to GateRook Teams to use what teammates share with you.");
    }
    String session = view == null ? "" : view.path("id").asString("");
    if (!RENDEZVOUS.matcher(session).matches() || !grant.counterpartDevice().equals(view.path("peerDevice")
        .asString("")) || !"initiator".equals(view.path("role").asString("")) || !view.path("via").isNull()
        && !view.path("via").isMissingNode() || !purpose.equals(view.path("purpose").asString(purpose))) {
      throw new PeerUnavailable("team-service", "GateRook's team service answered with a rendezvous this computer "
          + "can't use.");
    }
    Pending p = new Pending(session, grant.id(), grant.counterpartDevice(), true, "transfer".equals(purpose),
        expiry(view));
    if (pending.putIfAbsent(session, p) != null) {
      // A rendezvous id this home already uses: the service repeats itself, and no second channel takes the id.
      throw new PeerUnavailable("team-service", "GateRook's team service answered with a rendezvous this computer "
          + "can't use.");
    }
    if (deadline - System.nanoTime() <= 0 || Thread.currentThread().isInterrupted()) {
      pending.remove(session, p);
      decline(session, "cancelled");
      throw new PeerUnavailable("team-service", "The connection request ended while GateRook's team service was "
          + "arranging it. Try again.");
    }
    try {
      openTransport(p, grant, view, preference);
    } catch (IllegalStateException e) {
      pending.remove(session, p);
      decline(session, "failed");
      throw new PeerUnavailable("no-transport", "This computer's transport can't open another connection now: "
          + e.getMessage() + ".");
    }
    try {
      long left = deadline - System.nanoTime();
      if (left <= 0) throw new TimeoutException();
      return p.opened.get(left, TimeUnit.NANOSECONDS);
    } catch (TimeoutException e) {
      give(p, "timeout");
      if (p.remoteDescription) {
        throw new PeerUnavailable("host-offline", who + "'s GateRook answered, but the data channel didn't open in time.");
      }
      throw new PeerUnavailable("host-offline", who + "'s GateRook didn't answer. It may be offline, or closed.");
    } catch (ExecutionException e) {
      String declined = p.declinedBecause;
      if (declined != null) {
        // The service holds the rendezvous as declined already: what the person reads is why.
        pending.remove(session);
        throw declinedBy(declined, grant, who);
      }
      give(p, "failed");
      throw new PeerUnavailable("host-offline", who + "'s GateRook couldn't be reached: "
          + e.getCause().getMessage());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      give(p, "cancelled");
      throw new PeerUnavailable("failed", "Interrupted while connecting to " + who + "'s GateRook.");
    }
  }

  /**
   * The host's side: the Team Service says the recipient device of a grant wants a session. It is answered only for
   * a grant this home serves now, with the device it was approved for, and a few at a time.
   */
  private void requested(JsonNode data) {
    String session = data.path("id").asString("");
    String grantId = data.path("grant").asString("");
    String peer = data.path("peerDevice").asString("");
    String purpose = data.path("purpose").asString("");
    if (!RENDEZVOUS.matcher(session).matches() || !("remote".equals(purpose) || "transfer".equals(purpose))
        || !"responder".equals(data.path("role").asString("")) || !data.path("via").isNull()
        && !data.path("via").isMissingNode() || pending.containsKey(session)) {
      return;
    }
    boolean transfer = "transfer".equals(purpose);
    // Remote access: a grant this home serves as the source. A transfer: a copy grant this home received, whose
    // source's device brings its package.
    Optional<TeamGrantEntity> grant = transfer
        ? transfers.receivable(grantId).filter(g -> g.counterpartDevice().equals(peer))
        : store.grant(grantId).filter(g -> "source".equals(g.role()) && g.counterpartDevice().equals(peer));
    // A recipient who has only to confirm who they are again gets a session all the same: it tells them so, and its
    // start reads a newer confirmation of theirs (§4). So does one whose host holds a stale history of the
    // organization: the two compare heads when the session starts, and the host reads the history again (§10).
    if (grant.isEmpty() || !transfer && gate.refusal(grantId, false)
        .filter(r -> r != GrantGate.Refusal.RECONFIRM_NEEDED && r != GrantGate.Refusal.ORG_UNVERIFIED)
        .isPresent()) {
      decline(session, "not-served");
      return;
    }
    long answering = pending.values().stream().filter(p -> !p.initiator && !p.opened.isDone()).count();
    long forGrant = pending.values().stream().filter(p -> !p.initiator && !p.opened.isDone()
        && p.grant.equals(grantId)).count();
    if (!transport.attached() || answering >= ANSWERING || forGrant >= ANSWERING_PER_GRANT) {
      decline(session, "busy");
      return;
    }
    Pending p = new Pending(session, grantId, peer, false, !transfer, expiry(data));
    if (pending.putIfAbsent(session, p) != null) {
      return;
    }
    // Answered off the transport's thread: a session's start may read the Team Service (§4), and every channel of
    // this computer waits on that thread. The link keeps what arrives until the session listens.
    p.opened.whenCompleteAsync((channel, failure) -> {
      if (channel == null) {
        return;
      }
      try {
        if (transfer) {
          transfers.respond(session, grantId, channel.localDtls(), channel.remoteDtls(), channel.link());
        } else {
          hostSessions.respond(session, grantId, channel.localDtls(), channel.remoteDtls(), channel.link());
        }
      } catch (RuntimeException e) {
        // The grant ended meanwhile, or the fingerprints can't be used: the channel goes, nothing is served.
        log.debug("A session for grant {} wasn't answered: {}", grantId, e.getMessage());
        channel.link().close("This share can't be served right now");
        pending.remove(session);
      }
    }, answerers);
    try {
      openTransport(p, grant.orElseThrow(), data, PathPreference.AUTO);
    } catch (IllegalStateException e) {
      pending.remove(session);
      decline(session, "busy");
    }
  }

  /** A signal of the other device of a rendezvous this home takes part in, relayed by the Team Service. */
  private void signal(JsonNode data) {
    Pending p = pending.get(data.path("session").asString(""));
    if (p == null || !p.peerDevice.equals(data.path("from").asString("")) || !(data.get("payload") instanceof
        ObjectNode payload) || p.signals.incrementAndGet() > MAX_SIGNALS) {
      return;
    }
    try {
      if (com.gaterook.teams.protocol.Jcs.bytes(payload).length > TeamEvents.MAX_SIGNAL) {
        return;
      }
    } catch (RuntimeException e) {
      return;
    }
    if (isDescription(payload)) p.remoteDescription = true;
    transport.signal(p.session, payload);
  }

  /**
   * The other side, or the service, gave the rendezvous up. Before a channel opened that declines it; afterwards it
   * says only that the session is over (reason {@code closed}), which is no refusal: the channel closes by itself.
   */
  private void declined(JsonNode data) {
    Pending p = pending.get(data.path("id").asString(""));
    if (p != null && !p.opened.isDone()) {
      String reason = data.path("reason").asString("declined");
      p.declinedBecause = reason.isEmpty() ? "declined" : reason;
      transport.close(p.session, "The other GateRook declined the connection");
    }
  }

  /** A rendezvous declined before its channel opened, in words: the reason is a code, never text to show. */
  private static PeerUnavailable declinedBy(String reason, TeamGrantEntity grant, String who) {
    return switch (reason) {
      case "not-served" -> new PeerUnavailable("not-served", who + " isn't serving “" + grant.title() + "” right now: "
          + "it is paused or ended there, or their GateRook is signed out of GateRook Teams.");
      case "busy" -> new PeerUnavailable("busy", who + "'s GateRook is busy with other connections. Try again in a "
          + "moment.");
      default -> new PeerUnavailable("host-offline", who + "'s GateRook ended the connection before it was set up. "
          + "Try again in a moment.");
    };
  }

  private DesktopTransport.Listener listener(Pending p) {
    return new DesktopTransport.Listener() {
      @Override
      public void signal(ObjectNode payload) {
        signalling.execute(() -> {
          try {
            if (p.routeClosed) return;
            events.signal(p.session, payload);
            if (isDescription(payload)) p.localDescription = true;
          } catch (IllegalStateException e) {
            log.debug("A signal of rendezvous {} wasn't sent: {}", p.session, e.getMessage());
          }
        });
      }

      @Override
      public void open(String localDtls, String remoteDtls, boolean relayed, PeerLink link) {
        // The session that runs over the link takes its closing from here on. A path through the relay lasts as
        // long as the rendezvous' credentials: whoever uses the channel replaces it before then.
        String path = transport.path(p.session);
        if (!allowsPath(p, relayed, path)) {
          p.opened.completeExceptionally(new IllegalStateException("The selected path violates the signed transport policy"));
          link.close("The selected path violates the signed transport policy");
          pending.remove(p.session);
          return;
        }
        p.selectedPath.set(selectedPath(path));
        open.put(p.session, new Open(p.session, p.grant, p.initiator, p.host, relayed, clock.instant()));
        if (!p.opened.complete(new Channel(p.session, new Watched(link, p.session), localDtls, remoteDtls,
            relayed ? p.expiresAt : null, p.selectedPath::get))) {
          open.remove(p.session);
          link.close("Nobody waited for this connection any more");
          decline(p.session, "closed");
        }
      }

      @Override
      public boolean pathChanged(boolean relayed, String path) {
        if (!allowsPath(p, relayed, path)) return false;
        p.selectedPath.set(selectedPath(path));
        open.computeIfPresent(p.session, (id, c) -> new Open(id, c.grant(), c.initiator(), c.host(), relayed, c.since()));
        return true;
      }

      @Override
      public void failed(String reason) {
        pending.remove(p.session);
        p.opened.completeExceptionally(new IllegalStateException(reason));
      }
    };
  }

  /** A missing or unreasonably distant expiry defaults to ten minutes. An already expired relay stays expired. */
  private Instant expiry(JsonNode view) {
    Instant now = clock.instant();
    try {
      Instant at = Instant.parse(view.path("expiresAt").asString(""));
      if (at.isBefore(now.plus(Duration.ofHours(24)))) {
        return at;
      }
    } catch (java.time.format.DateTimeParseException e) {
      // Not a time: the default below.
    }
    return now.plus(RENDEZVOUS_LIFE);
  }

  /** Gives up a rendezvous whose channel didn't open: the transport closes it, and the service is told. */
  private static boolean isDescription(ObjectNode payload) {
    String kind = payload.path("kind").asString("");
    return kind.equals("offer") || kind.equals("answer");
  }

  private void give(Pending p, String reason) {
    if ("timeout".equals(reason)) {
      log.info("Peer {} timed out opening a data channel (local SDP sent: {}, remote SDP received: {})",
          p.initiator ? "initiator" : "responder", p.localDescription, p.remoteDescription);
    }
    p.opened.completeExceptionally(new IllegalStateException("The connection wasn't set up"));
    pending.remove(p.session);
    open.remove(p.session);
    transport.close(p.session, "The connection wasn't set up in time");
    decline(p.session, reason);
  }

  /**
   * Tells the service that a rendezvous is declined, or that its session is over (reason {@code closed}): either
   * side may, and the service frees the session's place once. More than the queue holds lapse at the service by
   * themselves when their ten minutes are over.
   */
  private void decline(String session, String reason) {
    try {
      declines.execute(() -> {
        try {
          accounts.call("POST", "/v1/peer-sessions/" + session + "/decline", TeamsJson.object().put("reason", reason));
        } catch (RuntimeException e) {
          // The rendezvous lapses by itself in a few minutes.
        }
      });
    } catch (java.util.concurrent.RejectedExecutionException e) {
      // Shut down: the rendezvous lapses by itself.
    }
  }

  /** Rendezvous that didn't open in time go; so do the entries of channels that closed. */
  private void sweep() {
    try {
      for (Pending p : pending.values()) {
        boolean late = System.nanoTime() - p.startedNanos > OPENING.toNanos();
        if (!p.opened.isDone() && late && !p.initiator) {
          give(p, "timeout");
        }
        var active = open.get(p.session);
        if (active != null && active.relayed() && !clock.instant().isBefore(p.expiresAt)) {
          transport.interrupt(p.session, "The relay credentials expired");
        }
      }
    } catch (RuntimeException e) {
      log.debug("Rendezvous weren't swept: {}", e.toString());
    }
  }

  private boolean allowsPath(Pending p, boolean relayed, String path) {
    return routeAllowed(p) && ("auto".equals(p.route)
        || "direct-only".equals(p.route) && "direct".equals(path)
        || "relay-only".equals(p.route) && "relay".equals(path))
        && (!relayed || clock.instant().isBefore(p.expiresAt));
  }

  private boolean routeAllowed(Pending p) {
    JsonNode policy = store.grant(p.grant).map(g -> logs.policy(g).get("transport.relay")).orElse(null);
    return policy != null && java.util.Set.of("auto", "direct-only", "relay-only").contains(p.route)
        && ("auto".equals(policy.asString()) || policy.asString().equals(p.route));
  }

  @org.springframework.context.event.EventListener
  public void policyChanged(OrgLogs.Changed change) {
    for (Pending p : pending.values()) {
      synchronized (p) {
        if (p.route != null && change.org().equals(p.org) && !routeAllowed(p)) {
          p.routeClosed = true;
          p.opened.completeExceptionally(new IllegalStateException("The transport policy changed"));
          transport.interrupt(p.session, "The transport policy changed");
        }
      }
    }
  }

  private static PathPreference selectedPath(String path) {
    return switch (path) {
      case "direct" -> PathPreference.DIRECT;
      case "relay" -> PathPreference.RELAY;
      default -> PathPreference.AUTO;
    };
  }

  private void openTransport(Pending pending, TeamGrantEntity grant, JsonNode rendezvous, PathPreference preference) {
    pending.org = grant.orgId();
    pending.team = CopyLeases.team(grant);
    String reported = rendezvous.path("transport").asString("");
    pending.route = reported;
    if (!routeAllowed(pending)) {
      throw new IllegalStateException("The rendezvous disagrees with the signed transport policy");
    }
    ArrayNode servers = iceServers(rendezvous.path("iceServers"));
    // A retry changes only this side's candidate gathering under auto. The responder can still use its own relay.
    boolean auto = "auto".equals(reported);
    boolean expired = !clock.instant().isBefore(pending.expiresAt);
    if (expired && "relay-only".equals(reported)) throw new IllegalStateException("The relay credentials expired");
    if (expired || "direct-only".equals(reported) || auto && preference == PathPreference.DIRECT) {
      for (JsonNode server : servers) {
        ((ArrayNode) server.get("urls")).removeIf(url -> !url.asString().startsWith("stun:"));
        ((ObjectNode) server).remove("username");
        ((ObjectNode) server).remove("credential");
      }
      servers.removeIf(server -> server.path("urls").isEmpty());
    }
    boolean relayOnly = "relay-only".equals(reported)
        || auto && preference == PathPreference.RELAY && hasRelay(servers);
    synchronized (pending) {
      if (pending.routeClosed || !routeAllowed(pending)) throw new IllegalStateException("The transport policy changed");
      transport.open(pending.session, pending.initiator, servers, relayOnly, listener(pending));
    }
  }

  private static boolean hasRelay(ArrayNode servers) {
    for (JsonNode server : servers) {
      for (JsonNode url : server.path("urls")) {
        if (!url.asString().startsWith("stun:")) return true;
      }
    }
    return false;
  }

  /**
   * The STUN and TURN servers of a rendezvous as the transport gets them: a few, each a {@code stun:}, {@code turn:}
   * or {@code turns:} address on an allowed ICE host, with its credential. Anything else is left out.
   */
  ArrayNode iceServers(JsonNode servers) {
    ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    if (servers == null || !servers.isArray()) {
      return out;
    }
    for (JsonNode server : servers) {
      if (out.size() == MAX_ICE_SERVERS) {
        break;
      }
      ArrayNode urls = TeamsJson.MAPPER.createArrayNode();
      JsonNode given = server.path("urls");
      for (JsonNode url : given.isArray() ? given : TeamsJson.MAPPER.createArrayNode().add(given)) {
        Matcher m = ICE_URL.matcher(url.asString(""));
        if (urls.size() < 4 && m.matches() && config.iceHost(m.group(2)) && (m.group(3) == null
            || Integer.parseInt(m.group(3)) >= 1 && Integer.parseInt(m.group(3)) <= 65535)) {
          urls.add(url.asString());
        }
      }
      String username = server.path("username").asString("");
      String credential = server.path("credential").asString("");
      boolean credentials = !username.isEmpty() && username.length() <= 256
          && !credential.isEmpty() && credential.length() <= 256;
      // WebRTC rejects the whole ICE configuration when a TURN URL lacks credentials. Keep usable STUN entries.
      if (!credentials) urls.removeIf(url -> !url.asString().startsWith("stun:"));
      if (urls.isEmpty()) {
        continue;
      }
      ObjectNode entry = out.addObject();
      entry.set("urls", urls);
      if (credentials) {
        entry.put("username", username).put("credential", credential);
      }
    }
    return out;
  }

  /** What the Team Service's refusal of a rendezvous means for the person. */
  private static PeerUnavailable unavailable(TeamServiceClient.Failure f, TeamGrantEntity grant, String who) {
    if (f.status() == 0) {
      return new PeerUnavailable("team-service", "GateRook's team service can't be reached, so no connection to "
          + who + "'s GateRook can be set up right now.");
    }
    if (f.code().equals("reconfirmation-required")) {
      return new PeerUnavailable("confirm-identity", "Your identity has to be confirmed again before “"
          + grant.title() + "” is used: in GateRook, open Teamwork › Overview and choose Confirm who I am.");
    }
    if (f.status() == 410 || f.status() == 404) {
      return new PeerUnavailable("not-served", "GateRook's team service no longer arranges connections for “"
          + grant.title() + "”. Ask " + who + " whether it is still shared with you.");
    }
    if (f.status() == 401) {
      return new PeerUnavailable("signed-out", "Sign in to GateRook Teams again to use what teammates share.");
    }
    if (f.status() == 429) {
      return new PeerUnavailable("team-service", "Too many connections to " + who + "'s GateRook were asked for. "
          + "Try again in a few minutes.");
    }
    // Its status only: what the service writes is no text for a person or an agent to read in GateRook's voice.
    return new PeerUnavailable("team-service", "GateRook's team service refused to set up the connection (HTTP "
        + f.status() + ").");
  }

  @Override
  public void destroy() {
    sweeper.shutdownNow();
    signalling.shutdownNow();
    answerers.shutdownNow();
    declines.shutdownNow();
  }

  /**
   * A link whose rendezvous is forgotten when it closes, from either side; the service is told then that the session
   * is over, once.
   */
  private final class Watched implements PeerLink {
    private final PeerLink link;
    private final String session;
    private final java.util.concurrent.atomic.AtomicBoolean over = new java.util.concurrent.atomic.AtomicBoolean();

    Watched(PeerLink link, String session) {
      this.link = link;
      this.session = session;
    }

    @Override
    public void send(byte[] message) {
      link.send(message);
    }

    @Override
    public void onReceive(java.util.function.Consumer<byte[]> receiver) {
      link.onReceive(receiver);
    }

    @Override
    public void onClose(java.util.function.Consumer<String> closed) {
      link.onClose(reason -> {
        pending.remove(session);
        open.remove(session);
        ended();
        closed.accept(reason);
      });
    }

    @Override
    public void close(String reason) {
      pending.remove(session);
      open.remove(session);
      link.close(reason);
      ended();
    }

    private void ended() {
      if (over.compareAndSet(false, true)) {
        decline(session, "closed");
      }
    }
  }
}
