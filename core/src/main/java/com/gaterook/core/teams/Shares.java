package com.gaterook.core.teams;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.PrincipalRevoked;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.Catalogs;
import com.gaterook.core.teams.internal.PeerIngress;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.SecurityCode;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The source's side of sharing (docs/teams.md §6, §7, §9): offering an endpoint to people of an organization,
 * checking each request against the identity provider's keys and this home's pins, approving it with a statement
 * signed by this device, opening access windows, pausing and revoking. Nothing here takes the Team Service's word for
 * who a requester is: the certificate and the request are verified again, and who counts as internal is decided by
 * this home's own organization.
 */
@Service
public class Shares {

  /** An address to invite, and whether the source means an external person (another organization). */
  public record Invitee(String address, boolean external) {}

  /** A tool of a connection of the endpoint, and the most a teammate's call of it may run in. */
  public record Offered(String connection, String tool, String ceiling) {}

  /** A grant as the source sees it. */
  public record Grant(String id, String share, String person, String email, boolean external, String state,
      Instant expiresAt, boolean windowOpen, Instant windowUntil, int sessions) {}

  /** A share this home offers. */
  public record Share(String id, String org, String team, String endpointId, String mode, String env, String title,
      String access, String updates, String state, Instant expiresAt, long version, List<Grant> grants) {}

  /**
   * A request to a share, as this home verified it.
   *
   * @param external     not of the source's own Workspace domain or Entra tenant, or a guest
   * @param newDevice    the first time this home sees that device
   * @param securityCode to compare with the requester out of band
   */
  public record Request(String id, String share, String name, String email, String organization, String provider,
      boolean external, boolean newDevice, String device, String securityCode, String state, String problem) {}

  /** A teammate waiting for the host to open access through this computer. */
  public record WindowRequest(String grant, String share, String title, String person, Instant at) {}

  private static final Set<String> MODES = Set.of("remote", "copy");
  private static final Set<String> ACCESS = Set.of("anytime", "ask");
  private static final Set<String> UPDATES = Set.of("auto", "confirm");
  private static final Duration ACCEPT_MAX_AGE = Duration.ofDays(7);
  private static final Duration MAX_SHARE = Duration.ofDays(365);
  private static final Duration MAX_PROD_SHARE = Duration.ofDays(90);

  private final ShareStore store;
  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final Catalogs catalogs;
  private final PeerSessions sessions;
  private final PeerIngress ingress;
  private final EndpointSnapshotService snapshots;
  private final ApplicationEventPublisher publisher;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public Shares(ShareStore store, TeamAccounts accounts, TeamPins pins, Catalogs catalogs, PeerSessions sessions,
      PeerIngress ingress, EndpointSnapshotService snapshots, ApplicationEventPublisher publisher, Clock clock) {
    this.store = store;
    this.accounts = accounts;
    this.pins = pins;
    this.catalogs = catalogs;
    this.sessions = sessions;
    this.ingress = ingress;
    this.snapshots = snapshots;
    this.publisher = publisher;
    this.clock = clock;
  }

