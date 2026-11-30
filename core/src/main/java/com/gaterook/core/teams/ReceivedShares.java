package com.gaterook.core.teams;

import com.gaterook.core.connections.ConnectionService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.AssignedAuthorities;
import com.gaterook.core.teams.internal.CopyLeases;
import com.gaterook.core.teams.internal.PeerConnections;
import com.gaterook.core.teams.internal.ReceivedCopies;
import com.gaterook.core.teams.internal.ReceivedGrants;
import com.gaterook.core.teams.internal.ReceivedStore;
import com.gaterook.core.teams.internal.RemoteSessions;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.ShareAssignments;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.TeamServiceClient;
import com.gaterook.core.teams.internal.TeamDeviceFacts;
import com.gaterook.core.teams.internal.TeamSignIns;
import com.gaterook.core.teams.internal.TeamsConfig;
import com.gaterook.core.teams.internal.TeamWrites;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.core.teams.internal.persistence.TeamRequestEntity;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.SecurityCode;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The recipient's side of sharing (docs/teams.md §6, §7): the shares offered to the signed-in person, accepting one
 * with a request this device signs and an {@code accept} certificate, and taking the host's approval. Nothing here
 * takes the Team Service's word for who shares or what was approved: an offer is shown only as the host's device
 * signed it, that device is checked against its identity provider's keys and pinned when the person accepts, and an
 * approval counts only when that pinned device signed it for a request this home made.
 */
@Service
public class ReceivedShares {

  /**
   * A share offered to the signed-in person, as this home verified it.
   *
   * @param device       the host's device whose key signed the offer: what accepting pins
   * @param offer        the SHA-256 of the signed offer: accepting is for exactly these bytes
   * @param host         the address the host's identity provider vouches for
   * @param external     the host isn't of the person's own Workspace domain or Entra tenant
   * @param securityCode to compare with the host out of band
   * @param approvals    {@code host}: the host approves what needs approval; {@code recipient}: this computer asks
   *                     its own person before a call that changes data leaves it
   * @param problem      why it can't be accepted, or {@code null}
   */
  public record Offer(String invitation, String share, String title, String mode, String env, String org,
      String team, String host, String hostName, boolean external, String device, String offer,
      String certificate, String securityCode, String address, String access, String approvals, String updates,
      Instant expiresAt, String problem) {}

  /**
   * A share this home asked for or received.
   *
   * @param id         the grant's id once approved, the request's before
   * @param state      {@code waiting} (the host hasn't answered), {@code denied}, {@code unanswered} (seven days
   *                   passed), {@code failed} (the request never left), {@code ready} (approved, in no endpoint
   *                   yet), {@code added} (its tools are in an endpoint), {@code revoked}, {@code expired}
   * @param reason     why it ended, as a code ({@code source-revoked}, {@code removed-here}, …), or {@code null}
   * @param connection the connection that brings its tools, when there is one
   * @param endpoints  the endpoints of this computer its tools are in
   * @param connected  whether a session to the host is open right now
   * @param mode       {@code remote} or {@code copy}
   * @param copy       for a copy whose package arrived: what became of it; {@code null} otherwise. A copy's
   *                   {@code state} is {@code delivering} until its package arrives, then {@code ready}, then
   *                   {@code added}
   * @param serviceTypes the connector type of each shared service, by service name, as the host's catalog names
   *                   it: shown as the service's mark, never decided on; {@code null} before a catalog
   */
  public record Received(String id, String request, String grant, String share, String title, String env,
      String host, String hostName, boolean external, String state, String reason, String securityCode,
      String approvals, String access, Instant expiresAt, Instant at, Instant endedAt, String connection,
      List<String> endpoints, boolean connected, String mode, TeamCopy.State copy, String hostDevice, String org,
      List<String> services, Assignment assignment, Map<String, String> serviceTypes) {}

  /** The roster that this computer received in its signed approval. Older grants have none. */
  public record Assignment(String root, long revision, Distribution.Audience audience, List<Distribution.Participant> participants) {
    static Assignment of(TeamGrantEntity grant) {
      Distribution d = ShareAssignments.grant(grant);
      return d == null ? null : new Assignment(d.root(), d.revision(), d.audience(), d.participants());
    }
  }

  /**
   * What adding a received share to an endpoint did: its connection, how many tools it brought, of which
   * {@code endpointTools} are the shared endpoint's own, what it left out.
   */
  public record Added(String connection, String endpoint, int tools, int endpointTools, List<String> skipped,
      List<String> warnings) {}

  /** The most recent checks on the host for the services this connection shares. */
  public Map<String, String> serviceHealth(String connection) {
    return peers.serviceHealth(connection);
  }

  private static final Logger log = LoggerFactory.getLogger(ReceivedShares.class);
  /** What an offer says (docs/teams.md §6); an offer with anything else is shown as one this version can't read. */
  private static final Set<String> OFFER_MEMBERS = Set.of("share", "mode", "env", "title", "access", "updates",
      "approvals", "expiresAt", "invitees", "distribution", "parentApproval", "hostAuthority", "hostExchange");
  /** What an approval says; an approval with anything else is refused. */
  private static final Set<String> APPROVAL_MEMBERS = Set.of("share", "request", "grant", "mode", "version",
      "expiresAt", "catalogHash", "recipient", "terms");
  private static final Set<String> ACCESS = Set.of("anytime", "ask");
  private static final Set<String> UPDATES = Set.of("auto", "confirm");
  private static final Set<String> APPROVALS = Set.of("host", "recipient");
  private static final Set<String> ENVS = Set.of("dev", "stage", "prod");
  /** A host's enrollment certificate is good for an offer for a year: an account closed long ago shares nothing. */
  private static final Duration HOST_CERTIFICATE_AGE = Duration.ofDays(365);
  /** How long a request waits for the host; afterwards the person may ask again. */
  static final Duration REQUEST_LIFETIME = Duration.ofDays(7);
  private static final Duration LONGEST_GRANT = Duration.ofDays(366);
  private static final int MAX_OFFERS = 20;
  private static final Duration SYNC_EVERY = Duration.ofSeconds(15);
  private static final String REQUEST_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

