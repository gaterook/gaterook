package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.InviteRoleStore;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.OrgPolicies;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.TeamServiceClient;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DomainNames;
import com.gaterook.teams.protocol.EmailIdentity;
import com.gaterook.teams.protocol.EcKeys;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.MailDomains;
import com.gaterook.teams.protocol.OrgEntry;
import com.gaterook.teams.protocol.OrgLog;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgOperation.Op;
import com.gaterook.teams.protocol.OrgRecovery;
import com.gaterook.teams.protocol.OrgRoots;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.OrgText;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Companies and groups (docs/teams.md §6): the organizations the signed-in person belongs to, administered from this
 * app. A company is bound to Google Workspace domains or Entra tenants; a group admits invited addresses only. Each
 * organization has many teams.
 *
 * <p>An organization is its signed log (docs/teams.md §11). Who belongs to it, who administers it and who hosts in
 * it is read from the log this home verified ({@link OrgLogs}), and every change is an operation this device signs:
 * the Team Service can refuse or delay one, and can make none. What the service answers is used for what only it
 * knows and nothing depends on: people's display names, its own ids and the member limit.
 */
@Service
public class Organizations {

  private static final Logger log = LoggerFactory.getLogger(Organizations.class);

  /**
   * A person. {@code id} names them in this app's routes: a digest of the identity provider's account key, which is
   * what the log knows them by. {@code email} is the address the log holds for them.
   */
  public record Person(String id, String name, String email, String organization, String provider) {}

  /**
   * A member of an organization. {@code role}: {@code admin} or {@code member}. {@code access}: what they are to the
   * organization (docs/teams.md §6): {@code admin}, {@code host} (an accepted {@code serve} designation) or
   * {@code client}, and {@code hostTeam} the team a host serves ({@code null} for one who hosts for everyone).
   * {@code computerRemoved}: the computer the history names for them as a member (the one they joined from, or the
   * one an admin put in its place) was removed from their account and taken out of the history ({@code device.remove},
   * docs/teams.md §11); what they sign themselves counts only from an admin computer or the computer of their host
   * role until an admin puts another computer of theirs in its place.
   */
  public record Member(Person person, String role, boolean external, String state, String access, String hostTeam,
      boolean computerRemoved) {}

  /**
   * A Workspace domain or Entra tenant bound to a company, and how the history says it was bound: {@code how}
   * {@code create} (the creator's own, at the company's creation), {@code account} (an admin's own domain or tenant)
   * or {@code trusted} (a domain an admin trusts), {@code by} the address of the admin who bound it, {@code at} when;
   * {@code unicode} is an internationalized domain as people read it. All four are {@code null} for a source that
   * isn't bound.
   */
  public record Source(String id, String provider, String domain, String tenant, String how, String by, Instant at,
      String unicode) {

    public Source(String id, String provider, String domain, String tenant) {
      this(id, provider, domain, tenant, null, null, null, null);
    }
  }

  /** A member whose computers must run a newer GateRook before a domain is trusted, with those computers. */
  public record Behind(String address, List<BehindDevice> devices) {}

  /** One such computer: its name and the GateRook version it last reported. */
  public record BehindDevice(String name, String appVersion) {}

  /**
   * What a company's domain field shows an admin: their own domain or tenant while it isn't bound ({@code own}, added
   * as theirs), the provider whose accounts a typed domain binds ({@code provider}), the members whose computers must
   * be updated before a domain that isn't the admin's own is trusted ({@code behind}), and whether the Team Service
   * takes such a domain at all ({@code serviceReady}).
   */
  public record TrustedDomains(Source own, String provider, List<Behind> behind, boolean serviceReady) {}

  /**
   * A domain this computer would trust, as a confirmed action binds it: the source, whether it is the admin's own,
   * and the addresses of the members it makes the company's own.
   */
  record TrustedDomain(Source source, boolean own, List<String> becomeInternal) {}

  /** A member of a team. {@code role}: {@code admin} or {@code member}; {@code access} as the team sees them. */
  public record TeamMember(Person person, String role, String access) {}

  /**
   * A team of an organization. {@code role}: the person's role in it, or {@code null}; {@code access}: what the person
   * is to the team ({@code admin}, {@code host} or {@code client}).
   */
  public record Team(String id, String org, String name, String role, String access, List<TeamMember> members) {}

  /** Display data for an administrator's directory. It cannot authorize a peer or establish a network path. */
  public record DirectorySource(String name, String email) {}
  public record DirectoryRecipient(String address, String state) {}
  public record DirectoryRole(String address, String role) {}
  public record DirectoryShare(String id, String root, String org, String title, String env, String mode, String state,
      DirectorySource source, List<DirectoryRole> participants, List<DirectoryRecipient> recipients) {}

  /**
   * A computer in the root set: one an admin signs the organization's changes from. {@code removed}: the Team
   * Service says the computer was removed from its account; the history names it until the admins take it out.
   */
  public record Signer(String device, String member, String address, boolean thisComputer, boolean removed) {}

  /**
   * An invitation that waits: who was invited, until when, and whether they accepted and wait for an admin.
   * {@code role}: {@code host} or {@code admin} when an admin gave the invitation that role from this computer, which
   * gives it once they join; {@code null} otherwise (they join as clients).
   */
  public record Waiting(String id, String address, boolean external, String team, Instant until, String invitedBy,
      String role, List<String> teams) {}

  /**
   * The organization's key (docs/teams.md §11), as this home verified it.
   *
   * @param companyCode  what two people compare to know they see the same organization
   * @param threshold    how many root signers change the admins
   * @param recovery     whether a recovery code exists
   * @param admins       the computers in the root set
   * @param verifiedAt   the time of the newest checkpoint this home verified
   * @param problem      {@code fork}, {@code invalid} or {@code late} when the history is no longer trusted
   * @param signsHere    whether this computer is in the root set
   * @param namedHere    whether the history names this computer as the person's own: their own actions (leaving,
   *                     ending a host role) are signed from such a computer
   * @param creatorMember the immutable member ID from a trusted company's genesis
   * @param namedNowhere whether the history names no computer of the person's at all, though they are a member: the
   *                     one it named for them was removed from their account, and no admin computer or host role of
   *                     theirs stands, so only an admin who puts another computer in its place lets them act
   */
  public record Key(String companyCode, int threshold, boolean recovery, List<Signer> admins, Instant verifiedAt,
      String problem, boolean signsHere, boolean namedHere, boolean namedNowhere, String creatorMember) {
    boolean creatorSignsHere() {
      return creatorMember != null && admins.stream().anyMatch(a -> a.thisComputer() && !a.removed() && creatorMember.equals(a.member()));
    }

    boolean creatorCanSign() {
      return creatorMember != null && admins.stream().anyMatch(a -> !a.removed() && creatorMember.equals(a.member()));
    }
  }

  /**
   * A company or a group. {@code role} is the person's ({@code null}: a company of their domain they may ask to
   * join, or one they were invited to), and {@code access} what they are to it ({@code admin}, {@code host} or
   * {@code client}). {@code memberLimit} and {@code memberCount} are the Team Service's numbers. {@code followed}:
   * whether this computer pinned the organization and verified its history; until then nothing here is verified,
   * and {@code key} is {@code null}. {@code unconfirmed}: the history this computer verified names the person as a
   * member, but the Team Service no longer serves them as one, and no entry that removed them could be verified yet;
   * nothing is changed here on the service's word, and the page says so.
   */
  public record Org(String id, String kind, String name, String role, String access, boolean allowExternal,
      String version, List<Source> sources, List<Member> members, List<Team> teams, int memberLimit,
      int memberCount, boolean followed, Key key, List<Waiting> invitations, String admissionHosts,
      boolean unconfirmed, String hostApproval, boolean multiTeamInvitations) {}

  /** A new organization, with the recovery code that is shown this once ({@code null} when none was asked for). */
  public record Created(Org org, String recoveryCode) {}

  /**
   * What somebody sees of an organization before this computer follows it (docs/teams.md §11): who administers it,
   * from its root entries, and the company code.
   *
   * @param genesis  what {@link #follow} pins
   * @param verified whether the address and organization shown are those of a root entry whose own computer's
   *                 enrollment certificate verified now with the identity provider's keys and says them; otherwise
   *                 both are what the organization's own signers wrote
   */
  public record FirstContact(String org, String kind, String name, String companyCode, String genesis,
      List<Admin> admins, int threshold, boolean recovery) {

    /** An admin as the root entries name them. */
    public record Admin(String address, String organization, int computers, boolean verified) {}
  }

  /** Members an organization may have unless support raised its limit (docs/teams.md §6). */
  public static final int DEFAULT_MEMBER_LIMIT = 5;

  /** Where people ask for more members, until organizations can subscribe for them. */
  public static final String SUPPORT = "support@gaterook.com";

  /** An invitation of the signed-in person to an organization. */
  public record Invitation(String id, String org, String orgName, String kind, String role, String invitedBy,
      Instant expiresAt) {}

  /**
   * An invitation accepted by somebody whose address only an emailed code vouches for, as the organization's admins
   * see it while it waits for one of them to let the person in (the owner's decision of 2026-11-21): {@code id} is the
   * invitation's, {@code person} as the certificate of the computer they accepted from says. {@code problem}: why they
   * can't be let in (the certificate doesn't verify, or the Team Service lists it under another account than the
   * certificate's). Every other accepted invitation an admin's computer completes by itself.
   */
  public record Accepted(String id, Person person, Instant acceptedAt, String problem) {}

  /**
   * A root operation that waits for more signatures, as this computer verified it: {@code op} and {@code payload}
   * are the operation its signatures carry, {@code signers} the computers of the root set that signed it.
   */
  public record Proposal(String id, String org, String op, JsonNode payload, List<String> signers, int needed,
      String state, Instant expiresAt, boolean signedHere, Boolean creatorSigned) {
    boolean actionable(Key key) {
      if (!"open".equals(state) || signedHere || !key.signsHere()) return false;
      if (creatorSigned == null) return true;
      return key.creatorCanSign() && (signers.size() < needed || !creatorSigned && key.creatorSignsHere());
    }
  }

  /**
   * A proposal as this computer verified it (docs/teams.md §11): the operation its first signature carries, which a
   * computer of the root set signed, and every signature collected so far, each over that very operation by another
   * computer of the root set. {@code listedOtherwise}: how the Team Service's listing of it disagrees with its
   * signatures, or {@code null}; a proposal listed otherwise is never signed here.
   */
  record Checked(Proposal proposal, OrgOperation.Parsed op, List<String> signatures, String listedOtherwise) {}

  /**
   * Somebody who accepted an invitation and waits to be admitted, as the certificate of the computer they accepted on
   * says, verified with their identity provider's keys: their account, the invited address it vouches for, the
   * Workspace domain or Entra tenant it names, whether that makes them external to the company, and that computer.
   * This is what the {@code member.add} names. {@code listedOtherwise}: why the Team Service's listing of the
   * acceptance disagrees with the certificate, or {@code null}; nobody is admitted on an acceptance listed otherwise.
   */
  record Admission(String id, VerifiedIdentity identity, String address, String organization, boolean external,
      String device, ECPublicKey key, String certificate, String listedOtherwise, OrgState.Invitation invitation) {

    /** Whether an emailed code vouches for this person's address: then an admin admits them by hand. */
    boolean emailCode() {
      return EmailIdentity.PROVIDER.equals(identity.provider());
    }
  }

  /**
   * A policy as it would be set (docs/teams.md §6): an organization's, or with {@code team} a team's, the version it
   * would get, and the settings it loosens against the one in force in the verified history.
   */
  record PolicyChange(String team, String teamName, ObjectNode policy, int version,
      List<OrgPolicies.Loosened> loosened) {}

  /**
   * A member put in a team or given a role in it: the member's account and address, the role, and the role they have
   * there now ({@code null}: they aren't in the team). It widens unless it takes a team's administration away.
   */
  record TeamChange(String team, String teamName, OrgOperation.Account account, String address, String role,
      String now) {

    boolean widens() {
      return now == null || "admin".equals(role) && !"admin".equals(now);
    }
  }

  /** One entry of the organization's history, as this home verified it. */
  public record HistoryEntry(long seq, Instant at, String op, List<String> signedBy, JsonNode fields, String operationId) {}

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
  private static final Set<String> TEAM_ROLES = Set.of("admin", "member");
  private static final Set<String> ADMISSION = Set.of("none", "internal");
  private static final int MAX_INVITES = 50;
  private static final Duration INVITATION_LASTS = Duration.ofDays(14);
  /** How long one reading of an organization answers the page's next questions. */
  private static final Duration READ_AGAIN = Duration.ofSeconds(3);

  private final TeamAccounts accounts;
  private final OrgLogs logs;
  private final TeamPins pins;
  private final InviteRoleStore inviteRoles;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  private final Map<String, Instant> readAt = new ConcurrentHashMap<>();
  private final Set<String> admitting = ConcurrentHashMap.newKeySet();