  /**
   * Offers endpoint {@code endpointSlug} to {@code invitees} of organization {@code org} (and {@code team}).
   *
   * @param offered the (connection, tool) pairs teammates may call, each with its ceiling
   */
  public Share create(String endpointSlug, String org, String team, String title, String mode,
      List<Invitee> invitees, List<Offered> offered, String access, String updates, Instant expiresAt) {
    EndpointSnapshot endpoint = snapshots.bySlug(endpointSlug == null ? "" : endpointSlug).orElseThrow(() ->
        ProblemException.unprocessable("No such endpoint", "Choose an endpoint to share.", "/endpoint"));
    String env = endpoint.env().name().toLowerCase(Locale.ROOT);
    String t = title == null ? "" : title.strip();
    if (t.isEmpty() || t.length() > 80) {
      throw ProblemException.unprocessable("Title needed", "Give the share a title of at most 80 characters.",
          "/title");
    }
    if (mode == null || !MODES.contains(mode)) {
      throw ProblemException.unprocessable("Remote access or copy", "Choose how to share.", "/mode");
    }
    String a = access == null ? (env.equals("prod") ? "ask" : "anytime") : access;
    String u = updates == null ? (env.equals("prod") ? "confirm" : "auto") : updates;
    if (!ACCESS.contains(a) || !UPDATES.contains(u)) {
      throw ProblemException.unprocessable("Unknown setting", "Choose who may connect and how updates apply.",
          "/access");
    }
    if (env.equals("prod") && mode.equals("copy")) {
      throw ProblemException.unprocessable("Remote access only", "A production endpoint is shared by remote "
          + "access: its credentials never leave this computer.", "/mode");
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Duration longest = env.equals("prod") ? MAX_PROD_SHARE : MAX_SHARE;
    Instant until = expiresAt == null ? now.plus(longest) : expiresAt.truncatedTo(ChronoUnit.SECONDS);
    if (!until.isAfter(now) || until.isAfter(now.plus(longest))) {
      throw ProblemException.unprocessable("Expiry", "A share ends within " + longest.toDays() + " days.",
          "/expiresAt");
    }
    List<ShareStore.Pair> pairs = pairs(endpoint, offered, env);
    if (invitees == null || invitees.isEmpty() || invitees.size() > 50) {
      throw ProblemException.unprocessable("Who to share with", "Enter between 1 and 50 addresses.", "/invitees");
    }
    ArrayNode list = TeamsJson.MAPPER.createArrayNode();
    for (Invitee i : invitees) {
      String address;
      try {
        address = Addresses.normalize(i.address());
      } catch (RuntimeException e) {
        throw ProblemException.unprocessable("Not an address", "“" + i.address() + "” isn't an email address.",
            "/invitees");
      }
      list.addObject().put("address", address).put("external", i.external());
    }
    String id = "sh_" + B64.encode(randomBytes(16));
    ObjectNode body = TeamsJson.object().put("share", id).put("mode", mode).put("env", env).put("title", t)
        .put("access", a).put("updates", u).put("expiresAt", until.getEpochSecond());
    body.set("invitees", list);
    Statements.Statement offer = Statements.sign(accounts.key(), Statements.Type.OFFER, Teams.segment(org),
        team == null ? null : Teams.segment(team), body, now, random);
    Teams.service(() -> accounts.call("POST", "/v1/shares", TeamsJson.object().put("offer", offer.jws())));
    TeamShareEntity row = store.save(new TeamShareEntity(id, org, team, endpoint.id(), mode, env, t, a, u,
        ShareStore.pairs(pairs), offer.jws(), until, now));
    return view(row);
  }

  /** The shares this home offers. */
  public List<Share> list() {
    return store.shares().stream().map(this::view).toList();
  }

  /** The requests to {@code share}, each verified by this home. */
  public List<Request> requests(String share) {
    TeamShareEntity s = share(share);
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/shares/" + Teams.segment(share) + "/requests",
        null));
    List<Request> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      for (JsonNode r : list) {
        out.add(request(s, r));
      }
    }
    return out;
  }

  /**
   * Approves request {@code requestId} of {@code share}: verified once more, then an approval signed by this device
   * names the recipient device and, for remote access, the catalog's hash. The desktop asks for the person's user
   * verification before it calls this.
   */
  public Grant approve(String share, String requestId) {
    TeamShareEntity s = share(share);
    JsonNode raw = Teams.service(() -> accounts.call("GET", "/v1/shares/" + Teams.segment(share) + "/requests",
        null));
    JsonNode r = null;
    if (raw != null && raw.isArray()) {
      for (JsonNode x : raw) {
        if (requestId.equals(x.path("id").asString(""))) {
          r = x;
        }
      }
    }
    if (r == null) {
      throw ProblemException.notFound("No such request", "This request isn't waiting any more.");
    }
    Verified v = verify(s, r);
    if (v.problem() != null) {
      throw ProblemException.conflict("Can't approve", v.problem());
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    String catalogHash = null;
    if (s.mode().equals("remote")) {
      catalogHash = catalogs.current(s, s.shareVersion()).map(Catalogs.Catalog::hash).orElseThrow(() ->
          ProblemException.conflict("Endpoint unavailable", "“" + s.title() + "” can't be shared right now: its "
              + "endpoint is gone or moved to another environment."));
    }
    ObjectNode body = TeamsJson.object().put("share", s.id()).put("request", requestId)
        .put("recipientDevice", v.device()).put("recipientAccount", v.identity().accountKey())
        .put("mode", s.mode()).put("version", s.shareVersion()).put("expiresAt", s.expiresAt().getEpochSecond());
    if (catalogHash != null) {
      body.put("catalogHash", catalogHash);
    }
    Statements.Statement approval = Statements.sign(accounts.key(), Statements.Type.APPROVAL, s.orgId(), s.teamId(),
        body, now, random);
    JsonNode grant = Teams.service(() -> accounts.call("POST", "/v1/requests/" + Teams.segment(requestId)
        + "/approval", TeamsJson.object().put("approval", approval.jws())));
    String grantId = grant == null ? "" : grant.path("id").asString("");
    if (!TeamsJson.isId(grantId)) {
      throw ProblemException.conflict("Team Service", "The Team Service sent no grant id.");
    }
    VerifiedIdentity who = v.identity();
    TeamGrantEntity row = store.save(new TeamGrantEntity(grantId, s.id(), "source", s.mode(), s.orgId(), s.env(),
        s.title(), who.accountKey(), v.device(), who.name(), who.email() != null ? who.email() : who.username(),
        v.external(), requestId, approval.jws(), catalogHash, s.shareVersion(), s.expiresAt(), now));
    return grant(row);
  }

  /** Declines a request; the requester is told. */
  public void deny(String requestId) {
    Teams.service(() -> accounts.call("POST", "/v1/requests/" + Teams.segment(requestId) + "/denial",
        TeamsJson.object()));
  }

  /** Revokes a whole share: every grant ends at once, live sessions close, pending approvals are rejected. */
  public void revoke(String share) {
    TeamShareEntity s = share(share);
    sign(s, null, "revoked by the source");
    s.state("revoked");
    store.save(s);
    store.grantsOf(s.id()).forEach(g -> end(s, g));
  }

  /** Revokes one grant of a share. */
  public void revokeGrant(String grantId) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "source".equals(x.role())).orElseThrow(() ->
        ProblemException.notFound("No such grant", "This grant isn't known here."));
    TeamShareEntity s = share(g.shareId());
    sign(s, g.id(), "revoked by the source");
    end(s, g);
  }

  /** Pauses a share (calls are refused until it resumes) or resumes it. */
  public Share pause(String share, boolean paused) {
    TeamShareEntity s = share(share);
    if ("revoked".equals(s.state())) {
      throw ProblemException.conflict("Revoked", "This share was revoked.");
    }
    s.state(paused ? "paused" : "active");
    TeamShareEntity saved = store.save(s);
    if (paused) {
      store.grantsOf(s.id()).forEach(g -> sessions.closeAll(g.id(), "Paused by the person who shared it"));
    }
    return view(saved);
  }

  /**
   * Opens access through this computer for a grant of an "ask me each time" share: for {@code duration}, or until
   * revoked when it is {@code null}.
   */
  public Grant allowWindow(String grantId, Duration duration) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "source".equals(x.role()) && store.usable(x))
        .orElseThrow(() -> ProblemException.notFound("No such grant", "This grant isn't live here."));
    Instant until = duration == null ? null : clock.instant().plus(duration).truncatedTo(ChronoUnit.SECONDS);
    g.window(true, until);
    ingress.windowDecided(g.id());
    return grant(store.save(g));
  }

  /** Declines a window request, or closes an open window. */
  public Grant closeWindow(String grantId) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "source".equals(x.role())).orElseThrow(() ->
        ProblemException.notFound("No such grant", "This grant isn't known here."));
    g.window(false, null);
    ingress.windowDecided(g.id());
    TeamGrantEntity saved = store.save(g);
    sessions.closeAll(g.id(), "Access through this computer was closed");
    return grant(saved);
  }

  /** Teammates of "ask me each time" shares waiting for the host to open access, oldest first. */
  public List<WindowRequest> windowRequests() {
    List<WindowRequest> out = new ArrayList<>();
    ingress.windowRequests().forEach((grantId, at) -> store.grant(grantId).ifPresent(g -> out.add(new WindowRequest(
        g.id(), g.shareId(), g.title(), g.counterpartName() != null ? g.counterpartName() : g.counterpartEmail(),
        at))));
    out.sort(java.util.Comparator.comparing(WindowRequest::at));
    return out;
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  private record Verified(VerifiedIdentity identity, String device, boolean external, boolean newDevice,
      String problem) {}

  private Request request(TeamShareEntity s, JsonNode r) {
    String id = r.path("id").asString("");
    try {
      Verified v = verify(s, r);
      VerifiedIdentity who = v.identity();
      return new Request(id, s.id(), who.name(), who.email() != null ? who.email() : who.username(),
          who.organization(), who.provider(), v.external(), v.newDevice(), v.device(),
          SecurityCode.of(accounts.key().id(), v.device()), r.path("state").asString(""), v.problem());
    } catch (ProtocolException | IllegalArgumentException e) {
      return new Request(id, s.id(), null, null, null, null, true, false, null, null, r.path("state").asString(""),
          "This request doesn't verify: " + e.getMessage());
    }
  }

  /** The request's certificate and statement, checked here; {@code problem} says why it can't be approved. */
  private Verified verify(TeamShareEntity s, JsonNode r) {
    String requestId = r.path("id").asString("");
    DeviceCertificates.Certificate certificate = DeviceCertificates.Certificate.fromJson(r.get("certificate"));
    TeamPins.Pinned pinned = pins.verify(certificate, new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT,
        requestId, ACCEPT_MAX_AGE));
    Statements.Statement request = Statements.verify(r.path("request").asString(""),
        Statements.Type.ACCESS_REQUEST, device -> device.equals(pinned.deviceId()) ? pinned.key() : null);
    ObjectNode p = request.payload();
    if (!s.id().equals(p.path("share").asString("")) || !requestId.equals(p.path("request").asString(""))
        || !s.orgId().equals(request.org())) {
      throw new ProtocolException("wrong-context", "The request names another share");
    }
    String address = p.path("address").asString("");
    String own = accounts.current().map(TeamAccounts.Account::organization).orElse(null);
    VerifiedIdentity who = pinned.identity();
    VerifiedIdentity.Relation relation = who.relationTo(address, own);
    String problem = null;
    if (relation == VerifiedIdentity.Relation.NO_MATCH) {
      problem = "The identity provider doesn't vouch for " + address + " as this person's address.";
    } else if (!invited(s, address, relation == VerifiedIdentity.Relation.EXTERNAL)) {
      problem = relation == VerifiedIdentity.Relation.EXTERNAL
          ? address + " is outside your organization, and this share didn't invite them as external."
          : address + " wasn't invited to this share.";
    } else if (relation == VerifiedIdentity.Relation.EXTERNAL && s.env().equals("prod")) {
      problem = "Production endpoints aren't shared with people outside your organization.";
    }
    return new Verified(who, pinned.deviceId(), relation != VerifiedIdentity.Relation.INTERNAL, pinned.newDevice(),
        problem);
  }

  /** Whether this home's own signed offer invites {@code address}, as external when {@code external}. */
  private boolean invited(TeamShareEntity s, String address, boolean external) {
    Statements.Statement offer = Statements.verify(s.offerJws(), Statements.Type.OFFER,
        device -> device.equals(accounts.key().id()) ? accounts.key().publicKey() : null);
    for (JsonNode i : offer.payload().path("invitees")) {
      if (Addresses.same(i.path("address").asString(""), address)) {
        return !external || i.path("external").asBoolean(false);
      }
    }
    return false;
  }

  private List<ShareStore.Pair> pairs(EndpointSnapshot endpoint, List<Offered> offered, String env) {
    if (offered == null || offered.isEmpty()) {
      throw ProblemException.unprocessable("Tools needed", "Choose the tools teammates may call.", "/tools");
    }
    List<ShareStore.Pair> out = new ArrayList<>();
    for (Offered o : offered) {
      Optional<EndpointSnapshot.Pair> p = endpoint.pairs().stream().filter(x -> x.connectionName()
          .equals(o.connection()) && x.tool().name().equals(o.tool()) && x.on()).findFirst();
      if (p.isEmpty()) {
        throw ProblemException.unprocessable("Not on this endpoint", o.tool() + " of " + o.connection()
            + " isn't on in " + endpoint.slug() + ".", "/tools");
      }
      Mode ceiling;
      try {
        ceiling = Mode.valueOf(o.ceiling() == null ? "APPROVAL" : o.ceiling());
      } catch (IllegalArgumentException e) {
        throw ProblemException.unprocessable("Unknown mode", "A shared tool runs Read only, with Approval, or with "
            + "Bypass outside production.", "/tools");
      }
      if (ceiling == Mode.OFF || (ceiling == Mode.BYPASS && env.equals("prod"))) {
        throw ProblemException.unprocessable("Not for teammates", "In production, teammates' changes always wait "
            + "for your approval.", "/tools");
      }
      out.add(new ShareStore.Pair(p.get().config().id(), o.tool(), ceiling));
    }
    return out;
  }

  private void sign(TeamShareEntity s, String grantId, String reason) {
    ObjectNode body = TeamsJson.object().put("share", s.id()).put("reason", reason);
    if (grantId != null) {
      body.put("grant", grantId);
    }
    Statements.Statement revocation = Statements.sign(accounts.key(), Statements.Type.REVOCATION, s.orgId(),
        s.teamId(), body, clock.instant(), random);
    try {
      accounts.call("POST", "/v1/revocations", TeamsJson.object().put("revocation", revocation.jws()));
    } catch (RuntimeException e) {
      // The host enforces its own revocation at once; the Team Service hears of it on the next try.
    }
  }

  private void end(TeamShareEntity s, TeamGrantEntity g) {
    if (!"revoked".equals(g.state())) {
      g.revoked(clock.instant().truncatedTo(ChronoUnit.SECONDS));
      store.save(g);
    }
    sessions.closeAll(g.id(), "“" + s.title() + "” is no longer shared with you");
    String slug = s.endpointId() == null ? null : snapshots.get(s.endpointId()).map(EndpointSnapshot::slug)
        .orElse(null);
    publisher.publishEvent(new PrincipalRevoked(Caller.Kind.TEAM_PEER, g.id(), s.endpointId(), slug));
  }

  private TeamShareEntity share(String id) {
    return store.share(id).orElseThrow(() -> ProblemException.notFound("No such share",
        "This share isn't offered from this computer."));
  }

  private Share view(TeamShareEntity s) {
    return new Share(s.id(), s.orgId(), s.teamId(), s.endpointId(), s.mode(), s.env(), s.title(), s.access(),
        s.updates(), s.state(), s.expiresAt(), s.shareVersion(), store.grantsOf(s.id()).stream()
            .map(this::grant).toList());
  }

  private Grant grant(TeamGrantEntity g) {
    return new Grant(g.id(), g.shareId(), g.counterpartName(), g.counterpartEmail(), g.external(), g.state(),
        g.expiresAt(), g.windowOpen(), g.windowUntil(), sessions.open(g.id()));
  }

  private byte[] randomBytes(int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }
}