  /** An offer that verified: the signed statement, who signed it, and the certificate that says so. */
  private record Checked(Statements.Statement offer, String hostDevice, VerifiedIdentity host, String hostAddress,
      DeviceCertificates.Certificate enroll, String certificateHash, String address) {}

  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final TeamSignIns signIns;
  private final ReceivedStore requests;
  private final ShareStore store;
  private final ReceivedGrants grants;
  private final TeamWrites writes;
  private final PeerConnections peers;
  private final RemoteSessions sessions;
  private final ObjectProvider<ConnectionService> connections;
  private final ReceivedCopies copies;
  private final CopyLeases leases;
  private final TeamsConfig config;
  private final TeamDeviceFacts facts;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  /** Why an approval the Team Service delivered wasn't taken, by request: shown instead of waiting forever. */
  private final Map<String, String> refused = new ConcurrentHashMap<>();
  /**
   * Requests the Team Service says were declined. Its word, so a label only: nothing is stored on it, and an approval
   * that comes all the same is taken.
   */
  private final Map<String, String> declinedBy = new ConcurrentHashMap<>();
  private volatile Instant syncedAt = Instant.EPOCH;
  /**
   * One change of a request's row at a time: an approval is taken by whoever looks first (the page, or the Team
   * Service's event), and the other finds it taken.
   */
  private final ReentrantLock rows = new ReentrantLock();

  /** Why requests ended that nobody can answer any more, by request id, as this home learned it. */
  private final Map<String, String> ended = new java.util.concurrent.ConcurrentHashMap<>();
  private final com.gaterook.core.teams.internal.OrgLogs logs;

  public ReceivedShares(TeamAccounts accounts, TeamPins pins, TeamSignIns signIns, ReceivedStore requests,
      ShareStore store, ReceivedGrants grants, TeamWrites writes, PeerConnections peers, RemoteSessions sessions,
      ObjectProvider<ConnectionService> connections, ReceivedCopies copies, CopyLeases leases, TeamsConfig config,
      TeamDeviceFacts facts, com.gaterook.core.teams.internal.OrgLogs logs, Clock clock) {
    this.logs = logs;
    this.copies = copies;
    this.leases = leases;
    this.config = config;
    this.facts = facts;
    this.accounts = accounts;
    this.pins = pins;
    this.signIns = signIns;
    this.requests = requests;
    this.store = store;
    this.grants = grants;
    this.writes = writes;
    this.peers = peers;
    this.sessions = sessions;
    this.connections = connections;
    this.clock = clock;
  }

  // ── Offers ─────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The shares offered to the signed-in person that this computer hasn't asked for yet, each verified here. Looking
   * pins nobody.
   */
  public List<Offer> offers() {
    if (!accounts.active()) {
      return List.of();
    }
    JsonNode shares = Teams.service(() -> accounts.call("GET", "/v1/shares?role=recipient", null));
    List<Offer> out = new ArrayList<>();
    if (shares == null || !shares.isArray()) {
      return out;
    }
    Instant now = clock.instant();
    for (JsonNode share : shares) {
      if (out.size() == MAX_OFFERS) {
        break;
      }
      JsonNode invitation = ownInvitation(share);
      if (invitation == null || !"active".equals(share.path("state").asString("active"))) {
        continue;
      }
      String shareId = share.path("id").asString("");
      if (askedOrHeld(shareId, now) || gone(shareId, share.path("org").asString("")) != null) {
        continue;
      }
      out.add(offer(share, invitation));
    }
    return out;
  }

  /**
   * Starts accepting invitation {@code invitationId}: the person confirms who they are in the browser, then this
   * device signs the request and sends it with the certificate of that confirmation. The host's device is pinned at
   * that moment, as the person was shown it.
   *
   * @param device          the host's device the person was shown ({@link Offer#device})
   * @param offer           the offer the person was shown ({@link Offer#offer})
   * @param certificateHash the host's certificate the person was shown ({@link Offer#certificate}): who holds the
   *                        device
   * @return the confirmation to open in the browser, as a sign-in is
   * @throws ProblemException 409 when the offer now comes from another device or says something else
   */
  public Teams.SignIn accept(String invitationId, String device, String offer, String certificateHash) {
    return accept(invitationId, device, offer, certificateHash, false);
  }