  public Organizations(TeamAccounts accounts, OrgLogs logs, TeamPins pins, TeamEvents events,
      InviteRoleStore inviteRoles, Clock clock) {
    this.accounts = accounts;
    this.logs = logs;
    this.pins = pins;
    this.inviteRoles = inviteRoles;
    this.clock = clock;
    // Somebody an admin invited accepted: an admin's computer completes what its admin confirmed.
    events.on("org.admission", data -> admitSoon(data.path("org").asString("")));
    // And whoever accepted while this computer was away isn't left waiting for the next notice.
    events.onConnected(this::admitWaiting);
  }

  /** At sign-in, as when the realtime channel comes back: the invitations that wait for an admin's computer. */
  @org.springframework.context.event.EventListener
  void onTeamSessionChanged(com.gaterook.core.teams.internal.TeamSessionChanged e) {
    if (e.kind() == com.gaterook.core.teams.internal.TeamSessionChanged.Kind.SIGNED_IN) {
      admitWaiting();
    }
  }

  /**
   * Looks, in every organization where this computer is an admin's and invitations wait, whether somebody accepted
   * one: a notice of it may have been missed while this computer was off or its channel was down.
   */
  private void admitWaiting() {
    try {
      String device = deviceId();
      for (OrgLogs.Followed f : logs.followed()) {
        if (device != null && f.trusted() && f.state().roots().containsKey(device)
            && !f.state().invitations().isEmpty()) {
          admitSoon(f.org());
        }
      }
    } catch (RuntimeException e) {
      log.debug("The invitations that wait weren't looked at: {}", e.toString());
    }
  }

