package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamServiceClient;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgOperation.Op;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Hosts and relays of an organization (docs/teams.md §6): an admin designates one computer of a member as a relay
 * (it carries other members' end-to-end encrypted sessions when they can't reach each other), a serving host (it
 * holds what admins give it and serves it to clients), or both, and that computer accepts.
 *
 * <p>Both are operations in the organization's history (docs/teams.md §11): {@code host.designate}, which an
 * admin's computer signs after it verified the certificate of the computer it names, and {@code host.accept}, which
 * only that computer signs. Who hosts, on which computer and until when is read from the history this home verified,
 * so nobody who holds the history, the Team Service included, can take a role with a key of their own.
 */
@Service
public class Proxies {

  private static final Logger log = LoggerFactory.getLogger(Proxies.class);

  /**
   * A host or relay of an organization. {@code account}: the member ({@link Organizations#memberId}); {@code device}:
   * the computer the role is for; {@code state}: {@code designated} (it waits for that computer), {@code active} or
   * {@code ended}; {@code online}: the Team Service's word, shown only.
   */
  public record Proxy(String account, String name, String email, String device, List<String> roles, String team,
      String state, boolean online, Instant until) {}

  /** A role this computer holds. */
  public record Role(String org, List<String> roles, String team, String state, Instant until) {}

  /**
   * The designation that waits for this computer in an organization, from the history this home verified.
   *
   * @param hash              the designation: the id of the operation an acceptance names
   * @param admin             the address the history holds for the admin whose computer signed it
   * @param adminOrganization that admin's own Workspace domain or Entra tenant, or {@code null}
   * @param certificate       unused since designations are entries of the history; always {@code null}
   */
  public record Designation(String hash, String org, List<String> roles, String team, Instant until, String admin,
      String adminOrganization, String certificate) {}

  /** A computer of a member, for the admin who chooses which one takes a role. */
  public record Computer(String id, String name, String platform, Instant lastSeenAt, boolean named,
      boolean admittedFrom) {}

  /** A session this home relays right now. */
  public record Relayed(String session, String org, long bytes, Instant since) {}

  private static final Set<String> ROLES = Set.of("relay", "serve");
  /** How long a role holds when the admin names no end, and the longest it may: the admin renews it. */
  private static final java.time.Duration ROLE_LASTS = java.time.Duration.ofDays(365);

  private final TeamAccounts accounts;
  private final OrgLogs logs;
  private final PeerSessions sessions;
  private final Organizations orgs;
  private final Clock clock;

  public Proxies(TeamAccounts accounts, OrgLogs logs, PeerSessions sessions, Organizations orgs, Clock clock) {
    this.accounts = accounts;
    this.logs = logs;
    this.sessions = sessions;
    this.orgs = orgs;
    this.clock = clock;
    // A relayed session lasts only while its role does: the sessions' sweeper asks here.
    sessions.relaysWhile(this::relays);
  }

  /** The hosts and relays of {@code org}, designated or active, as its history says. */
  public List<Proxy> list(String org) {
    OrgState s = state(org);
    Instant now = clock.instant();
    Map<String, Boolean> online = online(org);
    List<Proxy> out = new ArrayList<>();
    for (OrgState.HostRole r : s.hosts().values()) {
      OrgState.Member m = s.members().get(r.account());
      String address = m == null ? "" : m.address();
      out.add(new Proxy(Organizations.memberId(r.account()), address, address, r.device(), r.roles(), r.team(),
          !r.accepted() ? (now.isBefore(r.until()) ? "designated" : "ended") : r.holds(now) ? "active" : "ended",
          online.getOrDefault(r.account(), false), r.until()));
    }
    return out;
  }

  /** Who is online, as the Team Service says: shown beside a role, never decided on. */
  private Map<String, Boolean> online(String org) {
    Map<String, Boolean> out = new HashMap<>();
    try {
      JsonNode list = accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/proxies", null);
      if (list != null && list.isArray()) {
        for (JsonNode p : list) {
          out.put(p.path("account").path("accountKey").asString(""), p.path("online").asBoolean(false));
        }
      }
    } catch (RuntimeException e) {
      log.debug("Who is online in {} wasn't read: {}", org, e.toString());
    }
    return out;
  }

