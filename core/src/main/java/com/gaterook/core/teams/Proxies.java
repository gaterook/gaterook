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

  /** A proxy of an organization as the Team Service lists it. */
  public record Proxy(String account, String name, String email, String device, List<String> roles, String team,
      String state, boolean online, Instant until) {}

  /** A role this home accepted. */
  public record Role(String org, List<String> roles, String team, String state, Instant until) {}

  /**
   * The designation waiting for the signed-in person in an organization, as this home verified it.
   *
   * @param id    the designation statement's id
   * @param admin the address the identity provider vouches for of the admin whose device signed it, or their name
   */
  public record Designation(String id, String org, List<String> roles, String team, Instant until, String admin) {}

  /** A designation that verified, and who signed it. */
  private record Waiting(Statements.Statement statement, VerifiedIdentity admin) {}

  /** A session this home relays right now. */
  public record Relayed(String session, String org, long bytes, Instant since) {}

  static final String TABLE = "team_proxy";
  private static final Set<String> ROLES = Set.of("relay", "serve");

  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final TeamProxyRepository repository;
  private final RowMac rowMac;
  private final PeerSessions sessions;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public Proxies(TeamAccounts accounts, TeamPins pins, TeamProxyRepository repository, RowMac rowMac,
      PeerSessions sessions, Clock clock) {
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
    ArrayNode r = TeamsJson.MAPPER.createArrayNode();
    roles.stream().distinct().sorted().forEach(r::add);
    ObjectNode body = TeamsJson.object().put("account", Teams.segment(account));
    body.set("roles", r);
    if (until != null) {
      body.put("until", until.getEpochSecond());
    }
    Statements.Statement designation = Statements.sign(accounts.key(), Statements.Type.PROXY_DESIGNATION,
        Teams.segment(org), team == null ? null : Teams.segment(team), body, clock.instant(), random);
    Teams.service(() -> accounts.call("PUT", "/v1/orgs/" + Teams.segment(org) + "/proxies/" + Teams.segment(account),
        TeamsJson.object().put("designation", designation.jws())));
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
    Waiting w = waiting(org, false);
    Statements.Statement d = w.statement();
    List<String> roles = new ArrayList<>();
    d.payload().path("roles").forEach(r -> roles.add(r.asString("")));
    Instant until = d.payload().has("until") ? Instant.ofEpochSecond(d.payload().get("until").asLong()) : null;
    VerifiedIdentity admin = w.admin();
    String who = admin.email() != null && admin.emailVerified() ? admin.email()
        : admin.username() != null ? admin.username() : admin.name();
    return new Designation(d.id(), org, List.copyOf(roles), d.team(), until, who);
  }

  private Waiting waiting(String org, boolean pin) {
    String me = accounts.current().map(TeamAccounts.Account::accountId).orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to GateRook Teams first."));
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
      waiting = verifyDesignation(mine.get("designation").asString(), org, me, pin);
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
   * @param designationId the designation the person was shown ({@link Designation#id})
   * @throws ProblemException 409 when another designation waits now
   */
  public Role accept(String org, String designationId) {
    if (designationId == null || !designationId.equals(waiting(org, false).statement().id())) {
      throw ProblemException.conflict("Changed meanwhile", "The request to be a proxy changed while you were "
          + "confirming it. Look at it again, then accept.");
    }
    Statements.Statement designation = waiting(org, true).statement();
    if (!designationId.equals(designation.id())) {
      throw ProblemException.conflict("Changed meanwhile", "The request to be a proxy changed while you were "
          + "confirming it. Look at it again, then accept.");
    }
    String me = accounts.current().map(TeamAccounts.Account::accountId).orElseThrow();
    List<String> roles = new ArrayList<>();
    designation.payload().path("roles").forEach(r -> roles.add(r.asString("")));
    ObjectNode body = TeamsJson.object().put("account", me).put("designation", designation.id());
    body.set("roles", designation.payload().get("roles").deepCopy());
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

  /** The roles this home accepted. */
  public List<Role> roles() {
    return repository.findAll().stream().filter(this::verified).map(this::role).toList();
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
    repository.findById(org).ifPresent(r -> {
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

  /** The designation's signer is a device whose enroll certificate verifies against its identity provider. */
  private Waiting verifyDesignation(String jws, String org, String me, boolean pin) {
    String signer = com.gaterook.teams.protocol.Jws.parse(jws, Statements.MAX_CHARS).kid();
    JsonNode certificates = Teams.service(() -> accounts.call("GET", "/v1/devices/" + Teams.segment(signer)
        + "/certificates", null));
    if (certificates == null || !certificates.path("enroll").isObject()) {
      throw new ProtocolException("malformed", "The admin's device has no certificate");
    }
    DeviceCertificates.Certificate enroll = DeviceCertificates.Certificate.fromJson(certificates.get("enroll"));
    DeviceCertificates.Expectation expected = DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL);
    TeamPins.Pinned admin = pin ? pins.verify(enroll, expected) : pins.check(enroll, expected);
    if (!admin.deviceId().equals(signer)) {
      throw new ProtocolException("wrong-signer", "The certificate is another device's");
    }
    Statements.Statement s = Statements.verify(jws, Statements.Type.PROXY_DESIGNATION,
        device -> device.equals(admin.deviceId()) ? admin.key() : null, Set.of("account", "roles", "until"),
        clock.instant());
    if (!org.equals(s.org()) || !me.equals(s.payload().path("account").asString(""))) {
      throw new ProtocolException("wrong-context", "The designation is for another organization or person");
    }
    if (!s.payload().path("roles").isArray() || s.payload().path("roles").isEmpty()) {
      throw new ProtocolException("malformed", "The designation names no role");
    }
    for (JsonNode r : s.payload().path("roles")) {
      if (!ROLES.contains(r.asString(""))) {
        throw new ProtocolException("malformed", "The designation names an unknown role");
      }
    }
    return new Waiting(s, admin.identity());
  }

  private void save(TeamProxyEntity row) {
    TeamProxyEntity saved = repository.saveAndFlush(row);
    saved.mac(rowMac.sign(TABLE, saved.orgId(), saved.version(), fields(saved)));
    repository.saveAndFlush(saved);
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
