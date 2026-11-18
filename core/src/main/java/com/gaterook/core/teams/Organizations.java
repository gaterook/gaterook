package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.function.Function;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Companies and groups (docs/teams.md §6): the organizations the signed-in person belongs to, administered from this
 * app. A company is bound to Google Workspace domains or Entra tenants; a group admits invited addresses only. Each
 * organization has many teams. The Team Service decides who may change what by the caller's role there; removing a
 * member also needs a statement signed by this device. Everything the service returns is shown, never trusted for a
 * decision about keys or access: who counts as internal is decided by each source's own core.
 */
@Service
public class Organizations {

  /** A person as the Team Service lists them. */
  public record Person(String id, String name, String email, String organization, String provider) {}

  /**
   * A member of an organization. {@code role}: {@code admin} or {@code member}. {@code access}: what they are to the
   * organization (docs/teams.md §6): {@code admin}, {@code host} (an accepted {@code serve} designation) or
   * {@code client}, and {@code hostTeam} the team a host serves ({@code null} for one who hosts for everyone).
   */
  public record Member(Person person, String role, boolean external, String state, String access, String hostTeam) {}

  /** A Workspace domain or Entra tenant bound to a company. */
  public record Source(String id, String provider, String domain, String tenant) {}

  /** A member of a team. {@code role}: {@code admin} or {@code member}; {@code access} as the team sees them. */
  public record TeamMember(Person person, String role, String access) {}

  /**
   * A team of an organization. {@code role}: the person's role in it, or {@code null}; {@code access}: what the person
   * is to the team ({@code admin}, {@code host} or {@code client}).
   */
  public record Team(String id, String org, String name, String role, String access, List<TeamMember> members) {}

  /**
   * A company or a group. {@code role} is the person's ({@code null}: a company of their domain they may ask to
   * join), and {@code access} what they are to it ({@code admin}, {@code host} or {@code client}); {@code version}
   * is what a change must name. {@code memberLimit}: how many members it may have (5 by default; support raises it);
   * {@code memberCount} counts members and pending invitations.
   */
  public record Org(String id, String kind, String name, String role, String access, boolean allowExternal,
      String version, List<Source> sources, List<Member> members, List<Team> teams, int memberLimit,
      int memberCount) {}

  /** Members an organization may have unless support raised its limit (docs/teams.md §6). */
  public static final int DEFAULT_MEMBER_LIMIT = 5;

  /** Where people ask for more members, until organizations can subscribe for them. */
  public static final String SUPPORT = "support@gaterook.com";

  /** An invitation of the signed-in person to an organization. */
  public record Invitation(String id, String org, String orgName, String kind, String role, String invitedBy,
      Instant expiresAt) {}

  /** A request to join a company, for its admins. */
  public record JoinRequest(String id, Person person, Instant createdAt) {}

  /**
   * One line of an organization's audit log: what happened, when, who did it (an account id and the device), what
   * it was about, the team it concerned and the event's own details.
   */
  public record AuditEvent(String id, String type, Instant at, String actor, String device, String target,
      String team, JsonNode data) {}

  /** A page of the audit log. */
  public record AuditPage(List<AuditEvent> items, String next) {}

  private static final Set<String> KINDS = Set.of("company", "group");
  private static final Set<String> ORG_ROLES = Set.of("admin", "member");
  private static final Set<String> ACCESS = Set.of("admin", "host", "client");
  private static final Set<String> TEAM_ROLES = Set.of("admin", "member");
  private static final int MAX_INVITES = 50;

  private final TeamAccounts accounts;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public Organizations(TeamAccounts accounts, Clock clock) {
    this.accounts = accounts;
    this.clock = clock;
  }

  /** The person's organizations, and companies of their domain or tenant they may ask to join. */
  public List<Org> list() {
    return each(Teams.service(() -> accounts.call("GET", "/v1/orgs", null)), Organizations::org);
  }