  /**
   * The computers of member {@code member}, for an admin who makes them a host: the one the history says they were
   * admitted from comes first.
   */
  public List<Computer> computers(String org, String member) {
    OrgState s = state(org);
    String key = orgs.memberKey(org, member);
    OrgState.Member m = s.members().get(key);
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/members/"
        + serviceId(org, key) + "/devices", null));
    List<Computer> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      for (JsonNode d : list) {
        String id = d.path("id").asString("");
        Computer c = new Computer(id, d.path("name").asString(""), d.path("platform").asString(""),
            time(d.path("lastSeenAt").asString("")), s.devices(key, clock.instant()).containsKey(id), id.equals(m.device()));
        if (c.admittedFrom()) {
          out.addFirst(c);
        } else {
          out.add(c);
        }
      }
    }
    return out;
  }

  private String serviceId(String org, String key) {
    JsonNode served = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org), null));
    if (served != null && served.path("members").isArray()) {
      for (JsonNode m : served.get("members")) {
        if (key.equals(m.path("account").path("accountKey").asString(""))) {
          return Teams.segment(m.path("account").path("id").asString(""));
        }
      }
    }
    throw ProblemException.notFound("Not a member", "That person isn't a member of this organization.");
  }

  /**
   * An admin makes one computer of member {@code member} a host or relay, for the organization or one team: this
   * computer verifies that computer's certificate with the identity provider's keys and signs the designation that
   * names it. {@code device}: the computer, or {@code null} for the one they were admitted from.
   */
  public void designate(String org, String member, List<String> roles, String team, Instant until, String device) {
    designate(org, member, roles, team, until, device, null);
  }

  void designate(String org, String member, List<String> roles, String team, Instant until, String device, String expectedHead) {
    if (roles == null || roles.isEmpty() || !ROLES.containsAll(roles)) {
      throw ProblemException.unprocessable("Relay or serve", "A host serves what it is given, relays sessions, or "
          + "both.", "/roles");
    }
    OrgState s = state(org);
    if (expectedHead != null && !expectedHead.equals(s.head())) {
      throw ProblemException.conflict("Membership changed", "Read the current admission before assigning a host.");
    }
    String key = orgs.memberKey(org, member);
    OrgState.Member m = s.members().get(key);
    if (m != null && com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(m.account().provider())) {
      // A host holds credentials admins give and serves clients: never somebody only GateRook's emailed code vouches
      // for (the owner's decision of 2026-11-21).
      throw ProblemException.conflict("Not as a host", m.address() + " signs in with a code GateRook emails, so "
          + "can't be a host or a relay.");
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Instant ends = until == null ? now.plus(ROLE_LASTS) : until.truncatedTo(ChronoUnit.SECONDS);
    if (!ends.isAfter(now) || ends.isAfter(now.plus(ROLE_LASTS))) {
      throw ProblemException.unprocessable("Until when", "A host's role ends after now and within a year.",
          "/until");
    }
    String computer = device == null || device.isBlank() ? m.device() : device;
    if (!OrgOperation.isDeviceId(computer)) {
      throw ProblemException.unprocessable("Which computer", "Choose one of their computers.", "/device");
    }
    Organizations.Verified verified = orgs.verify(Teams.segment(org), key, computer);
    ObjectNode f = TeamsJson.object();
    f.set("account", m.account().toJson());
    if (team != null && !team.isBlank()) {
      f.put("team", Teams.segment(team));
    }
    f.set("device", OrgOperation.device(verified.key()));
    f.put("certificate", verified.certificate());
    ArrayNode r = f.putArray("roles");
    roles.stream().distinct().sorted().forEach(r::add);
    f.put("until", ends.getEpochSecond());
    try {
      logs.atHead(org, s.head(), () -> logs.append(Teams.segment(org), Op.HOST_DESIGNATE, f));
    } catch (TeamServiceClient.Failure failure) {
      // An organization whose policy allows no relays still has hosts: they serve without relaying.
      if ("policy-forbids".equals(failure.code()) && roles.contains("relay") && roles.contains("serve")) {
        designate(org, member, List.of("serve"), team, until, device, expectedHead);
        return;
      }
      throw Teams.problem(failure);
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "What the Team Service answered doesn't verify: "
          + e.getMessage());
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
    if (computer.equals(deviceId())) {
      acceptOwnDesignation(org);
    }
  }

  /** A designation this admin signed for this very device already records their consent. */
  synchronized void acceptOwnDesignation(String org) {
    var me = accounts.current().orElse(null);
    var state = logs.trusted(org).orElse(null);
    if (me == null || state == null || !state.admin(me.accountKey())) return;
    var role = state.hosts().get(me.accountKey());
    String device = accounts.key().id();
    if (role != null && !role.accepted() && role.device().equals(device) && role.designatedBy().equals(device)
        && clock.instant().isBefore(role.until())) {
      change(org, Op.HOST_ACCEPT, TeamsJson.object().put("designation", role.designation()).put("device", device));
    }
  }

  /** An admin ends a member's role, or the member ends their own from a computer the history names as theirs. */
  public void withdraw(String org, String member) {
    OrgState s = state(org);
    String key = orgs.memberKey(org, member);
    String me = accounts.current().map(TeamAccounts.Account::accountKey).orElse("");
    if (key.equals(me) && !s.admin(me)) {
      orgs.named(s, me, "stop hosting");
    }
    ObjectNode f = TeamsJson.object();
    f.set("account", s.members().get(key).account().toJson());
    change(org, Op.HOST_END, f);
  }

  /**
   * The designation that waits for this computer in {@code org}: an admin's computer signed it, it names this very
   * computer, and it hasn't ended. All of that is the history's, which this home verified.
   *
   * @throws ProblemException when nothing waits for this computer
   */
  public Designation designation(String org) {
    OrgState s = logs.trusted(Teams.segment(org)).orElseThrow(() -> ProblemException.notFound("Nothing to accept",
        "No admin asked this computer to be a host."));
    TeamAccounts.Account me = accounts.current().orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to GateRook Teams first."));
    OrgState.HostRole r = s.hosts().get(me.accountKey());
    String device = accounts.key().id();
    if (r == null || r.accepted() || !r.device().equals(device) || r.designatedBy().equals(device) && s.admin(me.accountKey())) {
      throw ProblemException.notFound("Nothing to accept", "No admin asked this computer to be a host.");
    }
    if (!clock.instant().isBefore(r.until())) {
      throw ProblemException.conflict("Expired", "This request has ended. Ask the admin for a new one.");
    }
    // Who asked: the admin whose computer signed, by the address the history holds for them.
    OrgState.Signer root = s.roots().get(r.designatedBy());
    String admin = root != null ? root.address() : s.attested(r.designatedBy(), clock.instant())
        .map(a -> s.members().get(a.account())).map(OrgState.Member::address).orElse(null);
    return new Designation(r.designation(), org, r.roles(), r.team(), r.until(), admin,
        root == null ? null : root.organization(), null);
  }

  /**
   * This computer accepts the designation the person was shown: it signs the acceptance, which the rules take only
   * from the computer the designation names. The desktop asks for the person's user verification before it calls
   * this.
   *
   * @param designation the designation the person was shown ({@link Designation#hash})
   * @throws ProblemException 409 when another designation waits now
   */
  public Role accept(String org, String designation) {
    if (accounts.current().filter(a -> com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(a.provider()))
        .isPresent()) {
      throw ProblemException.conflict("Not as a host", "An account that signs in with a code GateRook emails can't "
          + "be a host or a relay. Ask the admin to choose someone else.");
    }
    Designation waiting = designation(org);
    if (designation == null || !designation.equals(waiting.hash())) {
      throw ProblemException.conflict("Changed meanwhile", "The request to be a host changed while you were "
          + "confirming it. Look at it again, then accept.");
    }
    change(org, Op.HOST_ACCEPT, TeamsJson.object().put("designation", waiting.hash())
        .put("device", accounts.key().id()));
    return roles().stream().filter(r -> r.org().equals(org)).findFirst().orElseThrow(() ->
        ProblemException.conflict("Not confirmed", "The role isn't in the organization's history yet. Look again "
            + "in a moment."));
  }

  /** The roles this computer holds, in the organizations whose history this home trusts. */
  public List<Role> roles() {
    String device = deviceId();
    List<Role> out = new ArrayList<>();
    if (device == null) {
      return out;
    }
    Instant now = clock.instant();
    for (OrgLogs.Followed f : logs.followed()) {
      if (!f.trusted()) {
        continue;
      }
      for (OrgState.HostRole r : f.state().hosts().values()) {
        if (r.accepted() && r.device().equals(device)) {
          out.add(new Role(f.org(), r.roles(), r.team(), r.holds(now) ? "active" : "stopped", r.until()));
        }
      }
    }
    return out;
  }

  /**
   * Whether this computer hosts {@code team} of {@code org} ({@code null}: the whole organization) now: the history
   * says it accepted a designation with the serve role there, for the whole organization or for that team, that
   * hasn't ended.
   */
  public boolean hosts(String org, String team) {
    return held(org).filter(r -> r.serves(clock.instant())).filter(r -> r.team() == null || r.team().equals(team))
        .isPresent();
  }

  /** Whether this home relays sessions for {@code org} right now. */
  public boolean relays(String org) {
    return held(org).filter(r -> r.relays(clock.instant())).isPresent();
  }

  /** The role this computer holds in {@code org} now, by the history this home trusts. */
  private Optional<OrgState.HostRole> held(String org) {
    String device = deviceId();
    if (device == null || !accounts.active()) {
      return Optional.empty();
    }
    return logs.trusted(org).flatMap(s -> s.heldBy(device, clock.instant()));
  }

  /** A role that ended in the history stops here at once: what this computer relayed for it is closed. */
  @EventListener
  public void onOrgChanged(OrgLogs.Changed e) {
    String device = deviceId();
    if (device == null || e.before() == null) {
      return;
    }
    Instant now = clock.instant();
    boolean relayed = e.before().heldBy(device, now).filter(r -> r.relays(now)).isPresent();
    boolean relays = e.problem() == null && e.after() != null
        && e.after().heldBy(device, now).filter(r -> r.relays(now)).isPresent();
    if (relayed && !relays) {
      log.info("This computer's relay role in {} ended; it stops relaying", e.org());
      sessions.closeRelays(e.org(), "This computer stopped relaying for the organization");
    }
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

  /** This computer stops relaying and serving for {@code org}: it ends its own role, and closes what it relays. */
  public void stop(String org) {
    TeamAccounts.Account me = accounts.current().orElse(null);
    OrgState s = logs.trusted(Teams.segment(org)).orElse(null);
    if (me != null && s != null && s.hosts().containsKey(me.accountKey())) {
      try {
        ObjectNode f = TeamsJson.object();
        f.set("account", s.members().get(me.accountKey()).account().toJson());
        logs.append(Teams.segment(org), Op.HOST_END, f);
      } catch (RuntimeException e) {
        // This computer stops either way; the organization's history hears of it later.
        log.info("Ending this computer's role in {} wasn't recorded: {}", org, e.getMessage());
      }
    }
    sessions.closeRelays(org, "This computer stopped relaying for the organization");
  }

  private void change(String org, Op op, ObjectNode fields) {
    try {
      logs.append(Teams.segment(org), op, fields);
    } catch (TeamServiceClient.Failure f) {
      throw Teams.problem(f);
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "What the Team Service answered doesn't verify: "
          + e.getMessage());
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
  }

  private OrgState state(String org) {
    return logs.trusted(Teams.segment(org)).orElseThrow(() -> ProblemException.conflict(
        "Check the company code first", "This computer hasn't verified this organization's history."));
  }

  private String deviceId() {
    try {
      return accounts.current().isPresent() ? accounts.key().id() : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  private static Instant time(String s) {
    try {
      return s == null || s.isEmpty() ? null : Instant.parse(s);
    } catch (DateTimeParseException e) {
      return null;
    }
  }
}