  /** A signed-in recipient can sign the invitation with their enrolled device. Older clients open a browser flow. */
  public Teams.SignIn accept(String invitationId, String device, String offer, String certificateHash,
      boolean useSession) {
    if (!accounts.active()) {
      throw ProblemException.conflict("Signed out", "Sign in to GateRook Teams first.");
    }
    JsonNode share = find(invitationId);
    String gone = gone(share.path("id").asString(""), share.path("org").asString(""));
    if (gone != null) {
      throw ProblemException.conflict("No longer offered", gone);
    }
    Checked checked;
    try {
      checked = check(share, ownInvitation(share));
    } catch (ProtocolException | IllegalArgumentException e) {
      throw ProblemException.conflict("Can't accept", "This share doesn't verify: " + e.getMessage());
    }
    String problem = problem(checked);
    if (problem != null) {
      throw ProblemException.conflict("Can't accept", problem);
    }
    // What the person was shown: the device, the offer, and the certificate that says who holds the device.
    if (device == null || offer == null || certificateHash == null || !device.equals(checked.hostDevice())
        || !offer.equals(hash(checked.offer().jws())) || !certificateHash.equals(checked.certificateHash())) {
      throw ProblemException.conflict("Changed meanwhile", "This share changed while you were looking at it. Look "
          + "at it again, then accept.");
    }
    if (askedOrHeld(checked.offer().payload().get("share").asString(), clock.instant())) {
      throw ProblemException.conflict("Already asked", "This computer already asked for “" + title(checked)
          + "”. It is waiting for " + checked.hostAddress() + ".");
    }
    String requestId = requestId();
    if (useSession) {
      TeamAccounts.Account account = accounts.current().orElseThrow(() ->
          ProblemException.conflict("Signed out", "Sign in to GateRook Teams first."));
      JsonNode own = Teams.service(() -> accounts.call("GET", "/v1/devices/" + account.deviceId()
          + "/certificates", null));
      DeviceCertificates.Certificate cert;
      TeamPins.Pinned binding;
      try {
        cert = DeviceCertificates.Certificate.fromJson(own.path("enroll"));
        binding = pins.check(cert, DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL));
      } catch (ProtocolException e) {
        throw ProblemException.conflict("Can't confirm this device", "The enrollment for this device could not be verified.");
      }
      if (!account.accountKey().equals(binding.identity().accountKey()) || !account.deviceId().equals(binding.deviceId())) {
        throw ProblemException.conflict("Wrong account", "The enrollment does not match the signed-in device.");
      }
      send(checked, invitationId, requestId, cert, binding.identity(), binding.deviceId());
      return new Teams.SignIn(requestId, "confirmed", account.provider(), null, account.email(), "confirm");
    }
    return Teams.signIn(signIns.confirm(Cic.Purpose.ACCEPT, requestId,
        (certificate, verified) -> send(checked, invitationId, requestId, certificate, verified.identity(), verified.deviceId())));
  }

  /** Declines an invitation; the person who shared is told. */
  public void decline(String invitationId) {
    Teams.service(() -> accounts.call("POST", "/v1/invitations/" + Teams.segment(invitationId) + "/decline",
        TeamsJson.object()));
    changed();
  }

  // ── Requests and grants ────────────────────────────────────────────────────────────────────────────────────

  /**
   * What this computer asked for and received with the device key it has now, newest first. An approval that waits
   * at the Team Service is taken on the way, at most every few seconds.
   */
  public List<Received> list() {
    String device = deviceId();
    if (device == null) {
      return List.of();
    }
    if (accounts.active() && clock.instant().isAfter(syncedAt.plus(SYNC_EVERY))) {
      try {
        sync();
      } catch (RuntimeException e) {
        log.debug("Approvals couldn't be read from the Team Service: {}", e.toString());
      }
    }
    Instant now = clock.instant();
    List<Received> out = new ArrayList<>();
    for (TeamRequestEntity r : requests.requests()) {
      if (!device.equals(r.deviceId()) || TeamRequestEntity.APPROVED.equals(r.state())
          || TeamRequestEntity.WITHDRAWN.equals(r.state())) {
        continue;
      }
      settle(r);
      // A request nobody can answer any more is said as a share that ended, with why.
      String gone = TeamRequestEntity.FAILED.equals(r.state()) ? endOf(r) : null;
      String state = TeamRequestEntity.PENDING.equals(r.state()) && declinedBy.containsKey(r.id()) ? "denied"
          : gone != null ? "revoked"
          : switch (r.state()) {
        case TeamRequestEntity.DENIED -> "denied";
        case TeamRequestEntity.FAILED, TeamRequestEntity.SENDING -> "failed";
        default -> now.isBefore(r.createdAt().plus(REQUEST_LIFETIME)) ? "waiting" : "unanswered";
      };
      String reason = gone != null ? gone : refused.get(r.id());
      out.add(new Received(r.id(), r.id(), null, r.shareId(), r.title(), r.env(), r.hostEmail(), r.hostName(),
          r.external(), state, reason, code(device, r.hostDevice()), null, null, null, r.createdAt(),
          r.decidedAt(), null, List.of(), false, r.mode(), null, r.hostDevice(), r.orgId(), null, null, null));
    }
    for (TeamGrantEntity g : store.grants("recipient")) {
      if (!device.equals(grants.recipientDevice(g))) {
        continue;
      }
      ReceivedGrants.Terms terms = grants.terms(g);
      if ("live".equals(g.state()) && !now.isBefore(g.expiresAt())) {
        // The approval's own end: the share's tools go with it.
        grants.end(g, "expired");
        g = store.grant(g.id()).orElse(g);
      }
      if ("copy".equals(g.mode())) {
        TeamCopy.State copy = "live".equals(g.state()) ? copies.state(g).orElse(null) : null;
        String state = "revoked".equals(g.state()) ? ("expired".equals(g.endReason()) ? "expired" : "revoked")
            : copy == null ? "delivering" : copy.applied() == null ? "ready" : "added";
        out.add(new Received(g.id(), g.requestId(), g.id(), g.shareId(), g.title(), g.env(), g.counterpartEmail(),
            g.counterpartName(), g.external(), state, g.endReason(), code(device, g.counterpartDevice()),
            terms.approvals(), terms.access(), g.expiresAt(), g.createdAt(), g.revokedAt(), null,
            copy == null || copy.endpoint() == null ? List.of() : List.of(copy.endpoint()), false, "copy",
            copy == null && "live".equals(g.state()) ? new TeamCopy.State(0, null, null, null, false,
                g.leaseUntil(), false) : copy, g.counterpartDevice(), g.orgId(), null, Assignment.of(g), null));
        continue;
      }
      String connection = "live".equals(g.state()) ? grants.connectionName(g).orElse(null) : null;
      var standby = peers.standbyEndpoint(g);
      List<String> endpoints = connection != null ? usedBy(connection) : standby.stream().toList();
      String state = "revoked".equals(g.state()) ? ("expired".equals(g.endReason()) ? "expired" : "revoked")
          : standby.isPresent() ? "standby" : connection == null || endpoints.isEmpty() ? "ready" : "added";
      // Who approves is what the host's catalog says now, once this computer holds one.
      var catalog = peers.catalog(g);
      String approvals = catalog.map(c -> c.approvals()).orElse(terms.approvals());
      List<String> services = catalog.map(c -> c.services()).map(list -> list.stream().map(s -> s.name()).toList()).orElse(null);
      // The catalog's types are the host's words, checked as identifiers when it was read: the page only picks a
      // mark for a type it knows.
      Map<String, String> serviceTypes = catalog.map(c -> c.services()).map(list -> {
        Map<String, String> types = new LinkedHashMap<>();
        list.forEach(s -> types.put(s.name(), s.type()));
        return types;
      }).orElse(null);
      out.add(new Received(g.id(), g.requestId(), g.id(), g.shareId(), g.title(), g.env(), g.counterpartEmail(),
          g.counterpartName(), g.external(), state, g.endReason(), code(device, g.counterpartDevice()),
          approvals, terms.access(), g.expiresAt(), g.createdAt(), g.revokedAt(), connection, endpoints,
          sessions.connected(g.id()), "remote", null, g.counterpartDevice(), g.orgId(), services, Assignment.of(g),
          serviceTypes));
    }
    out.sort(Comparator.comparing(Received::at).reversed());
    return out;
  }

  /**
   * Takes the approvals the Team Service holds for this device's requests. Each is verified here: signed by the
   * device the person was shown when they accepted, for a request this home made, naming this device and account.
   *
   * @return how many grants were taken
   */
  public int sync() {
    DeviceKey key = accounts.key();
    String account = accounts.current().map(TeamAccounts.Account::accountKey).orElse(null);
    if (account == null) {
      return 0;
    }
    JsonNode list = accounts.call("GET", "/v1/grants?role=recipient", null);
    syncedAt = clock.instant();
    int taken = 0;
    if (list == null || !list.isArray()) {
      return 0;
    }
    rows.lock();
    try {
      for (JsonNode g : list) {
        String requestId = g.path("request").asString("");
        if (!key.id().equals(g.path("recipientDevice").asString("")) || !g.path("approval").isString()) {
          continue;
        }
        Optional<TeamRequestEntity> row = requests.request(requestId).filter(r -> key.id().equals(r.deviceId()));
        if (row.isEmpty() || TeamRequestEntity.APPROVED.equals(row.get().state())
            || TeamRequestEntity.WITHDRAWN.equals(row.get().state())) {
          // An approval nobody here asked for (or one already taken, or one the person took back) gives nothing.
          continue;
        }
        try {
          take(row.get(), g.get("approval").stringValue(), key.id(), account);
          refused.remove(requestId);
          declinedBy.remove(requestId);
          taken++;
        } catch (ProtocolException | IllegalArgumentException e) {
          log.warn("An approval of request {} wasn't taken: {}", requestId, e.getMessage());
          refused.put(requestId, "approval-refused");
        }
      }
    } finally {
      rows.unlock();
    }
    if (taken > 0) {
      changed();
    }
    return taken;
  }

  /** The Team Service says a request of this device was denied or lapsed: it stops waiting. */
  public void decided(String requestId, String state) {
    // A label: the request still waits here, and a signed approval that comes all the same is taken.
    if ("denied".equals(state) && requests.request(requestId).filter(r -> TeamRequestEntity.PENDING.equals(r.state()))
        .isPresent() && declinedBy.size() < 1000) {
      declinedBy.put(requestId, state);
      changed();
    }
  }


  /** Forgets a request that ended without a grant, or takes back one that still waits. */
  public void dismiss(String requestId) {
    rows.lock();
    try {
      TeamRequestEntity r = requests.request(requestId).orElseThrow(() -> ProblemException.notFound(
          "No such request", "This computer didn't ask for that."));
      if (TeamRequestEntity.APPROVED.equals(r.state())) {
        throw ProblemException.conflict("Approved", "This request was approved. Remove the share instead.");
      }
      if (TeamRequestEntity.PENDING.equals(r.state())) {
        // An approval that still arrives for it gives nothing.
        r.state(TeamRequestEntity.WITHDRAWN, clock.instant().truncatedTo(ChronoUnit.SECONDS));
        requests.save(r);
      } else {
        requests.delete(r);
      }
    } finally {
      rows.unlock();
    }
    refused.remove(requestId);
    declinedBy.remove(requestId);
    changed();
  }

  /**
   * Adds the tools of received share {@code grantId} to endpoint {@code endpoint} of this computer, named under
   * {@code prefix} (or one made from the share's title). The share's environment is its connection's: a production
   * share joins production endpoints only. An endpoint that is published through the tunnel or shared with
   * teammates takes none.
   */
  public Added use(String grantId, String endpoint, String prefix) {
    if (store.grant(grantId).filter(g -> "copy".equals(g.mode())).isPresent()) {
      throw ProblemException.conflict("A copy", "A copy brings an endpoint of its own: add it as a copy.");
    }
    if (endpoint == null || endpoint.isBlank()) {
      throw ProblemException.unprocessable("Endpoint needed", "Choose the endpoint to add the tools to.",
          "/endpoint");
    }
    PeerConnections.Added added = peers.use(grantId, endpoint, prefix);
    return new Added(added.connection(), added.endpoint(), added.tools(), added.endpointTools(), added.skipped(),
        added.warnings());
  }

  /** What adding copy {@code grantId} brings, for the person's review (docs/teams.md §8): nothing of its settings. */
  public ObjectNode copyPreview(String grantId) {
    return copies.preview(grantId);
  }

  /**
   * Adds copy {@code grantId} to this computer: its endpoint, named {@code slug} (or as the package suggests), and its
   * connections with their secrets, which only the copy changes and removes. Not a copy an admin's share gives this
   * computer as a host: added, it serves the share's people from here, which the desktop confirms
   * ({@code copy-host}).
   */
  public TeamCopy.Added addCopy(String grantId, String slug, long version, String hash) {
    if (store.grant(grantId).filter(ReceivedShares::hosted).isPresent()) {
      throw ProblemException.unprocessable("Confirm in the desktop app", "Added, this copy serves the share's people "
          + "from this computer and its network: confirm adding it in the GateRook desktop app.", null);
    }
    return copies.add(grantId, slug, version, hash);
  }

  /** The confirmed {@code copy-host}: adds a copy that this computer then serves to the share's people. */
  TeamCopy.Added addHostCopy(String grantId, String slug, long version, String hash) {
    return copies.add(grantId, slug, version, hash);
  }

  /**
   * What adding a copy that an admin's signed distribution gives this computer as a host does: this computer then
   * serves the share to {@code people} of {@code company} (and to those who join its audience later, {@code later}).
   */
  record HostCopy(String title, String env, String company, int people, boolean later) {}

  /**
   * {@link HostCopy} of copy {@code grantId}, by the history this computer verified, counted as the route this
   * computer publishes counts its clients; empty for any other copy, which serves nobody from here.
   */
  Optional<HostCopy> hostCopy(String grantId) {
    TeamGrantEntity g = store.grant(grantId).filter(ReceivedShares::hosted).orElse(null);
    if (g == null) {
      return Optional.empty();
    }
    Distribution plan = ShareAssignments.grant(g);
    OrgState state = logs.trusted(g.orgId()).orElseThrow(() -> ProblemException.conflict("Company unavailable",
        "This computer needs the verified company history to host this share."));
    Instant now = clock.instant();
    JsonNode authority = ShareAssignments.payload(g.approvalJws()).path("terms").path("hostAuthority");
    String creator;
    try {
      // A copy another host passed on names the share's creator in the original offer it carries.
      creator = authority.isObject() ? AssignedAuthorities.anchor(state, authority.path("anchor").asString(""), now)
          .address() : g.counterpartEmail();
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "The company's assignment of this copy doesn't verify: "
          + e.getMessage());
    }
    long people = plan.roster(state, creator, now).keySet().stream()
        .filter(address -> !AssignedAuthorities.hostAddress(state, plan, address)).count();
    return Optional.of(new HostCopy(g.title(), g.env(), state.name(), (int) people,
        !"people".equals(plan.audience().kind())));
  }

  /** A copy an admin's signed distribution gives this computer: a host's, which serves the share's people. */
  private static boolean hosted(TeamGrantEntity g) {
    return "recipient".equals(g.role()) && "copy".equals(g.mode()) && ShareAssignments.grant(g) != null;
  }

  /**
   * Applies the later version of copy {@code grantId} that waits for the person's review: {@code version} and
   * {@code hash}, the one the person was shown.
   */
  public TeamCopy.Added updateCopy(String grantId, long version, String hash) {
    return copies.update(grantId, version, hash);
  }

  /**
   * Removes a share this computer received: the grant ends here at once, with its tools, and the host is told with
   * a revocation this device signs. Telling may fail; the grant stays ended here.
   */
  public void remove(String grantId) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "recipient".equals(x.role())).orElseThrow(() ->
        ProblemException.notFound("No such share", "This computer didn't receive that share."));
    boolean live = "live".equals(g.state());
    // Signed before the grant ends: the receipt of a copy's wipe refers to it.
    Statements.Statement revocation = null;
    if (live && accounts.active() && accounts.key().id().equals(grants.recipientDevice(g))) {
      try {
        ObjectNode body = TeamsJson.object().put("share", g.shareId()).put("reason", "recipient-removed");
        body.putArray("grants").add(g.id());
        revocation = Statements.sign(accounts.key(), Statements.Type.REVOCATION, g.orgId(), grants.team(g), body,
            clock.instant(), random);
      } catch (RuntimeException e) {
        log.info("The removal of grant {} wasn't signed: {}", g.id(), e.getMessage());
      }
    }
    end(g, "removed-here", revocation == null ? null : revocation.id());
    if (revocation != null) {
      try {
        accounts.call("POST", "/v1/revocations", TeamsJson.object().put("revocation", revocation.jws()));
      } catch (RuntimeException e) {
        log.info("The Team Service wasn't told that grant {} was removed here: {}", g.id(), e.getMessage());
      }
    }
  }

  /**
   * Ends a received grant on this computer for {@code reason} (a code): it serves no call any more, its sessions
   * close and its connection goes. Called for what this home verified itself: the person's own removal, a revocation
   * the host's device signed, the host's answer over an authenticated session, a device removal that verifies.
   *
   * @return whether the grant was live before
   */
  public boolean end(TeamGrantEntity grant, String reason) {
    return grants.end(grant, reason);
  }

  /**
   * {@link #end(TeamGrantEntity, String)} for the signed statement {@code statement} (its id) that this home verified
   * and that ends the grant: a revocation, a device's revocation. The receipt of a copy's wipe refers to it.
   */
  public boolean end(TeamGrantEntity grant, String reason, String statement) {
    return grants.end(grant, reason, statement);
  }

  /** Forgets a received share that has ended: its line goes from the list. */
  public void forget(String grantId) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "recipient".equals(x.role())).orElseThrow(() ->
        ProblemException.notFound("No such share", "This computer didn't receive that share."));
    if ("live".equals(g.state()) && clock.instant().isBefore(g.expiresAt())) {
      throw ProblemException.conflict("Still shared", "“" + g.title() + "” is still shared with you. Remove it "
          + "first.");
    }
    // A route it held for the share's next revision goes too: once its line is gone, nothing takes it over.
    peers.forgetting(g);
    grants.ended(g);
    store.delete(g);
    changed();
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  /** The confirmed person's request: pinned host, stored request, then the Team Service. */
  private void send(Checked c, String invitationId, String requestId, DeviceCertificates.Certificate certificate,
      VerifiedIdentity me, String device) {
    if (!me.vouchesFor(c.address())) {
      throw ProblemException.conflict("Another address", "This invitation is for " + c.address() + ". Sign in to "
          + "GateRook Teams with that account.");
    }
    if ("copy".equals(c.offer().payload().path("mode").asString(""))
        && com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(me.provider())) {
      // A copy puts credentials on this computer: never for an account only GateRook's emailed code vouches for (the
      // owner's decision of 2026-11-21), whatever its role. Nothing is signed or sent.
      throw ProblemException.conflict("No copy for this account", "You sign in with a code GateRook emails, so a "
          + "copy of credentials never comes to this computer. Ask for remote access instead.");
    }
    DeviceKey key = accounts.key();
    if (!key.id().equals(device) || accounts.current().filter(a -> a.accountKey().equals(me.accountKey())).isEmpty()) {
      throw ProblemException.conflict("Signed in again meanwhile", "The team sign-in of this computer changed "
          + "meanwhile, so nothing was sent.");
    }
    TeamPins.Pinned host;
    try {
      host = pins.verify(c.enroll(), hostCertificate());
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "The device that shares doesn't verify: " + e.getMessage());
    }
    if (!host.deviceId().equals(c.hostDevice()) || !host.certificateHash().equals(c.certificateHash())) {
      throw ProblemException.conflict("Changed meanwhile", "The device that shares changed while you were "
          + "confirming. Look at the share again, then accept.");
    }
    ObjectNode offer = c.offer().payload();
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    ObjectNode body = TeamsJson.object().put("share", offer.get("share").asString()).put("request", requestId)
        .put("invitation", invitationId).put("address", c.address()).put("account", me.accountKey())
        .put("device", key.id()).put("certificate", certificate.hash());
    Statements.Statement request = Statements.sign(key, Statements.Type.ACCESS_REQUEST, c.offer().org(),
        c.offer().team(), body, now, random);
    // The request exists here first: an approval that comes back at once finds what it answers.
    TeamRequestEntity row = new TeamRequestEntity(requestId, invitationId,
        offer.get("share").asString(), c.offer().org(), c.offer().team(), offer.get("mode").asString(),
        offer.get("env").asString(), offer.get("title").asString(), c.address(), c.host().accountKey(),
        c.hostDevice(), clip(c.host().name(), 200), c.hostAddress(), outside(c.host()), key.id(),
        hash(c.offer().jws()), request.jws(), now, me.issuedAt());
    row.distributionHash(ShareAssignments.hash(offer));
    requests.save(row);
    ObjectNode acceptance = TeamsJson.object().put("request", request.jws());
    acceptance.set("certificate", certificate.toJson());
    try {
      accounts.call("POST", "/v1/invitations/" + Teams.segment(invitationId) + "/acceptance", acceptance);
    } catch (TeamServiceClient.Failure f) {
      sent(row.id(), TeamRequestEntity.FAILED, now);
      if (f.code().equals("host-required")) {
        throw ProblemException.conflict("Only a host receives a copy", "A copy goes only to a host of its team or "
            + "organization. Ask an admin to review your host role on the organization's Team page, then accept again.");
      }
      throw Teams.problem(f);
    } catch (RuntimeException e) {
      sent(row.id(), TeamRequestEntity.FAILED, now);
      throw e;
    }
    sent(row.id(), TeamRequestEntity.PENDING, now);
    changed();
  }

  /** What became of a request that was being sent, unless something settled it meanwhile. */
  private void sent(String requestId, String state, Instant at) {
    rows.lock();
    try {
      requests.request(requestId).filter(r -> TeamRequestEntity.SENDING.equals(r.state())).ifPresent(r -> {
        r.state(state, at);
        requests.save(r);
      });
    } finally {
      rows.unlock();
    }
  }

  /** Verifies an approval for {@code row} and stores the grant it gives. */
  private void take(TeamRequestEntity row, String jws, String device, String account) {
    ECPublicKey hostKey = pins.key(row.hostDevice()).orElseThrow(() -> new ProtocolException("unknown-device",
        "The device that shared is no longer trusted here"));
    Instant now = clock.instant();
    Statements.Statement approval = Statements.verify(jws, Statements.Type.APPROVAL,
        d -> d.equals(row.hostDevice()) ? hostKey : null, APPROVAL_MEMBERS, now);
    ObjectNode p = approval.payload();
    if (!row.shareId().equals(p.path("share").asString("")) || !row.id().equals(p.path("request").asString(""))
        || !row.orgId().equals(approval.org()) || !Objects.equals(row.teamId(), approval.team())
        || !row.mode().equals(p.path("mode").asString(""))) {
      throw new ProtocolException("wrong-context", "The approval is for another share or request");
    }
    JsonNode who = p.path("recipient");
    TeamsJson.onlyMembers(who, Set.of("account", "address", "device", "certificate"), "The approval's recipient");
    if (!account.equals(who.path("account").asString("")) || !device.equals(who.path("device").asString(""))
        || !Addresses.same(who.path("address").asString(""), row.address())) {
      throw new ProtocolException("wrong-context", "The approval is for another person or device");
    }
    boolean copy = "copy".equals(row.mode());
    JsonNode terms = p.path("terms");
    TeamsJson.onlyMembers(terms, copy ? Set.of("access", "approvals", "updates", "lease", "distribution", "parentApproval", "hostAuthority")
        : Set.of("access", "approvals", "updates", "distribution", "parentApproval", "hostAuthority"), "The approval's terms");
    if (!Objects.equals(row.distributionHash(), ShareAssignments.hash(terms))) {
      throw new ProtocolException("wrong-context", "The approved host assignments differ from the accepted offer");
    }
    if (!ACCESS.contains(terms.path("access").asString("")) || !APPROVALS.contains(terms.path("approvals")
        .asString("")) || !UPDATES.contains(terms.path("updates").asString(""))) {
      throw new ProtocolException("malformed", "The approval's terms are unknown");
    }
    if (copy) {
      // A copy: its lease's length, and nothing of production (this version takes no production copy).
      long days = TeamsJson.integer(terms, "lease", "The approval's terms");
      if (days < 1 || days > CopyLeases.MAX_DAYS || "prod".equals(row.env()) || p.has("catalogHash")
          || !"anytime".equals(terms.path("access").asString("")) || !"recipient".equals(terms.path("approvals")
              .asString(""))) {
        throw new ProtocolException("malformed", "The approval's terms of a copy are unknown");
      }
    }
    String grantId = TeamsJson.id(p, "grant", "The approval");
    String catalogHash = copy ? null : TeamsJson.text(p, "catalogHash", 43, "The approval");
    long version = TeamsJson.integer(p, "version", "The approval");
    Instant expiresAt = Instant.ofEpochSecond(TeamsJson.integer(p, "expiresAt", "The approval"));
    if (!grantId.startsWith("gr_") || !copy && catalogHash.length() != 43 || version < 1) {
      throw new ProtocolException("malformed", "The approval is malformed");
    }
    if (!expiresAt.isAfter(now) || expiresAt.isAfter(now.plus(LONGEST_GRANT))) {
      throw new ProtocolException("stale", "The approval has expired, or lasts longer than a share may");
    }
    if (approval.issuedAt().isBefore(row.createdAt().minus(Statements.CLOCK_SKEW))) {
      throw new ProtocolException("stale", "The approval is older than the request it answers");
    }
    if (store.grant(grantId).isPresent()) {
      throw new ProtocolException("replayed", "A grant with this id exists here");
    }
    Instant at = now.truncatedTo(ChronoUnit.SECONDS);
    writes.run(() -> {
      store.save(new TeamGrantEntity(grantId, row.shareId(), "recipient", row.mode(), row.orgId(), row.env(),
          row.title(), row.hostAccount(), row.hostDevice(), row.hostName(), row.hostEmail(), row.external(),
          row.id(), jws, catalogHash, version, expiresAt.truncatedTo(ChronoUnit.SECONDS), at));
      row.approved(grantId, at);
      requests.save(row);
    });
    grants.approved(grantId);
  }

  private Offer offer(JsonNode share, JsonNode invitation) {
    String id = invitation.path("id").asString("");
    String shareId = share.path("id").asString("");
    String address = invitation.path("address").asString(null);
    try {
      Checked c = check(share, invitation);
      ObjectNode o = c.offer().payload();
      String device = accounts.key().id();
      return new Offer(id, shareId, o.get("title").asString(), o.get("mode").asString(), o.get("env").asString(),
          c.offer().org(), c.offer().team(), c.hostAddress(), clip(c.host().name(), 200),
          outside(c.host()), c.hostDevice(), hash(c.offer().jws()), c.certificateHash(), code(device,
          c.hostDevice()), c.address(),
          o.get("access").asString(), o.get("approvals").asString(), o.get("updates").asString(),
          Instant.ofEpochSecond(o.get("expiresAt").asLong()), problem(c));
    } catch (ProtocolException | IllegalArgumentException e) {
      return unverified(id, shareId, share, address, "This share doesn't verify: " + e.getMessage());
    } catch (ProblemException e) {
      throw e;
    } catch (RuntimeException e) {
      // Whatever a malformed share trips over, it is that one share that fails, not the list.
      return unverified(id, shareId, share, address, "This share doesn't verify.");
    }
  }

  /** A share that didn't verify: nothing the Team Service says about it is shown as a fact. */
  private static Offer unverified(String invitation, String share, JsonNode view, String address, String problem) {
    return new Offer(invitation, share, null, null, null, null, null, null, null, true, null, null, null, null,
        address, null, null, null, time(view.path("expiresAt").asString("")), problem);
  }

  /**
   * The share's offer, checked: the signer's enrollment certificate against its identity provider's keys, the offer
   * against that device, and that it invites the address of the caller's invitation. Nothing is pinned.
   */
  private Checked check(JsonNode share, JsonNode invitation) {
    if (invitation == null) {
      throw new ProtocolException("malformed", "The share carries no invitation for this account");
    }
    String jws = share.path("offer").asString("");
    String signer = Jws.parse(jws, Statements.MAX_CHARS).kid();
    JsonNode certificates = Teams.service(() -> accounts.call("GET", "/v1/devices/" + Teams.segment(signer)
        + "/certificates", null));
    if (certificates == null || !certificates.path("enroll").isObject()) {
      throw new ProtocolException("malformed", "The device that shares has no certificate");
    }
    DeviceCertificates.Certificate enroll = DeviceCertificates.Certificate.fromJson(certificates.get("enroll"));
    TeamPins.Pinned host = pins.check(enroll, hostCertificate());
    if (!host.deviceId().equals(signer)) {
      throw new ProtocolException("wrong-signer", "The certificate is another device's");
    }
    Statements.Statement offer = Statements.verify(jws, Statements.Type.OFFER,
        device -> device.equals(signer) ? host.key() : null, OFFER_MEMBERS, clock.instant());
    ObjectNode o = offer.payload();
    if (!share.path("id").asString("").equals(TeamsJson.id(o, "share", "The offer"))) {
      throw new ProtocolException("wrong-context", "The offer is for another share");
    }
    String title = TeamsJson.text(o, "title", 80, "The offer");
    String mode = TeamsJson.text(o, "mode", 8, "The offer");
    if (title.isBlank() || !ENVS.contains(TeamsJson.text(o, "env", 8, "The offer"))
        || !(mode.equals("remote") || mode.equals("copy"))
        || !ACCESS.contains(TeamsJson.text(o, "access", 8, "The offer"))
        || !UPDATES.contains(TeamsJson.text(o, "updates", 8, "The offer"))
        || !APPROVALS.contains(TeamsJson.text(o, "approvals", 10, "The offer"))) {
      throw new ProtocolException("malformed", "The offer is malformed");
    }
    TeamsJson.integer(o, "expiresAt", "The offer");
    String address = Addresses.normalize(invitation.path("address").asString(""));
    boolean invited = false;
    for (JsonNode i : o.path("invitees")) {
      invited |= Addresses.same(i.path("address").asString(""), address);
    }
    if (!invited) {
      throw new ProtocolException("wrong-context", "The offer doesn't invite " + address);
    }
    VerifiedIdentity who = host.identity();
    // Only an address the identity provider vouches for is shown: a display name is whatever its owner typed.
    String hostAddress = who.email() != null && who.vouchesFor(who.email()) ? who.email()
        : who.username() != null && who.vouchesFor(who.username()) ? who.username() : null;
    return new Checked(offer, signer, who, hostAddress, enroll, host.certificateHash(), address);
  }

  /** Why a verified offer can't be accepted in this version, or {@code null}. */
  private String problem(Checked c) {
    ObjectNode o = c.offer().payload();
    if (c.hostAddress() == null) {
      return "This share comes from an account whose address its identity provider doesn't vouch for.";
    }
    if (!clock.instant().isBefore(Instant.ofEpochSecond(o.get("expiresAt").asLong()))) {
      return "This share has expired.";
    }
    if ("copy".equals(o.get("mode").asString())) {
      if ("prod".equals(o.get("env").asString())) {
        return "This share sends a copy of a production endpoint, which GateRook doesn't take. Ask "
            + c.hostAddress() + " to share it by remote access.";
      }
      if (!config.testProvider() && !"os".equals(facts.current().protection())) {
        // The organization's policy wants copies only where the operating system protects GateRook's master key.
        return "A copy keeps " + c.hostAddress() + "'s credentials on this computer, sealed with GateRook's "
            + "master key: let the operating system protect that key (Settings › Security), then accept.";
      }
    } else if (!"remote".equals(o.get("mode").asString())) {
      return "This share is of a kind this version of GateRook can't receive.";
    }
    if (c.hostDevice().equals(deviceId())) {
      return "This computer shares it itself.";
    }
    // Who may share in an organization is what its history says, as this computer verified it.
    String role = o.has("distribution") || o.has("parentApproval") || o.has("hostAuthority")
        ? grants.assignmentProblem(o, c.offer().org(), c.offer().team(), c.host().accountKey(), c.hostDevice(), c.address())
        : grants.offerProblem(c.offer().org(), c.offer().team(), "copy".equals(o.get("mode").asString()),
        c.host().accountKey(), c.hostDevice(), c.hostAddress());
    if (role != null) {
      return role;
    }
    String mine = accounts.current().map(TeamAccounts.Account::email).orElse(null);
    if (c.address() == null || mine == null || !Addresses.same(c.address(), mine)) {
      return "This share was offered to " + (c.address() == null ? "another address" : c.address())
          + ", and you are signed in as " + (mine == null ? "an account without an address" : mine) + ".";
    }
    return null;
  }

  private JsonNode find(String invitationId) {
    JsonNode shares = Teams.service(() -> accounts.call("GET", "/v1/shares?role=recipient", null));
    if (shares != null && shares.isArray()) {
      for (JsonNode share : shares) {
        JsonNode invitation = ownInvitation(share);
        if (invitation != null && invitationId != null && invitationId.equals(invitation.path("id").asString(""))) {
          return share;
        }
      }
    }
    throw ProblemException.notFound("No such invitation", "This invitation isn't open any more.");
  }

  /** The caller's own invitation of a share, while it can still be accepted. */
  private static JsonNode ownInvitation(JsonNode share) {
    for (JsonNode i : share.path("invitations")) {
      String state = i.path("state").asString("");
      if (state.equals("sent") || state.equals("accepted")) {
        return i;
      }
    }
    return null;
  }

  /** Whether this device waits for an answer about the share, or holds a grant of it that still counts. */
  /**
   * Why a share can't be asked for any more, by what this home knows for itself: it was offered from this very home
   * and ended here (another account signed in, or it was stopped), or the history of its organization that this home
   * verified says the organization was deleted. {@code null} when neither is known; the host still decides the rest.
   */
  private String gone(String shareId, String org) {
    Optional<TeamShareEntity> own = store.share(shareId);
    if (own.isPresent() && !"active".equals(own.get().state())) {
      return "“" + own.get().title() + "” was stopped by its host.";
    }
    Optional<com.gaterook.teams.protocol.OrgState> s = org.isEmpty() ? Optional.empty()
        : logs.followed(org).map(com.gaterook.core.teams.internal.OrgLogs.Followed::state);
    if (s.isPresent() && s.get().deleted()) {
      return s.get().name() + " was deleted.";
    }
    return null;
  }

  /**
   * A request that waits ends when its share ended here or its organization was deleted by the verified history:
   * nobody would ever answer it. It is kept, with why it ended, for the person to see.
   */
  private void settle(TeamRequestEntity r) {
    if (!TeamRequestEntity.PENDING.equals(r.state()) && !TeamRequestEntity.SENDING.equals(r.state())) {
      return;
    }
    String why = endOf(r);
    if (why != null) {
      end(r, why);
    }
  }

  /** Why nobody can answer {@code r} any more, by what this home knows for itself; {@code null} when it can't tell. */
  private String endOf(TeamRequestEntity r) {
    String recorded = ended.get(r.id());
    if (recorded != null) {
      return recorded;
    }
    Optional<com.gaterook.teams.protocol.OrgState> s = logs.followed(r.orgId())
        .map(com.gaterook.core.teams.internal.OrgLogs.Followed::state);
    if (s.isPresent() && s.get().deleted()) {
      return "org-deleted";
    }
    return store.share(r.shareId()).filter(x -> !"active".equals(x.state())).isPresent() ? "source-revoked" : null;
  }

  private void end(TeamRequestEntity r, String why) {
    if (ended.size() < 1000) {
      ended.put(r.id(), why);
    }
    r.state(TeamRequestEntity.FAILED, clock.instant().truncatedTo(ChronoUnit.SECONDS));
    requests.save(r);
  }

  /** The requests for {@code shareId} that wait end: its host's device said, in a signed revocation, it stopped it. */
  public void stopped(String shareId, String hostDevice) {
    for (TeamRequestEntity r : requests.requestsOf(shareId)) {
      if (r.hostDevice().equals(hostDevice) && (TeamRequestEntity.PENDING.equals(r.state())
          || TeamRequestEntity.SENDING.equals(r.state()))) {
        end(r, "source-revoked");
      }
    }
    changed();
  }

  /** The verified history of an organization says it was deleted: what this home asked for in it waits for nobody. */
  @org.springframework.context.event.EventListener
  public void onOrgChanged(com.gaterook.core.teams.internal.OrgLogs.Changed e) {
    if (e.after() == null || !e.after().deleted()) {
      return;
    }
    boolean any = false;
    for (TeamRequestEntity r : requests.requests()) {
      if (r.orgId().equals(e.org()) && (TeamRequestEntity.PENDING.equals(r.state())
          || TeamRequestEntity.SENDING.equals(r.state()))) {
        end(r, "org-deleted");
        any = true;
      }
    }
    if (any) {
      changed();
    }
  }

  private boolean askedOrHeld(String shareId, Instant now) {
    String device = deviceId();
    boolean asked = requests.requestsOf(shareId).stream().anyMatch(r -> r.deviceId().equals(device)
        && TeamRequestEntity.PENDING.equals(r.state()) && now.isBefore(r.createdAt().plus(REQUEST_LIFETIME)));
    return asked || store.grantsOf(shareId).stream().anyMatch(g -> "recipient".equals(g.role())
        && "live".equals(g.state()) && now.isBefore(g.expiresAt()) && Objects.equals(device,
            grants.recipientDevice(g)));
  }

  /** Not of the person's own Workspace domain or Entra tenant: another organization, or a personal account. */
  private boolean outside(VerifiedIdentity host) {
    String mine = accounts.current().map(TeamAccounts.Account::organization).orElse(null);
    return mine == null || !mine.equals(host.ownOrganization());
  }

  private static DeviceCertificates.Expectation hostCertificate() {
    return new DeviceCertificates.Expectation(Cic.Purpose.ENROLL, null, HOST_CERTIFICATE_AGE);
  }

  private String deviceId() {
    try {
      return accounts.current().isPresent() ? accounts.key().id() : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  private void changed() {
    grants.changed();
  }

  private String requestId() {
    StringBuilder id = new StringBuilder("req_");
    for (int i = 0; i < 12; i++) {
      id.append(REQUEST_ALPHABET.charAt(random.nextInt(REQUEST_ALPHABET.length())));
    }
    return id.toString();
  }

  /** The endpoints a connection's tools are in. */
  private List<String> usedBy(String connection) {
    try {
      return connections.getObject().summary(connection).usedBy();
    } catch (RuntimeException e) {
      return List.of();
    }
  }

  private static String title(Checked c) {
    return c.offer().payload().get("title").asString();
  }

  private static String code(String a, String b) {
    try {
      return SecurityCode.of(a, b);
    } catch (IllegalArgumentException e) {
      return null;
    }
  }

  private static String hash(String jws) {
    return B64.encode(Hashes.sha256(jws));
  }

  private static String clip(String s, int max) {
    if (s == null) {
      return null;
    }
    String t = s.strip();
    return t.length() > max ? t.substring(0, max) : t;
  }

  private static Instant time(String s) {
    try {
      return s == null || s.isEmpty() ? null : Instant.parse(s);
    } catch (DateTimeParseException e) {
      return null;
    }
  }
}
