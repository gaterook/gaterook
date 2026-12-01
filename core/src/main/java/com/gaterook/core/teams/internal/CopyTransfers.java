package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.io.ByteArrayOutputStream;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Carries the packages of copies (docs/teams.md §8, §10). The source's origin device starts a {@code transfer} peer
 * session for a copy grant whose recipient doesn't hold the share's current version yet, and sends the package in
 * parts after the statement that names it; the recipient's core checks every part against that statement, stores the
 * package sealed, and answers with a receipt its device signs, which the source passes on to the Team Service. A
 * package never travels through the Team Service, and a session carries one package and ends.
 */
@Component
public class CopyTransfers implements DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(CopyTransfers.class);
  /** The raw bytes of one part: a request of a session carries about 1 MiB, base64 makes them a third larger. */
  static final int PART = 512 * 1024;
  private static final Duration OPENING = Duration.ofSeconds(45);
  private static final Duration ANSWER = Duration.ofSeconds(60);
  /** How long a recipient's session may take to bring its package, from its first message. */
  private static final Duration RECEIVING = Duration.ofMinutes(5);
  private static final Duration FIRST_RETRY = Duration.ofMinutes(1);
  private static final Duration LONGEST_RETRY = Duration.ofMinutes(30);
  private static final Duration SWEEP = Duration.ofMinutes(1);
  /** What a receipt says; one with anything else is refused. */
  static final Set<String> RECEIPT_MEMBERS = Set.of("grant", "refers", "result", "device", "version", "hash");

  /** Opens the channel of a transfer to the recipient of a copy grant (the rendezvous). */
  public interface Carrier {
    PeerCarrier.Channel openTransfer(TeamGrantEntity grant, Duration timeout);
  }

  private final TeamAccounts accounts;
  private final ShareStore store;
  private final TeamPins pins;
  private final CopyPackages packages;
  private final AssignedAuthorities authorities;
  private final HostArchives archives;
  private final CopyStore copies;
  private final ReceivedGrants grants;
  private final TrustedTime time;
  private final Reconfirmations reconfirmations;
  private final Hosts hosts;
  private final OrgLogs logs;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private volatile Carrier carrier;
  /** One delivery at a time, in the order they were asked for; a grant waits once. */
  private final ExecutorService delivering = new ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
      new LinkedBlockingQueue<>(256), Thread.ofVirtual().name("copy-deliveries").factory(),
      new ThreadPoolExecutor.AbortPolicy());
  private final Set<String> queued = ConcurrentHashMap.newKeySet();
  /** The source's transfer sessions that send a package now, by grant: an ending of the grant closes them. */
  private final Map<String, PeerSession> sending = new ConcurrentHashMap<>();
  /** How long a source spends on one package before it gives up: the recipient's own limit. */
  private static final Duration SENDING = Duration.ofMinutes(5);
  /** When each undelivered grant is tried next, and how long it waited the last time. */
  private final Map<String, Instant> nextTry = new ConcurrentHashMap<>();
  private final Map<String, Duration> waited = new ConcurrentHashMap<>();
  /** The recipient's sessions that bring a package now, by grant. */
  private final Map<String, PeerSession> receiving = new ConcurrentHashMap<>();
  private final List<Consumer<String>> onReceived = new CopyOnWriteArrayList<>();
  private final ScheduledExecutorService sweeper = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual()
      .name("copy-transfers").factory());
  /** How often deliveries and transfer sessions are looked after. */
  private static final Duration SWEEP_EVERY = Duration.ofSeconds(15);

  public CopyTransfers(TeamAccounts accounts, ShareStore store, TeamPins pins, CopyPackages packages,
      CopyStore copies, ReceivedGrants grants, TrustedTime time, Reconfirmations reconfirmations, Hosts hosts,
      OrgLogs logs, AssignedAuthorities authorities, HostArchives archives, Clock clock) {
    this.authorities = authorities;
    this.archives = archives;
    this.hosts = hosts;
    this.logs = logs;
    this.reconfirmations = reconfirmations;
    this.accounts = accounts;
    this.store = store;
    this.pins = pins;
    this.packages = packages;
    this.copies = copies;
    this.grants = grants;
    this.time = time;
    this.clock = clock;
    sweeper.scheduleWithFixedDelay(this::sweep, 15, SWEEP_EVERY.toSeconds(), TimeUnit.SECONDS);
    grants.onEnded(g -> {
      PeerSession s = receiving.remove(g.id());
      if (s != null) {
        s.close("This share has ended");
      }
    });
  }

  public void carrier(Carrier carrier) {
    this.carrier = carrier;
  }

  /** Who hears that a package of a received copy was stored (it may be added, or applied as an update). */
  public void onReceived(Consumer<String> listener) {
    onReceived.add(listener);
  }

  // ── The source ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Stops sending the package of {@code grantId}: its grant ended, or can't be served now. */
  public void stopSending(String grantId) {
    PeerSession s = sending.remove(grantId);
    if (s != null) {
      s.close("This share has ended");
    }
  }

  /** Delivers the current package of copy grant {@code grantId} soon, if its recipient doesn't hold it yet. */
  public void deliverSoon(String grantId) {
    nextTry.remove(grantId);
    waited.remove(grantId);
    queue(grantId);
  }

  /** Queues one delivery of {@code grantId}; a grant waits once, and a full queue leaves it to the next sweep. */
  private void queue(String grantId) {
    if (queued.add(grantId)) {
      try {
        delivering.execute(() -> {
          queued.remove(grantId);
          store.grant(grantId).ifPresent(this::deliver);
        });
      } catch (java.util.concurrent.RejectedExecutionException e) {
        queued.remove(grantId);
      }
    }
  }

  /** Whether the recipient of {@code g} still waits for the share's current package. */
  public boolean undelivered(TeamGrantEntity g) {
    return needsDelivery(g, false);
  }

  private boolean needsDelivery(TeamGrantEntity g, boolean includeArchiveProof) {
    if (!"copy".equals(g.mode()) || !"source".equals(g.role())) return false;
    return store.share(g.shareId()).filter(s -> {
      var body = ShareAssignments.payload(s.offerJws());
      long version;
      if (body.path("hostAuthority").path("donorGrant").isString()) {
        version = authorities.sending(s, g).flatMap(a -> copies.copy(a.donorGrant()))
            .filter(c -> !c.suspended() && java.util.Objects.equals(c.appliedVersion(), c.shareVersion()))
            .map(c -> c.shareVersion()).orElse(0L);
      } else {
        version = packages.ownerVersion(s);
      }
      boolean unconfirmed = includeArchiveProof && body.has("distribution") && !"prod".equals(s.env())
          && (g.archiveDeliveredVersion() == null || g.archiveDeliveredVersion() < version);
      return version > 0 && (g.deliveredVersion() == null || g.deliveredVersion() < version || unconfirmed);
    }).isPresent();
  }

  /** When the next delivery of {@code grantId} is tried, while it waits for one. */
  public Optional<Instant> nextTry(String grantId) {
    return Optional.ofNullable(nextTry.get(grantId));
  }

  private void deliver(TeamGrantEntity grant) {
    TeamGrantEntity g = store.grant(grant.id()).filter(x -> "source".equals(x.role()) && "copy".equals(x.mode())
        && store.usable(x)).orElse(null);
    TeamShareEntity share = g == null ? null : store.share(g.shareId()).orElse(null);
    Carrier c = carrier;
    if (g == null || share == null || c == null || !accounts.mayServe() || !needsDelivery(g, true)) {
      return;
    }
    // A recipient who has to confirm who they are again gets no package, and so no rotated credential (§4): it goes
    // out once a newer confirmation verifies.
    if (!logs.sharingAllowed(share, g.external())
        || !reconfirmations.current(g, true)) {
      return;
    }
    // Credentials go only to a host of the share's team or organization (§6), as this home verifies it now. One who
    // isn't one is tried again in half an hour; while the service can't be read, sooner.
    boolean delegated = ShareAssignments.payload(share.offerJws()).has("hostAuthority");
    var authority = delegated ? authorities.sending(share, g).orElse(null) : null;
    if (delegated ? authority == null : !hosts.adminHere(g.orgId())) {
      // Only an admin gives a copy: one who no longer is one by this home's history delivers no package.
      retryLater(g.id(), LONGEST_RETRY);
      return;
    }
    Hosts.Verdict host = hosts.ofGrant(g, true);
    if (host != Hosts.Verdict.HOST) {
      retryLater(g.id(), host == Hosts.Verdict.NOT_HOST ? LONGEST_RETRY : null);
      return;
    }
    PeerSession session = null;
    CopyPackages.Built built = null;
    try {
      PeerCarrier.Channel channel = c.openTransfer(g, OPENING);
      session = PeerSession.initiate(logs.showing(new Gsp.Params(accounts.key(), null, channel.session(), g.id(),
          Gsp.Purpose.TRANSFER, g.counterpartDevice(), (device, certificate) -> pins.key(device).orElseThrow(() ->
              new ProtocolException("unknown-device", "The recipient's device isn't pinned here")),
          channel.localDtls(), channel.remoteDtls(), random), g.orgId()), channel.link());
      PeerSession mine = session;
      sending.put(g.id(), mine);
      mine.onClosed(() -> sending.remove(g.id(), mine));
      session.awaitOpen(OPENING);
      // The host showed how far it verified the organization's history (docs/teams.md §10). When it is ahead, this
      // home reads the log first, and asks again whether that computer is still a host: credentials go nowhere on
      // an older history, and never to a computer that holds another one.
      OrgLogs.Met met = logs.meet(g.orgId(), session.peerHead());
      if (met.apart()) {
        throw new IllegalStateException("The two computers hold different histories of the organization");
      }
      if (hosts.ofGrant(g, false) != Hosts.Verdict.HOST) {
        throw new IllegalStateException("The recipient's computer is no longer a host by the organization's history");
      }
      stillServed(g);
      if (authority == null || authority.donorGrant() == null) {
        built = packages.build(share, g);
      } else {
        var row = copies.copy(authority.donorGrant()).filter(r -> !r.suspended()
            && java.util.Objects.equals(r.appliedVersion(), r.shareVersion())).orElseThrow();
        byte[] original = copies.open(row);
        try { built = packages.forward(share, g, authority, row.shareVersion(), original); }
        finally { Arrays.fill(original, (byte) 0); }
      }
      stillServed(g);
      int parts = (built.bytes().length + PART - 1) / PART;
      ObjectNode begin = TeamsJson.object().put("type", "package.begin").put("statement", built.statement().jws())
          .put("parts", parts);
      if (built.archive() != null) begin.set("archive", built.archive().json());
      JsonNode answer = session.request(begin, ANSWER);
      if (!answer.has("receipt")) {
        refusedOrFailed(answer);
        for (int i = 0; i < parts; i++) {
          // A grant that ends while its package travels gets nothing more of it.
          stillServed(g);
          byte[] part = Arrays.copyOfRange(built.bytes(), i * PART, Math.min(built.bytes().length, (i + 1) * PART));
          refusedOrFailed(session.request(TeamsJson.object().put("type", "package.part").put("index", i)
              .put("data", B64.encode(part)), ANSWER));
        }
        stillServed(g);
        answer = session.request(TeamsJson.object().put("type", "package.end"), ANSWER);
      }
      Statements.Statement receipt = receipt(g, answer.path("receipt").asString(""), built);
      String directory = directoryReceipt(g, built, receipt, answer);
      String result = receipt.payload().path("result").asString("");
      if ("received".equals(result)) {
        TeamGrantEntity fresh = store.grant(g.id()).orElse(null);
        if (fresh == null || !store.usable(fresh)) return;
        fresh.delivered(built.version());
        if (built.archive() != null && directory != null) fresh.archiveDelivered(built.version());
        store.save(fresh);
        if (built.archive() != null && directory == null) {
          // The legacy recipient can use the copy. Retry the private manifest after it upgrades.
          retryLater(g.id(), LONGEST_RETRY);
        } else {
          nextTry.remove(g.id());
          waited.remove(g.id());
        }
      } else {
        // The recipient's GateRook refused this package: it isn't sent again until the share's version rises.
        log.warn("The recipient of grant {} refused version {} of its package: {}", g.id(), built.version(), result);
        retryLater(g.id(), LONGEST_RETRY);
      }
      try {
        if (directory != null) accounts.call("POST", "/v1/receipts", TeamsJson.object().put("receipt", directory));
      } catch (RuntimeException e) {
        log.debug("The receipt of grant {} wasn't passed on: {}", g.id(), e.toString());
      }
    } catch (PeerUnavailable e) {
      retryLater(g.id(), null);
      log.debug("The package of grant {} wasn't delivered: {}", g.id(), e.getMessage());
    } catch (RuntimeException e) {
      retryLater(g.id(), null);
      log.info("The package of grant {} wasn't delivered: {}", g.id(), e.getMessage());
    } finally {
      if (session != null) {
        session.close("The package was sent");
      }
      if (built != null) {
        // The package holds the connections' secrets: not kept in memory past its delivery.
        Arrays.fill(built.bytes(), (byte) 0);
      }
    }
  }

  private void stillServed(TeamGrantEntity g) {
    requireTransferHistory(g.orgId());
    if (store.grant(g.id()).filter(store::usable).isEmpty() || !accounts.mayServe()) {
      throw new IllegalStateException("The grant ended while its package was sent");
    }
    var share = store.share(g.shareId()).orElseThrow();
    if (ShareAssignments.payload(share.offerJws()).has("hostAuthority") ? authorities.sending(share, g).isEmpty()
        : !hosts.adminHere(g.orgId()) || hosts.ofGrant(g, false) != Hosts.Verdict.HOST) {
      throw new IllegalStateException("The current company history no longer authorizes this host transfer");
    }
    if (!OrgPolicies.permits(logs.policy(g), "copy", g.env(), g.external())
        || !reconfirmations.current(g, false)) {
      throw new IllegalStateException("The recipient has to confirm who they are again");
    }
  }

  private void requireTransferHistory(String org) {
    try {
      authorities.trusted(org);
    } catch (ProtocolException unavailable) {
      throw new ProtocolException("org-unverified", "Refresh the company's signed history before transferring credentials.");
    }
  }

  /** The version receipt the directory may see. An unupgraded recipient acknowledges the private bytes only. */
  private String directoryReceipt(TeamGrantEntity g, CopyPackages.Built built, Statements.Statement peer, JsonNode answer) {
    if (built.archive() == null) return peer.jws();
    String directory = answer.path("deliveryReceipt").asString(null);
    if (directory == null) return null;
    var redacted = Statements.verify(directory, Statements.Type.RECEIPT,
        id -> id.equals(g.counterpartDevice()) ? pins.key(id).orElse(null) : null,
        Set.of("refers", "grant", "device", "result", "version"), clock.instant());
    for (String field : List.of("refers", "grant", "device", "result", "version")) {
      if (!peer.payload().path(field).equals(redacted.payload().path(field))) throw new IllegalStateException("Mismatched delivery receipt");
    }
    if (!g.orgId().equals(redacted.org()) || !java.util.Objects.equals(grants.team(g), redacted.team()))
      throw new IllegalStateException("Mismatched delivery receipt context");
    return directory;
  }

  /** An answer that is neither a go-ahead nor a receipt ends the delivery. */
  private static void refusedOrFailed(JsonNode answer) {
    if (answer == null || answer.has("error") || !answer.path("ok").asBoolean(false) && !answer.has("receipt")) {
      throw new IllegalStateException("The recipient's GateRook refused the package ("
          + (answer == null ? "no answer" : answer.path("error").asString("unexpected answer")) + ")");
    }
  }

  /** The recipient device's receipt of the package {@code built}, verified against the device this home pinned. */
  private Statements.Statement receipt(TeamGrantEntity g, String jws, CopyPackages.Built built) {
    ECPublicKey recipient = pins.key(g.counterpartDevice()).orElseThrow(() -> new ProtocolException(
        "unknown-device", "The recipient's device isn't pinned here"));
    Statements.Statement r = Statements.verify(jws, Statements.Type.RECEIPT,
        d -> d.equals(g.counterpartDevice()) ? recipient : null, RECEIPT_MEMBERS, clock.instant());
    ObjectNode p = r.payload();
    // It answers the package this home sent (refers names its statement), for this grant and device, version and bytes.
    if (!g.id().equals(p.path("grant").asString("")) || !g.counterpartDevice().equals(p.path("device").asString(""))
        || !built.statement().id().equals(p.path("refers").asString(""))
        || p.path("version").asLong(-1) != built.version() || !built.hash().equals(p.path("hash").asString(""))) {
      throw new ProtocolException("wrong-context", "The receipt is for another package");
    }
    return r;
  }

  private void retryLater(String grantId, Duration fixed) {
    Duration last = waited.get(grantId);
    Duration next = fixed != null ? fixed : last == null ? FIRST_RETRY : last.multipliedBy(2);
    if (next.compareTo(LONGEST_RETRY) > 0) {
      next = LONGEST_RETRY;
    }
    waited.put(grantId, next);
    nextTry.put(grantId, clock.instant().plus(next));
  }

  /**
   * The source's copy grants whose recipients wait for a package, tried again as their pauses run out; and the
   * recipient's transfer sessions that didn't finish their handshake in half a minute, or their package in five.
   */
  private void sweep() {
    // One failure (a database timeout) must not escape: the scheduler would cancel every later sweep.
    try {
      for (PeerSession s : List.copyOf(receiving.values())) {
        if (!s.open() && s.age().compareTo(Duration.ofSeconds(30)) > 0) {
          s.close("The transfer wasn't set up in time");
        } else if (s.age().compareTo(RECEIVING) > 0) {
          s.close("The transfer took too long");
        }
      }
      // A package stops travelling when its grant ends, is paused or the source signs out, and after five minutes.
      sending.forEach((grantId, s) -> {
        boolean served = accounts.mayServe() && store.grant(grantId).filter(store::usable).isPresent();
        if (!served) {
          s.close("This share has ended");
        } else if (s.age().compareTo(SENDING) > 0) {
          s.close("The transfer took too long");
        }
      });
      if (!accounts.active()) {
        return;
      }
      Instant now = clock.instant();
      for (TeamGrantEntity g : store.grants("source")) {
        if (!"copy".equals(g.mode()) || !store.usable(g) || !needsDelivery(g, true)) {
          continue;
        }
        Instant at = nextTry.get(g.id());
        if (at == null || !now.isBefore(at)) {
          if (at == null) {
            // First seen here (a start, a sign-in): tried now, and paused like any other after a failure.
            nextTry.put(g.id(), now);
          }
          queue(g.id());
        }
      }
    } catch (RuntimeException e) {
      log.debug("Transfers weren't looked after: {}", e.toString());
    }
  }

  // ── The recipient ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Answers the source's transfer session for {@code grantId} at rendezvous {@code session}: a copy grant this home
   * received, live, for the device key this home has now; the other end must prove the source's pinned key.
   *
   * @throws IllegalStateException when this home holds no such grant
   */
  public PeerSession respond(String session, String grantId, String localDtls, String remoteDtls, PeerLink link) {
    TeamGrantEntity g = receivable(grantId).orElseThrow(() -> new IllegalStateException("No copy grant "
        + grantId + " is held here"));
    Receiver receiver = new Receiver(g.id());
    // Both sides show how far they verified the organization's history (docs/teams.md §10): a source that is ahead
    // makes this home read the log before it takes anything, and nothing is taken from one that holds another.
    PeerSession s = PeerSession.respond(logs.showing(new Gsp.Params(accounts.key(), null, session, g.id(),
        Gsp.Purpose.TRANSFER, g.counterpartDevice(), (device, certificate) -> pins.key(device).orElseThrow(() ->
            new ProtocolException("unknown-device", "The source's device isn't pinned here")), localDtls, remoteDtls,
        random), g.orgId()), link, receiver::answer,
        opened -> receiver.apart = logs.meet(g.orgId(), opened.peerHead()).apart());
    PeerSession earlier = receiving.get(g.id());
    if (earlier != null && earlier.open() && !earlier.closed()) {
      // A transfer that is under way isn't given up for one that hasn't even shown who it is.
      s.close("A transfer of this share is under way");
      throw new IllegalStateException("A transfer of grant " + g.id() + " is under way");
    }
    receiving.put(g.id(), s);
    if (earlier != null) {
      earlier.close("A new transfer of this share started");
    }
    s.onClosed(() -> receiving.remove(g.id(), s));
    return s;
  }

  /** A copy grant this home received and may take a package for now. */
  public Optional<TeamGrantEntity> receivable(String grantId) {
    if (!accounts.active()) {
      return Optional.empty();
    }
    String device;
    try {
      device = accounts.key().id();
    } catch (RuntimeException e) {
      return Optional.empty();
    }
    // A package comes only from a source that is an admin by this home's verified history: only an admin gives a copy.
    return store.grant(grantId).filter(g -> "recipient".equals(g.role()) && "copy".equals(g.mode())
        && "live".equals(g.state()) && clock.instant().isBefore(g.expiresAt())
        && device.equals(grants.recipientDevice(g)) && authorizedSource(g));
  }

  boolean authorizedSource(TeamGrantEntity g) {
    var terms = ShareAssignments.payload(g.approvalJws()).path("terms");
    if (terms.has("hostAuthority")) return authorities.receiving(g).isPresent();
    if (terms.has("distribution") && !"prod".equals(g.env())) return authorities.origin(g).isPresent();
    return hosts.admin(g.orgId(), g.counterpartAccount());
  }

  /** What one transfer session brings: the statement first, then every part in order, then the end. */
  private final class Receiver {
    private final String grantId;
    private final long startedNanos = System.nanoTime();
    private Statements.Statement statement;
    private HostArchives.Proof archive;
    private ByteArrayOutputStream bytes;
    private int parts;
    private int next;
    private boolean done;
    /** The source holds another history of the organization than this home: nothing of it is taken. */
    private volatile boolean apart;

    Receiver(String grantId) {
      this.grantId = grantId;
    }

    /** The answer to {@code message}, under its id: the source matches answers to its requests by it. */
    synchronized ObjectNode answer(String grant, JsonNode message) {
      return reply(grant, message).put("id", message.path("id").asLong(0));
    }

    private ObjectNode reply(String grant, JsonNode message) {
      try {
        if (!grantId.equals(grant) || done || System.nanoTime() - startedNanos > RECEIVING.toNanos()) {
          return error("closed");
        }
        if (apart) {
          done = true;
          return error("org-unverified");
        }
        TeamGrantEntity g = receivable(grantId).orElse(null);
        if (g == null) {
          done = true;
          return error("grant-ended");
        }
        requireTransferHistory(g.orgId());
        return switch (message.path("type").asString("")) {
          case "package.begin" -> begin(g, message);
          case "package.part" -> part(message);
          case "package.end" -> end(g);
          default -> error("unknown");
        };
      } catch (ProtocolException e) {
        log.warn("A package of grant {} was refused: {}", grantId, e.getMessage());
        done = true;
        return error(e.code());
      } catch (RuntimeException e) {
        log.warn("A package of grant {} wasn't taken: {}", grantId, e.toString());
        done = true;
        return error("failed");
      }
    }

    private ObjectNode begin(TeamGrantEntity g, JsonNode message) {
      if (statement != null) {
        throw new ProtocolException("malformed", "The package began twice");
      }
      ECPublicKey host = pins.key(g.counterpartDevice()).orElseThrow(() -> new ProtocolException("unknown-device",
          "The source's device isn't pinned here"));
      Statements.Statement s = CopyPackages.statement(g, host, message.path("statement").asString(""),
          time.reference());
      if (!java.util.Objects.equals(s.team(), grants.team(g))) {
        throw new ProtocolException("wrong-context", "The package is for another team");
      }
      archive = message.has("archive") ? HostArchives.Proof.parse(message.get("archive")) : null;
      if (archive == null && ShareAssignments.payload(g.approvalJws()).path("terms").has("hostAuthority")) {
        throw new ProtocolException("missing-archive", "A delegated host must present the original owner's archive");
      }
      long version = s.payload().path("version").asLong();
      long size = s.payload().path("size").asLong();
      int expected = (int) ((size + PART - 1) / PART);
      if (message.path("parts").asInt(-1) != expected) {
        throw new ProtocolException("malformed", "The package's parts don't add up to its size");
      }
      var held = copies.copy(g.id());
      if (held.isPresent() && held.get().shareVersion() > version) {
        throw new ProtocolException("stale", "This computer holds a later version of the package");
      }
      if (held.isPresent() && held.get().shareVersion() == version) {
        if (!held.get().hash().equals(s.payload().path("hash").asString(""))) {
          // One version, one package: what the person may be reviewing doesn't change under them.
          throw new ProtocolException("stale", "This computer holds other bytes of this version");
        }
        byte[] existing = copies.open(held.get());
        try { verifyArchive(g, version, CopyPackages.content(existing), () -> {}); }
        finally { Arrays.fill(existing, (byte) 0); }
        // Already here: the receipt again, for the statement just sent, nothing sent.
        done = true;
        return acknowledged(g, s.id(), version, held.get().hash());
      }
      statement = s;
      parts = expected;
      // Grows as the parts arrive: an announced size reserves nothing.
      bytes = new ByteArrayOutputStream((int) Math.min(size, PART));
      return TeamsJson.object().put("ok", true);
    }

    private ObjectNode part(JsonNode message) {
      if (statement == null || message.path("index").asInt(-1) != next || next >= parts) {
        throw new ProtocolException("malformed", "A part of the package is out of order");
      }
      long size = statement.payload().path("size").asLong();
      long left = size - bytes.size();
      byte[] data = B64.decode(message.path("data").asString(""), PART, "A part of the package");
      if (data.length == 0 || data.length > left || next < parts - 1 && data.length != PART) {
        throw new ProtocolException("malformed", "A part of the package has the wrong size");
      }
      bytes.write(data, 0, data.length);
      next++;
      return TeamsJson.object().put("ok", true);
    }

    private ObjectNode end(TeamGrantEntity g) {
      if (statement == null || next != parts) {
        throw new ProtocolException("malformed", "The package ended early");
      }
      done = true;
      byte[] all = bytes.toByteArray();
      bytes = null;
      CopyPackages.Verified v = packages.verify(g, statement, all);
      Instant at = clock.instant().truncatedTo(ChronoUnit.SECONDS);
      try {
        verifyArchive(g, v.version(), v.content(), () -> copies.store(g.id(), v.version(), all, statement.jws(), at));
      } finally { Arrays.fill(all, (byte) 0); }
      time.observe(statement.issuedAt());
      ObjectNode answer = acknowledged(g, statement.id(), v.version(), v.hash());
      onReceived.forEach(l -> {
        try {
          l.accept(g.id());
        } catch (RuntimeException e) {
          log.warn("A package of grant {} was stored, but not looked at: {}", g.id(), e.toString());
        }
      });
      return answer;
    }

    private void verifyArchive(TeamGrantEntity g, long version, JsonNode content, Runnable save) {
      boolean delegated = ShareAssignments.payload(g.approvalJws()).path("terms").has("hostAuthority");
      var authority = delegated ? authorities.receiving(g) : authorities.origin(g);
      if (authority.isPresent()) {
        var a = authority.get();
        archives.accept(new HostArchives.Context(g.orgId(), grants.team(g), a.root(), a.ownerDevice(), a.ownerKey(),
            a.env(), a.expiresAt()), archive, version, content, save);
      } else {
        if (delegated || archive != null) throw new ProtocolException("wrong-context", "No host archive is authorized for this grant");
        save.run();
      }
    }

    /**
     * The receipt of a package: it {@code refers} to the package's statement, the one this transfer brought, and
     * binds the grant, the version and the hash it took.
     */
    private ObjectNode acknowledged(TeamGrantEntity grant, String refers, long version, String hash) {
      var answer = TeamsJson.object().put("receipt", receipt(grant, "received", refers, version, hash));
      if (archive != null) answer.put("deliveryReceipt", receipt(grant, "received", refers, version, null));
      return answer;
    }

    private String receipt(TeamGrantEntity g, String result, String refers, long version, String hash) {
      ObjectNode body = TeamsJson.object().put("refers", refers).put("grant", g.id()).put("result", result)
          .put("device", accounts.key().id()).put("version", version);
      if (hash != null) body.put("hash", hash);
      return Statements.sign(accounts.key(), Statements.Type.RECEIPT, g.orgId(), grants.team(g), body,
          clock.instant().truncatedTo(ChronoUnit.SECONDS), random).jws();
    }

    private ObjectNode error(String code) {
      return TeamsJson.object().put("error", code == null ? "failed" : code);
    }
  }

  /**
   * A receipt this device signs about {@code grant}: {@code result} for the statement it {@code refers} to (the
   * specification's receipt always names the statement it answers, such as the revocation that ended the grant), with
   * the grant beside it. Only the device the grant was made for signs one. The Team Service keeps it; nothing waits
   * for it.
   */
  public void tell(TeamGrantEntity grant, String result, String refers) {
    if (!accounts.active() || refers == null || !TeamsJson.isId(refers)) {
      return;
    }
    try {
      if (!accounts.key().id().equals(grants.recipientDevice(grant))) {
        // Another account's device: the service takes a receipt only from the grant's own device.
        return;
      }
      ObjectNode body = TeamsJson.object().put("refers", refers).put("grant", grant.id()).put("result", result)
          .put("device", accounts.key().id());
      String jws = Statements.sign(accounts.key(), Statements.Type.RECEIPT, grant.orgId(), grants.team(grant), body,
          clock.instant().truncatedTo(ChronoUnit.SECONDS), random).jws();
      accounts.call("POST", "/v1/receipts", TeamsJson.object().put("receipt", jws));
    } catch (RuntimeException e) {
      log.debug("The receipt of grant {} wasn't sent: {}", grant.id(), e.toString());
    }
  }

  /** A grant this home served ended: its package stops travelling once the ending is committed. */
  @org.springframework.transaction.event.TransactionalEventListener(fallbackExecution = true)
  public void onPrincipalRevoked(com.gaterook.core.platform.PrincipalRevoked e) {
    if (e.kind() == com.gaterook.core.platform.Caller.Kind.TEAM_PEER) {
      stopSending(e.principalId());
    }
  }

  /** Signing out, or a new sign-in, ends every transfer: what the new sign-in may receive starts anew. */
  @EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    List.copyOf(receiving.values()).forEach(s -> s.close("The team sign-in of this computer changed"));
    receiving.clear();
    List.copyOf(sending.values()).forEach(s -> s.close("The team sign-in of this computer changed"));
    sending.clear();
    nextTry.clear();
    waited.clear();
  }

  @Override
  public void destroy() {
    sweeper.shutdownNow();
    delivering.shutdownNow();
    receiving.values().forEach(s -> s.close("GateRook stopped"));
  }
}
