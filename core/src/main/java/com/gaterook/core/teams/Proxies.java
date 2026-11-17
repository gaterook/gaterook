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
   * The signed-in person accepts the designation waiting for them in {@code org}: this home verifies the admin's
   * device and statement, signs its acceptance, and keeps the role.
   */
  public Role accept(String org) {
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
    if (mine == null || !mine.path("designation").isString()) {
      throw ProblemException.notFound("Nothing to accept", "No admin asked this computer to be a proxy.");
    }
    Statements.Statement designation;
    try {
      designation = verifyDesignation(mine.get("designation").asString(), org, me);
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "The designation doesn't verify: " + e.getMessage());
    }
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

  private Optional<TeamProxyEntity> active(String org) {
    Instant now = clock.instant();
    return repository.findById(org).filter(this::verified).filter(r -> "active".equals(r.state()))
        .filter(r -> r.until() == null || now.isBefore(r.until()));
  }

  /** The designation's signer is a device whose enroll certificate verifies against its identity provider. */
  private Statements.Statement verifyDesignation(String jws, String org, String me) {
    String signer = com.gaterook.teams.protocol.Jws.parse(jws, Statements.MAX_CHARS).kid();
    JsonNode certificates = Teams.service(() -> accounts.call("GET", "/v1/devices/" + Teams.segment(signer)
        + "/certificates", null));
    DeviceCertificates.Certificate enroll = DeviceCertificates.Certificate.fromJson(certificates.get("enroll"));
    TeamPins.Pinned admin = pins.verify(enroll, DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL));
    if (!admin.deviceId().equals(signer)) {
      throw new ProtocolException("wrong-signer", "The certificate is another device's");
    }
    Statements.Statement s = Statements.verify(jws, Statements.Type.PROXY_DESIGNATION,
        device -> device.equals(admin.deviceId()) ? admin.key() : null);
    if (!org.equals(s.org()) || !me.equals(s.payload().path("account").asString(""))) {
      throw new ProtocolException("wrong-context", "The designation is for another organization or person");
    }
    for (JsonNode r : s.payload().path("roles")) {
      if (!ROLES.contains(r.asString(""))) {
        throw new ProtocolException("malformed", "The designation names an unknown role");
      }
    }
    return s;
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