  // ── Reading ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The person's organizations: those they are a member of or were admitted to. Joining is by invitation only, so the
   * Team Service lists no company by the person's domain or tenant (docs/teams.md §11).
   */
  public List<Org> list() {
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs", null));
    List<Org> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      for (JsonNode o : list) {
        String id = text(o, "id");
        if (!id.isEmpty()) {
          out.add(org(id, o));
        }
      }
    }
    return out;
  }

  public Org get(String org) {
    String id = Teams.segment(org);
    JsonNode served = null;
    try {
      served = accounts.call("GET", "/v1/orgs/" + id, null);
    } catch (TeamServiceClient.Failure f) {
      if (logs.followed(id).isEmpty()) {
        throw Teams.problem(f);
      }
      if (f.status() == 404) {
        // The service doesn't show this person the organization any more: as one it lists without a role, which the
        // verified history either confirms or leaves unconfirmed.
        served = TeamsJson.object().putNull("role");
      }
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
    return org(id, served);
  }

  /**
   * The organization as this home verified it, with what the Team Service adds; for one this home doesn't follow
   * yet, what the service says, marked as unverified.
   */
  private Org org(String id, JsonNode served) {
    OrgLogs.Followed f = read(id);
    int limit = served != null && served.path("memberLimit").isIntegralNumber() ? served.get("memberLimit").asInt()
        : DEFAULT_MEMBER_LIMIT;
    if (f == null) {
      JsonNode role = served == null ? null : served.get("role");
      return new Org(id, text(served, "kind"), text(served, "name"), role == null || role.isNull() ? null
          : role(role.asString("")), null, false, "", List.of(), List.of(), List.of(), limit,
          served != null && served.path("memberCount").isIntegralNumber() ? served.get("memberCount").asInt() : 0,
          false, null, List.of(), null, false, null, false);
    }
    OrgState s = f.state();
    Instant now = clock.instant();
    String me = accounts.current().map(TeamAccounts.Account::accountKey).orElse("");
    String device = deviceId();
    Map<String, String> names = names(served);
    List<Member> members = new ArrayList<>();
    for (OrgState.Member m : s.members().values()) {
      String key = m.account().key();
      OrgState.Access access = s.access(key, now).orElse(OrgState.Access.CLIENT);
      OrgState.Signer root = s.rootDevices(key).stream().findFirst().orElse(null);
      members.add(new Member(new Person(memberId(key), names.getOrDefault(key, m.address()), m.address(),
          m.organization() != null ? m.organization() : root == null ? null : root.organization(),
          m.account().provider()), s.admin(key) ? "admin" : "member",
          m.external(), "active", access.wire(), access.team(), s.removed(m.device())));
    }
    List<Team> teams = new ArrayList<>();
    for (OrgState.Team t : s.teams().values()) {
      List<TeamMember> tm = new ArrayList<>();
      t.members().forEach((key, role) -> {
        OrgState.Member m = s.members().get(key);
        tm.add(new TeamMember(new Person(memberId(key), names.getOrDefault(key, m.address()), m.address(), null,
            m.account().provider()), role, s.admin(key) ? "admin" : s.hostsFor(key, t.id(), now) ? "host"
                : "client"));
      });
      teams.add(new Team(t.id(), id, t.name(), t.members().get(me), !s.member(me) ? null : s.admin(me) ? "admin"
          : s.hostsFor(me, t.id(), now) ? "host" : "client", tm));
    }
    List<Source> sources = new ArrayList<>();
    for (OrgState.Source src : s.sources()) {
      sources.add(source(src, s.binding(src).orElse(null)));
    }
    // Which computers left their accounts is the service's word: it only asks the admins to take one out, and
    // a computer the service doesn't name stays as the history has it.
    java.util.Set<String> removed = new java.util.HashSet<>();
    if (served != null && served.path("removedRootDevices").isArray()) {
      served.get("removedRootDevices").forEach(d -> removed.add(d.asString("")));
    }
    List<Signer> admins = new ArrayList<>();
    for (OrgState.Signer root : s.roots().values()) {
      if (!root.recovery()) {
        admins.add(new Signer(root.id(), memberId(root.account().key()), root.address(), root.id().equals(device),
            removed.contains(root.id())));
      }
    }
    List<Waiting> waiting = new ArrayList<>();
    Map<String, String> roles = new HashMap<>();
    if (!s.invitations().isEmpty()) {
      inviteRoles.of(id).forEach(p -> roles.put(p.invite(), p.role()));
    }
    for (OrgState.Invitation i : s.invitations().values()) {
      if (i.until().isAfter(now)) {
        String by = s.attested(i.by(), now).map(a -> s.members().get(a.account())).map(OrgState.Member::address)
            .orElse(null);
        waiting.add(new Waiting(i.id(), i.address(), i.external(), i.team(), i.until(), by, roles.get(i.id()), i.teams()));
      }
    }
    // The person's membership is what the verified history says. A service that no longer serves them as a member
    // without showing the entry that removed them (which a removed member may still read) changes nothing here: the
    // organization is marked unconfirmed until the history says either way.
    boolean member = s.member(me);
    boolean unconfirmed = member && served != null && served.has("role") && served.get("role").isNull();
    Map<String, ECPublicKey> mine = s.devices(me, now);
    Key key = new Key(s.companyCode(), s.k(), s.recovery().isPresent(), admins, f.checkpointAt(), f.problem(),
        device != null && s.roots().containsKey(device), device != null && mine.containsKey(device),
        member && mine.isEmpty(), f.trusted() && s.company() && s.creator() != null ? memberId(s.creator()) : null);
    return new Org(id, s.kind(), s.name(), !member ? null : s.admin(me) ? "admin" : "member",
        !member ? null : s.access(me, now).map(OrgState.Access::wire).orElse(null), s.allowExternal(),
        String.valueOf(s.seq()),
        sources, members, teams, limit, s.members().size() + waiting.size(), true, key, waiting,
        s.admissionHosts(), unconfirmed, f.trusted() && s.adminsApproveHosts() ? "admins" : "owner", f.trusted());
  }

  /** What this home holds of the organization, read again from the service when that was a while ago. */
  private OrgLogs.Followed read(String org) {
    return read(org, false);
  }

  /**
   * As {@link #read(String)}; with {@code now} the history is read from the service whatever was read a moment
   * ago: a change is made from the newest history this computer can get, never from one a few seconds old.
   */
  private OrgLogs.Followed read(String org, boolean now) {
    OrgLogs.Followed f = logs.followed(org).orElse(null);
    if (f == null) {
      if (logs.pinned(org) && accounts.active()) {
        // Pinned at first contact, before this person could read the log: read it once they can.
        try {
          return logs.sync(org);
        } catch (RuntimeException e) {
          return null;
        }
      }
      return null;
    }
    Instant at = clock.instant();
    Instant last = readAt.get(org);
    if (f.trusted() && accounts.active() && (now || last == null || at.isAfter(last.plus(READ_AGAIN)))) {
      readAt.put(org, at);
      try {
        f = logs.sync(org);
      } catch (RuntimeException e) {
        log.debug("The log of {} wasn't read: {}", org, e.toString());
      }
    }
    return f;
  }

  /**
   * The verified state of an organization this home trusts, read again from the service first: whatever changes an
   * organization starts here.
   */
  private OrgState state(String org) {
    String id = Teams.segment(org);
    OrgLogs.Followed f = read(id, true);
    if (f == null) {
      throw ProblemException.conflict("Check the company code first", "This computer hasn't checked this "
          + "organization yet. Open its Team page and compare the code.");
    }
    if (!f.trusted()) {
      throw ProblemException.conflict("History can't be trusted", "The organization's history doesn't verify on "
          + "this computer. Nothing is changed from here until that is resolved.");
    }
    return f.state();
  }

  /** The display names the Team Service gives the members, by account key: shown, never decided on. */
  private static Map<String, String> names(JsonNode served) {
    Map<String, String> out = new HashMap<>();
    if (served != null && served.path("members").isArray()) {
      for (JsonNode m : served.get("members")) {
        String key = text(m.path("account"), "accountKey");
        String name = text(m.path("account"), "name");
        if (!key.isEmpty() && !name.isEmpty()) {
          out.put(key, name);
        }
      }
    }
    return out;
  }

  /** The Team Service's id of the account behind {@code key}: only its routes need it. */
  private String serviceId(String org, String key) {
    JsonNode served = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + org, null));
    if (served != null && served.path("members").isArray()) {
      for (JsonNode m : served.get("members")) {
        if (key.equals(text(m.path("account"), "accountKey"))) {
          return Teams.segment(text(m.path("account"), "id"));
        }
      }
    }
    throw ProblemException.notFound("Not a member", "That person isn't a member of this organization.");
  }

  /** The id this app's routes name a member by: a digest of the identity provider's account key. */
  public static String memberId(String accountKey) {
    return B64.encode(Hashes.sha256(accountKey.getBytes(StandardCharsets.UTF_8)));
  }

  /**
   * The member of {@code org} behind {@code member} ({@link #memberId}), by the identity provider's account key: the
   * name operations and statements know a person by.
   *
   * @throws ProblemException 404 when the organization has no such member
   */
  public String memberKey(String org, String member) {
    return member(state(org), member).account().key();
  }

  private static OrgState.Member member(OrgState s, String member) {
    for (OrgState.Member m : s.members().values()) {
      if (memberId(m.account().key()).equals(member)) {
        return m;
      }
    }
    throw ProblemException.notFound("Not a member", "That person isn't a member of this organization.");
  }

  // ── First contact ────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Who administers an organization and its company code, before this computer follows it: the root entries the
   * Team Service shows to members and to the people the organization invited, checked here. Nothing is stored.
   */
  public FirstContact firstContact(String org) {
    String id = Teams.segment(org);
    OrgLogs.FirstContact seen;
    OrgRoots.RootSet roots;
    try {
      seen = Teams.service(() -> logs.firstContact(id));
      roots = OrgRoots.replay(seen.root());
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "What the Team Service shows of this organization doesn't "
          + "verify: " + e.getMessage());
    }
    Map<String, List<OrgState.Signer>> byAccount = new LinkedHashMap<>();
    for (OrgState.Signer s : roots.signers().values()) {
      if (!s.recovery()) {
        byAccount.computeIfAbsent(s.account().key(), k -> new ArrayList<>()).add(s);
      }
    }
    List<FirstContact.Admin> admins = new ArrayList<>();
    byAccount.forEach((key, devices) -> {
      // The words of an entry whose own certificate vouches for them: one real computer's certificate mustn't vouch
      // for another entry's words, and an older computer whose certificate no longer verifies doesn't hide a newer one.
      OrgState.Signer shown = devices.stream().filter(d -> pins.vouchesForRoot(seen.certificates().get(d.certificate()),
          d)).findFirst().orElse(null);
      OrgState.Signer first = shown != null ? shown : devices.getFirst();
      admins.add(new FirstContact.Admin(first.address(), first.organization(), devices.size(), shown != null));
    });
    return new FirstContact(id, roots.kind(), roots.name(), roots.companyCode(), roots.genesis(), admins, roots.k(),
        roots.signers().values().stream().anyMatch(OrgState.Signer::recovery));
  }

  /**
   * This computer follows the organization from now on: {@code genesis} is what the person saw at first contact
   * ({@link FirstContact#genesis}), and a history that starts otherwise is refused.
   */
  public Org follow(String org, String genesis) {
    String id = Teams.segment(org);
    if (genesis == null || !genesis.matches("[A-Za-z0-9_-]{43}")) {
      throw ProblemException.unprocessable("Company code needed", "Look at the organization first.", "/genesis");
    }
    Teams.service(() -> {
      logs.pin(id, genesis);
      return null;
    });
    try {
      logs.sync(id);
    } catch (TeamServiceClient.Failure f) {
      // Somebody who was only invited can't read the log yet: the pin stays, and the log is read once they can.
      if (f.status() != 404 && f.status() != 403) {
        throw Teams.problem(f);
      }
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "The organization's history doesn't verify: " + e.getMessage());
    }
    return get(id);
  }

  // ── Creating and changing an organization ────────────────────────────────────────────────────────────────────

  /**
   * Creates a company (needs a work account) or a group: this device signs its genesis and is its first admin. With
   * {@code recovery}, a recovery code is made and answered this once; only its public key is kept anywhere.
   */
  public Created create(String name, String kind, boolean recovery) {
    String n = name(name, "/name");
    if (kind == null || !KINDS.contains(kind)) {
      throw ProblemException.unprocessable("Company or group", "Choose whether this is a company or a group.",
          "/kind");
    }
    Attested mine = thisComputer();
    if (kind.equals("company") && mine.identity().ownOrganization() == null) {
      throw ProblemException.conflict("A work account is needed", "A company is created with a Google Workspace or "
          + "Microsoft Entra work account. Create a group instead, or sign in with a work account.");
    }
    ObjectNode f = TeamsJson.object().put("kind", kind).put("name", n).put("k", 1);
    ArrayNode roots = f.putArray("roots");
    roots.add(mine.rootEntry());
    String code = null;
    if (recovery) {
      code = OrgRecovery.newCode(random);
      roots.add(OrgOperation.recoverySigner(OrgRecovery.publicKey(code)));
    }
    ArrayNode sources = f.putArray("sources");
    if (kind.equals("company")) {
      sources.add(OrgOperation.source(mine.identity().provider(), mine.identity().ownOrganization()));
    }
    f.putObject("policy");
    OrgLogs.Followed made = change(() -> logs.create(f));
    return new Created(get(made.org()), code);
  }

  /**
   * Renames an organization, turns external members off, or keeps admissions to its admins: what the page changes
   * by itself. A setting that already has the value asked for is left as it is. Turning external members on, and
   * letting hosts admit colleagues again, widen who comes in: they are confirmed actions ({@link #allowExternal},
   * {@link #letHostsAdmit}), and are refused here.
   */
  public Org update(String org, String name, Boolean allowExternal, String admissionHosts) {
    String id = Teams.segment(org);
    ObjectNode f = TeamsJson.object();
    if (name != null) {
      f.put("name", name(name, "/name"));
    }
    if (admissionHosts != null && !ADMISSION.contains(admissionHosts)) {
      throw ProblemException.unprocessable("Unknown setting", "Hosts admit nobody, or colleagues of the company's "
          + "own domains.", "/admissionHosts");
    }
    if (allowExternal != null || admissionHosts != null) {
      OrgState s = state(id);
      if (allowExternal != null && allowExternal != s.allowExternal()) {
        if (allowExternal) {
          throw confirmInApp("Letting people outside the company's own domains be invited is confirmed in the "
              + "GateRook desktop app.", "/allowExternal");
        }
        f.put("allowExternal", false);
      }
      if (admissionHosts != null && !admissionHosts.equals(s.admissionHosts())) {
        if (admissionHosts.equals("internal")) {
          // Only an admin adds people (the owner's decision of 2026-11-20): hosts admit nobody.
          throw ProblemException.conflict("Only an admin adds people", "Only an admin of " + s.name() + " adds people "
              + "to it: hosts admit nobody.");
        }
        f.putObject("admission").put("hosts", admissionHosts);
      }
    }
    if (f.isEmpty()) {
      return get(id);
    }
    append(id, Op.ORG_UPDATE, f);
    return get(id);
  }

  /**
   * Turns external members on, as a confirmed action: admins may invite addresses outside the company's own domains
   * and tenants, and admit people from outside them.
   */
  void allowExternal(String org) {
    append(org, Op.ORG_UPDATE, TeamsJson.object().put("allowExternal", true));
  }

  /**
   * Hosts admit nobody (the owner's decision of 2026-11-20): only an admin adds people to an organization, so the
   * setting that let hosts admit colleagues is turned on no more. Turning it off stays the page's.
   */
  void letHostsAdmit(String org) {
    throw ProblemException.conflict("Only an admin adds people", "Only an admin adds people to an organization: "
        + "hosts admit nobody.");
  }

  /**
   * The source a confirmed action binds to a company: the signed-in person's own Workspace domain or Entra tenant,
   * which the organization's rules let an admin bind from their own enrollment.
   *
   * @throws ProblemException 409 when there is none to bind: a group, a personal account, a source bound already
   */
  Source ownSource(String org) {
    OrgState s = state(org);
    TeamAccounts.Account me = me();
    if (!s.company()) {
      throw ProblemException.conflict("A company's", "Only a company is bound to domains and tenants.");
    }
    if (me.organization() == null) {
      throw ProblemException.conflict("A work account is needed", "Sign in with an account of the domain or tenant "
          + "to bind.");
    }
    if (s.sources().contains(new OrgState.Source(me.provider(), me.organization()))) {
      throw ProblemException.conflict("Bound already", "Your account's domain or tenant is bound to " + s.name()
          + " already.");
    }
    boolean tenant = "tenant".equals(OrgOperation.sourceMember(me.provider()));
    return new Source(me.provider() + ":" + me.organization(), me.provider(), tenant ? null : me.organization(),
        tenant ? me.organization() : null);
  }

  /**
   * Binds {@code source} to a company, as a confirmed action: its people count as the company's own from then on.
   * It is the signed-in person's own domain or tenant ({@link #ownSource}), or nothing is bound.
   */
  Source bindSource(String org, Source source) {
    Source mine = ownSource(org);
    if (!mine.equals(source)) {
      throw ProblemException.conflict("Changed meanwhile", "Your account's domain or tenant isn't the one you "
          + "confirmed. Look at it again, then confirm.");
    }
    ObjectNode f = TeamsJson.object().put("provider", source.provider());
    f.put(OrgOperation.sourceMember(source.provider()), source.tenant() != null ? source.tenant() : source.domain());
    append(org, Op.SOURCE_ADD, f);
    return source;
  }

  /** What the page answers to a change that widens an organization: it is a confirmed action (docs/teams.md §6). */
  private static ProblemException confirmInApp(String detail, String field) {
    return ProblemException.unprocessable("Confirm in the desktop app", detail, field);
  }

  public void removeSource(String org, String source) {
    int colon = source == null ? -1 : source.indexOf(':');
    if (colon < 1) {
      throw ProblemException.notFound("Not found", "The company has no such domain or tenant.");
    }
    String provider = source.substring(0, colon);
    ObjectNode f = TeamsJson.object().put("provider", provider);
    f.put(OrgOperation.sourceMember(provider), source.substring(colon + 1));
    append(org, Op.SOURCE_REMOVE, f);
  }

  /** A source as the page shows it, with how the history says it was bound ({@code null}: not bound). */
  private static Source source(OrgState.Source src, OrgState.Binding how) {
    boolean tenant = "tenant".equals(OrgOperation.sourceMember(src.provider()));
    String unicode = tenant ? null : DomainNames.unicode(src.value());
    return new Source(src.provider() + ":" + src.value(), src.provider(), tenant ? null : src.value(),
        tenant ? src.value() : null, how == null ? null : how.how(), how == null ? null : how.address(),
        how == null ? null : how.at(), unicode == null || unicode.equals(src.value()) ? null : unicode);
  }

  // ── Trusted domains ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * What a company's domain field shows its admin (docs/teams.md §6, "Trusted domains"): their own domain or tenant
   * while it isn't bound, the provider whose accounts a typed domain binds, and the members whose computers must
   * update GateRook before a domain that isn't the admin's own is trusted.
   */
  public TrustedDomains domains(String org) {
    OrgState s = adminState(org);
    TeamAccounts.Account me = me();
    List<Behind> behind = List.of();
    boolean serviceReady = true;
    try {
      behind = behind(s.id());
    } catch (TeamServiceClient.Failure f) {
      if (f.status() != 404) {
        throw Teams.problem(f);
      }
      // A Team Service that doesn't know the question takes no domain an admin trusts either.
      serviceReady = false;
    }
    return new TrustedDomains(ownUnbound(s, me), typedProvider(me), behind, serviceReady);
  }

  /**
   * The domain a confirmed action would trust, checked against the history this computer verified: what the prompt
   * describes. The admin's own domain binds as theirs; any other needs every member's computer to read such a
   * binding, which the Team Service is asked first.
   *
   * @throws ProblemException 409 when the domain can't be trusted now: not a company, not an admin's signing
   *     computer, trusted already, too many, or members who must update first; 422 for what isn't a domain GateRook
   *     trusts (a public suffix, a public email domain, an address, one label)
   */
  TrustedDomain trustedDomain(String org, String typed) {
    OrgState s = adminState(org);
    TeamAccounts.Account me = me();
    if (!s.roots().containsKey(deviceId())) {
      throw ProblemException.conflict("Not from this computer", "Add it from a computer that signs for "
          + s.name() + "'s admins.");
    }
    String domain = typedDomain(typed);
    if (bound(s, domain)) {
      throw ProblemException.conflict("Trusted already", DomainNames.unicode(domain) + " is one of " + s.name()
          + "'s domains already.");
    }
    if (s.sources().size() >= OrgOperation.MAX_SOURCES) {
      throw ProblemException.conflict("Too many domains", "A company has at most " + OrgOperation.MAX_SOURCES
          + " domains and tenants. Remove one first.");
    }
    String provider = typedProvider(me);
    boolean own = provider.equals(me.provider()) && domain.equals(me.organization());
    if (!own) {
      List<Behind> behind;
      try {
        behind = behind(s.id());
      } catch (TeamServiceClient.Failure f) {
        if (f.status() == 404) {
          throw ProblemException.conflict("Not available yet", "GateRook's team service doesn't take trusted "
              + "domains yet.");
        }
        throw Teams.problem(f);
      }
      if (!behind.isEmpty()) {
        throw ProblemException.conflict("Members need a newer GateRook", "Before a domain is trusted, every "
            + "member's computer needs a GateRook that reads it. Waiting for "
            + String.join(", ", behind.stream().map(Behind::address).toList()) + ".");
      }
    }
    Source source = source(new OrgState.Source(provider, domain), null);
    return new TrustedDomain(source, own, becomeInternal(s, source));
  }

  /** Trusts a domain this computer checked, as confirmed: {@code source.add} of that domain. */
  Source bindTrusted(String org, TrustedDomain trusted) {
    ObjectNode f = TeamsJson.object().put("provider", trusted.source().provider());
    f.put("domain", trusted.source().domain());
    append(org, Op.SOURCE_ADD, f);
    return trusted.source();
  }

  /** The addresses of the external members that binding the signed-in person's own source makes the company's own. */
  List<String> becomeInternal(String org, Source source) {
    return becomeInternal(state(org), source);
  }

  /**
   * The addresses of the external members that binding {@code source} makes the company's own: whose certificate
   * names it, or, for a domain, whose vouched address is at it.
   */
  private static List<String> becomeInternal(OrgState s, Source source) {
    String value = source.tenant() != null ? source.tenant() : source.domain();
    List<String> out = new ArrayList<>();
    for (OrgState.Member m : s.members().values()) {
      boolean byOrganization = source.provider().equals(m.account().provider()) && value.equals(m.organization());
      boolean byAddress = source.domain() != null && source.domain().equals(DomainNames.ofAddress(m.address()));
      if (m.external() && (byOrganization || byAddress)) {
        out.add(m.address());
      }
    }
    return out;
  }

  /** The verified state of a company the signed-in person administers: what the domain field is for. */
  private OrgState adminState(String org) {
    OrgState s = state(org);
    if (!s.company()) {
      throw ProblemException.conflict("A company's", "Only a company has trusted domains and tenants.");
    }
    if (!s.admin(me().accountKey())) {
      throw ProblemException.conflict("Only an admin", "Only an admin of " + s.name() + " adds its domains.");
    }
    return s;
  }

  /** A typed domain in its ASCII form, or a 422 that says why it isn't one GateRook trusts. */
  private static String typedDomain(String typed) {
    String domain;
    try {
      domain = DomainNames.normalize(typed);
    } catch (ProtocolException e) {
      throw ProblemException.unprocessable("Not a domain", "Type a domain name, like acme.com.", "/domain");
    }
    boolean suffix;
    try {
      suffix = com.google.common.net.InternetDomainName.from(domain).isPublicSuffix();
    } catch (IllegalArgumentException e) {
      throw ProblemException.unprocessable("Not a domain", "Type a domain name, like acme.com.", "/domain");
    }
    if (suffix) {
      throw ProblemException.unprocessable("Shared by many", domain + " is a suffix many owners share. Type your own "
          + "domain under it.", "/domain");
    }
    // Anyone can get an address at a public mail domain, so none is ever a company's: its people join as external
    // members. GateRook's one list of them (MailDomains), which Invite people reads too.
    if (MailDomains.isPublic(domain)) {
      throw ProblemException.unprocessable("A personal email domain", domain + " is a public email domain: anyone can "
          + "get an address there, so it is never a company's own. Its people join only as external members (Allow "
          + "external members).", "/domain");
    }
    return domain;
  }

  /** Whether a domain is one of the company's domains, whichever provider's accounts it was bound for. */
  private static boolean bound(OrgState s, String domain) {
    return s.sources().stream().anyMatch(src -> src.domain() && src.value().equals(domain));
  }

  /** The signed-in person's own domain or tenant when the company doesn't bind it; {@code null} otherwise. */
  private static Source ownUnbound(OrgState s, TeamAccounts.Account me) {
    if (me.organization() == null || s.sources().contains(new OrgState.Source(me.provider(), me.organization()))) {
      return null;
    }
    boolean tenant = "tenant".equals(OrgOperation.sourceMember(me.provider()));
    return new Source(me.provider() + ":" + me.organization(), me.provider(), tenant ? null : me.organization(),
        tenant ? me.organization() : null);
  }

  /**
   * The provider a typed domain binds for: the admin's own when their accounts name a domain (Google Workspace, or a
   * development build's test provider), otherwise Google's. Whichever it is, a domain counts for every provider's
   * accounts whose vouched address is at it (docs/teams.md §6).
   */
  private static String typedProvider(TeamAccounts.Account me) {
    return !"entra".equals(me.provider()) && "domain".equals(OrgOperation.sourceMember(me.provider()))
        ? me.provider() : "google";
  }

  /** The members whose computers the Team Service says must run a newer GateRook before a domain is trusted. */
  private List<Behind> behind(String org) {
    JsonNode r;
    try {
      r = accounts.call("GET", "/v1/orgs/" + org + "/log-readiness", null);
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
    List<Behind> out = new ArrayList<>();
    if (r != null) {
      for (JsonNode m : r.path("behind")) {
        List<BehindDevice> devices = new ArrayList<>();
        for (JsonNode d : m.path("devices")) {
          devices.add(new BehindDevice(text(d, "name"), text(d, "appVersion")));
        }
        String address = text(m, "address");
        if (!address.isEmpty()) {
          out.add(new Behind(address, List.copyOf(devices)));
        }
      }
    }
    return out;
  }

  // ── Members ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Invites addresses to an organization, each as a signed invitation. Somebody outside a company's own domains is
   * invited as external, which the company must allow; whoever accepts is admitted by an admin's computer.
   */
  public void invite(String org, List<String> addresses, String team) {
    invite(org, addresses, team, null);
  }

  /**
   * As {@link #invite(String, List, String)}, with the role the people take once they join: {@code host} (of
   * {@code team}, or of the whole organization) or {@code admin}; {@code null} for clients. The role is no part of
   * the signed invitation: this computer keeps it beside each invitation ({@link InviteRoleStore}) and signs it once
   * the person joins, as the invitation's confirmed prompt said.
   *
   * @return the invitations as they were signed
   */
  public List<OrgState.Invitation> invite(String org, List<String> addresses, String team, String role) {
    return inviteTeams(org, addresses, invitationTeams(team, null), role);
  }

  static List<String> invitationTeams(String legacyTeam, List<String> selected) {
    if (selected == null) return legacyTeam == null || legacyTeam.isBlank() ? List.of() : List.of(Teams.segment(legacyTeam));
    if (legacyTeam != null || selected.size() > OrgOperation.MAX_INVITATION_TEAMS
        || selected.stream().anyMatch(id -> !TeamsJson.isId(id)) || selected.stream().distinct().count() != selected.size()) {
      throw ProblemException.unprocessable("Invalid teams", "Select up to " + OrgOperation.MAX_INVITATION_TEAMS
          + " different teams from this organization.", "/teams");
    }
    return selected.stream().sorted().toList();
  }

  List<OrgState.Invitation> inviteTeams(String org, List<String> addresses, List<String> teams, String role) {
    if ("host".equals(role) && teams.size() > 1) {
      throw ProblemException.unprocessable("Choose one host scope", "A host serves one team or the entire organization.", "/teams");
    }
    if (role != null && !InviteRoleStore.ROLES.contains(role)) {
      throw ProblemException.unprocessable("Unknown role", "People join as clients, hosts or admins.", "/role");
    }
    if (addresses == null || addresses.isEmpty() || addresses.size() > MAX_INVITES) {
      throw ProblemException.unprocessable("Addresses needed", "Enter between 1 and " + MAX_INVITES
          + " email addresses.", "/addresses");
    }
    List<String> normalized = new ArrayList<>();
    for (String a : addresses) {
      try {
        normalized.add(Addresses.normalize(a));
      } catch (RuntimeException e) {
        throw ProblemException.unprocessable("Not an address", "“" + clip(a) + "” isn't an email address.",
            "/addresses");
      }
    }
    OrgState s = state(org);
    // Whom only an emailed code can vouch for never takes a host role, nor a company's administration (the owner's
    // decision of 2026-11-21): refused before anything is signed.
    List<String> byCode = normalized.stream().distinct().filter(EmailIdentity::offeredFor).toList();
    if (!byCode.isEmpty() && ("host".equals(role) || "admin".equals(role) && s.company())) {
      throw ProblemException.unprocessable("host".equals(role) ? "Not as a host" : "Not as an admin",
          String.join(", ", byCode.subList(0, Math.min(3, byCode.size()))) + (byCode.size() > 3 ? " and others"
              : "") + (byCode.size() == 1 ? " signs" : " sign") + " in with a code GateRook emails, so "
              + ("host".equals(role) ? "can't be a host. Invite them as clients." : "can't administer a company. "
              + "Invite them as clients."), "/role");
    }
    Instant now = clock.instant();
    // All of them or none: an invitation holds a place of the member limit, so a request that would go past it
    // is refused before anything is signed, and leaves no invitation behind.
    Set<String> open = new java.util.HashSet<>();
    s.invitations().values().stream().filter(i -> i.until().isAfter(now)).forEach(i -> open.add(i.address()));
    long places = normalized.stream().distinct().filter(a -> !open.contains(a)).count();
    int limit = get(org).memberLimit();
    if (limit > 0 && s.members().size() + open.size() + places > limit) {
      throw ProblemException.conflict("Member limit reached", "This organization has as many members as it may "
          + "have (" + limit + (limit == DEFAULT_MEMBER_LIMIT ? " unless support raised it" : "") + "), counting "
          + "the invitations that wait. Contact " + SUPPORT + " to add more.");
    }
    Instant until = now.plus(INVITATION_LASTS).truncatedTo(ChronoUnit.SECONDS);
    String id = Teams.segment(org);
    String inTeam = teams.size() == 1 ? teams.getFirst() : null;
    if (!s.teams().keySet().containsAll(teams)) {
      throw ProblemException.notFound("No such team", "The organization has no such team.");
    }
    List<OrgState.Invitation> invited = new ArrayList<>();
    List<InviteRoleStore.Pending> roles = new ArrayList<>();
    for (String address : normalized.stream().distinct().toList()) {
      ObjectNode f = TeamsJson.object().put("address", address).put("external", external(s, address));
      if (inTeam != null) {
        f.put("team", inTeam);
      } else if (!teams.isEmpty()) {
        teams.forEach(f.putArray("teams")::add);
      }
      f.put("until", until.getEpochSecond());
      append(id, Op.MEMBER_INVITE, f);
      // The invitation as the history holds it now: an address has one open invitation, the newest.
      OrgState.Invitation made = state(id).invitations().values().stream().filter(i -> i.address().equals(address))
          .reduce((a, b) -> b.at().isAfter(a.at()) ? b : a).orElse(null);
      if (made != null) {
        invited.add(made);
        if (role != null) {
          roles.add(new InviteRoleStore.Pending(id, made.id(), address, role, "host".equals(role) ? inTeam : null,
              made.until(), 0));
        }
      }
    }
    inviteRoles.add(roles);
    return invited;
  }

  /** Whether to invite an address as external: see {@link #invitesAsExternal}. */
  private static boolean external(OrgState s, String address) {
    return s.company() && invitesAsExternal(s.sources(), s.members().values(), s.allowExternal(), address);
  }

  /**
   * Whether a company invites {@code address} as external: outside its own domains, as far as an address says. It is
   * the company's own at one of its domains, or at the domain of a member who belongs to one of its sources by their
   * certificate: the team service learnt that domain from their sign-in and admits an invitation there as the
   * company's own. The rest is outside a company that has domains. A company bound only to Entra tenants can't tell
   * from an address; the person's certificate says it when they accept. While it admits external members, it invites
   * such an address as external, which the team service admits, and whoever accepts it from one of its tenants still
   * joins as its own, since only an external member needs an external invitation. While it admits none, the
   * invitation names the address its own, and the team service admits that only at a domain its tenants' people
   * signed in with.
   */
  static boolean invitesAsExternal(List<OrgState.Source> sources, Collection<OrgState.Member> members,
      boolean allowExternal, String address) {
    String domain = address.substring(address.lastIndexOf('@') + 1);
    boolean domains = false;
    for (OrgState.Source src : sources) {
      if (src.domain()) {
        domains = true;
        if (src.value().equalsIgnoreCase(domain)) {
          return false;
        }
      }
    }
    for (OrgState.Member m : members) {
      String theirs = DomainNames.ofAddress(m.address());
      if (m.organization() != null && sources.contains(new OrgState.Source(m.account().provider(), m.organization()))
          && domain.equalsIgnoreCase(theirs)) {
        return false;
      }
    }
    return domains || allowExternal;
  }

  /** Replaces only the team memberships an existing invitation grants at admission. */
  void setInvitationTeams(String org, String invitation, List<String> teams, String version) {
    OrgState s = state(org);
    if (!Long.toString(s.seq()).equals(version)) {
      throw ProblemException.conflict("Invitation changed", "Open the current invitation and review its teams again.");
    }
    var fields = TeamsJson.object().put("invite", invitation);
    invitationTeams(null, teams).forEach(fields.putArray("teams")::add);
    appendAt(org, s, Op.MEMBER_INVITE_TEAMS, fields);
  }

  /** Withdraws an invitation that waits. */
  public void uninvite(String org, String invitation) {
    append(org, Op.MEMBER_UNINVITE, TeamsJson.object().put("invite", invitation));
  }

  /**
   * Makes a member an admin ({@code admin}: the computer the history names as theirs joins the root set) or not
   * ({@code member}: their computers leave it). With a threshold above one this is a proposal the other admins
   * sign.
   *
   * @return the proposal that waits, or {@code null} when the change is made
   */
  public Proposal setRole(String org, String member, String role) {
    return setRole(org, member, role, null);
  }

  Proposal setRole(String org, String member, String role, String expectedHead) {
    if (role == null || !ORG_ROLES.contains(role)) {
      throw ProblemException.unprocessable("Unknown role", "A member is an admin or not.", "/role");
    }
    OrgState s = state(org);
    if (expectedHead != null && !expectedHead.equals(s.head())) {
      throw ProblemException.conflict("Membership changed", "Read the current admission before promoting this member.");
    }
    OrgState.Member m = member(s, member);
    String key = m.account().key();
    ObjectNode f = TeamsJson.object();
    ArrayNode add = f.putArray("add");
    ArrayNode remove = f.putArray("remove");
    int k = s.k();
    if (role.equals("admin")) {
      if (s.admin(key)) {
        return null;
      }
      if (s.company() && EmailIdentity.PROVIDER.equals(m.account().provider())) {
        // A company's admins sign for it from computers whose owners an identity provider vouches for, never only
        // GateRook's emailed code (the owner's decision of 2026-11-21).
        throw ProblemException.conflict("Not as an admin", m.address() + " signs in with a code GateRook emails, "
            + "so can't administer a company.");
      }
      if (s.removed(m.device())) {
        throw ProblemException.conflict("No computer of theirs", "The computer " + m.address() + " joined from was "
            + "removed from their account. Put another computer of theirs in its place first.");
      }
      add.add(attest(org, key, m.device(), m.key()).rootEntry());
    } else {
      List<OrgState.Signer> theirs = s.rootDevices(key);
      if (theirs.isEmpty()) {
        return null;
      }
      theirs.forEach(d -> remove.add(d.id()));
      k = Math.min(k, s.roots().size() - theirs.size());
    }
    f.put("k", Math.max(1, k));
    return logs.atHead(org, s.head(), () -> settle(org, s, logs.sign(org, Op.ROOT_CHANGE, f)));
  }

  /**
   * Takes one computer out of the root set: one that was removed from its admin's account, which the history names
   * until the admins say otherwise. The admin's other computers keep signing; without any, the person is no admin
   * any more.
   */
  public Proposal removeRootComputer(String org, String device) {
    OrgState s = state(org);
    OrgState.Signer root = s.roots().get(device);
    if (root == null || root.recovery()) {
      throw ProblemException.notFound("Not a signing computer", "That computer doesn't sign for this organization.");
    }
    ObjectNode f = TeamsJson.object();
    f.putArray("add");
    f.putArray("remove").add(device);
    f.put("k", Math.max(1, Math.min(s.k(), s.roots().size() - 1)));
    return root(org, Op.ROOT_CHANGE, f);
  }

  /** Changes how many admins a change of the admins needs. */
  public Proposal setThreshold(String org, int threshold) {
    ObjectNode f = TeamsJson.object();
    f.putArray("add");
    f.putArray("remove");
    f.put("k", threshold);
    return root(org, Op.ROOT_CHANGE, f);
  }

  /**
   * Makes a recovery code for the organization, replacing the one it has: the code is answered this once, and with a
   * threshold above one it counts only once the other admins signed.
   */
  public Created replaceRecovery(String org) {
    OrgState s = state(org);
    String code = OrgRecovery.newCode(random);
    ObjectNode f = TeamsJson.object();
    f.putArray("add").add(OrgOperation.recoverySigner(OrgRecovery.publicKey(code)));
    ArrayNode remove = f.putArray("remove");
    s.recovery().ifPresent(old -> remove.add(old.id()));
    f.put("k", s.k());
    root(org, Op.ROOT_CHANGE, f);
    return new Created(get(org), code);
  }

  /**
   * Recovers admin access with the organization's recovery code (docs/teams.md §11): the code signs a change that
   * puts this computer into the root set. The person is a member; with a threshold above one the other signatures
   * still come from admins.
   */
  public Proposal recover(String org, String code) {
    if (code == null || !OrgRecovery.isCode(code)) {
      throw ProblemException.unprocessable("Not a recovery code", "Enter all five groups of the recovery code, or the full 26-character code from an earlier version.",
          "/code");
    }
    OrgState s = state(org);
    TeamAccounts.Account me = me();
    com.gaterook.teams.protocol.OrgSigner recovery = OrgRecovery.signer(code);
    if (s.roots().get(recovery.id()) == null) {
      throw ProblemException.conflict("Another code", "This isn't the recovery code of " + s.name() + ".");
    }
    if (!s.member(me.accountKey())) {
      throw ProblemException.conflict("Not a member", "Recovering admin access is for a member of " + s.name()
          + ".");
    }
    ObjectNode f = TeamsJson.object();
    f.putArray("add").add(thisComputer().rootEntry());
    f.putArray("remove");
    f.put("k", s.k());
    String jws = change(() -> logs.sign(org, Op.ROOT_CHANGE, f, recovery));
    return settle(org, s, jws);
  }

  /**
   * Deletes an organization after its signing threshold is met. A company also requires its creator to sign.
   */
  public Proposal delete(String org) {
    OrgState s = state(org);
    Op op = s.company() ? Op.COMPANY_DELETE : Op.ORG_DELETE;
    if (s.company() && s.roots().keySet().stream().noneMatch(s::creatorDevice)) {
      throw ProblemException.conflict("Creator signature unavailable", "The company creator needs an authorized signing computer.");
    }
    return settle(org, s, change(() -> logs.sign(org, op, TeamsJson.object())));
  }

  /** Removes a member: their grants in the organization end on every host that reads the history. */
  public void removeMember(String org, String member) {
    OrgState s = state(org);
    ObjectNode f = TeamsJson.object().put("reason", "removed");
    f.set("account", member(s, member).account().toJson());
    append(org, Op.MEMBER_REMOVE, f);
  }

  /** The signed-in person leaves an organization, from a computer its history names as theirs. */
  public void leave(String org) {
    OrgState s = state(org);
    TeamAccounts.Account me = me();
    OrgState.Member m = s.members().get(me.accountKey());
    if (m == null) {
      throw ProblemException.conflict("Not a member", "You aren't a member of this organization.");
    }
    named(s, me.accountKey(), "leave");
    ObjectNode f = TeamsJson.object().put("reason", "left");
    f.set("account", m.account().toJson());
    append(org, Op.MEMBER_REMOVE, f);
  }

  /**
   * Refuses a person's own action from a computer the history doesn't name as theirs, saying which one can: the
   * rules take such an action only from an attested computer.
   */
  void named(OrgState s, String accountKey, String what) {
    String device = deviceId();
    Map<String, ECPublicKey> theirs = s.devices(accountKey, clock.instant());
    if (device != null && theirs.containsKey(device)) {
      return;
    }
    OrgState.Member m = s.members().get(accountKey);
    if (theirs.isEmpty() && m != null && s.removed(m.device())) {
      throw ProblemException.conflict("Not from this computer", "To " + what + ", " + s.name() + "'s history has to "
          + "name this computer as yours, and it names none of yours now: the computer you joined from was removed "
          + "from your account. Ask an admin to put this computer in its place, or to remove you.");
    }
    String which = theirs.isEmpty() ? "" : " (its id starts with " + theirs.keySet().iterator().next()
        .substring(0, 8) + ")";
    throw ProblemException.conflict("Not from this computer", "To " + what + ", use the computer " + s.name()
        + " knows as yours" + which + ", or ask an admin.");
  }

  /**
   * Puts another computer of a member in the place of the one the history names for them (a lost or a new
   * computer), as a confirmed action: this admin's device verifies that computer's certificate and signs the
   * {@code member.device} that names it. The computer before signs nothing for them any more, unless it is an
   * admin's or holds their host role.
   */
  public Org replaceComputer(String org, String member, String device) {
    String id = Teams.segment(org);
    OrgState s = state(id);
    OrgState.Member m = member(s, member);
    String key = m.account().key();
    if (device == null || !OrgOperation.isDeviceId(device)) {
      throw ProblemException.unprocessable("Which computer", "Choose one of their computers.", "/device");
    }
    if (s.removed(device)) {
      // The history attests a removed computer for nobody again (docs/teams.md §11), though its record of the member
      // may still name it as the one they joined from.
      throw ProblemException.conflict("Removed computer", "That computer was removed from their account. Choose "
          + "another one of theirs.");
    }
    if (device.equals(m.device())) {
      throw ProblemException.conflict("Already theirs", "The organization's history names that computer for them "
          + "already.");
    }
    Attested a = attest(id, key, device, null);
    ObjectNode f = TeamsJson.object().put("certificate", a.certificate());
    f.set("account", m.account().toJson());
    f.set("device", OrgOperation.device(a.key()));
    append(id, Op.MEMBER_DEVICE, f);
    return get(id);
  }

  /**
   * The accepted invitations that wait for an admin ({@link Accepted}): those of people whose address only an emailed
   * code vouches for.
   */
  public List<Accepted> waitingForAdmin(String org) {
    String id = Teams.segment(org);
    OrgLogs.Followed f = read(id);
    OrgState s = f != null && f.trusted() ? f.state() : null;
    List<Accepted> out = new ArrayList<>();
    for (JsonNode a : admissions(id)) {
      if ("invitation".equals(text(a, "kind"))) {
        Accepted waiting = acceptedByEmailCode(s, a);
        if (waiting != null) {
          out.add(waiting);
        }
      }
    }
    return out;
  }

  /**
   * An invitation accepted by somebody whose address an emailed code vouches for, as admins see it while it waits for
   * one of them, or {@code null} for any other accepted invitation. One whose certificate doesn't verify is shown
   * when the Team Service lists it as an emailed code's, with the reason they can't be let in.
   */
  private Accepted acceptedByEmailCode(OrgState s, JsonNode a) {
    JsonNode listed = a.path("account");
    OrgState.Invitation invitation = s == null ? null : s.invitations().get(text(a, "id"));
    if (invitation == null || !invitation.until().isAfter(clock.instant())) {
      return null;
    }
    try {
      Admission who = admission(s, a, invitation);
      if (!who.emailCode()) {
        return null;
      }
      return new Accepted(text(a, "id"), new Person(memberId(who.identity().accountKey()), null, who.address(),
          null, who.identity().provider()), time(a, "at"), who.listedOtherwise());
    } catch (ProblemException e) {
      if (!EmailIdentity.PROVIDER.equals(text(listed, "provider"))) {
        return null;
      }
      return new Accepted(text(a, "id"), new Person(memberId(text(listed, "accountKey")), null,
          invitation.address(), null, EmailIdentity.PROVIDER), time(a, "at"), e.getMessage());
    }
  }

  /** Invitations of the signed-in person to organizations. */
  public List<Invitation> invitations() {
    return each(Teams.service(() -> accounts.call("GET", "/v1/org-invitations", null)), i -> new Invitation(
        text(i, "id"), text(i.path("org"), "id"), text(i.path("org"), "name"), text(i.path("org"), "kind"),
        text(i, "role"), text(i.path("invitedBy"), "name"), time(i, "expiresAt")));
  }

  /**
   * The signed-in person accepts an invitation, on this computer, after they looked at who administers the
   * organization ({@link #firstContact}): the genesis they saw is pinned, and the acceptance waits for an admin's
   * computer, which admits this very computer.
   */
  public Org accept(String invitation, String org, String genesis) {
    String id = Teams.segment(org);
    if (genesis == null || !genesis.matches("[A-Za-z0-9_-]{43}")) {
      throw ProblemException.unprocessable("Company code needed", "Look at the organization first.", "/genesis");
    }
    Teams.service(() -> {
      logs.pin(id, genesis);
      return null;
    });
    Teams.service(() -> accounts.call("POST", "/v1/org-invitations/" + Teams.segment(invitation) + "/acceptance",
        TeamsJson.object()));
    return get(id);
  }

  public void decline(String invitation) {
    Teams.service(() -> accounts.call("POST", "/v1/org-invitations/" + Teams.segment(invitation) + "/decline",
        TeamsJson.object()));
  }

  // ── Admitting ────────────────────────────────────────────────────────────────────────────────────────────────

  /** What waits to be admitted in {@code org}, as the Team Service lists it to its admins and hosts. */
  private List<JsonNode> admissions(String org) {
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + org + "/admissions", null));
    List<JsonNode> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      list.forEach(out::add);
    }
    return out;
  }

  /**
   * The person who accepted invitation {@code invitation} while only an emailed code vouches for their address, as
   * the certificate of the computer they accepted from says: what the confirmed action that lets them in describes,
   * and then admits.
   *
   * @throws ProblemException 404 when nobody accepted that invitation, 409 when it ended, when the certificate
   *                          doesn't verify, or when an admin's computer completes it by itself
   */
  Admission accepted(String org, String invitation) {
    String id = Teams.segment(org);
    OrgState s = state(id);
    for (JsonNode a : admissions(id)) {
      if ("invitation".equals(text(a, "kind")) && text(a, "id").equals(invitation)) {
        OrgState.Invitation open = s.invitations().get(invitation);
        if (open == null || !open.until().isAfter(clock.instant())) {
          throw ProblemException.conflict("Invitation ended", "That invitation was withdrawn or ran out.");
        }
        Admission who = admission(s, a, open);
        if (!who.emailCode()) {
          throw ProblemException.conflict("Let in by itself", "An admin's computer lets this person in by itself.");
        }
        return who;
      }
    }
    throw ProblemException.notFound("Nothing to admit", "Nobody accepted that invitation.");
  }

  /**
   * Lets in, as a confirmed action, somebody whose address only an emailed code vouches for and who accepted their
   * invitation: this admin's device signs the {@code member.add} that names them as {@code who} describes them,
   * their certificate's account, address and computer.
   */
  void admit(String org, Admission who) {
    String id = Teams.segment(org);
    admit(id, state(id), who, "invite", who.invitation().id(), who.invitation());
  }

  /**
   * Completes the invitations whose people accepted (docs/teams.md §11): an admin confirmed each invitation when
   * making it, so this admin's computer verifies the accepted person's certificate for the invited address and
   * signs the {@code member.add} without asking again. One that doesn't verify is left waiting.
   *
   * @return how many people were admitted
   */
  public int completeInvitations(String org) {
    String id = Teams.segment(org);
    OrgLogs.Followed f = logs.followed(id).orElse(null);
    String device = deviceId();
    if (f == null || !f.trusted() || device == null || !f.state().roots().containsKey(device)) {
      return 0;
    }
    int admitted = 0;
    for (JsonNode a : admissions(id)) {
      if (!"invitation".equals(text(a, "kind"))) {
        continue;
      }
      OrgState s = logs.trusted(id).orElse(null);
      OrgState.Invitation invitation = s == null ? null : s.invitations().get(text(a, "id"));
      if (invitation == null || !invitation.until().isAfter(clock.instant())) {
        continue;
      }
      try {
        Admission who = admission(s, a, invitation);
        if (who.emailCode()) {
          // An admin lets in by hand whom an emailed code vouches for (the owner's decision of 2026-11-21): the
          // person waits among the accepted invitations (waitingForAdmin).
          continue;
        }
        admit(id, s, who, "invite", invitation.id(), invitation);
        admitted++;
      } catch (RuntimeException e) {
        log.info("An accepted invitation to {} wasn't completed: {}", id, e.getMessage());
      }
    }
    return admitted;
  }

  private void admitSoon(String org) {
    if (org.isEmpty() || !admitting.add(org)) {
      return;
    }
    Thread.ofVirtual().name("org-admit").start(() -> {
      try {
        completeInvitations(org);
      } catch (RuntimeException e) {
        log.debug("The invitations of {} weren't completed: {}", org, e.toString());
      } finally {
        admitting.remove(org);
      }
    });
  }

  /**
   * One accepted invitation as the certificate of the computer the person accepted on says: it verifies with their
   * identity provider's keys, is that computer's, and vouches for the invited address. Whether they are the company's
   * own is what the certificate says against the company's sources: their Workspace domain or tenant, or the domain of
   * that address (docs/teams.md §6). The Team Service's listing names the account it holds the acceptance for: one
   * that isn't the certificate's is noted.
   */
  private Admission admission(OrgState s, JsonNode admission, OrgState.Invitation invitation) {
    String device = text(admission, "device");
    TeamPins.Pinned who;
    try {
      who = pins.check(DeviceCertificates.Certificate.fromJson(admission.path("certificate")),
          DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL));
    } catch (RuntimeException e) {
      throw ProblemException.conflict("Can't verify", "Their computer's proof of who they are doesn't verify. Ask "
          + "them to confirm who they are again in GateRook, then try again.");
    }
    if (!who.deviceId().equals(device)) {
      throw ProblemException.conflict("Can't verify", "The certificate is another computer's.");
    }
    VerifiedIdentity identity = who.identity();
    String address = invitation.address();
    if (address == null || !identity.vouchesFor(address)) {
      throw ProblemException.conflict("Can't verify", "Their identity provider doesn't vouch for that address.");
    }
    // The admission carries the organization the certificate names, so that every reader of the history checks it.
    String organization = identity.ownOrganization() == null ? null : OrgText.lowerAscii(identity.ownOrganization());
    String normalized = Addresses.normalize(address);
    // Their Workspace domain or tenant, or the domain of the address their provider vouches for (docs/teams.md §6).
    boolean internal = s.company() && s.own(identity.provider(), organization, normalized);
    String listed = text(admission.path("account"), "accountKey");
    String otherwise = listed.equals(identity.accountKey()) ? null : "GateRook Teams lists this acceptance under "
        + "another account than the one " + normalized + " signed in with on the computer that accepted. Ask them to "
        + "accept the invitation again.";
    return new Admission(text(admission, "id"), identity, normalized, organization, s.company() && !internal,
        who.deviceId(), who.key(), who.certificateHash(), otherwise, invitation);
  }

  /**
   * Signs the {@code member.add} of one admission as {@code who} describes it. An internal invitation admits only
   * somebody of the company's own domain or tenant, and somebody external only a company that admits external
   * members.
   */
  private void admit(String org, OrgState s, Admission who, String way, String id, OrgState.Invitation invitation) {
    if (who.listedOtherwise() != null) {
      throw ProblemException.conflict("Can't verify", who.listedOtherwise());
    }
    if (who.external() && invitation != null && !invitation.external()) {
      throw ProblemException.conflict("Outside the company", who.address() + " isn't of the company's own domains. "
          + "Invite them as an external member.");
    }
    if (who.external() && !s.allowExternal()) {
      throw ProblemException.conflict("Outside the company", who.address() + " isn't of the company's own domains, "
          + "and " + s.name() + " admits no external members.");
    }
    ObjectNode f = TeamsJson.object().put("address", who.address()).put("external", who.external())
        .put("certificate", who.certificate()).put(way, id);
    if (who.organization() != null) {
      f.put("organization", who.organization());
    }
    f.set("account", OrgOperation.account(who.identity().provider(), who.identity().accountKey()));
    f.set("device", OrgOperation.device(who.key()));
    append(org, Op.MEMBER_ADD, f);
  }

  // ── Teams ────────────────────────────────────────────────────────────────────────────────────────────────────

  public Team createTeam(String org, String name) {
    String n = name(name, "/name");
    byte[] id = new byte[16];
    random.nextBytes(id);
    String team = "tm_" + B64.encode(id);
    append(org, Op.TEAM_CREATE, TeamsJson.object().put("team", team).put("name", n));
    return team(org, team);
  }

  public Team renameTeam(String org, String team, String name) {
    append(org, Op.TEAM_UPDATE, TeamsJson.object().put("team", Teams.segment(team)).put("name", name(name,
        "/name")));
    return team(org, team);
  }

  public void deleteTeam(String org, String team) {
    append(org, Op.TEAM_DELETE, TeamsJson.object().put("team", Teams.segment(team)));
  }

  /**
   * Changes a team member's role there, as the page may by itself: a team's admin becomes a member of it. Putting
   * somebody in a team, or making them its admin, gives them what the team is given: a confirmed action
   * ({@link #putTeamMember}), refused here.
   */
  public void setTeamMember(String org, String team, String member, String role) {
    String id = Teams.segment(org);
    OrgState s = state(id);
    TeamChange change = teamChange(s, team, member, role);
    if (change.widens()) {
      throw confirmInApp(change.now() == null ? "Adding somebody to a team is confirmed in the GateRook desktop app."
          : "Making somebody a team's admin is confirmed in the GateRook desktop app.", null);
    }
    // Signed against the history just checked: should they leave the team meanwhile, the change can't put them back.
    appendAt(id, s, Op.TEAM_ADD, teamFields(change));
  }

  /**
   * What putting {@code member} in {@code team} with {@code role} ({@code member} when {@code null}) changes, by the
   * history this computer verified now.
   */
  TeamChange teamChange(String org, String team, String member, String role) {
    return teamChange(state(Teams.segment(org)), team, member, role);
  }

  private static TeamChange teamChange(OrgState s, String team, String member, String role) {
    String r = role == null ? "member" : role;
    if (!TEAM_ROLES.contains(r)) {
      throw ProblemException.unprocessable("Unknown role", "A team member is an admin or a member.", "/role");
    }
    OrgState.Team t = s.teams().get(Teams.segment(team));
    if (t == null) {
      throw ProblemException.notFound("No such team", "The organization has no such team.");
    }
    OrgState.Member m = member(s, member);
    return new TeamChange(t.id(), t.name(), m.account(), m.address(), r, t.members().get(m.account().key()));
  }

  /** Puts a member in a team, or gives them its admin role, as a confirmed action that described {@code change}. */
  void putTeamMember(String org, TeamChange change) {
    append(org, Op.TEAM_ADD, teamFields(change));
  }

  private static ObjectNode teamFields(TeamChange change) {
    ObjectNode f = TeamsJson.object().put("team", change.team()).put("role", change.role());
    f.set("account", change.account().toJson());
    return f;
  }

  public void removeTeamMember(String org, String team, String member) {
    OrgState s = state(org);
    OrgState.Member m = member(s, member);
    String me = me().accountKey();
    if (m.account().key().equals(me) && !s.admin(me)) {
      named(s, me, "leave the team");
    }
    ObjectNode f = TeamsJson.object().put("team", Teams.segment(team));
    f.set("account", m.account().toJson());
    append(org, Op.TEAM_REMOVE, f);
  }

  private Team team(String org, String team) {
    return get(org).teams().stream().filter(t -> t.id().equals(team)).findFirst().orElseThrow(() ->
        ProblemException.notFound("No such team", "The organization has no such team."));
  }

  // ── Policy, history and audit ────────────────────────────────────────────────────────────────────────────────

  /**
   * The organization's policy as the history this computer verified holds it (docs/teams.md §6): every setting, at
   * its default where the history states none, with the {@code version} the history gives it. Sent
   * back with that version, a change is refused when the policy changed meanwhile.
   */
  public JsonNode policy(String org) {
    OrgState s = state(org);
    ObjectNode out = OrgPolicies.complete(s.policy());
    out.put("version", s.policyVersion());
    return out;
  }

  /**
   * Sets the organization's policy, as the page may by itself: one that keeps every setting as strict as the one in
   * force, or makes it stricter. A looser one is a confirmed action ({@link #putPolicy}), refused here.
   */
  public JsonNode setPolicy(String org, JsonNode policy) {
    String id = Teams.segment(org);
    putPolicy(id, stricter(policyChange(id, null, policy)));
    return policy(id);
  }

  /** A team's overrides of its organization's policy; only stricter values are accepted. */
  public JsonNode teamPolicy(String team) {
    return Teams.service(() -> accounts.call("GET", "/v1/teams/" + Teams.segment(team) + "/policy", null));
  }

  /**
   * Sets a team's overrides of its organization's policy, as the page may by itself: what the team's shares get stays
   * as strict as before, or gets stricter. A looser one is a confirmed action ({@link #putPolicy}), refused here.
   */
  public JsonNode setTeamPolicy(String org, String team, JsonNode policy) {
    String id = Teams.segment(org);
    putPolicy(id, stricter(policyChange(id, team, policy)));
    return teamPolicy(team);
  }

  private static PolicyChange stricter(PolicyChange change) {
    if (!change.loosened().isEmpty()) {
      throw confirmInApp("This policy is looser than the one in force: " + OrgPolicies.words(change.loosened())
          + ". Loosening a policy is confirmed in the GateRook desktop app.", "/policy");
    }
    return change;
  }

  /**
   * The policy {@code policy} would set, an organization's or with {@code team} a team's overrides, against the one
   * in force in the history this computer verified now: the version it gets and the settings it loosens. A
   * {@code version} member names the version it was made from, as {@link #policy} answered it: when the history moved
   * past that one meanwhile, nothing is set over another admin's change.
   *
   * @throws ProblemException 422 when it isn't a policy: an object at most {@value OrgText#MAX_POLICY_DEPTH} levels
   *                          deep, of whole numbers, text, switches and further objects; 409 when the policy changed
   *                          after the version it names
   */
  PolicyChange policyChange(String org, String team, JsonNode policy) {
    if (policy == null || !policy.isObject()) {
      throw ProblemException.unprocessable("Policy needed", "Send the whole policy.", "/policy");
    }
    ObjectNode body = ((ObjectNode) policy).deepCopy();
    JsonNode madeFrom = body.remove("version");
    // A setting nothing reads any more isn't signed again, whatever the page sent back of an older policy.
    OrgPolicies.withoutRetired(body);
    if (madeFrom != null && !(madeFrom.isIntegralNumber() && madeFrom.canConvertToInt())) {
      throw ProblemException.unprocessable("Not a policy", "The version is a whole number.", "/version");
    }
    try {
      Jcs.bytes(body);
    } catch (ProtocolException e) {
      throw ProblemException.unprocessable("Not a policy", "A policy holds whole numbers, text, true or false, and "
          + "further settings.", "/policy");
    }
    if (deeper(body, OrgText.MAX_POLICY_DEPTH)) {
      throw ProblemException.unprocessable("Not a policy", "A policy is at most " + OrgText.MAX_POLICY_DEPTH
          + " levels deep.", "/policy");
    }
    try {
      OrgOperation.checkHostingApproval(body, team != null);
    } catch (ProtocolException e) {
      throw ProblemException.unprocessable("Not a policy", e.getMessage(), "/policy/hosting/approval");
    }
    OrgState s = state(org);
    if (team == null) {
      changedSince(madeFrom, s.policyVersion(), s.name(), null);
      return new PolicyChange(null, null, body, s.policyVersion() + 1, OrgPolicies.organization(s.policy(), body));
    }
    OrgState.Team t = s.teams().get(Teams.segment(team));
    if (t == null) {
      throw ProblemException.notFound("No such team", "The organization has no such team.");
    }
    changedSince(madeFrom, t.policyVersion(), s.name(), t.name());
    return new PolicyChange(t.id(), t.name(), body, t.policyVersion() + 1, OrgPolicies.team(s.policy(), t.policy(),
        body));
  }

  /** Refuses a policy made from {@code madeFrom} when the history holds a later version of it by now. */
  private static void changedSince(JsonNode madeFrom, int now, String org, String team) {
    if (madeFrom != null && madeFrom.intValue() != now) {
      throw ProblemException.conflict("Changed meanwhile", "The policy of " + (team == null ? org : "the team "
          + team + " in " + org) + " changed since you opened it. Look at it again, then make your change.");
    }
  }

  /**
   * Sets a policy as {@code change} describes it, at the version it names: when another policy was set meanwhile,
   * the rules refuse this one, since it was compared with the one before.
   */
  void putPolicy(String org, PolicyChange change) {
    ObjectNode f = TeamsJson.object();
    if (change.team() != null) {
      f.put("team", change.team());
    }
    f.put("version", change.version());
    f.set("policy", change.policy().deepCopy());
    append(org, Op.POLICY_SET, f);
  }

  /** Whether {@code node} holds objects or arrays more than {@code levels} deep, itself counted. */
  private static boolean deeper(JsonNode node, int levels) {
    if (!node.isContainer()) {
      return false;
    }
    if (levels == 0) {
      return true;
    }
    for (JsonNode child : node) {
      if (deeper(child, levels - 1)) {
        return true;
      }
    }
    return false;
  }

  /**
   * The organization's history as this home verified it, newest first: each entry with its operation, who signed it
   * (by the address the history holds for them, or "the recovery code") and the operation's fields.
   */
  public List<HistoryEntry> history(String org) {
    String id = Teams.segment(org);
    read(id);
    List<OrgEntry> entries = logs.entries(id);
    List<HistoryEntry> out = new ArrayList<>();
    Map<String, String> signerAddress = new HashMap<>();
    OrgState s = null;
    for (OrgEntry e : entries) {
      com.gaterook.teams.protocol.OrgLog.Step step = com.gaterook.teams.protocol.OrgLog.apply(s, e);
      OrgState before = s;
      s = step.state();
      List<String> by = new ArrayList<>();
      for (com.gaterook.teams.protocol.OrgLog.SignedBy signer : step.applied().by()) {
        if (signer.account() == null) {
          by.add("the recovery code");
          continue;
        }
        OrgState.Member m = (before == null ? s : before).members().get(signer.account());
        String address = m != null ? m.address() : signerAddress.get(signer.account());
        by.add(address == null ? signer.account() : address);
      }
      s.members().values().forEach(m -> signerAddress.put(m.account().key(), m.address()));
      ObjectNode fields = step.applied().op().payload().deepCopy();
      for (String common : List.of("v", "type", "id", "org", "op", "iat", "exp", "base")) {
        fields.remove(common);
      }
      out.add(new HistoryEntry(e.seq(), e.at(), step.applied().op().op().wire(), by, fields, step.applied().op().id()));
    }
    return out.reversed();
  }

  public List<DirectoryShare> shareDirectory(String org) {
    String id = Teams.segment(org);
    OrgState state = state(id);
    if (state.deleted() || !state.admin(me().accountKey())) {
      throw ProblemException.notFound("Share directory unavailable", "Only administrators can view all shares in this organization.");
    }
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + id + "/shares?view=directory", null));
    if (list == null || !list.isArray()) {
      throw ProblemException.conflict("Share directory unavailable", "The organization’s share directory could not be read.");
    }
    List<DirectoryShare> shares = new ArrayList<>();
    for (JsonNode item : list) {
      if (!id.equals(text(item, "org"))) continue;
      if (!item.path("source").isObject() || !item.path("recipients").isArray() || !item.path("participants").isArray()) {
        throw ProblemException.conflict("Share directory unavailable", "The team service did not return the organization’s share directory.");
      }
      String share = Teams.segment(text(item, "id"));
      String root = text(item, "root");
      JsonNode source = item.path("source");
      shares.add(new DirectoryShare(share, root.isEmpty() ? share : Teams.segment(root), id, text(item, "title"),
          text(item, "env"), text(item, "mode"), text(item, "state"), new DirectorySource(text(source, "name"), text(source, "email")),
          each(item.path("participants"), p -> new DirectoryRole(text(p, "address"), text(p, "role"))).stream()
              .filter(p -> !p.address().isBlank() && ("host".equals(p.role()) || "client".equals(p.role()))).toList(),
          each(item.path("recipients"), r -> new DirectoryRecipient(text(r, "address"), text(r, "state"))).stream()
              .filter(r -> !r.address().isBlank()).toList()));
    }
    return List.copyOf(shares);
  }

  public AuditPage audit(String org, String after) {
    String query = after == null || after.isBlank() ? "" : "?after=" + Teams.segment(after);
    JsonNode page = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/audit" + query,
        null));
    // The Team Service names people by its own account ids; this app's routes and pages name members by
    // memberId. A person the organization no longer lists keeps the service's id, which names nobody here.
    Map<String, String> members = memberIdsByServiceId(org);
    List<AuditEvent> items = each(page == null ? null : page.get("items"), e -> new AuditEvent(text(e, "id"),
        text(e, "type"), time(e, "createdAt"), memberOr(members, text(e.path("actor"), "account")),
        text(e.path("actor"), "device"), memberOr(members, text(e, "target")), text(e, "team"),
        e.path("data").isObject() ? e.get("data") : null));
    String next = page == null ? "" : text(page, "next");
    return new AuditPage(items, next.isEmpty() ? null : next);
  }

  /** The organization's members as the Team Service lists them: its account id → {@link #memberId}. */
  private Map<String, String> memberIdsByServiceId(String org) {
    JsonNode served = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org), null));
    Map<String, String> out = new HashMap<>();
    if (served != null && served.path("members").isArray()) {
      for (JsonNode m : served.get("members")) {
        String id = text(m.path("account"), "id");
        String key = text(m.path("account"), "accountKey");
        if (!id.isEmpty() && !key.isEmpty()) {
          out.put(id, memberId(key));
        }
      }
    }
    return out;
  }

  private static String memberOr(Map<String, String> members, String id) {
    return id == null || id.isEmpty() ? id : members.getOrDefault(id, id);
  }

  // ── Root operations and proposals ────────────────────────────────────────────────────────────────────────────

  /** Signs a root operation with this device and either appends it or requests the outstanding signatures. */
  private Proposal root(String org, Op op, ObjectNode fields) {
    OrgState s = state(org);
    String jws = change(() -> logs.sign(org, op, fields));
    return settle(org, s, jws);
  }

  private Proposal settle(String org, OrgState s, String jws) {
    OrgOperation.Signed signed = OrgOperation.parse(jws);
    if (signed.op().op() == Op.COMPANY_DELETE) dryRun(s, signed.op(), List.of(jws));
    if (s.hasRootQuorum(signed.op().op(), List.of(signed.signer()))) {
      change(() -> logs.append(org, List.of(jws)));
      return null;
    }
    JsonNode p = Teams.service(() -> accounts.call("POST", "/v1/orgs/" + org + "/proposals",
        TeamsJson.object().put("op", jws)));
    readAfter(org);
    return proposalResponse(s, signed.op(), p);
  }

  /** Reads the log after a proposal moved; one that deleted the organization leaves nothing to read. */
  private void readAfter(String org) {
    try {
      logs.sync(org);
    } catch (RuntimeException e) {
      log.debug("The log of {} wasn't read after a proposal: {}", org, e.toString());
    }
  }

  /**
   * The root operations that wait for signatures, for admins, each as this computer verified it ({@link Checked}):
   * one whose signatures don't verify against the history, or that the Team Service lists otherwise than they say,
   * is left out.
   */
  public List<Proposal> proposals(String org) {
    String id = Teams.segment(org);
    OrgLogs.Followed f = read(id);
    if (f == null || !f.trusted()) {
      return List.of();
    }
    String device = deviceId();
    List<Proposal> out = new ArrayList<>();
    for (JsonNode p : each(Teams.service(() -> accounts.call("GET", "/v1/orgs/" + id + "/proposals", null)),
        n -> n)) {
      try {
        Checked c = check(f.state(), id, p, device);
        if (c.listedOtherwise() == null) {
          if (c.op().op() == Op.COMPANY_DELETE) dryRun(f.state(), c.op(), c.signatures());
          out.add(c.proposal());
        } else {
          log.info("A proposal of {} is listed otherwise than its signatures say: {}", id, c.listedOtherwise());
        }
      } catch (ProblemException e) {
        log.info("A proposal of {} doesn't verify: {}", id, e.getMessage());
      }
    }
    return out;
  }

  /**
   * A proposal this computer may sign, as it verified it now ({@link Checked}): what a confirmed action describes,
   * and then signs. The operation, with the signatures it has and this computer's, applies to the newest history
   * this computer can read as the entry that carries it, or would once the rest of the admins it needs signed.
   *
   * @throws ProblemException 404 when the proposal is no longer open, 409 when it doesn't verify, this computer signed
   *                          it already, or it wouldn't apply
   */
  Checked proposal(String org, String proposal) {
    String id = Teams.segment(org);
    OrgState s = state(id);
    Checked c = check(s, id, find(id, proposal), deviceId());
    if (c.proposal().signedHere()) {
      throw ProblemException.conflict("Signed already", "This computer signed this proposal already.");
    }
    if (Boolean.FALSE.equals(c.proposal().creatorSigned()) && c.signatures().size() >= s.k() && !s.creatorDevice(deviceId())) {
      throw ProblemException.conflict("Creator signature needed", "The company creator must sign this deletion request.");
    }
    dryRun(s, c.op(), with(c.signatures(), OrgOperation.sign(OrgSigner.of(accounts.key()), c.op().payload())));
    // Replay takes an added admin's entry on its signers' word: this computer verifies it as the proposing one did.
    for (JsonNode added : c.op().payload().path("add")) {
      if (added.has("account") && !attest(id, added.path("account").path("key").asString(""),
          added.path("id").asString(""), EcKeys.fromJwk(added.get("jwk"))).rootEntry().equals(added)) {
        throw ProblemException.conflict("Can't verify", "The computer this change makes an admin's isn't what its "
            + "certificate says, or its person signed in on it again since. Nothing was signed; the admin who "
            + "proposed it can propose it again.");
      }
    }
    return c;
  }

  /**
   * Verifies a proposal the Team Service lists against the history this computer verified: its first signature is
   * of a root operation of this organization, by a computer the root set names, and verifies with the key the
   * history holds for it; every other one is over the very same operation, by another computer of the root set, and
   * verifies the same way. What the proposal is, is what these signatures say; how the service lists it besides
   * ({@code payload}, {@code op}, {@code opId}, {@code signers}) is only compared with that.
   */
  private static Checked check(OrgState s, String org, JsonNode p, String device) {
    JsonNode list = p.path("signatures");
    if (!list.isArray() || list.isEmpty() || list.size() > OrgEntry.MAX_SIGNATURES) {
      throw ProblemException.conflict("Can't verify", "The proposal carries no operation this version reads.");
    }
    List<OrgOperation.Signed> signed = new ArrayList<>();
    for (JsonNode jws : list) {
      try {
        signed.add(OrgOperation.parse(jws.isString() ? jws.stringValue() : ""));
      } catch (ProtocolException e) {
        throw ProblemException.conflict("Can't verify", "The proposal carries no operation this version reads.");
      }
    }
    OrgOperation.Parsed op = signed.getFirst().op();
    if (op.op() == Op.COMPANY_DELETE && (!s.company() || s.roots().keySet().stream().noneMatch(s::creatorDevice))) {
      throw ProblemException.conflict("Creator signature unavailable", "The company creator needs an authorized signing computer.");
    }
    if (s.company() && op.op() == Op.ORG_DELETE) {
      throw ProblemException.conflict("New deletion request needed", "Start a company deletion request that requires its creator's signature.");
    }
    if (!op.op().root() || !org.equals(op.org())) {
      throw ProblemException.conflict("Can't verify", "The proposal is no change of this organization's admins.");
    }
    List<String> signers = new ArrayList<>();
    List<String> signatures = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    for (OrgOperation.Signed x : signed) {
      OrgState.Signer root = s.roots().get(x.signer());
      boolean first = signers.isEmpty();
      if (root == null || !x.verifies(root.key()) || !seen.add(x.signer())
          || !Arrays.equals(x.op().bytes(), op.bytes())) {
        throw ProblemException.conflict("Can't verify", first ? "The proposal isn't signed by an admin of "
            + s.name() + "." : "A signature of the proposal isn't an admin's of the very same change.");
      }
      signers.add(x.signer());
      signatures.add(x.jws());
    }
    List<String> listedSigners = new ArrayList<>();
    p.path("signers").forEach(x -> listedSigners.add(x.asString("")));
    String otherwise = null;
    if (!text(p, "opId").equals(op.id())) {
      otherwise = "its operation's id";
    } else if (!text(p, "op").equals(op.op().wire())) {
      otherwise = "its operation";
    } else if (!canonical(p.get("payload"), op.bytes())) {
      otherwise = "what its operation changes";
    } else if (!listedSigners.equals(signers)) {
      otherwise = "who signed it";
    }
    Proposal view = new Proposal(text(p, "id"), org, op.op().wire(), op.payload().deepCopy(), List.copyOf(signers),
        s.k(), text(p, "state"), op.expiresAt(), device != null && signers.contains(device),
        op.op() == Op.COMPANY_DELETE ? signers.stream().anyMatch(s::creatorDevice) : null);
    return new Checked(view, op, List.copyOf(signatures), otherwise);
  }

  /** Whether {@code listed} is the very payload {@code bytes}, in its canonical form. */
  private static boolean canonical(JsonNode listed, byte[] bytes) {
    try {
      return listed != null && listed.isObject() && Arrays.equals(Jcs.bytes(listed), bytes);
    } catch (ProtocolException e) {
      return false;
    }
  }

  /**
   * Replays the operation, carried by {@code signatures}, against {@code s} as the entry the Team Service would
   * append next (docs/teams.md §11), and refuses when it wouldn't apply. While the signatures are fewer than the
   * organization asks for, every other rule is checked against a copy of the state whose threshold they meet; the
   * threshold is then chosen so that a change of it alone still counts as a change, which is checked against the
   * threshold in force.
   */
  private void dryRun(OrgState s, OrgOperation.Parsed op, List<String> signatures) {
    OrgState against = s;
    int n = signatures.size();
    if (n < s.k() && op.op() != Op.COMPANY_DELETE) {
      boolean thresholdOnly = op.op() == Op.ROOT_CHANGE && op.get("add").isEmpty() && op.get("remove").isEmpty();
      int k = op.op() == Op.ROOT_CHANGE ? op.get("k").intValue() : 0;
      if (thresholdOnly && k == s.k()) {
        throw ProblemException.conflict("Can't be done", "The change changes nothing.");
      }
      ObjectNode copy = s.toJson();
      copy.put("k", thresholdOnly && k == n ? n - 1 : n);
      try {
        against = OrgState.fromJson(copy);
      } catch (ProtocolException e) {
        throw ProblemException.conflict("Can't verify", "The proposal couldn't be checked against the organization's "
            + "history.");
      }
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    try {
      var entry = new OrgEntry(s.seq() + 1, s.head(), now.isBefore(s.headAt()) ? s.headAt() : now, signatures);
      if (op.op() == Op.COMPANY_DELETE) {
        OrgLog.checkDeleteProposal(s, entry);
        logs.verifyCreatorSignature(s, op.op(), signatures.stream().map(jws -> OrgOperation.parse(jws).signer()).toList());
      } else {
        OrgLog.apply(against, entry);
      }
    } catch (OrgLog.Refused r) {
      throw OrgLogs.refusal(r.refusal());
    }
  }

  private static List<String> with(List<String> list, String one) {
    List<String> out = new ArrayList<>(list);
    out.add(one);
    return out;
  }

  /**
   * What a proposal does, in words, by the history this home verified: the people it names are named by the
   * addresses the history holds for them.
   */
  public static String words(Org org, Proposal p) {
    if ("company.delete".equals(p.op())) return "delete the company, ending its teams, shares and grants";
    if ("org.delete".equals(p.op())) {
      return "delete the organization";
    }
    if (p.payload() == null) {
      return "change the admins";
    }
    List<String> parts = new ArrayList<>();
    for (JsonNode added : p.payload().path("add")) {
      String member = memberId(added.path("account").path("key").asString(""));
      String address = org.members().stream().filter(m -> m.person().id().equals(member))
          .map(m -> m.person().email()).findFirst().orElse(null);
      parts.add(!added.has("account") ? "add a recovery code" : address == null
          ? "make somebody who isn't a member an admin" : "make " + TeamActions.label(address) + " an admin");
    }
    for (JsonNode removed : p.payload().path("remove")) {
      String id = removed.asString("");
      String address = org.key().admins().stream().filter(x -> x.device().equals(id)).map(Signer::address)
          .findFirst().orElse(null);
      parts.add(address != null ? "take a computer of " + TeamActions.label(address) + " out of the admins"
          : "remove the recovery code");
    }
    int k = p.payload().path("k").asInt(org.key().threshold());
    if (k != org.key().threshold()) {
      parts.add("make changes to the admins need " + k);
    }
    return parts.isEmpty() ? "change nothing" : String.join("; ", parts);
  }

  /** Who proposed {@code p}: the address the history holds for the first computer that signed it, or {@code null}. */
  public static String proposer(Org org, Proposal p) {
    if (p.signers().isEmpty()) {
      return null;
    }
    String first = p.signers().getFirst();
    return org.key().admins().stream().filter(x -> x.device().equals(first)).map(Signer::address).findFirst()
        .orElse(null);
  }

  /** Signs a proposal the Team Service lists now, as {@link #signProposal(String, Checked)} does. */
  public Proposal signProposal(String org, String proposal) {
    return signProposal(org, proposal(org, proposal));
  }

  /**
   * Adds this device's signature to a proposal, as a confirmed action that described {@code c}: this device signs
   * the operation its signatures carry, as this computer verified it, once its replay with them and this signature
   * applies to the newest history this computer can read. A proposal the Team Service lists otherwise than its
   * signatures say is signed by nobody here.
   */
  Proposal signProposal(String org, Checked c) {
    String id = Teams.segment(org);
    if (c.listedOtherwise() != null) {
      throw ProblemException.conflict("Can't verify", "GateRook Teams lists this proposal otherwise than its "
          + "signatures say (" + c.listedOtherwise() + "). Nothing was signed.");
    }
    OrgState s = state(id);
    String mine = OrgOperation.sign(OrgSigner.of(accounts.key()), c.op().payload());
    dryRun(s, c.op(), with(c.signatures(), mine));
    JsonNode after = Teams.service(() -> accounts.call("POST", "/v1/orgs/" + id + "/proposals/"
        + Teams.segment(c.proposal().id()) + "/signatures", TeamsJson.object().put("op", mine)));
    readAfter(id);
    return proposalResponse(s, c.op(), after);
  }

  public void withdrawProposal(String org, String proposal) {
    Teams.service(() -> accounts.call("DELETE", "/v1/orgs/" + Teams.segment(org) + "/proposals/"
        + Teams.segment(proposal), null));
  }

  private Proposal proposalResponse(OrgState state, OrgOperation.Parsed requested, JsonNode response) {
    if (requested.op() == Op.COMPANY_DELETE) {
      Checked checked = check(state, state.id(), response, deviceId());
      if (checked.listedOtherwise() != null || !requested.id().equals(checked.op().id())
          || !checked.proposal().signedHere()
          || "appended".equals(checked.proposal().state()) && !state.hasRootQuorum(requested.op(), checked.proposal().signers())) {
        throw ProblemException.conflict("Unverified deletion request", "The signatures returned for this company deletion could not be verified.");
      }
      return checked.proposal();
    }
    return proposal(response, deviceId());
  }

  /** Looks up an open proposal for verification against its signatures and local history. */
  JsonNode find(String org, String proposal) {
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + org + "/proposals", null));
    if (list != null && list.isArray()) {
      for (JsonNode p : list) {
        if (text(p, "id").equals(proposal)) {
          return p;
        }
      }
    }
    throw ProblemException.notFound("No such proposal", "The proposal is no longer open.");
  }

  private static Proposal proposal(JsonNode p, String device) {
    List<String> signers = new ArrayList<>();
    p.path("signers").forEach(s -> signers.add(s.asString("")));
    return new Proposal(text(p, "id"), text(p, "org"), text(p, "op"), p.path("payload").isObject() ? p.get("payload")
        : null, signers, p.path("needed").asInt(1), text(p, "state"), time(p, "expiresAt"),
        device != null && signers.contains(device), null);
  }

  // ── Signing ──────────────────────────────────────────────────────────────────────────────────────────────────

  private void append(String org, Op op, ObjectNode fields) {
    String id = Teams.segment(org);
    state(id);
    change(() -> logs.append(id, op, fields));
  }

  /**
   * As {@link #append}, signed against {@code s}, the history the change was checked with: what the newer history
   * took from an account since then (a removal from a team) is never given back by it, since the rules refuse an
   * operation signed before such an entry.
   */
  private void appendAt(String org, OrgState s, Op op, ObjectNode fields) {
    ObjectNode payload = OrgOperation.payload(op, org, s.seq(), clock.instant().truncatedTo(ChronoUnit.SECONDS),
        fields, random);
    String jws = OrgOperation.sign(OrgSigner.of(accounts.key()), payload);
    change(() -> logs.append(org, List.of(jws)));
  }

  /** Runs a change, turning the Team Service's refusals and a log that doesn't verify into problems. */
  private static <T> T change(java.util.function.Supplier<T> change) {
    try {
      return change.get();
    } catch (TeamServiceClient.Failure f) {
      throw problem(f);
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "What the Team Service answered doesn't verify: "
          + e.getMessage());
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
  }

  /** The Team Service's own refusals of an operation, in words the person can act on. */
  private static ProblemException problem(TeamServiceClient.Failure f) {
    return switch (f.code()) {
      case "signer-not-allowed" -> ProblemException.conflict("Not from this computer", "The organization's history "
          + "doesn't let this computer make that change.");
      case "device-revoked" -> ProblemException.conflict("This computer was removed", "This computer was removed "
          + "from your account, so GateRook Teams takes no change it signs. Sign in again.");
      case "stale", "precondition-failed", "replayed" -> ProblemException.conflict("Changed meanwhile",
          "The organization changed while this was being prepared. Look at it again.");
      case "overtaken" -> ProblemException.conflict("Changed meanwhile", "Something was removed in the organization "
          + "after this was signed, so it no longer counts. Look at it again, and make the change again if you "
          + "still want it.");
      case "proposal-required" -> ProblemException.conflict("More admins needed", "This change needs more than one "
          + "admin. Start the change from a signing computer so the other admins can review the proposal.");
      case "proposal-limit" -> ProblemException.conflict("Too many changes wait", "Twenty changes of this "
          + "organization already wait for other admins. Sign or withdraw some of them under Company settings › Proposals first.");
      case "organization-mismatch", "address-mismatch" -> ProblemException.conflict("Can't verify", "GateRook Teams "
          + "knows this person under another address or organization than this change names. Ask them to sign in "
          + "to team features again, then try again.");
      case "unknown-account" -> ProblemException.conflict("Account not found", "GateRook Teams doesn't know that "
          + "person's account any more. They may have deleted it.");
      case "wrong-device" -> ProblemException.conflict("Another computer", "That isn't the computer the person "
          + "asked from, or it is no computer of theirs any more.");
      case "unknown-certificate" -> ProblemException.conflict("Can't verify", "GateRook Teams doesn't hold that "
          + "proof of who they are. Ask them to confirm who they are again.");
      default -> Teams.problem(f);
    };
  }

  /** This computer as an operation attests it: its device key with what its own enrollment certificate says. */
  private Attested thisComputer() {
    TeamAccounts.Account me = me();
    String device = accounts.key().id();
    return attest(null, me.accountKey(), device, accounts.key().publicKey());
  }

  /** A device with what its certificate says, verified here: what a root entry or an attestation states. */
  private record Attested(String device, ECPublicKey key, VerifiedIdentity identity, String certificate) {

    ObjectNode rootEntry() {
      String address = identity.email() != null && identity.vouchesFor(identity.email()) ? identity.email()
          : identity.username();
      return OrgOperation.deviceSigner(key, new OrgOperation.Account(identity.provider(), identity.accountKey()),
          Addresses.normalize(address), identity.ownOrganization(), certificate);
    }
  }

  /**
   * Verifies the enrollment certificate of {@code device} with its identity provider's keys: it is that device's,
   * for {@code accountKey}, and the key is {@code key}. For another person's computer the certificates come from the
   * list the Team Service gives the organization's admins, and the certificate must vouch for the address the verified
   * history holds for that member.
   *
   * @param org the organization whose member the device belongs to, or {@code null} for this computer
   */
  Attested attest(String org, String accountKey, String device, ECPublicKey key) {
    JsonNode certificate = null;
    if (org == null) {
      JsonNode own = Teams.service(() -> accounts.call("GET", "/v1/devices/" + device + "/certificates", null));
      certificate = own == null ? null : own.get("enroll");
    } else {
      String account = serviceId(org, accountKey);
      JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + org + "/members/" + account
          + "/devices", null));
      if (list != null && list.isArray()) {
        for (JsonNode d : list) {
          if (device.equals(text(d, "id"))) {
            certificate = d.get("enroll");
          }
        }
      }
    }
    if (certificate == null || !certificate.isObject()) {
      throw ProblemException.conflict("Can't verify", "GateRook Teams has no proof of who uses that computer. It "
          + "may have been removed from the account.");
    }
    TeamPins.Pinned who;
    try {
      who = pins.check(DeviceCertificates.Certificate.fromJson(certificate),
          DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL));
    } catch (RuntimeException e) {
      throw ProblemException.conflict("Can't verify", "That computer's proof of who uses it is too old to check, "
          + "or doesn't verify. Its person confirms who they are again in GateRook on that computer; then try "
          + "again.");
    }
    if (!who.deviceId().equals(device) || !who.identity().accountKey().equals(accountKey)
        || key != null && !EcKeys.thumbprint(who.key()).equals(EcKeys.thumbprint(key))) {
      throw ProblemException.conflict("Can't verify", "The certificate is another computer's or another person's.");
    }
    // The history holds a member's address on the admitting admin's word: their computer is theirs only by it.
    OrgState.Member member = org == null ? null : logs.trusted(org).map(s -> s.members().get(accountKey)).orElse(null);
    if (org != null && (member == null || !who.identity().vouchesFor(member.address()))) {
      throw ProblemException.conflict("Can't verify", "Their identity provider doesn't vouch for the address the "
          + "organization's history holds for them. If their address changed, remove them and invite the new one.");
    }
    return new Attested(device, who.key(), who.identity(), who.certificateHash());
  }

  /** A computer of a member whose certificate this computer verified: its key, and the certificate's hash. */
  public record Verified(ECPublicKey key, String certificate) {}

  /**
   * Verifies that {@code device} is a computer of the member behind {@code accountKey}: its enrollment certificate,
   * from the list the Team Service gives the organization's admins, verifies with the identity provider's keys.
   *
   * @throws ProblemException 409 when it doesn't, or the certificate is too old to check
   */
  public Verified verify(String org, String accountKey, String device) {
    Attested a = attest(org, accountKey, device, null);
    return new Verified(a.key(), a.certificate());
  }

  private TeamAccounts.Account me() {
    return accounts.current().orElseThrow(() -> ProblemException.conflict("Signed out",
        "Sign in to team features first."));
  }

  private String deviceId() {
    try {
      return accounts.current().isPresent() ? accounts.key().id() : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  // ── Parsing ────────────────────────────────────────────────────────────────────────────────────────────────

  /** An organization's one admin role: an {@code owner} the Team Service still names is an admin. */
  static String role(String role) {
    return "owner".equals(role) ? "admin" : role;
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