  public Org get(String org) {
    return org(Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org), null)));
  }

  /** Creates a company (needs a work account) or a group; the person becomes its owner. */
  public Org create(String name, String kind) {
    String n = name(name, "/name");
    if (kind == null || !KINDS.contains(kind)) {
      throw ProblemException.unprocessable("Company or group", "Choose whether this is a company or a group.",
          "/kind");
    }
    return org(Teams.service(() -> accounts.call("POST", "/v1/orgs", TeamsJson.object().put("name", n)
        .put("kind", kind))));
  }

  /** Renames an organization or turns external members on or off; {@code version} is the one the person saw. */
  public Org update(String org, String name, Boolean allowExternal, String version) {
    ObjectNode body = TeamsJson.object();
    if (name != null) {
      body.put("name", name(name, "/name"));
    }
    if (allowExternal != null) {
      body.put("allowExternal", allowExternal);
    }
    return org(Teams.service(() -> accounts.call("PATCH", "/v1/orgs/" + Teams.segment(org), body, version)));
  }

  /** Deletes an organization: every share and grant in it is revoked. Owners only. */
  public void delete(String org) {
    Teams.service(() -> accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org), null));
  }

  /** Binds the signed-in person's own Workspace domain or Entra tenant to a company. */
  public Source bindSource(String org) {
    String provider = accounts.current().map(TeamAccounts.Account::provider).orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to team features first."));
    return source(Teams.service(() -> accounts.call("POST", "/v1/orgs/" + Teams.segment(org) + "/sources",
        TeamsJson.object().put("provider", provider))));
  }

  public void removeSource(String org, String source) {
    Teams.service(() -> accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org) + "/sources/"
        + Teams.segment(source), null));
  }

  /** Invites addresses to an organization with {@code role}. */
  public void invite(String org, List<String> addresses, String role) {
    if (addresses == null || addresses.isEmpty() || addresses.size() > MAX_INVITES) {
      throw ProblemException.unprocessable("Addresses needed", "Enter between 1 and " + MAX_INVITES
          + " email addresses.", "/addresses");
    }
    ArrayNode list = TeamsJson.MAPPER.createArrayNode();
    for (String a : addresses) {
      try {
        list.add(Addresses.normalize(a));
      } catch (RuntimeException e) {
        throw ProblemException.unprocessable("Not an address", "“" + clip(a) + "” isn't an email address.",
            "/addresses");
      }
    }
    String r = role == null ? "member" : role;
    if (!r.equals("member") && !r.equals("admin")) {
      throw ProblemException.unprocessable("Unknown role", "Invite people as members or admins.", "/role");
    }
    Org o = get(org);
    // Only the plain case is refused here: no room at all. Otherwise the Team Service counts, since it knows which
    // of these addresses are members or invited already.
    if (o.memberCount() >= o.memberLimit()) {
      throw ProblemException.conflict("Member limit reached", o.name() + " can have up to " + o.memberLimit()
          + " members. Contact " + SUPPORT + " to add more.");
    }
    ObjectNode body = TeamsJson.object().put("role", r);
    body.set("addresses", list);
    Teams.service(() -> accounts.call("POST", "/v1/orgs/" + Teams.segment(org) + "/invitations", body));
  }

  /**
   * Makes a member an admin ({@code admin}) or not ({@code member}). Whether a member is a host is their designation
   * ({@link Proxies}), not this role.
   */
  public Member setRole(String org, String account, String role) {
    if (role == null || !ORG_ROLES.contains(role)) {
      throw ProblemException.unprocessable("Unknown role", "A member is an admin or not.", "/role");
    }
    return member(Teams.service(() -> accounts.call("PATCH", "/v1/orgs/" + Teams.segment(org) + "/members/"
        + Teams.segment(account), TeamsJson.object().put("role", role))));
  }

  /**
   * Removes a member: this device signs a member-removal statement, so peers can check who removed them. Their
   * grants in the organization end.
   */
  public void removeMember(String org, String account) {
    // The statement names the person by the identity provider's key, which their own device and their peers can
    // check; the Team Service's account id is only its own name for them.
    ObjectNode body = TeamsJson.object().put("account", memberKey(org, account));
    Statements.Statement statement = Statements.sign(accounts.key(), Statements.Type.MEMBER_REMOVAL,
        Teams.segment(org), null, body, clock.instant(), random);
    Teams.service(() -> accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org) + "/members/"
        + Teams.segment(account), TeamsJson.object().put("statement", statement.jws())));
  }

  /**
   * The identity provider's key of member {@code account} of {@code org} (docs/teams.md §3), as the Team Service
   * lists it. Statements name a person by this key, never by the service's account id.
   *
   * @throws ProblemException 404 when the organization has no such member
   */
  public String memberKey(String org, String account) {
    JsonNode o = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org), null));
    if (o != null && o.path("members").isArray()) {
      for (JsonNode m : o.get("members")) {
        JsonNode a = m.path("account");
        String key = a.path("accountKey").asString("");
        if (account != null && account.equals(a.path("id").asString("")) && !key.isEmpty() && key.length() <= 320) {
          return key;
        }
      }
    }
    throw ProblemException.notFound("Not a member", "That person isn't a member of this organization.");
  }

  /** The signed-in person leaves an organization. */
  public void leave(String org) {
    String me = accounts.current().map(TeamAccounts.Account::accountId).orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to team features first."));
    ObjectNode body = TeamsJson.object();
    body.putNull("statement");
    Teams.service(() -> accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org) + "/members/" + Teams.segment(me),
        body));
  }

  public void askToJoin(String org) {
    Teams.service(() -> accounts.call("POST", "/v1/orgs/" + Teams.segment(org) + "/join-requests",
        TeamsJson.object()));
  }

  public List<JoinRequest> joinRequests(String org) {
    return each(Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/join-requests",
        null)), j -> new JoinRequest(text(j, "id"), person(j.path("account")), time(j, "createdAt")));
  }

  public void decide(String joinRequest, boolean approve) {
    Teams.service(() -> accounts.call("POST", "/v1/join-requests/" + Teams.segment(joinRequest) + "/decision",
        TeamsJson.object().put("approve", approve)));
  }

  /** Invitations of the signed-in person to organizations. */
  public List<Invitation> invitations() {
    return each(Teams.service(() -> accounts.call("GET", "/v1/org-invitations", null)), i -> new Invitation(
        text(i, "id"), text(i.path("org"), "id"), text(i.path("org"), "name"), text(i.path("org"), "kind"),
        text(i, "role"), text(i.path("invitedBy"), "name"), time(i, "expiresAt")));
  }

  public Org accept(String invitation) {
    return org(Teams.service(() -> accounts.call("POST", "/v1/org-invitations/" + Teams.segment(invitation)
        + "/acceptance", TeamsJson.object())));
  }

  public void decline(String invitation) {
    Teams.service(() -> accounts.call("POST", "/v1/org-invitations/" + Teams.segment(invitation) + "/decline",
        TeamsJson.object()));
  }

  // ── Teams ──────────────────────────────────────────────────────────────────────────────────────────────────

  public Team createTeam(String org, String name) {
    String n = name(name, "/name");
    return team(Teams.service(() -> accounts.call("POST", "/v1/orgs/" + Teams.segment(org) + "/teams",
        TeamsJson.object().put("name", n))));
  }

  public Team renameTeam(String team, String name) {
    String n = name(name, "/name");
    return team(Teams.service(() -> accounts.call("PATCH", "/v1/teams/" + Teams.segment(team),
        TeamsJson.object().put("name", n))));
  }

  public void deleteTeam(String team) {
    Teams.service(() -> accounts.call("DELETE", "/v1/teams/" + Teams.segment(team), null));
  }

  /** Adds an organization member to a team, or changes their role there. */
  public void setTeamMember(String team, String account, String role) {
    String r = role == null ? "member" : role;
    if (!TEAM_ROLES.contains(r)) {
      throw ProblemException.unprocessable("Unknown role", "A team member is an admin or a member.", "/role");
    }
    Teams.service(() -> accounts.call("PUT", "/v1/teams/" + Teams.segment(team) + "/members/"
        + Teams.segment(account), TeamsJson.object().put("role", r)));
  }

  public void removeTeamMember(String team, String account) {
    Teams.service(() -> accounts.call("DELETE", "/v1/teams/" + Teams.segment(team) + "/members/"
        + Teams.segment(account), null));
  }

  // ── Policy and audit ───────────────────────────────────────────────────────────────────────────────────────

  /** The organization's policy as the Team Service keeps it (docs/teams.md §6). */
  public JsonNode policy(String org) {
    return Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/policy", null));
  }

  public JsonNode setPolicy(String org, JsonNode policy, String version) {
    if (policy == null || !policy.isObject()) {
      throw ProblemException.unprocessable("Policy needed", "Send the whole policy.", "/policy");
    }
    return Teams.service(() -> accounts.call("PUT", "/v1/orgs/" + Teams.segment(org) + "/policy", policy, version));
  }

  /** A team's overrides of its organization's policy; only stricter values are accepted. */
  public JsonNode teamPolicy(String team) {
    return Teams.service(() -> accounts.call("GET", "/v1/teams/" + Teams.segment(team) + "/policy", null));
  }

  public JsonNode setTeamPolicy(String team, JsonNode policy, String version) {
    if (policy == null || !policy.isObject()) {
      throw ProblemException.unprocessable("Policy needed", "Send the whole policy.", "/policy");
    }
    return Teams.service(() -> accounts.call("PUT", "/v1/teams/" + Teams.segment(team) + "/policy", policy,
        version));
  }

  public AuditPage audit(String org, String after) {
    String query = after == null || after.isBlank() ? "" : "?after=" + Teams.segment(after);
    JsonNode page = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/audit" + query,
        null));
    List<AuditEvent> items = each(page == null ? null : page.get("items"), e -> new AuditEvent(text(e, "id"),
        text(e, "type"), time(e, "createdAt"), text(e.path("actor"), "account"), text(e.path("actor"), "device"),
        text(e, "target"), text(e, "team"), e.path("data").isObject() ? e.get("data") : null));
    String next = page == null ? "" : text(page, "next");
    return new AuditPage(items, next.isEmpty() ? null : next);
  }

  // ── Parsing ────────────────────────────────────────────────────────────────────────────────────────────────

  static Org org(JsonNode o) {
    if (o == null || !o.isObject()) {
      throw ProblemException.conflict("Team Service", "The Team Service sent no organization.");
    }
    JsonNode role = o.get("role");
    return new Org(text(o, "id"), text(o, "kind"), text(o, "name"), role == null || role.isNull() ? null
        : role(role.asString("")), access(o), o.path("allowExternal").asBoolean(false), o.path("version").asString(""),
        each(o.get("sources"), Organizations::source), each(o.get("members"), Organizations::member),
        each(o.get("teams"), Organizations::team),
        o.path("memberLimit").isIntegralNumber() ? o.get("memberLimit").asInt() : DEFAULT_MEMBER_LIMIT,
        o.path("memberCount").isIntegralNumber() ? o.get("memberCount").asInt() : o.path("members").size());
  }

  static Team team(JsonNode t) {
    if (t == null || !t.isObject()) {
      throw ProblemException.conflict("Team Service", "The Team Service sent no team.");
    }
    JsonNode role = t.get("role");
    return new Team(text(t, "id"), text(t, "org"), text(t, "name"), role == null || role.isNull() ? null
        : role(role.asString("")), access(t), each(t.get("members"), m -> new TeamMember(person(m.path("account")),
            role(text(m, "role")), access(m))));
  }

  private static Source source(JsonNode s) {
    String domain = text(s, "domain");
    String tenant = text(s, "tenant");
    return new Source(text(s, "id"), text(s, "provider"), domain.isEmpty() ? null : domain,
        tenant.isEmpty() ? null : tenant);
  }

  private static Member member(JsonNode m) {
    if (m == null || !m.isObject()) {
      throw ProblemException.conflict("Team Service", "The Team Service sent no member.");
    }
    String hostTeam = text(m, "hostTeam");
    return new Member(person(m.path("account")), role(text(m, "role")), m.path("external").asBoolean(false),
        text(m, "state"), access(m), hostTeam.isEmpty() ? null : hostTeam);
  }

  /** An organization's one admin role: an {@code owner} the Team Service still names is an admin. */
  static String role(String role) {
    return "owner".equals(role) ? "admin" : role;
  }

  /** What the Team Service says someone is: {@code admin}, {@code host} or {@code client}; {@code null} if unknown. */
  static String access(JsonNode node) {
    String a = node == null ? "" : node.path("access").asString("");
    return ACCESS.contains(a) ? a : null;
  }

  static Person person(JsonNode a) {
    return new Person(text(a, "id"), text(a, "name"), text(a, "email"), text(a, "organization"),
        text(a, "provider"));
  }

  private static <T> List<T> each(JsonNode list, Function<JsonNode, T> f) {
    List<T> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      list.forEach(n -> {
        if (n.isObject()) {
          out.add(f.apply(n));
        }
      });
    }
    return out;
  }

  private static String text(JsonNode n, String name) {
    JsonNode v = n == null ? null : n.get(name);
    if (v == null || !(v.isString() || v.isNumber())) {
      return "";
    }
    String s = v.asString("");
    return s.length() > 500 ? s.substring(0, 500) : s;
  }

  private static Instant time(JsonNode n, String name) {
    try {
      String s = text(n, name);
      return s.isEmpty() ? null : Instant.parse(s);
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  private static String name(String name, String field) {
    String n = name == null ? "" : name.strip();
    if (n.isEmpty() || n.length() > 80) {
      throw ProblemException.unprocessable("Name needed", "Give it a name of at most 80 characters.", field);
    }
    return n;
  }

  private static String clip(String s) {
    String t = s == null ? "" : s.strip();
    return t.length() > 60 ? t.substring(0, 60) + "…" : t;
  }
}
