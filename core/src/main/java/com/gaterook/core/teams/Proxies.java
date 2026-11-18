package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.persistence.TeamProxyEntity;
import com.gaterook.core.teams.internal.persistence.TeamProxyRepository;
import com.gaterook.core.platform.RowMac;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Proxies of an organization (docs/teams.md §6): an admin designates a member as a relay (it carries other members'
 * end-to-end encrypted sessions when they can't reach each other) or a serving proxy (it serves shares that opt in),
 * and the member accepts on their own device. Both are statements signed by devices: this home checks the admin's
 * device certificate against the identity provider's keys before it accepts, and keeps the role under a row MAC.
 */
@Service
public class Proxies {

  private static final Logger log = LoggerFactory.getLogger(Proxies.class);

  /** A proxy of an organization as the Team Service lists it. */
  public record Proxy(String account, String name, String email, String device, List<String> roles, String team,
      String state, boolean online, Instant until) {}

  /** A role this home accepted. */
  public record Role(String org, List<String> roles, String team, String state, Instant until) {}

  /**
   * The designation waiting for the signed-in person in an organization, as this home verified it.
   *
   * @param hash              the SHA-256 of the signed designation: what an acceptance is bound to
   * @param admin             the address the identity provider vouches for of the person whose device signed it;
   *                          {@code null} when it vouches for none
   * @param adminOrganization that person's own Workspace domain or Entra tenant, or {@code null}
   * @param certificate       the SHA-256 of the admin's device certificate as it verified: an acceptance pins the
   *                          device with exactly that certificate
   */
  public record Designation(String hash, String org, List<String> roles, String team, Instant until, String admin,
      String adminOrganization, String certificate) {}

  /** A designation that verified, who signed it, and the certificate that says so. */
  private record Waiting(Statements.Statement statement, VerifiedIdentity admin,
      DeviceCertificates.Certificate enroll, String certificate) {}

  /** A session this home relays right now. */
  public record Relayed(String session, String org, long bytes, Instant since) {}

  static final String TABLE = "team_proxy";
  private static final Set<String> ROLES = Set.of("relay", "serve");
  private static final java.time.Duration ADMIN_CERTIFICATE_AGE = java.time.Duration.ofDays(365);
  /** How long a role holds when the admin names no end, and the longest it may: the admin renews it. */
  private static final java.time.Duration ROLE_LASTS = java.time.Duration.ofDays(365);

  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final TeamProxyRepository repository;
  private final RowMac rowMac;
  private final PeerSessions sessions;
  private final com.gaterook.core.teams.internal.TeamWrites writes;
  private final Organizations orgs;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final java.util.concurrent.atomic.AtomicBoolean rechecking = new java.util.concurrent.atomic.AtomicBoolean();

  public Proxies(TeamAccounts accounts, TeamPins pins, TeamProxyRepository repository, RowMac rowMac,
      PeerSessions sessions, com.gaterook.core.teams.internal.TeamWrites writes, Organizations orgs,
      com.gaterook.core.teams.internal.TeamEvents events, Clock clock) {
    this.writes = writes;
    // A role an admin withdrew, replaced or gave another computer stops here when the service says something changed,
    // and when the channel comes back after a gap.
    for (String type : List.of("proxy.changed", "proxy.designated", "member.changed")) {
      events.on(type, data -> recheckSoon());
    }
    events.onConnected(this::recheckSoon);
    this.orgs = orgs;
    // A relayed session lasts only while its role does: the sessions' sweeper asks here.
    sessions.relaysWhile(this::relays);
    this.accounts = accounts;
    this.pins = pins;
    this.repository = repository;
    this.rowMac = rowMac;
    this.sessions = sessions;
    this.clock = clock;
  }

  /** The proxies of {@code org}, designated or active. */
  public List<Proxy> list(String org) {
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/proxies", null));
    List<Proxy> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      for (JsonNode p : list) {
        List<String> roles = new ArrayList<>();
        p.path("roles").forEach(r -> roles.add(r.asString("")));
        out.add(new Proxy(p.path("account").path("id").asString(""), p.path("account").path("name").asString(""),
            p.path("account").path("email").asString(""), p.path("device").asString(null), roles,
            p.path("team").asString(null), p.path("state").asString(""), p.path("online").asBoolean(false),
            time(p.path("until").asString(""))));
      }
    }
    return out;
  }

  /** An admin makes member {@code account} a proxy with {@code roles}, for the organization or one team. */
  public void designate(String org, String account, List<String> roles, String team, Instant until) {
    if (roles == null || roles.isEmpty() || !ROLES.containsAll(roles)) {
      throw ProblemException.unprocessable("Relay or serve", "A proxy relays sessions, serves shares, or both.",
          "/roles");
    }
    if (!accounts.active()) {
      throw ProblemException.conflict("Signed out", "Sign in to GateRook Teams first.");
    }
    if (org == null || !TeamsJson.isId(org) || (team != null && !TeamsJson.isId(team))) {
      throw ProblemException.notFound("Not found", "There is no such organization or team.");
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Instant ends = until == null ? now.plus(ROLE_LASTS) : until.truncatedTo(ChronoUnit.SECONDS);
    if (!ends.isAfter(now) || ends.isAfter(now.plus(ROLE_LASTS))) {
      throw ProblemException.unprocessable("Until when", "A proxy role ends after now and within a year.",
          "/until");
    }
    ArrayNode r = TeamsJson.MAPPER.createArrayNode();
    roles.stream().distinct().sorted().forEach(r::add);
    // The statement names the member by the identity provider's key: their own computer compares it with the
    // account it signed in as, which the Team Service's id for them can't prove.
    ObjectNode body = TeamsJson.object().put("account", orgs.memberKey(org, account));
    body.set("roles", r);
    body.put("until", ends.getEpochSecond());
    Statements.Statement designation = Statements.sign(accounts.key(), Statements.Type.PROXY_DESIGNATION,
        Teams.segment(org), team == null ? null : Teams.segment(team), body, now, random);
    try {
      accounts.call("PUT", "/v1/orgs/" + Teams.segment(org) + "/proxies/" + Teams.segment(account),
          TeamsJson.object().put("designation", designation.jws()));
    } catch (com.gaterook.core.teams.internal.TeamServiceClient.Failure f) {
      // An organization whose policy allows no relays still has hosts: they serve without relaying.
      if ("policy-forbids".equals(f.code()) && roles.contains("relay") && roles.contains("serve")) {
        designate(org, account, List.of("serve"), team, until);
        return;
      }
      throw Teams.problem(f);
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
  }

  /** An admin withdraws a member's proxy role, or the member stops being one. */
  public void withdraw(String org, String account) {
    Teams.service(() -> accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org) + "/proxies/"
        + Teams.segment(account), null));
    String me = accounts.current().map(TeamAccounts.Account::accountId).orElse("");
    if (me.equals(account)) {
      stopLocally(org);
    }
  }

  /**
   * The designation an admin of {@code org} made for the signed-in person, verified: the admin's device certificate
   * against its identity provider, and the statement against that device. Looking pins nobody.
   *
   * @throws ProblemException when there is none, or it doesn't verify
   */
  public Designation designation(String org) {
    Waiting w = waiting(org);
    Statements.Statement d = w.statement();
    List<String> roles = new ArrayList<>();
    d.payload().path("roles").forEach(r -> roles.add(r.asString("")));
    Instant until = d.payload().has("until") ? Instant.ofEpochSecond(d.payload().get("until").asLong()) : null;
    VerifiedIdentity admin = w.admin();
    // Only an address the identity provider vouches for is shown: a display name is whatever its owner typed.
    String who = admin.email() != null && admin.vouchesFor(admin.email()) ? admin.email()
        : admin.username() != null && admin.vouchesFor(admin.username()) ? admin.username() : null;
    return new Designation(hash(d.jws()), org, List.copyOf(roles), d.team(), until, who, admin.ownOrganization(),
        w.certificate());
  }

  private static String hash(String jws) {
    return com.gaterook.teams.protocol.B64.encode(com.gaterook.teams.protocol.Hashes.sha256(jws));
  }

  /** The designation waiting for the signed-in person, checked; nothing is pinned. */
  private Waiting waiting(String org) {
    TeamAccounts.Account account = accounts.current().orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to GateRook Teams first."));
    String me = account.accountId();
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/proxies", null));
    JsonNode mine = null;
    if (list != null && list.isArray()) {
      for (JsonNode p : list) {
        if (me.equals(p.path("account").path("id").asString(""))) {
          mine = p;
        }
      }
    }
    // Only a designation nobody answered yet waits: an accepted or withdrawn one asks for nothing.
    if (mine == null || !mine.path("designation").isString()
        || !"designated".equals(mine.path("state").asString("designated"))) {
      throw ProblemException.notFound("Nothing to accept", "No admin asked this computer to be a proxy.");
    }
    Waiting waiting;
    try {
      waiting = verifyDesignation(mine.get("designation").asString(), org, account.accountKey());
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "The designation doesn't verify: " + e.getMessage());
    }
    Statements.Statement designation = waiting.statement();
    if (designation.payload().has("until")
        && !clock.instant().isBefore(Instant.ofEpochSecond(designation.payload().get("until").asLong()))) {
      throw ProblemException.conflict("Expired", "This designation has ended. Ask the admin for a new one.");
    }
    return waiting;
  }

  /**
   * The signed-in person accepts the designation waiting for them in {@code org}: this home verifies the admin's
   * device and statement, pins that device, signs its acceptance, and keeps the role. The desktop asks for the
   * person's user verification before it calls this.
   *
   * @param designationHash the designation the person was shown ({@link Designation#hash}): the acceptance is for
   *                        exactly those signed bytes, whatever else carries the same id
   * @param certificateHash the admin's device certificate the person was shown the address of
   *                        ({@link Designation#certificate}): exactly that certificate is pinned
   * @throws ProblemException 409 when another designation waits now, or the admin's device answers with another
   *                          certificate
   */
  public Role accept(String org, String designationHash, String certificateHash) {
    // Read once: what is compared with what the person confirmed is what gets pinned and accepted.
    Waiting w = waiting(org);
    Statements.Statement designation = w.statement();
    if (designationHash == null || !designationHash.equals(hash(designation.jws())) || certificateHash == null
        || !certificateHash.equals(w.certificate())) {
      throw ProblemException.conflict("Changed meanwhile", "The request to be a proxy changed while you were "
          + "confirming it. Look at it again, then accept.");
    }
    try {
      TeamPins.Pinned pinned = pins.verify(w.enroll(), expectedAdmin());
      if (!certificateHash.equals(pinned.certificateHash()) || !pinned.deviceId().equals(designation.signer())) {
        throw new ProtocolException("changed", "The admin's device certificate changed");
      }
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "The admin's device doesn't verify: " + e.getMessage());
    }
    TeamAccounts.Account account = accounts.current().orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to GateRook Teams first."));
    String me = account.accountId();
    List<String> roles = new ArrayList<>();
    designation.payload().path("roles").forEach(r -> roles.add(r.asString("")));
    // The acceptance names the designation, the person by the identity provider's key, and the one computer that
    // takes the role: the device that signs it.
    ObjectNode body = TeamsJson.object().put("account", account.accountKey())
        .put("designation", designation.id()).put("device", accounts.key().id());
    Statements.Statement acceptance = Statements.sign(accounts.key(), Statements.Type.PROXY_ACCEPTANCE, org,
        designation.team(), body, clock.instant(), random);
    Teams.service(() -> accounts.call("POST", "/v1/orgs/" + Teams.segment(org) + "/proxies/" + Teams.segment(me)
        + "/acceptance", TeamsJson.object().put("acceptance", acceptance.jws())));
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Instant until = designation.payload().has("until")
        ? Instant.ofEpochSecond(designation.payload().get("until").asLong()) : null;
    TeamProxyEntity row = repository.findById(org).orElse(null);
    if (row == null) {
      row = new TeamProxyEntity(org, String.join(",", roles), designation.team(), designation.jws(),
          acceptance.jws(), until, now);
    } else {
      row.renew(String.join(",", roles), designation.team(), designation.jws(), acceptance.jws(), until, now);
    }
    save(row);
    return role(row);
  }

  /** The roles this home accepted with the device key it has now; another account's roles aren't this one's. */
  public List<Role> roles() {
    String device = accounts.current().isPresent() ? deviceId() : null;
    return repository.findAll().stream().filter(this::verified)
        .filter(r -> device != null && device.equals(signer(r.acceptanceJws()))).map(this::role).toList();
  }

  private String deviceId() {
    try {
      return accounts.key().id();
    } catch (RuntimeException e) {
      return null;
    }
  }

  /**
   * Whether this computer hosts {@code team} of {@code org} ({@code null}: the whole organization) now: it accepted a
   * designation with the serve role there, for the whole organization or for that team, that hasn't ended.
   */
  public boolean hosts(String org, String team) {
    return active(org).filter(r -> List.of(r.roles().split(",")).contains("serve"))
        .filter(r -> r.teamId() == null || r.teamId().equals(team)).isPresent();
  }

  /** Reads again, off the caller's thread, whether the roles this computer holds still stand. */
  private void recheckSoon() {
    if (!rechecking.compareAndSet(false, true)) {
      return;
    }
    Thread.ofVirtual().name("proxy-recheck").start(() -> {
      try {
        recheck();
      } catch (RuntimeException e) {
        log.debug("The roles of this computer weren't read again: {}", e.toString());
      } finally {
        rechecking.set(false);
      }
    });
  }

  /**
   * Whether the roles this computer holds still stand at the Team Service (docs/teams.md §6): one the service lists no
   * longer as active for this account, or lists with another designation or another computer, stops here, and with it
   * whatever this computer serves under it. A list that can't be read leaves the role as it is.
   */
  void recheck() {
    if (!accounts.active()) {
      return;
    }
    String me = accounts.current().map(TeamAccounts.Account::accountId).orElse(null);
    String device = deviceId();
    if (me == null || device == null) {
      return;
    }
    for (TeamProxyEntity r : repository.findAll()) {
      if (!verified(r) || !"active".equals(r.state()) || !device.equals(signer(r.acceptanceJws()))) {
        continue;
      }
      JsonNode list;
      try {
        list = accounts.call("GET", "/v1/orgs/" + Teams.segment(r.orgId()) + "/proxies", null);
      } catch (RuntimeException e) {
        continue;
      }
      boolean stands = false;
      if (list != null && list.isArray()) {
        for (JsonNode p : list) {
          stands |= me.equals(p.path("account").path("id").asString("")) && "active".equals(p.path("state")
              .asString("")) && r.designationJws().equals(p.path("designation").asString(""))
              && device.equals(p.path("device").asString(""));
        }
      }
      if (!stands) {
        log.info("The proxy role of this computer in {} ended at the Team Service; it stops here", r.orgId());
        stopLocally(r.orgId());
      }
    }
  }

  /** Whether this home relays sessions for {@code org} right now. */
  public boolean relays(String org) {
    return active(org).filter(r -> List.of(r.roles().split(",")).contains("relay")).isPresent();
  }

  /**
   * Relays session {@code session} between two members of {@code org}, when this home accepted the relay role there.
   *
   * @throws ProblemException 409 when it didn't, or the role ended
   */
  public com.gaterook.core.teams.internal.PeerRelay relay(String session, String org,
      com.gaterook.core.teams.internal.PeerLink a, com.gaterook.core.teams.internal.PeerLink b) {
    if (!relays(org)) {
      throw ProblemException.conflict("Not a relay", "This computer doesn't relay sessions for that organization.");
    }
    return sessions.startRelay(session, org, a, b);
  }

  /** The sessions this home relays. */
  public List<Relayed> relayed() {
    return sessions.relays().stream().filter(r -> r.open()).map(r -> new Relayed(r.session(), r.org(), r.carried(),
        r.since())).toList();
  }

  /** Stops relaying and serving for {@code org} on this computer. */
  public void stop(String org) {
    String me = accounts.current().map(TeamAccounts.Account::accountId).orElse(null);
    if (me != null) {
      try {
        accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org) + "/proxies/" + Teams.segment(me), null);
      } catch (RuntimeException e) {
        // This computer stops either way; the Team Service hears of it later.
      }
    }
    stopLocally(org);
  }

  private void stopLocally(String org) {
    // Only a row this home wrote is stopped and signed again: one changed outside is left as it is, unused.
    repository.findById(org).filter(this::verified).ifPresent(r -> {
      r.stop();
      save(r);
    });
    sessions.closeRelays(org, "This computer stopped relaying for the organization");
  }

  /** A role counts while this home is signed in with the device key that accepted it, and it hasn't ended. */
  private Optional<TeamProxyEntity> active(String org) {
    if (!accounts.active()) {
      return Optional.empty();
    }
    Instant now = clock.instant();
    String device = accounts.key().id();
    return repository.findById(org).filter(this::verified).filter(r -> "active".equals(r.state()))
        .filter(r -> r.until() == null || now.isBefore(r.until()))
        .filter(r -> device.equals(signer(r.acceptanceJws())));
  }

  private static String signer(String jws) {
    try {
      return com.gaterook.teams.protocol.Jws.parse(jws, Statements.MAX_CHARS).kid();
    } catch (RuntimeException e) {
      return null;
    }
  }

  /** An admin's device certificate is good for a designation for a year: see {@link #ADMIN_CERTIFICATE_AGE}. */
  private static DeviceCertificates.Expectation expectedAdmin() {
    return new DeviceCertificates.Expectation(Cic.Purpose.ENROLL, null, ADMIN_CERTIFICATE_AGE);
  }

  /**
   * The designation's signer is a device whose enroll certificate verifies against its identity provider, and the
   * designation names the account this home is signed in as ({@code myKey}, the identity provider's key).
   */
  private Waiting verifyDesignation(String jws, String org, String myKey) {
    String signer = com.gaterook.teams.protocol.Jws.parse(jws, Statements.MAX_CHARS).kid();
    JsonNode certificates = Teams.service(() -> accounts.call("GET", "/v1/devices/" + Teams.segment(signer)
        + "/certificates", null));
    if (certificates == null || !certificates.path("enroll").isObject()) {
      throw new ProtocolException("malformed", "The admin's device has no certificate");
    }
    DeviceCertificates.Certificate enroll = DeviceCertificates.Certificate.fromJson(certificates.get("enroll"));
    // An admin's device certificate is good for a designation for a year: an account its provider closed long ago
    // doesn't keep handing out roles.
    TeamPins.Pinned admin = pins.check(enroll, expectedAdmin());
    if (!admin.deviceId().equals(signer)) {
      throw new ProtocolException("wrong-signer", "The certificate is another device's");
    }
    Statements.Statement s = Statements.verify(jws, Statements.Type.PROXY_DESIGNATION,
        device -> device.equals(admin.deviceId()) ? admin.key() : null, Set.of("account", "roles", "until", "device"),
        clock.instant());
    if (!org.equals(s.org()) || myKey == null || !myKey.equals(s.payload().path("account").asString(""))) {
      throw new ProtocolException("wrong-context", "The designation is for another organization or person");
    }
    // An admin may name one computer of the person: then only that one takes the role.
    JsonNode named = s.payload().get("device");
    if (named != null && !(named.isString() && named.stringValue().equals(accounts.key().id()))) {
      throw new ProtocolException("wrong-context", "The designation is for another computer of this account");
    }
    if (!s.payload().path("roles").isArray() || s.payload().path("roles").isEmpty()) {
      throw new ProtocolException("malformed", "The designation names no role");
    }
    for (JsonNode r : s.payload().path("roles")) {
      if (!ROLES.contains(r.asString(""))) {
        throw new ProtocolException("malformed", "The designation names an unknown role");
      }
    }
    return new Waiting(s, admin.identity(), enroll, admin.certificateHash());
  }

  private void save(TeamProxyEntity row) {
    writes.run(() -> {
      TeamProxyEntity saved = repository.saveAndFlush(row);
      saved.mac(rowMac.sign(TABLE, saved.orgId(), saved.version(), fields(saved)));
      repository.saveAndFlush(saved);
    });
  }

  private boolean verified(TeamProxyEntity r) {
    return rowMac.verify(TABLE, r.orgId(), r.version(), fields(r), r.mac());
  }

  private ObjectNode fields(TeamProxyEntity r) {
    ObjectNode f = rowMac.fields();
    f.put("roles", r.roles());
    f.put("teamId", r.teamId());
    f.put("designationJws", r.designationJws());
    f.put("acceptanceJws", r.acceptanceJws());
    f.put("state", r.state());
    f.put("until", r.until() == null ? null : r.until().getEpochSecond());
    f.put("acceptedAt", r.acceptedAt().getEpochSecond());
    return f;
  }

  private Role role(TeamProxyEntity r) {
    return new Role(r.orgId(), List.of(r.roles().split(",")), r.teamId(), r.state(), r.until());
  }

  private static Instant time(String s) {
    try {
      return s == null || s.isEmpty() ? null : Instant.parse(s);
    } catch (DateTimeParseException e) {
      return null;
    }
  }
}
