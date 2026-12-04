package com.gaterook.core.teams;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.Catalogs;
import com.gaterook.core.teams.internal.CopyLeases;
import com.gaterook.core.teams.internal.CopyPackages;
import com.gaterook.core.teams.internal.CopyStore;
import com.gaterook.core.teams.internal.CopyTransfers;
import com.gaterook.core.teams.internal.CopyVersions;
import com.gaterook.core.teams.internal.GrantChanges;
import com.gaterook.core.teams.internal.GrantEnds;
import com.gaterook.core.teams.internal.Hosts;
import com.gaterook.core.teams.internal.PeerIngress;
import com.gaterook.core.teams.internal.PeerSessions;
import com.gaterook.core.teams.internal.RestrictedEndpoints;
import com.gaterook.core.teams.internal.Revocations;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.ShareAssignments;
import com.gaterook.core.teams.internal.AssignedAuthorities;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamPins;
import com.gaterook.core.teams.internal.TeamServiceClient;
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
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import org.springframework.dao.OptimisticLockingFailureException;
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
  private static final org.slf4j.Logger ASSIGNED = org.slf4j.LoggerFactory.getLogger(Shares.class);
  private static final String ALREADY_DECIDED = "Already decided";

  /** An address to invite, and whether the source means an external person (another organization). */
  public record Invitee(String address, boolean external) {}

  /**
   * A tool of a connection of the endpoint, and the most a teammate's call of it may run in: {@code READ_ONLY}
   * (reads run, changes wait for approval), {@code APPROVAL} (every call waits) or {@code BYPASS} (nothing waits;
   * never in production).
   */
  public record Offered(String connection, String tool, String ceiling) {}

  /**
   * A grant as the source sees it.
   *
   * @param leaseUntil for a copy: until when the lease this computer issued lets it run, or {@code null}
   * @param delivered  for a copy: whether the recipient's GateRook confirmed the share's current package
   */
  public record Grant(String id, String share, String person, String email, boolean external, String state,
      Instant expiresAt, boolean windowOpen, Instant windowUntil, int sessions, Instant leaseUntil,
      boolean delivered) {}

  /**
   * A share this home offers.
   *
   * @param approvals {@code host}: this home's modes hold teammates' calls for its approval; {@code recipient}:
   *                  this home runs what arrives and only the recipient's GateRook asks its person
   * @param newTools  tools on the endpoint that the share doesn't offer yet, as {@code tool on connection}
   * @param tools     how many tools the share offers
   * @param bypass    how many of them have the ceiling Bypass (their calls run without anyone's approval)
   * @param orgName   the organization's name as the history this home verified has it, which names an organization
   *                  the Team Service no longer lists; {@code null} when this home holds none
   * @param orgDeleted whether that history says the organization was deleted
   */
  public record Create(String endpoint, String org, String team, String title, String mode, List<Invitee> invitees,
      List<Offered> tools, String access, String updates, String approvals, String expiresAt,
      Distribution.Audience audience, List<Distribution.Participant> participants, Boolean hostExchange,
      // The digest of what goes with a copy that the person was shown (transferPlan): a share that moves connections
      // to another computer, and would send what a connection reads here or leave one out, needs the plan as it is.
      String transfers) {
    public Create {
      hostExchange = Boolean.TRUE.equals(hostExchange);
    }

    public Create(String endpoint, String org, String team, String title, String mode, List<Invitee> invitees,
        List<Offered> tools, String access, String updates, String approvals, String expiresAt,
        Distribution.Audience audience, List<Distribution.Participant> participants, Boolean hostExchange) {
      this(endpoint, org, team, title, mode, invitees, tools, access, updates, approvals, expiresAt, audience,
          participants, hostExchange, null);
    }
  }

  /** A connection a share leaves out, by name, with the reason in the sharer's words. */
  public record Left(String connection, String reason) {}

  /**
   * What a share that moves connections to another computer takes with them, for the person to confirm: per
   * selected connection what goes sealed, in words, or why it stays here; and the digest to share with.
   */
  public record TransferPlan(List<TransferItem> connections, String digest) {}

  /** One connection of a {@link TransferPlan}: what goes sealed ({@code sends}) or why it stays ({@code skip}). */
  public record TransferItem(String connection, String type, List<String> sends, String skip) {}

  /** Effective tool permission as seen by the share, with only the connection's display name. */
  public record ToolAccess(String connection, String tool, Mode mode) {}

  /**
   * One tool of a share's endpoint as the share's owner may set it after sharing: the connection it belongs to and
   * that connection's type, the endpoint's own mode of the tool, the share's ceiling for it ({@code OFF}: not shared),
   * whether it may run Read only, whether it changes data, and whether it came to the endpoint after the share decided
   * ({@code added}: a new tool, which joins as the share's updates setting says).
   */
  public record ToolChoice(String connection, String type, String tool, Mode endpointMode, Mode ceiling,
      boolean readOnlyAllowed, boolean mutating, boolean added) {}

  /** A change to a share's tools: the decisions it makes, and in words what it widens and what it narrows. */
  public record ToolChange(List<ShareStore.Pair> pairs, List<String> widened, List<String> narrowed) {}

  public record Share(String id, String org, String team, String endpointId, String endpoint, String mode, String env,
      String title, String access, String updates, String approvals, String state, Instant expiresAt, long version,
      List<Grant> grants, List<String> newTools, int tools, int bypass, String orgName, boolean orgDeleted, boolean deliveryPending, List<String> services,
      Distribution.Audience audience, List<Distribution.Participant> participants, long revision, String root, boolean deliveryRejected, List<ToolAccess> toolAccess,
      List<ToolChoice> toolChoices, List<Left> leftOut) {}

  /**
   * A request to a share, as this home verified it.
   *
   * @param external     not of the source's own Workspace domain or Entra tenant, or a guest
   * @param newDevice    the first time this home sees that device
   * @param securityCode to compare with the requester out of band
   * @param joinsOrg     the organization's name when approving makes this person a member of it, else {@code null}
   * @param joinsTeam    the team's name when approving adds this person to the share's team, else {@code null}
   */
  public record Request(String id, String share, String title, String name, String email, String organization,
      String provider, boolean external, boolean newDevice, String device, String securityCode, String state,
      String problem, String joinsOrg, String joinsTeam) {}

  /** A teammate waiting for the host to open access through this computer. */
  /**
   * A teammate asking to use an "ask me each time" share now. {@code person} is the address their identity provider
   * vouched for when they were approved; {@code name} the name they chose, which stands beside it, never instead.
   */
  public record WindowRequest(String grant, String share, String title, String person, String name, Instant at) {}

  /**
   * An invitation to a share this home offers that waits for its person: they haven't asked from their GateRook yet.
   *
   * @param external this home's own word in its signed offer: the person may be outside its organization
   * @param expiresAt when the invitation runs out (14 days after it was sent, or the share's end)
   */
  public record Invitation(String id, String share, String address, boolean external, Instant expiresAt) {}

  private static final Set<String> ACCESS = Set.of("anytime", "ask");
  private static final Set<String> UPDATES = Set.of("auto", "confirm");
  private static final Set<String> APPROVALS = Set.of("host", "recipient");
  private static final Duration ACCEPT_MAX_AGE = Duration.ofDays(7);
  static final Duration MAX_SHARE = Duration.ofDays(365);
  static final Duration MAX_PROD_SHARE = Duration.ofDays(90);
  private static final int MAX_INVITEES = 50;
  private static final String COPY_APPROVALS = "This endpoint holds a copy an admin gave this computer: its calls "
      + "that need approval wait for you, as its modes and ceilings say.";
  private static final String PROD_APPROVALS = "On a production endpoint, calls that need approval always wait for "
      + "you: approvals can't be left to the recipient.";
  /** What an access request says (docs/teams.md §11); a request with anything else is refused. */
  private static final Set<String> REQUEST_MEMBERS = Set.of("share", "request", "address", "invitation", "account",
      "device", "certificate");

  private final ShareStore store;
  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final Catalogs catalogs;
  private final PeerSessions sessions;
  private final PeerIngress ingress;
  private final GrantEnds ends;
  private final Revocations revocations;
  private final GrantChanges changes;
  private final EndpointSnapshotService snapshots;
  private final RestrictedEndpoints restrictedEndpoints;
  private final CopyLeases leases;
  private final CopyTransfers transfers;
  private final CopyPackages packages;
  private final CopyVersions versions;
  private final CopyStore copies;
  private final Hosts hosts;
  private final AssignedAuthorities authorities;
  private final Proxies proxies;
  private final Organizations orgs;
  private final com.gaterook.core.teams.internal.OrgLogs logs;
  private final com.gaterook.core.teams.internal.SharePlans plans;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  /** One offer is signed again at a time: each replacement must be newer than the one the Team Service holds. */
  private final Object offering = new Object();

  public Shares(ShareStore store, TeamAccounts accounts, TeamPins pins, Catalogs catalogs, PeerSessions sessions,
      PeerIngress ingress, GrantEnds ends, Revocations revocations, GrantChanges changes,
      EndpointSnapshotService snapshots, CopyLeases leases, CopyTransfers transfers, CopyPackages packages,
      CopyVersions versions, CopyStore copies, Hosts hosts, Proxies proxies, Organizations orgs,
      RestrictedEndpoints restricted, com.gaterook.core.teams.internal.OrgLogs logs, AssignedAuthorities authorities,
      com.gaterook.core.teams.internal.SharePlans plans, Clock clock) {
    this.logs = logs;
    this.plans = plans;
    this.orgs = orgs;
    this.copies = copies;
    this.hosts = hosts;
    this.authorities = authorities;
    this.proxies = proxies;
    this.leases = leases;
    this.transfers = transfers;
    this.packages = packages;
    this.versions = versions;
    versions.announcer(this::announce);
    this.revocations = revocations;
    this.changes = changes;
    this.store = store;
    this.accounts = accounts;
    this.pins = pins;
    this.catalogs = catalogs;
    this.sessions = sessions;
    this.ingress = ingress;
    this.ends = ends;
    this.snapshots = snapshots;
    this.restrictedEndpoints = restricted;
    this.clock = clock;
    restricted.servingCopies(this::servesCopy);
  }

  /**
   * Offers endpoint {@code endpointSlug} to {@code invitees} of organization {@code org} (and {@code team}) by
   * remote access, or as a copy ({@code mode} {@code copy}, outside production only): the endpoint, the offered
   * tools' connections and their secrets go to each approved recipient's computer and run there (docs/teams.md §8).
   *
   * @param offered   the (connection, tool) pairs teammates may call, each with its ceiling
   * @param approvals {@code host} (the default) or {@code recipient}; a copy's calls are always approved on the
   *                  recipient's computer
   */
  /** The page's share: people it invites ask and are approved; a share an administrator manages is the desktop's. */
  public Share createFromRenderer(Create r, Instant expiry) {
    return create(r.endpoint(), r.org(), r.team(), r.title(), r.mode(), r.invitees(), r.tools(), r.access(),
        r.updates(), r.approvals(), expiry, r.audience(), r.participants(), r.hostExchange(), false, r.transfers());
  }

  /**
   * What sharing {@code tools} of endpoint {@code endpointSlug} takes to another computer when the share gives a
   * copy (docs/teams.md §8), for the person to confirm before sharing: only the connections that send something
   * they read here, or that stay here, are listed, and nothing at all when everything goes as it is.
   */
  public TransferPlan transferPlan(String endpointSlug, List<Offered> tools) {
    EndpointSnapshot endpoint = snapshots.bySlug(endpointSlug == null ? "" : endpointSlug).orElseThrow(() ->
        ProblemException.unprocessable("No such endpoint", "Choose an endpoint to share.", "/endpoint"));
    var plan = plans.plan(endpoint, connectionsOf(tools));
    List<TransferItem> items = new ArrayList<>();
    for (var a : plan.connections()) {
      if (!a.shareable() || !a.sends().isEmpty()) {
        items.add(new TransferItem(a.name(), a.type(), a.sends().stream()
            .map(com.gaterook.core.connections.CopyPortability.Send::words).toList(), a.skip()));
      }
    }
    return new TransferPlan(List.copyOf(items), plan.quiet() ? null : plan.digest());
  }

  /** What share {@code id} sends sealed with its copies, in the words its person confirmed; empty for none. */
  List<String> sealedWords(String id) {
    return store.share(id).flatMap(com.gaterook.core.teams.internal.SharePlans::confirmed)
        .map(com.gaterook.core.teams.internal.SharePlans.Confirmed::words).orElse(List.of());
  }

  private static Set<String> connectionsOf(List<Offered> tools) {
    Set<String> out = new LinkedHashSet<>();
    if (tools != null) {
      tools.stream().filter(java.util.Objects::nonNull).forEach(t -> out.add(t.connection()));
    }
    return out;
  }

  public Share create(String endpointSlug, String org, String team, String title, String mode,
      List<Invitee> invitees, List<Offered> offered, String access, String updates, String approvals,
      Instant expiresAt) {
    return createPhysical(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals,
        expiresAt, null, null, null, null, false, null);
  }

  /** {@link #create(String, String, String, String, String, List, List, String, String, String, Instant)} with the
   * digest of the transfer plan the person confirmed ({@link #transferPlan}). */
  public Share create(String endpointSlug, String org, String team, String title, String mode,
      List<Invitee> invitees, List<Offered> offered, String access, String updates, String approvals,
      Instant expiresAt, String transfers) {
    return createPhysical(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals,
        expiresAt, null, null, null, null, false, transfers);
  }

  public Share create(String endpointSlug, String org, String team, String title, String mode, List<Invitee> invitees,
      List<Offered> offered, String access, String updates, String approvals, Instant expiry,
      Distribution.Audience audience, List<Distribution.Participant> participants) {
    return create(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals, expiry,
        audience, participants, false);
  }

  public Share create(String endpointSlug, String org, String team, String title, String mode, List<Invitee> invitees,
      List<Offered> offered, String access, String updates, String approvals, Instant expiry,
      Distribution.Audience audience, List<Distribution.Participant> participants, boolean hostExchange) {
    return create(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals, expiry,
        audience, participants, hostExchange, true, null);
  }

  /** The desktop's confirmed creation, with the digest of the transfer plan its prompt named. */
  public Share create(String endpointSlug, String org, String team, String title, String mode, List<Invitee> invitees,
      List<Offered> offered, String access, String updates, String approvals, Instant expiry,
      Distribution.Audience audience, List<Distribution.Participant> participants, boolean hostExchange,
      String transfers) {
    return create(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals, expiry,
        audience, participants, hostExchange, true, transfers);
  }

  private Share create(String endpointSlug, String org, String team, String title, String mode, List<Invitee> invitees,
      List<Offered> offered, String access, String updates, String approvals, Instant expiry,
      Distribution.Audience audience, List<Distribution.Participant> participants, boolean hostExchange, boolean verifiedByDesktop,
      String transfers) {
    // Whom a managed share lets in by itself, and who gets its copy, is what the person confirms (share-create-hosts).
    if (!verifiedByDesktop && (hostExchange || audience != null || participants != null)) {
      throw ProblemException.unprocessable("Confirm in the desktop app", "Sharing with a company audience and its "
          + "hosts needs your confirmation in the GateRook desktop app.", "/participants");
    }
    if (audience == null && participants == null) {
      if (hostExchange) throw invalidRoster("Choose a signed audience before authorizing host exchange");
      return create(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals, expiry,
          transfers);
    }
    synchronized (offering) {
      var owner = accounts.current().orElseThrow(() -> ProblemException.conflict("Signed out", "Sign in to share."));
      if (audience == null || !java.util.Objects.equals(team, audience.team()) || !"remote".equals(mode)
          || !hosts.adminHere(org)) throw invalidRoster("An administrator must choose the audience for this share");
      OrgState state = trusted(org);
      String id = "sh_" + B64.encode(randomBytes(16));
      try {
        Distribution plan = new Distribution(id, audience, participants, access == null ? "anytime" : access,
            approvals == null ? "host" : approvals, null, 1);
        var roster = plan.resolve(state, owner.accountKey(), clock.instant());
        String creator = state.members().get(owner.accountKey()).address();
        boolean copy = otherHosts(plan, creator);
        if (copy && !"host".equals(plan.approvals())) {
          throw invalidRoster("A host running a sealed copy must approve calls that its tools hold for approval");
        }
        Share root = createPhysical(endpointSlug, org, audience.team(), title, copy ? "copy" : "remote",
            targets(plan, creator, roster, copy), offered, copy ? "anytime" : plan.access(), updates,
            copy ? "recipient" : plan.approvals(), expiry, id, plan, null, null, hostExchange, transfers);
        if (copy && plan.assigned(creator, "host") && !plan.clients(state, creator, clock.instant()).isEmpty()) {
          publishAssignedRoute(endpointSlug, org, id, null, plan.toJson(), root.expiresAt());
        }
        return root;
      } catch (ProtocolException e) {
        throw invalidRoster(e.getMessage());
      }
    }
  }

  private OrgState trusted(String org) {
    return logs.trusted(org).orElseThrow(() -> ProblemException.conflict("Company unavailable",
        "This computer needs the verified company history to share an endpoint."));
  }

  private static boolean otherHosts(Distribution plan, String creator) {
    return plan.participants().stream().anyMatch(p -> "host".equals(p.role()) && !Addresses.same(p.address(), creator));
  }

  private static List<Invitee> targets(Distribution plan, String creator, java.util.Map<String, Boolean> roster,
      boolean hostsOnly) {
    return roster.entrySet().stream().filter(e -> !Addresses.same(creator, e.getKey()) || !hostsOnly)
        .filter(e -> plan.assigned(e.getKey(), "host") == hostsOnly)
        .sorted(java.util.Map.Entry.comparingByKey()).map(e -> new Invitee(e.getKey(), e.getValue())).toList();
  }

  /**
   * Whether only GateRook's emailed code can vouch for {@code address}: an address at a public mail domain that no
   * identity provider vouches for, whose account is always an emailed code's.
   */
  static boolean byEmailCode(String address) {
    try {
      return com.gaterook.teams.protocol.EmailIdentity.offeredFor(Addresses.normalize(address));
    } catch (RuntimeException e) {
      return false;
    }
  }

  private static ProblemException invalidRoster(String message) {
    return ProblemException.unprocessable("Review share participants", message, "/participants");
  }

  private Share createPhysical(String endpointSlug, String org, String team, String title, String mode,
      List<Invitee> invitees, List<Offered> offered, String access, String updates, String approvals, Instant expiresAt,
      String physicalId, Distribution plan, String parentApproval, ObjectNode hostAuthority, boolean hostExchange) {
    return createPhysical(endpointSlug, org, team, title, mode, invitees, offered, access, updates, approvals,
        expiresAt, physicalId, plan, parentApproval, hostAuthority, hostExchange, null);
  }

  private Share createPhysical(String endpointSlug, String org, String team, String title, String mode,
      List<Invitee> invitees, List<Offered> offered, String access, String updates, String approvals, Instant expiresAt,
      String physicalId, Distribution plan, String parentApproval, ObjectNode hostAuthority, boolean hostExchange,
      String transfers) {
    if (!accounts.active()) {
      throw ProblemException.conflict("Signed out", "Sign in to GateRook Teams first.");
    }
    if (org == null || !TeamsJson.isId(org)) {
      throw ProblemException.unprocessable("Company or group needed", "Choose the company or group to share in.",
          "/org");
    }
    if (team != null && !team.isBlank() && !TeamsJson.isId(team)) {
      throw ProblemException.unprocessable("Unknown team", "Choose a team of that company or group.", "/team");
    }
    EndpointSnapshot endpoint = snapshots.bySlug(endpointSlug == null ? "" : endpointSlug).orElseThrow(() ->
        ProblemException.unprocessable("No such endpoint", "Choose an endpoint to share.", "/endpoint"));
    if (endpoint.blocked()) {
      throw ProblemException.conflict("Endpoint changed outside GateRook", "Review " + endpoint.slug()
          + " before sharing it.");
    }
    if (endpoint.holdsPeerTools()) {
      throw ProblemException.unprocessable("Shared with you", endpoint.slug() + " holds tools a teammate shared "
          + "with you. They are yours to use, not to pass on: remove that connection from " + endpoint.slug()
          + " before sharing it.", "/endpoint");
    }
    String env = endpoint.env().name().toLowerCase(Locale.ROOT);
    boolean prod = env.equals("prod");
    if (prod && accounts.current().map(TeamAccounts.Account::organization).orElse(null) == null) {
      // Production is shared only with people of the host's own work domain or tenant, and this account has none:
      // nobody's request could ever be approved.
      throw ProblemException.unprocessable("Work account needed", "Production endpoints are shared only with "
          + "people of your own work domain or tenant. You are signed in with a personal account.", "/endpoint");
    }
    String t = title == null ? "" : title.strip();
    if (t.isEmpty() || t.length() > 80) {
      throw ProblemException.unprocessable("Title needed", "Give the share a title of at most 80 characters.",
          "/title");
    }
    boolean copy = "copy".equals(mode);
    if (mode != null && !"remote".equals(mode) && !copy) {
      throw ProblemException.unprocessable("Unknown way to share", "Share by remote access or as a copy.", "/mode");
    }
    if (copy && prod) {
      throw ProblemException.unprocessable("Remote access in production", "Production endpoints are shared by "
          + "remote access only: a copy would put production credentials on a teammate's computer.", "/mode");
    }
    List<String> byCode = copy && invitees != null ? invitees.stream().map(Invitee::address)
        .filter(Shares::byEmailCode).distinct().toList() : List.of();
    if (!byCode.isEmpty()) {
      // A copy puts credentials on the recipient's computer: never on one whose account only GateRook's emailed code
      // vouches for (the owner's decision of 2026-11-21), whatever their role. Remote access keeps them here.
      throw ProblemException.unprocessable("No copy for them", String.join(", ", byCode.subList(0,
          Math.min(3, byCode.size()))) + (byCode.size() > 3 ? " and others" : "") + (byCode.size() == 1 ? " signs"
          : " sign") + " in with a code GateRook emails, so a copy of credentials never goes to their computer. "
          + "Share it with them by remote access.", "/mode");
    }
    boolean delegated = plan != null && plan.parentGrant() != null;
    boolean byAdmin = !delegated && mayOffer(org, team == null || team.isBlank() ? null : team, copy);
    if (plan != null && !logs.distributionAllowed(org, plan, mode, env, invitees.stream().anyMatch(Invitee::external))) {
      throw invalidRoster("The company or a selected team does not permit this share");
    }
    if (copy && "ask".equals(access)) {
      throw ProblemException.unprocessable("Nothing to open", "A copy runs on the teammate's computer, so there is "
          + "no access to open before each use.", "/access");
    }
    // A host serves what an admin gave it to the team it hosts, by remote access: the copy's credentials stay on this
    // computer (docs/teams.md §6). Nothing else passes a copy on.
    if (endpoint.holdsCopies() && !delegated && (copy || !hosting(endpoint, org, team == null || team.isBlank() ? null : team))) {
      throw ProblemException.unprocessable("Shared with you", endpoint.slug() + " holds a copy an admin gave this "
          + "computer. Only its host shares it on, by remote access, with the team the copy is for.", "/endpoint");
    }
    String scope = team == null || team.isBlank() ? null : team;
    String a = copy ? "anytime" : effectiveAccess(org, scope, env, access == null ? "anytime" : access);
    String u = updates == null ? (prod ? "confirm" : "auto") : updates;
    // A copy's calls run on the recipient's computer, which asks its own person for what its modes hold for approval.
    String who = copy ? "recipient" : approvals == null ? "host" : approvals;
    if (!ACCESS.contains(a)) {
      throw ProblemException.unprocessable("Unknown setting", "Choose when approved people may connect.", "/access");
    }
    if (!UPDATES.contains(u) || (prod && u.equals("auto"))) {
      throw ProblemException.unprocessable("Ask first in production", "In production, new tools of the endpoint are "
          + "shared only after you confirm them.", "/updates");
    }
    if (!APPROVALS.contains(who)) {
      throw ProblemException.unprocessable("Unknown setting", "Choose who approves teammates' calls.", "/approvals");
    }
    if (prod && who.equals("recipient")) {
      throw ProblemException.unprocessable("You approve in production", PROD_APPROVALS, "/approvals");
    }
    if (who.equals("recipient") && endpoint.holdsCopies() && !(copy && hostAuthority != null)) {
      throw ProblemException.unprocessable("You approve here", COPY_APPROVALS, "/approvals");
    }
    if (endpoint.holdsCopies() && !delegated) {
      servedTo(org, team == null || team.isBlank() ? null : team, invitees, true);
    } else if (!delegated && !byAdmin) {
      // Only an admin adds people (the owner's decision of 2026-11-20): a host chooses from the team's members.
      servedTo(org, team == null || team.isBlank() ? null : team, invitees, false);
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Duration longest = prod ? MAX_PROD_SHARE : MAX_SHARE;
    Instant until = expiresAt == null ? now.plus(longest) : expiresAt.truncatedTo(ChronoUnit.SECONDS);
    if (!until.isAfter(now) || until.isAfter(now.plus(longest))) {
      throw ProblemException.unprocessable("Expiry", "A share ends within " + longest.toDays() + " days.",
          "/expiresAt");
    }
    // A share that moves connections to another computer takes what its person confirmed with them, and leaves out
    // for good what can't go (docs/teams.md §8). A route or a host's copy that serves an administrator's share
    // forwards what that share took, and a remote share without hosts moves nothing.
    com.gaterook.core.teams.internal.SharePlans.Plan transferPlan = null;
    if ((copy || hostExchange) && hostAuthority == null && !delegated) {
      transferPlan = plans.plan(endpoint, connectionsOf(offered));
      if (!transferPlan.quiet() && !transferPlan.digest().equals(transfers)) {
        throw ProblemException.conflict("What goes changed", "What goes with the copy changed while you were sharing. "
            + "Look at it again, then share.");
      }
      Set<String> left = transferPlan.skippedNames();
      offered = offered == null ? null : offered.stream().filter(o -> o != null && !left.contains(o.connection()))
          .toList();
      if (offered != null && offered.isEmpty() && !left.isEmpty()) {
        throw ProblemException.unprocessable("Nothing can go", "None of the selected services can go with a copy: "
            + String.join(", ", left) + " stay on this computer.", "/tools");
      }
    }
    List<ShareStore.Pair> pairs = pairs(endpoint, offered, prod);
    if (transferPlan != null) {
      transferPlan.skipped().forEach(left -> pairs.add(new ShareStore.Pair(left, ShareStore.WHOLE, Mode.OFF)));
    }
    ArrayNode list = plan != null && invitees.isEmpty() ? TeamsJson.NODES.arrayNode() : invitees(invitees);
    String id = physicalId == null ? "sh_" + B64.encode(randomBytes(16)) : physicalId;
    ObjectNode body = TeamsJson.object().put("share", id).put("mode", copy ? "copy" : "remote").put("env", env)
        .put("title", t)
        .put("access", a).put("updates", u).put("approvals", who).put("expiresAt", until.getEpochSecond());
    body.set("invitees", list);
    if (hostExchange) {
      if (plan == null || !id.equals(plan.root()) || prod || !trusted(org).adminsApproveHosts()
          || !"host".equals(plan.approvals()) || endpoint.holdsCopies() || !logs.distributionAllowed(org, plan, "copy", env, false)) {
        throw invalidRoster("This endpoint cannot authorize host exchange");
      }
      body.put("hostExchange", true);
    }
    if (plan != null) body.set("distribution", plan.toJson());
    if (parentApproval != null) body.put("parentApproval", parentApproval);
    if (hostAuthority != null) body.set("hostAuthority", hostAuthority);
    Statements.Statement offer;
    try {
      offer = Statements.sign(accounts.key(), Statements.Type.OFFER, org, team == null || team.isBlank() ? null
          : team, body, now, random);
    } catch (IllegalArgumentException e) {
      throw ProblemException.unprocessable("Too many people", "Share with fewer people at once.", "/invitees");
    }
    TeamShareEntity row = new TeamShareEntity(id, org, team == null || team.isBlank() ? null : team, endpoint.id(),
        copy ? "copy" : "remote", env, t, a, u, ShareStore.pairs(pairs), offer.jws(), until, now);
    row.approvals(who);
    if (transferPlan != null) {
      row.transfers(com.gaterook.core.teams.internal.SharePlans.record(transferPlan));
    }
    // What teammates get now (a copy's package, or the remote catalog): a later change of the endpoint, its
    // connections or their secrets is a new version.
    String offeredNow = versions.hash(row, row.shareVersion());
    if (copy && plan != null && offeredNow == null) {
      throw invalidRoster("This endpoint cannot provide the selected services to a host. Choose the original computer as host or review the selected services.");
    }
    if (offeredNow != null) {
      row.catalog(offeredNow, row.shareVersion());
    }
    Teams.service(() -> {
      revocations.offer(row, offer);
      return null;
    });
    return view(row);
  }

  private List<Distribution.Participant> visibleParticipants(TeamShareEntity s, Distribution plan) {
    return logs.trusted(s.orgId()).map(state -> {
      String creator = plan.parentGrant() == null
          ? state.attested(store.offeredBy(s), clock.instant()).map(a -> state.members().get(a.account()))
              .map(OrgState.Member::address).orElse("")
          : store.grant(plan.parentGrant()).map(TeamGrantEntity::counterpartEmail).orElse("");
      return plan.roster(state, creator, clock.instant()).keySet().stream().sorted()
          .map(a -> new Distribution.Participant(a, AssignedAuthorities.hostAddress(state, plan, a) ? "host" : "client")).toList();
    }).orElse(plan.participants());
  }

  /** The existing source host and the explicitly invited people of an administrator's legacy remote share. */
  private Distribution adoptable(TeamShareEntity s) {
    if (!"remote".equals(s.mode()) || s.teamId() != null || !"active".equals(s.state()) || s.endpointId() == null
        || !clock.instant().isBefore(s.expiresAt()) || !hosts.adminHere(s.orgId())
        || snapshots.get(s.endpointId()).filter(e -> !e.holdsCopies() && !e.holdsPeerTools()).isEmpty()) return null;
    var owner = accounts.current().orElse(null);
    if (owner == null || !owner.deviceId().equals(store.offeredBy(s))) return null;
    OrgState state = trusted(s.orgId());
    String creator = state.members().get(owner.accountKey()).address();
    Set<String> addresses = new java.util.TreeSet<>(offeredTo(s).keySet());
    store.grantsOf(s.id()).stream().filter(g -> "source".equals(g.role()) && store.usable(g))
        .map(TeamGrantEntity::counterpartEmail).filter(java.util.Objects::nonNull)
        .map(Addresses::normalize).forEach(addresses::add);
    addresses.add(creator);
    try {
      var audience = new Distribution.Audience("people", List.of(), List.copyOf(addresses));
      var participants = addresses.stream().map(a -> new Distribution.Participant(a, a.equals(creator) ? "host" : "client")).toList();
      var plan = new Distribution(s.id(), audience, participants, s.access(), s.approvals(), null, 1);
      plan.resolve(state, owner.accountKey(), clock.instant());
      return plan;
    } catch (ProtocolException unavailable) {
      return null;
    }
  }

  private static ObjectNode lastPromotions(TeamShareEntity share) {
    return share.lastPromotions() == null ? TeamsJson.object()
        : (ObjectNode) TeamsJson.MAPPER.readTree(share.lastPromotions());
  }

  /** A pending demotion predating a later confirmed promotion of this person belonged to an earlier host grant. */
  boolean demotable(String root, String address, long revision) {
    return lastPromotions(share(root)).path(address).asLong(0) <= revision;
  }

  /** Changes one member's assignment in a logical share, bound to the revision the administrator confirmed. */
  public Share participant(String shareId, String address, String role, long expectedRevision) {
    synchronized (offering) {
      TeamShareEntity s = share(shareId);
      var owner = accounts.current().orElseThrow(() -> invalidRoster("Sign in before changing participants"));
      Statements.Statement current = ownOffer(s);
      Distribution signed = ShareAssignments.of(current.payload());
      Distribution plan = signed == null ? adoptable(s) : signed;
      if (plan == null || !s.id().equals(plan.root()) || !hosts.adminHere(s.orgId())
          || !"active".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
        throw invalidRoster("Only the source administrator may change an active share's participants");
      }
      if ((signed == null ? 0 : plan.revision()) != expectedRevision) {
        throw ProblemException.conflict("Roles changed", "Review the latest participant roles and try again.");
      }
      try {
        Distribution.Participant next = new Distribution.Participant(address, role);
        var currentRoster = visibleParticipants(s, plan);
        var previous = currentRoster.stream().filter(p -> p.address().equals(next.address())).findFirst()
            .orElseThrow(() -> invalidRoster("This person is outside the current audience"));
        if (previous.equals(next)) return view(s);
        var updated = currentRoster.stream().map(p -> p.equals(previous) ? next : p).toList();
        var amended = new Distribution(s.id(), plan.audience(), updated, plan.access(), plan.approvals(), null,
            Math.incrementExact(expectedRevision));
        return replaceAssignment(s, current, amended, "host".equals(next.role()) ? next.address() : null);
      } catch (ProtocolException e) {
        throw invalidRoster(e.getMessage());
      }
    }
  }

  record AudienceChange(String title, List<String> scope, List<String> before, Distribution plan, ObjectNode facts) {}

  AudienceChange previewAudience(String shareId, Distribution.Audience audience, long expectedRevision) {
    synchronized (offering) {
      return prepareAudience(share(shareId), audience, expectedRevision);
    }
  }

  Share updateAudience(String shareId, Distribution.Audience audience, long expectedRevision, ObjectNode confirmed) {
    synchronized (offering) {
      var row = share(shareId);
      var change = prepareAudience(row, audience, expectedRevision);
      if (!change.facts().equals(confirmed)) {
        throw ProblemException.conflict("Audience changed", "Review the current people and host assignments again.");
      }
      return replaceAssignment(row, ownOffer(row), change.plan(), null);
    }
  }

  private AudienceChange prepareAudience(TeamShareEntity row, Distribution.Audience audience, long expectedRevision) {
    var owner = accounts.current().orElseThrow(() -> invalidRoster("Sign in on the original host to change the audience"));
    var offer = ownOffer(row);
    var signed = ShareAssignments.of(offer.payload());
    var plan = signed == null ? adoptable(row) : signed;
    if (plan == null || !row.id().equals(plan.root()) || !owner.deviceId().equals(offer.signer())
        || !row.orgId().equals(offer.org()) || !row.id().equals(offer.payload().path("share").asString(""))
        || !hosts.adminHere(row.orgId()) || !"active".equals(row.state()) || !clock.instant().isBefore(row.expiresAt())) {
      throw invalidRoster("Only the original administrator can change an active share's audience");
    }
    if ((signed == null ? 0 : signed.revision()) != expectedRevision) {
      throw ProblemException.conflict("Audience changed", "Review the latest share revision and try again.");
    }
    if (audience == null || !java.util.Objects.equals(row.teamId(), audience.team())
        || signed == null && !"people".equals(audience.kind())) {
      throw invalidRoster("A share keeps its signed team scope. Create a new share for a different scope.");
    }
    if (plan.audience().equals(audience)) throw invalidRoster("Choose a different audience for this share");
    logs.refresh(row.orgId(), Duration.ofMinutes(1));
    if (!logs.fresh(row.orgId(), Duration.ofMinutes(10))) {
      throw invalidRoster("Reconnect to verify the current company history before changing the audience");
    }
    var state = trusted(row.orgId());
    if (!state.admin(owner.accountKey()) || !state.attested(offer.signer(), clock.instant())
        .map(a -> a.account().equals(owner.accountKey())).orElse(false)) {
      throw invalidRoster("The original administrator and device must still belong to the company");
    }
    String creator = state.members().get(owner.accountKey()).address();
    try {
      var next = new Distribution(row.id(), audience, plan.participants(), plan.access(), plan.approvals(), null,
          Math.incrementExact(expectedRevision));
      var roster = next.roster(state, creator, clock.instant());
      var previous = plan.roster(state, creator, clock.instant());
      var delegated = state.shareHosts(row.id()).filter(h -> h.baseRevision() == plan.revision()).orElse(null);
      if (delegated != null && delegated.members().values().stream().anyMatch(m -> "host".equals(m.role())
          && roster.containsKey(m.address()) && AssignedAuthorities.hostAddress(state, plan, m.address()))) {
        throw invalidRoster("Remove the device-specific host assignment before changing this audience.");
      }
      var roles = roster.keySet().stream().sorted().map(address -> new Distribution.Participant(address,
          previous.containsKey(address) && AssignedAuthorities.hostAddress(state, plan, address) ? "host" : "client")).toList();
      var amended = new Distribution(row.id(), audience, roles, plan.access(), plan.approvals(), null, next.revision());
      amended.resolve(state, owner.accountKey(), clock.instant());
      var scope = switch (audience.kind()) {
        case "organization" -> List.of(state.name());
        case "teams" -> audience.teams().stream().map(id -> state.teams().get(id).name()).toList();
        default -> audience.addresses();
      };
      var facts = TeamsJson.object().put("head", state.head()).put("offer", offer.id()).put("endpoint", row.endpointId())
          .put("version", row.shareVersion());
      facts.set("distribution", amended.toJson());
      return new AudienceChange(row.title(), scope, previous.keySet().stream().sorted().toList(), amended, facts);
    } catch (ProtocolException e) {
      throw invalidRoster(e.getMessage());
    }
  }

  private Share replaceAssignment(TeamShareEntity s, Statements.Statement current, Distribution amended, String promoted) {
    OrgState state = trusted(s.orgId());
    String creator = state.members().get(accounts.current().orElseThrow().accountKey()).address();
    String byCode = amended.emailCodeHost(state, creator);
    if (byCode != null) {
      // Whatever changed, a host other than the source gets a sealed copy: never somebody only GateRook's emailed code
      // vouches for (the owner's decision of 2026-11-21).
      throw invalidRoster(byCode + " signs in with a code GateRook emails, so can't be a host. Keep them a client.");
    }
    boolean copy = otherHosts(amended, creator);
    if (copy && ("prod".equals(s.env()) || !"host".equals(amended.approvals()))) {
      throw invalidRoster("This endpoint's settings require it to run on the original host");
    }
    var targets = targets(amended, creator, amended.roster(state, creator, clock.instant()), copy);
    String mode = copy ? "copy" : "remote";
    if (!logs.distributionAllowed(s.orgId(), amended, mode, s.env(), targets.stream().anyMatch(Invitee::external))) {
      throw invalidRoster("The company or a selected team does not permit this change");
    }
    var body = current.payload().deepCopy();
    for (String name : List.of("v", "id", "iat", "type", "team", "org")) body.remove(name);
    body.put("mode", mode).put("access", copy ? "anytime" : amended.access())
        .put("approvals", copy ? "recipient" : amended.approvals());
    body.set("invitees", targets.isEmpty() ? TeamsJson.NODES.arrayNode() : invitees(targets));
    body.set("distribution", amended.toJson());
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Instant at = now.isAfter(current.issuedAt()) ? now : current.issuedAt().plusSeconds(1);
    Statements.Statement offer = Statements.sign(accounts.key(), Statements.Type.OFFER, s.orgId(), s.teamId(),
        body, at, random);
    if (promoted != null) {
      ObjectNode history = lastPromotions(s);
      var kept = TeamsJson.object();
      for (var person : amended.participants()) {
        if (history.has(person.address())) kept.set(person.address(), history.get(person.address()));
      }
      kept.put(promoted, amended.revision());
      s.lastPromotions(kept.toString());
    }
    s.mode(mode);
    s.access(body.get("access").asString());
    s.approvals(body.get("approvals").asString());
    s.offer(offer.jws());
    String hash = versions.hash(s, s.shareVersion() + 1);
    if (copy && hash == null) throw invalidRoster("This endpoint cannot provide the selected services to the assigned host");
    s.catalog(hash, s.shareVersion() + 1);
    Teams.service(() -> {
      revocations.replaceOffer(s, offer, () -> {
        for (TeamGrantEntity grant : store.grantsOf(s.id())) {
          if ("source".equals(grant.role()) && "live".equals(grant.state())) {
            ends.end(s, grant, "The administrator changed this share's audience or roles");
            // Signed, so the recipient's computer ends the grant too, which it does only on what it verifies, and can
            // ask again under the new revision, where the people it assigns are let in again by themselves.
            revocations.tell(s, grant.id(), "share-roles-changed");
          }
        }
        for (TeamShareEntity child : store.shares()) {
          if (s.id().equals(child.id()) || "revoked".equals(child.state())) continue;
          Distribution assignment = ShareAssignments.offer(child);
          if (assignment != null && s.id().equals(assignment.root())) {
            ends.end(child, "The administrator changed this share's audience or roles");
            revocations.tell(child, null, "share-roles-changed");
          }
        }
      });
      return null;
    });
    return view(s);
  }

  /** Publishes the remote side of an assigned host, once for this device and root revision. */
  public Share publishAssignedRoute(String endpointSlug, String org, String root, String parentGrant,
      ObjectNode distribution, Instant expiresAt) {
    synchronized (offering) {
      Distribution plan = Distribution.parse(distribution).withParent(parentGrant);
      if (!root.equals(plan.root())) throw invalidRoster("The chosen share has a different root");
      EndpointSnapshot endpoint = snapshots.bySlug(endpointSlug).orElseThrow(() -> invalidRoster("The endpoint is unavailable"));
      var owner = accounts.current().orElseThrow(() -> invalidRoster("Sign in before hosting a share"));
      OrgState state = trusted(org);
      String creator;
      List<Offered> offered;
      String title;
      String updates;
      String proof = null;
      ObjectNode hostAuthority = null;
      Instant end;
      if (parentGrant == null) {
        TeamShareEntity source = share(root);
        if (!org.equals(source.orgId()) || !endpoint.id().equals(source.endpointId()) || !"active".equals(source.state())
            || !"copy".equals(source.mode()) || !plan.equals(ShareAssignments.of(ownOffer(source).payload()))
            || !hosts.adminHere(org) || !plan.assigned(owner.email(), "host")) throw invalidRoster("This root is not hosted here");
        creator = owner.email();
        var choices = ShareStore.pairs(source.pairs());
        offered = endpoint.pairs().stream().filter(EndpointSnapshot.Pair::on).flatMap(p -> choices.stream()
            .filter(c -> c.connectionId().equals(p.config().id()) && c.tool().equals(p.tool().name()) && c.ceiling() != Mode.OFF)
            .map(c -> new Offered(p.connectionName(), p.tool().name(), c.ceiling().name()))).toList();
        end = source.expiresAt();
        title = source.title();
        updates = source.updates();
      } else {
        TeamGrantEntity parent = requireParent(plan, org, endpoint.id());
        creator = parent.counterpartEmail();
        end = parent.expiresAt();
        proof = parent.approvalJws();
        title = parent.title();
        if (ShareAssignments.payload(parent.approvalJws()).path("terms").has("hostAuthority")) {
          hostAuthority = authorities.proof(parent, owner.email());
          creator = AssignedAuthorities.anchor(state, hostAuthority.get("anchor").asString(), clock.instant()).address();
        }
        updates = ShareAssignments.payload(proof).path("terms").path("updates").asString("confirm");
        offered = endpoint.pairs().stream().filter(EndpointSnapshot.Pair::on)
            .filter(p -> parentGrant.equals(com.gaterook.core.connectors.TeamCopies.grant(p.config())))
            .map(p -> new Offered(p.connectionName(), p.tool().name(), p.mode().name())).toList();
      }
      if (expiresAt == null || expiresAt.isAfter(end)) throw invalidRoster("This route outlives its source");
      String material = root + "/" + plan.revision() + "/" + owner.deviceId() + "/" + (parentGrant == null ? "" : parentGrant);
      String id = "sh_" + B64.encode(java.util.Arrays.copyOf(com.gaterook.teams.protocol.Hashes.sha256(material), 16));
      var existing = store.share(id);
      if (existing.isPresent()) return view(existing.get());
      var clients = plan.roster(state, creator, clock.instant()).entrySet().stream()
          .filter(e -> !AssignedAuthorities.hostAddress(state, plan, e.getKey()))
          .sorted(java.util.Map.Entry.comparingByKey()).map(e -> new Invitee(e.getKey(), e.getValue())).toList();
      return createPhysical(endpointSlug, org, plan.audience().team(), title, "remote", clients,
          offered, plan.access(), updates, plan.approvals(), expiresAt, id, plan, hostAuthority == null ? proof : null, hostAuthority, false);
    }
  }

  /** Offers an immutable, owner-authenticated archive only to the computer assigned by the signed company log. */
  public Share offerAssignedHost(TeamGrantEntity donor, String recipient) {
    synchronized (offering) {
      if (!authorities.targets(donor).contains(recipient)) throw invalidRoster("This member is not an assigned host");
      var state = authorities.trusted(donor.orgId());
      var target = state.members().values().stream().filter(m -> m.address().equals(recipient)).findFirst().orElseThrow();
      var assignment = state.shareHosts(ShareAssignments.grant(donor).root()).orElseThrow().members().get(target.account().key());
      String device = assignment.device();
      String id = hostOfferId(donor.id(), assignment);
      var existing = store.share(id);
      if (existing.isPresent()) return view(existing.get());
      var proof = authorities.proof(donor, recipient);
      var anchor = AssignedAuthorities.anchor(state, proof.path("anchor").asString(), clock.instant());
      var plan = anchor.plan().withParent(donor.id());
      var owner = accounts.current().orElseThrow();
      AssignedAuthorities.verify(state, plan, proof, donor.orgId(), plan.audience().team(), donor.env(), "copy",
          owner.accountKey(), owner.deviceId(), target.account().key(), device, recipient, donor.expiresAt(), clock.instant());
      var endpoint = copies.copy(donor.id()).flatMap(c -> snapshots.get(c.endpointId())).orElseThrow();
      var offered = endpoint.pairs().stream().filter(EndpointSnapshot.Pair::on)
          .filter(p -> donor.id().equals(com.gaterook.core.connectors.TeamCopies.grant(p.config())))
          .map(p -> new Offered(p.connectionName(), p.tool().name(), p.mode().name())).toList();
      var update = anchor.offer().payload().path("updates").asString("confirm");
      return createPhysical(endpoint.slug(), donor.orgId(), plan.audience().team(), donor.title(), "copy",
          List.of(new Invitee(recipient, target.external())), offered, "anytime", update, "recipient",
          donor.expiresAt(), id, plan, null, proof, false);
    }
  }

  private void offerOwnerCopies(TeamShareEntity source, Distribution plan, OrgState state, String ownerAddress) {
    if (!state.adminsApproveHosts() || "prod".equals(source.env())) return;
    var group = state.shareHosts(plan.root()).filter(g -> g.baseRevision() == plan.revision()).orElse(null);
    if (group == null) return;
    var targets = group.members().values().stream().filter(h -> "host".equals(h.role()) && !h.address().equals(ownerAddress)
        && store.share(hostOfferId(source.id(), h)).isEmpty()).toList();
    if (targets.isEmpty()) return;
    String original = authorities.original(source.orgId(), source.id(), group.anchor());
    var root = AssignedAuthorities.anchor(state, original, clock.instant());
    if (!AssignedAuthorities.exchangeAllowed(root) || !root.plan().equals(plan)) return;
    var endpoint = snapshots.get(source.endpointId()).orElseThrow();
    if (endpoint.holdsCopies() || endpoint.holdsPeerTools()) throw invalidRoster("Only the original endpoint can issue an owner archive");
    var choices = ShareStore.pairs(source.pairs());
    var offered = endpoint.pairs().stream().filter(EndpointSnapshot.Pair::on).flatMap(p -> choices.stream()
        .filter(c -> c.connectionId().equals(p.config().id()) && c.tool().equals(p.tool().name()) && c.ceiling() != Mode.OFF)
        .map(c -> new Offered(p.connectionName(), p.tool().name(), c.ceiling().name()))).toList();
    for (var target : targets) {
      String id = hostOfferId(source.id(), target);
      var proof = TeamsJson.object().put("anchor", original).put("assignment", target.assignment());
      AssignedAuthorities.verify(state, plan, proof, source.orgId(), source.teamId(), source.env(), "copy",
          root.owner().account(), root.owner().device(), target.account(), target.device(), target.address(), source.expiresAt(), clock.instant());
      var member = state.members().get(target.account());
      createPhysical(endpoint.slug(), source.orgId(), source.teamId(), source.title(), "copy",
          List.of(new Invitee(member.address(), member.external())), offered, "anytime", source.updates(), "recipient",
          source.expiresAt(), id, plan, null, proof, false);
    }
  }

  private static String hostOfferId(String source, OrgState.ShareHost target) {
    String material = source + "/" + target.assignment() + "/" + target.device();
    return "sh_" + B64.encode(java.util.Arrays.copyOf(com.gaterook.teams.protocol.Hashes.sha256(material), 16));
  }

  private TeamGrantEntity requireParent(Distribution plan, String org, String endpointId) {
    TeamGrantEntity parent = store.grant(plan.parentGrant()).filter(g -> given(g, org, plan.audience().team()) && leases.holds(g))
        .filter(g -> ShareAssignments.grant(g) != null && plan.withParent(null).equals(ShareAssignments.grant(g).withParent(null)))
        .filter(g -> copies.copy(g.id()).filter(c -> endpointId.equals(c.endpointId())).isPresent())
        .orElseThrow(() -> invalidRoster("This computer has no current assigned copy of this share"));
    if (ShareAssignments.payload(parent.approvalJws()).path("terms").has("hostAuthority")) {
      if (authorities.receiving(parent).isEmpty()) throw invalidRoster("The company no longer authorizes this host");
    } else {
      var owner = accounts.current().orElseThrow(() -> invalidRoster("The host is signed out"));
      ShareAssignments.authority(trusted(org), plan, parent.approvalJws(), org, plan.audience().team(),
          owner.accountKey(), owner.deviceId(), parent.expiresAt(), clock.instant());
      if (!AssignedAuthorities.hostAddress(trusted(org), plan, owner.email())) throw invalidRoster("This host was removed");
    }
    return parent;
  }

  /** Refreshes invitations from the current signed membership without changing anyone's assigned role. */
  public void reconcileAudience(String id) {
    synchronized (offering) {
      TeamShareEntity s = store.share(id).orElse(null);
      if (s == null || !"active".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())
          || !accounts.current().map(a -> a.deviceId().equals(store.offeredBy(s))).orElse(false)) return;
      Statements.Statement current = ownOffer(s);
      Distribution plan = ShareAssignments.of(current.payload());
      if (plan == null) return;
      if ("copy".equals(s.mode()) && current.payload().has("hostAuthority")) {
        boolean delivered = store.grantsOf(id).stream().anyMatch(store::usable);
        if (!delivered && authorities.source(s)) {
          requests(id).stream().filter(r -> "pending".equals(r.state()) && r.problem() == null
              && r.joinsOrg() == null && r.joinsTeam() == null).findFirst()
              .ifPresent(r -> approve(id, r.id(), r.device(), r.email()));
        }
        return;
      }
      var state = trusted(s.orgId());
      var owner = accounts.current().orElseThrow();
      boolean root = s.id().equals(plan.root());
      String creator;
      if (plan.parentGrant() != null) {
        creator = requireParent(plan, s.orgId(), s.endpointId()).counterpartEmail();
        if (current.payload().has("hostAuthority")) creator = AssignedAuthorities.anchor(state,
            current.payload().path("hostAuthority").path("anchor").asString(""), clock.instant()).address();
      } else {
        creator = state.members().get(owner.accountKey()).address();
        if (!hosts.adminHere(s.orgId())) return;
        if (!root) {
          var original = store.share(plan.root()).orElse(null);
          if (original == null || !"active".equals(original.state())
              || !plan.equals(ShareAssignments.of(ownOffer(original).payload()))) return;
        }
      }
      boolean copy = "copy".equals(s.mode());
      if (root) offerOwnerCopies(s, plan, state, creator);
      var roster = plan.roster(state, creator, clock.instant());
      var recipients = copy ? targets(plan, creator, roster, true) : roster.entrySet().stream()
          .filter(e -> !AssignedAuthorities.hostAddress(state, plan, e.getKey())).sorted(java.util.Map.Entry.comparingByKey())
          .map(e -> new Invitee(e.getKey(), e.getValue())).toList();
      var fresh = recipients.isEmpty() ? TeamsJson.NODES.arrayNode() : invitees(recipients);
      if (!fresh.equals(current.payload().path("invitees"))) {
        var body = current.payload().deepCopy();
        for (String field : List.of("v", "id", "type", "iat", "org", "team")) body.remove(field);
        body.set("invitees", fresh);
        var now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
        var at = now.isAfter(current.issuedAt()) ? now : current.issuedAt().plusSeconds(1);
        var offer = Statements.sign(accounts.key(), Statements.Type.OFFER, s.orgId(), s.teamId(), body, at, random);
        s.offer(offer.jws());
        revocations.replaceOffer(s, offer, () -> {});
      }
      if (!root) {
        reconcileRouteTools(s, plan);
      }
      if (root && copy && plan.assigned(creator, "host") && AssignedAuthorities.hostAddress(state, plan, creator)) {
        snapshots.get(s.endpointId()).ifPresent(ep ->
            publishAssignedRoute(ep.slug(), s.orgId(), s.id(), null, plan.toJson(), s.expiresAt()));
      }
    }
  }

  /** The shares this home offers. */
  public List<Share> list() {
    return store.shares().stream().map(this::view).toList();
  }

  /** The requests to {@code share}, each verified by this home; nothing is stored about a requester here. */
  public List<Request> requests(String share) {
    TeamShareEntity s = share(share);
    List<Request> out = new ArrayList<>();
    for (JsonNode r : fetchRequests(s)) {
      out.add(request(s, r));
    }
    return out;
  }

  /**
   * Approves the requests to an admin's managed share that its signed distribution already settles (the owner's
   * decision of 2026-11-20): the admin chose who uses the share, in a confirmed action, when they made it, so a person
   * it assigns gets access once they accept, without another prompt here. A host's computer does the same for the
   * routes it serves for an admin. What isn't settled keeps waiting for a person: a request that doesn't verify,
   * comes from somebody the share doesn't assign, would add a person to the organization or one of its teams, comes
   * from a device whose security code the organization's policy asks the person to compare, or comes from somebody
   * whose grant of the share was revoked here ({@link #revokeGrant}).
   *
   * @return how many requests this approved
   */
  public int approveAssigned() {
    if (!accounts.mayServe()) {
      return 0;
    }
    int approved = 0;
    Instant now = clock.instant();
    for (TeamShareEntity s : store.shares()) {
      if (!"active".equals(s.state()) || !now.isBefore(s.expiresAt()) || ShareAssignments.offer(s) == null) {
        continue;
      }
      Share shown;
      List<JsonNode> pending;
      try {
        shown = view(s);
        pending = fetchRequests(s);
      } catch (RuntimeException unavailable) {
        continue;
      }
      List<Distribution.Participant> assigned = shown.participants();
      if (assigned == null || assigned.isEmpty()) {
        continue;
      }
      for (JsonNode r : pending) {
        Request q = request(s, r);
        if (q.problem() != null || q.email() == null || q.device() == null || q.joinsOrg() != null
            || q.joinsTeam() != null || assigned.stream().noneMatch(p -> Addresses.same(p.address(), q.email()))) {
          continue;
        }
        try {
          // Only a person compares a security code: approve-request asks them to, before it approves. And somebody
          // whose grant was revoked here comes back only by a person's approval, as the revocation told them.
          if (compareCode(shown, q) || store.grantsOf(s.id()).stream().anyMatch(g ->
              "source-revoked".equals(g.endReason()) && Addresses.same(g.counterpartEmail(), q.email()))) continue;
          approve(s.id(), q.id(), q.device(), q.email());
          approved++;
        } catch (RuntimeException failed) {
          // It stays where a person sees it, with the reason the inbox gives.
          ASSIGNED.debug("A request to {} that its distribution assigns wasn't approved: {}", s.id(), failed.toString());
        }
      }
    }
    return approved;
  }

  /** The grant that request {@code requestId} of {@code share} got here, once it was approved. */
  public Optional<Grant> grantFor(String share, String requestId) {
    return store.grantsOf(share).stream().filter(g -> g.requestId().equals(requestId)).findFirst().map(this::grant);
  }

  /** One request, for the question the desktop asks before an approval. */
  public Request request(String share, String requestId) {
    TeamShareEntity s = share(share);
    return request(s, find(s, requestId), false);
  }

  /** {@link #request} as the approval prompt shows it: who hosts is read from the Team Service now. */
  public Request requestToApprove(String share, String requestId) {
    TeamShareEntity s = share(share);
    return request(s, find(s, requestId), true);
  }

  /**
   * Approves request {@code requestId} of {@code share}: verified once more, the requester's device is pinned, and an
   * approval signed by this device names the grant, the recipient and, for remote access, the catalog's hash. The
   * desktop asks for the person's user verification before it calls this.
   *
   * @param device  the requester's device the person was shown ({@link Request#device})
   * @param address the address the person was shown ({@link Request#email})
   * @throws ProblemException 409 when the request now comes from another device or names another address
   */
  public Grant approve(String share, String requestId, String device, String address) {
    return approve(share, requestId, device, address, approvalHead(share));
  }

  Grant approve(String share, String requestId, String device, String address, String head) {
    TeamShareEntity s = share(share);
    if (!"active".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
      throw ProblemException.conflict("Share ended", "“" + s.title() + "” is paused, revoked or expired.");
    }
    if ("copy".equals(s.mode()) && !hosts.adminHere(s.orgId()) && !ownOffer(s).payload().has("hostAuthority")) {
      // Only an admin gives a copy, by the organization's history as this computer verified it.
      throw ProblemException.conflict("Only an admin gives a copy", "A copy puts credentials on a host's computer, "
          + "so only an admin approves one, and the organization's history doesn't name you as one now.");
    }
    if (!accounts.mayServe()) throw ProblemException.conflict("Sign-in required", "Confirm your identity before sharing.");
    Distribution assignment = ShareAssignments.offer(s);
    if (assignment != null && assignment.parentGrant() != null) {
      requireParent(assignment, s.orgId(), s.endpointId());
    } else {
      mayOffer(s.orgId(), s.teamId(), "copy".equals(s.mode()));
    }
    JsonNode r = find(s, requestId);
    if (store.grantsOf(s.id()).stream().anyMatch(g -> g.requestId().equals(requestId))) {
      throw ProblemException.conflict(ALREADY_DECIDED, "This request was approved before. A new request is needed "
          + "to share again.");
    }
    // Checked before anything is pinned: the request must still be the one the person confirmed.
    Verified shown;
    try {
      // Who hosts is read afresh: a member may have accepted the role a moment ago.
      shown = verify(s, r, false, true);
    } catch (ProtocolException | IllegalArgumentException e) {
      throw ProblemException.conflict("Can't approve", "This request doesn't verify: " + e.getMessage());
    }
    if (shown.problem() != null) {
      throw ProblemException.conflict("Can't approve", shown.problem());
    }
    if (device == null || address == null || !device.equals(shown.device()) || !address.equals(shown.address())) {
      throw ProblemException.conflict("Changed meanwhile", "This request changed while you were confirming it. "
          + "Look at it again, then approve.");
    }
    Verified v = shown;
    if ("copy".equals(s.mode()) && com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(v.identity().provider())) {
      // A copy puts credentials on the recipient's computer: never for somebody only GateRook's emailed code vouches
      // for (the owner's decision of 2026-11-21). Remote access keeps the credentials here.
      throw ProblemException.conflict("No copy for them", v.address() + " signs in with a code GateRook emails, so "
          + "a copy of credentials never goes to their computer. Share it with them by remote access.");
    }
    // Who is in the organization is what its history says (docs/teams.md §11): somebody who isn't a member yet is
    // admitted now, by an operation this computer may sign, or the approval waits for an admin.
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    boolean copy = "copy".equals(s.mode());
    String catalogHash = null;
    long grantVersion = s.shareVersion();
    if (copy) {
      // A copy's package is made from the endpoint when it is sent: there must be something to copy now.
      try {
        packages.contentHash(s);
      } catch (RuntimeException e) {
        throw ProblemException.conflict("Nothing to copy", "“" + s.title() + "” can't be copied right now: its "
            + "endpoint is gone, moved to another environment, or offers no tool of a connection that can be "
            + "copied.");
      }
    } else {
      Catalogs.Catalog published = versions.published(s).orElseThrow(() ->
          ProblemException.conflict("Endpoint unavailable", "“" + s.title() + "” can't be shared right now: its "
              + "endpoint is gone, too large, or moved to another environment."));
      catalogHash = published.hash();
      grantVersion = published.version();
    }
    String grantId = "gr_" + B64.encode(randomBytes(16));
    VerifiedIdentity who = v.identity();
    ObjectNode body = TeamsJson.object().put("share", s.id()).put("request", requestId).put("grant", grantId)
        .put("mode", s.mode()).put("version", grantVersion).put("expiresAt", s.expiresAt().getEpochSecond());
    if (!copy) {
      body.put("catalogHash", catalogHash);
    }
    body.set("recipient", TeamsJson.object().put("account", who.accountKey()).put("address", v.address())
        .put("device", v.device()).put("certificate", v.certificateHash()));
    ObjectNode terms = TeamsJson.object().put("access", s.access()).put("approvals", s.approvals())
        .put("updates", s.updates());
    if (copy) {
      // How long one lease lets the copy run while this computer doesn't renew it.
      terms.put("lease", leases.days(s));
    }
    JsonNode offer = ownOffer(s).payload();
    if (offer.has("distribution")) terms.set("distribution", offer.get("distribution"));
    if (offer.has("parentApproval")) terms.set("parentApproval", offer.get("parentApproval"));
    if (offer.has("hostAuthority")) terms.set("hostAuthority", offer.get("hostAuthority"));
    body.set("terms", terms);
    Statements.Statement approval = Statements.sign(accounts.key(), Statements.Type.APPROVAL, s.orgId(), s.teamId(),
        body, now, random);
    String membership = v.admission().orgName() != null || v.admission().teamName() != null
        ? " Membership changes already signed remain in the organization history." : "";
    TeamGrantEntity candidate = new TeamGrantEntity(grantId, s.id(), "source", s.mode(), s.orgId(), s.env(),
        s.title(), who.accountKey(), v.device(), who.name(), v.address(), v.external(), requestId, approval.jws(),
        catalogHash, grantVersion, s.expiresAt(), now);
    TeamGrantEntity row = logs.atHead(s.orgId(), head, () -> {
      if (!logs.sharingAllowed(s, v.external())) {
        throw ProblemException.conflict("Sharing unavailable", "The signed sharing policy does not permit this grant.");
      }
      try {
        admit(s, v);
        // Pinning identifies a known device on later confirmations. Commit it with the local grant only after
        // the confirmed organization head, share material and membership decision have been checked.
        return store.write(() -> {
          TeamShareEntity active = share(s.id());
          if (!"active".equals(active.state()) || !java.util.Objects.equals(assignment, ShareAssignments.offer(active))) {
            throw ProblemException.conflict("Assignments changed", "Review the current share before approving.");
          }
          // One grant per request, also when a person and the approval of what a distribution assigns
          // (approveAssigned) decide the same request at once: the second finds the first's grant here.
          if (store.grantsOf(s.id()).stream().anyMatch(g -> g.requestId().equals(requestId))) {
            throw ProblemException.conflict(ALREADY_DECIDED, "This request was approved before. A new request is "
                + "needed to share again.");
          }
          Verified pinned = verify(s, r, true, false);
          if (pinned.problem() != null || !device.equals(pinned.device()) || !address.equals(pinned.address())) {
            throw ProblemException.conflict("Changed meanwhile", "The recipient changed. Review the request again.");
          }
          return store.save(candidate);
        });
      } catch (ProblemException decided) {
        if (ALREADY_DECIDED.equals(decided.title())) throw decided;
        throw ProblemException.conflict("Admission incomplete", decided.getMessage() + membership);
      } catch (RuntimeException failure) {
        throw ProblemException.conflict("Admission incomplete", failure.getMessage() + membership);
      }
    });
    try {
      accounts.call("POST", "/v1/requests/" + Teams.segment(requestId) + "/approval",
          TeamsJson.object().put("approval", approval.jws()));
    } catch (TeamServiceClient.Failure f) {
      // Unanswered, the service may or may not have it: the grant ends here either way, and the service is told so
      // in case it has.
      revocations.ending(s, row.id(), "source-revoked",
          () -> ends.end(s, row, "The approval wasn't taken by the Team Service"));
      throw ProblemException.conflict("Not approved", (f.status() == 0
          ? "GateRook's team service didn't answer, so nothing was shared. Ask " + v.address() + " to request "
              + "access again, then approve the new request."
          : "GateRook's team service refused the approval, so nothing was shared. "
              + com.gaterook.core.teams.internal.TeamServiceWords.sentence(f)) + membership);
    } catch (RuntimeException e) {
      ends.end(s, row, "The approval wasn't sent");
      throw ProblemException.conflict("Not approved", "The approval couldn't be sent, so nothing was shared. Sign "
          + "in to GateRook Teams again, then approve the request." + membership);
    }
    if (copy) {
      // The first lease, then the package: a lease that isn't taken now is issued at the next round, and a package
      // waits until the recipient's GateRook is online.
      leases.issue(s, row);
      transfers.deliverSoon(row.id());
      return grant(store.grant(row.id()).orElse(row));
    }
    return grant(row);
  }

  /**
   * Declines a request; the requester is told. Not one to a route this computer serves for an admin: the people its
   * distribution assigns are the admin's choice ({@link #approveAssigned}).
   */
  public void deny(String requestId) {
    for (TeamShareEntity s : store.shares()) {
      Distribution plan = ShareAssignments.offer(s);
      if (plan == null || plan.root().equals(s.id()) || !"active".equals(s.state()) || hosts.adminHere(s.orgId())) {
        continue;
      }
      List<JsonNode> pending;
      try {
        pending = fetchRequests(s);
      } catch (RuntimeException unavailable) {
        continue;
      }
      if (pending.stream().anyMatch(r -> requestId != null && requestId.equals(r.path("id").asString("")))) {
        changeable(s.id());
      }
    }
    Teams.service(() -> accounts.call("POST", "/v1/requests/" + Teams.segment(requestId) + "/denial",
        TeamsJson.object()));
  }

  /** How long one lease of a copy share lets it run, in days, as an approval now would say; 0 for remote access. */
  private String effectiveAccess(String org, String team, String env, String proposed) {
    JsonNode policy = logs.policy(org, team).get("remote.access." + env);
    if (policy == null) throw ProblemException.conflict("Policy unavailable", "Verify the signed sharing policy first.");
    return "ask".equals(policy.asString()) ? "ask" : proposed;
  }

  String approvalHead(String shareId) {
    String org = share(shareId).orgId();
    logs.sync(org);
    return logs.trusted(org).orElseThrow(() ->
        ProblemException.conflict("History unavailable", "Verify the organization's history before approval.")).head();
  }

  boolean compareCode(Share share, Request request) {
    JsonNode value = logs.policy(share(share.id())).get("verification.code." + share.env());
    if (value == null) throw ProblemException.conflict("Policy unavailable", "Verify the signed sharing policy first.");
    return "always".equals(value.asString()) || request.newDevice() && "new-devices".equals(value.asString());
  }

  public int leaseDays(String share) {
    TeamShareEntity s = share(share);
    return "copy".equals(s.mode()) ? leases.days(s) : 0;
  }

  /** Revokes a whole share: every grant ends here at once, then the Team Service is told. */
  public void revoke(String share) {
    revoke(changeable(share));
  }

  /**
   * Ends a route this computer served for an admin's distribution that no longer assigns it here: the admin's
   * decision, which this computer carries out ({@link ShareRoleRequests}).
   */
  void endRoute(String share) {
    revoke(share(share));
  }

  private void revoke(TeamShareEntity s) {
    revocations.ending(s, null, "source-revoked", () -> ends.end(s, "“" + s.title() + "” was revoked"));
  }

  /** Refuses, in the person's words, a change to a route this computer serves for an admin ({@link #changeable}). */
  public void requireChangeable(String share) {
    changeable(share);
  }

  /**
   * Revokes one grant of a share: it ends here at once, then the Team Service is told. The grant keeps why, so the
   * person's next request to the share waits for a person ({@link #approveAssigned}).
   */
  public void revokeGrant(String grantId) {
    TeamGrantEntity g = store.grant(grantId).filter(x -> "source".equals(x.role())).orElseThrow(() ->
        ProblemException.notFound("No such grant", "This grant isn't known here."));
    TeamShareEntity s = changeable(g.shareId());
    revocations.ending(s, g.id(), "source-revoked", () ->
        ends.end(s, g, "Access to “" + s.title() + "” was revoked", "source-revoked"));
  }

  /**
   * Pauses a share: calls are refused until it resumes, open sessions close, and what its teammates still wait to
   * have approved is rejected.
   */
  public Share pause(String share) {
    TeamShareEntity s = changeable(share);
    if ("revoked".equals(s.state())) {
      throw ProblemException.conflict("Revoked", "This share was revoked.");
    }
    s.state("paused");
    TeamShareEntity saved = changes.narrowing(() -> store.save(s));
    store.grantsOf(s.id()).stream().filter(g -> "source".equals(g.role()) && "live".equals(g.state()))
        .forEach(g -> ends.stop(saved, g, "“" + s.title() + "” was paused by the person who shared it"));
    return view(saved);
  }

  /**
   * Resumes a paused share: everyone approved before can call again. The desktop asks for the person's user
   * verification first, since it gives access back.
   */
  public Share resume(String share) {
    TeamShareEntity s = changeable(share);
    if (!"paused".equals(s.state())) {
      throw ProblemException.conflict("Not paused", "“" + s.title() + "” isn't paused.");
    }
    s.state("active");
    Share resumed = view(store.save(s));
    // What changed while it was paused is a new version before anyone is served again.
    versions.soon();
    return resumed;
  }

  /**
   * Changes how a share runs: who approves teammates' calls, when approved people connect, and whether tools added
   * to the endpoint join by themselves. Arguments that are {@code null} stay as they are. The desktop asks for the
   * person's user verification before it lets the host stop approving.
   */
  public Share update(String share, String approvals, String access, String updates) {
    TeamShareEntity s = changeable(share);
    if ("revoked".equals(s.state())) {
      throw ProblemException.conflict("Revoked", "This share was revoked.");
    }
    boolean prod = "prod".equals(s.env());
    String before = s.approvals();
    Distribution plan = ShareAssignments.offer(s);
    if (plan != null && !plan.root().equals(s.id())
        && ("ask".equals(plan.access()) && "anytime".equals(access)
            || "host".equals(plan.approvals()) && "recipient".equals(approvals))) {
      throw invalidRoster("A serving route must keep the access rules set by its source administrator");
    }
    if (plan != null && plan.root().equals(s.id()) && "remote".equals(s.mode())
        && (approvals != null && !approvals.equals(plan.approvals()) || access != null
            && !effectiveAccess(s.orgId(), s.teamId(), s.env(), access).equals(plan.access()))) {
      if (approvals != null && !APPROVALS.contains(approvals) || access != null && !ACCESS.contains(access)) {
        throw ProblemException.unprocessable("Unknown setting", "Choose who approves calls and when people connect.",
            approvals != null ? "/approvals" : "/access");
      }
      if (prod && "recipient".equals(approvals)) {
        throw ProblemException.unprocessable("You approve in production", PROD_APPROVALS, "/approvals");
      }
      Share terms = updateTerms(s, plan, access == null ? null : effectiveAccess(s.orgId(), s.teamId(), s.env(), access),
          approvals);
      return updates == null ? terms : update(share, null, null, updates);
    }
    if ("copy".equals(s.mode()) && (approvals != null && !approvals.equals(s.approvals())
        || "ask".equals(access))) {
      throw ProblemException.unprocessable("A copy runs there", "A copy's calls run on the teammate's computer, "
          + "which asks its own person: who approves, and when they may connect, aren't settings of a copy.",
          approvals != null ? "/approvals" : "/access");
    }
    if (approvals != null) {
      if (!APPROVALS.contains(approvals)) {
        throw ProblemException.unprocessable("Unknown setting", "Choose who approves teammates' calls.",
            "/approvals");
      }
      if (prod && approvals.equals("recipient")) {
        throw ProblemException.unprocessable("You approve in production", PROD_APPROVALS, "/approvals");
      }
      if (approvals.equals("recipient") && s.endpointId() != null && snapshots.get(s.endpointId())
          .filter(EndpointSnapshot::holdsCopies).isPresent()) {
        throw ProblemException.unprocessable("You approve here", COPY_APPROVALS, "/approvals");
      }
      s.approvals(approvals);
    }
    if (access != null) {
      if (!ACCESS.contains(access)) {
        throw ProblemException.unprocessable("Unknown setting", "Choose when approved people may connect.",
            "/access");
      }
      s.access(effectiveAccess(s.orgId(), s.teamId(), s.env(), access));
    }
    if (updates != null) {
      if (!UPDATES.contains(updates) || (prod && updates.equals("auto"))) {
        throw ProblemException.unprocessable("Ask first in production", "In production, new tools of the endpoint "
            + "are shared only after you confirm them.", "/updates");
      }
      s.updates(updates);
    }
    // A stricter setting takes access away at once (people ask before each use again), so the gate sees it whole.
    TeamShareEntity saved = changes.narrowing(() -> store.save(s));
    // Which tools follow the endpoint, and who approves, are part of what teammates get: looked at again.
    versions.soon();
    if (approvals != null && !approvals.equals(before)) {
      // Who approves changed: a teammate's GateRook learns it from the catalog a new session starts with, so the
      // open ones end; a call under the old terms that still arrives is refused or held for this home's person.
      store.grantsOf(saved.id()).stream().filter(g -> "source".equals(g.role())).forEach(g ->
          sessions.closeAll(g.id(), "The settings of “" + saved.title() + "” changed"));
    }
    return view(saved);
  }

  /**
   * Shares the tools that were added to the endpoint since the host chose, each with the ceiling Read only (reads
   * run, changes wait for approval), or Approval for tools that can't be Read only. The desktop asks for the person's
   * user verification first: it widens what approved teammates can call.
   *
   * @param expected the tools the person was shown ({@link Share#newTools})
   * @throws ProblemException 409 when the endpoint's new tools are no longer exactly those
   */
  public Share shareNewTools(String share, List<String> expected) {
    TeamShareEntity s = changeable(share);
    if ("revoked".equals(s.state())) {
      throw ProblemException.conflict("Revoked", "This share was revoked.");
    }
    EndpointSnapshot endpoint = s.endpointId() == null ? null : snapshots.get(s.endpointId()).orElse(null);
    if (endpoint == null) {
      throw ProblemException.conflict("Endpoint unavailable", "“" + s.title() + "” has no endpoint any more.");
    }
    List<ShareStore.Pair> pairs = new ArrayList<>(ShareStore.pairs(s.pairs()));
    // What a teammate shared with this home is never passed on (RestrictedEndpoints leaves it out as well), and a
    // connection the share left out stays out.
    Set<String> left = ShareStore.leftOut(pairs);
    java.util.function.Predicate<EndpointSnapshot.Pair> own = p -> !com.gaterook.core.connectors.PeerEndpoints
        .is(p.config().type()) && !left.contains(p.config().id());
    List<String> added = new ArrayList<>();
    for (EndpointSnapshot.Pair p : endpoint.pairs()) {
      if (p.on() && own.test(p) && pairs.stream().noneMatch(x -> x.connectionId().equals(p.config().id())
          && x.tool().equals(p.tool().name()))) {
        pairs.add(new ShareStore.Pair(p.config().id(), p.tool().name(), Mode.READ_ONLY));
        added.add(p.tool().name() + " on " + p.connectionName());
      }
    }
    if (added.isEmpty() || !added.equals(expected)) {
      throw ProblemException.conflict("Changed meanwhile", "The tools of “" + s.title() + "” changed while you were "
          + "confirming. Look at them again, then share.");
    }
    s.pairs(ShareStore.pairs(pairs));
    // The share keeps the hash of what teammates get at its version: the new tools make a new one at once.
    s.catalog(versions.hash(s, s.shareVersion() + 1), s.shareVersion() + 1);
    TeamShareEntity saved = store.save(s);
    announce(saved, true);
    return view(saved);
  }

  /**
   * What changing the ceilings of {@code changes} on {@code share} does (the owner's request of 2026-11-21: a share's
   * tools are changed after sharing): the decisions it makes and, in words, which tools it widens (shared where they
   * weren't, or let run more freely) and which it narrows. A tool the share hasn't decided counts as Read only when
   * the share follows its endpoint, as the gate takes it, and as not shared otherwise.
   */
  public ToolChange toolChange(String share, List<Offered> changes) {
    return toolChange(changeable(share), changes);
  }

  private ToolChange toolChange(TeamShareEntity s, List<Offered> changes) {
    if ("revoked".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
      throw ProblemException.conflict("Share ended", "“" + s.title() + "” ended: its tools can't change any more.");
    }
    if (changes == null || changes.isEmpty() || changes.size() > 1000) {
      throw ProblemException.unprocessable("Nothing to change", "Choose the tools to change.", "/tools");
    }
    EndpointSnapshot endpoint = s.endpointId() == null ? null : snapshots.get(s.endpointId()).orElse(null);
    if (endpoint == null) {
      throw ProblemException.conflict("Endpoint unavailable", "“" + s.title() + "” has no endpoint any more.");
    }
    boolean prod = "prod".equals(s.env());
    boolean follows = "auto".equals(s.updates()) && !prod;
    List<ShareStore.Pair> pairs = new ArrayList<>(ShareStore.pairs(s.pairs()));
    Set<String> left = ShareStore.leftOut(pairs);
    List<String> widened = new ArrayList<>();
    List<String> narrowed = new ArrayList<>();
    java.util.Set<String> seen = new java.util.HashSet<>();
    for (Offered o : changes) {
      if (o == null) {
        throw ProblemException.unprocessable("Unknown tool", "Choose tools of the share's endpoint.", "/tools");
      }
      EndpointSnapshot.Pair p = endpoint.pairs().stream().filter(x -> x.on() && x.connectionName().equals(o.connection())
          && x.tool().name().equals(o.tool()) && !com.gaterook.core.connectors.PeerEndpoints.is(x.config().type()))
          .findFirst().orElseThrow(() -> ProblemException.unprocessable("Not on this endpoint", o.tool() + " of "
              + o.connection() + " isn't on in " + endpoint.slug() + ".", "/tools"));
      Mode ceiling;
      try {
        ceiling = Mode.valueOf(o.ceiling() == null ? "" : o.ceiling());
      } catch (IllegalArgumentException e) {
        throw ProblemException.unprocessable("Unknown mode", "A shared tool is off, or runs Read only, with Approval "
            + "or, outside production, with Bypass.", "/tools");
      }
      if (ceiling == Mode.BYPASS && prod) {
        throw ProblemException.unprocessable("Not for teammates", "In production a shared tool runs Read only or with "
            + "Approval.", "/tools");
      }
      if (left.contains(p.config().id()) && ceiling != Mode.OFF) {
        throw ProblemException.unprocessable("Left out of the share", o.connection() + " was left out of “" + s.title()
            + "” when it was shared: a copy can't take it to another computer.", "/tools");
      }
      if (ceiling == Mode.READ_ONLY && !p.tool().readOnlyModeAllowed()) {
        throw ProblemException.unprocessable("Not Read only", p.tool().name() + " changes data, so teammates call it "
            + "with Approval or not at all.", "/tools");
      }
      if (!seen.add(p.config().id() + "/" + p.tool().name())) {
        continue;
      }
      int i = -1;
      for (int k = 0; k < pairs.size(); k++) {
        if (pairs.get(k).connectionId().equals(p.config().id()) && pairs.get(k).tool().equals(p.tool().name())) {
          i = k;
          break;
        }
      }
      Mode before = i >= 0 ? pairs.get(i).ceiling() : follows ? Mode.READ_ONLY : Mode.OFF;
      ShareStore.Pair now = new ShareStore.Pair(p.config().id(), p.tool().name(), ceiling);
      if (i >= 0) {
        pairs.set(i, now);
      } else {
        pairs.add(now);
      }
      if (ceiling != before) {
        // Wider is what lets more run without a person, as the gate ranks the modes: Approval, then Read only, then
        // Bypass (not their declaration order).
        (looser(ceiling, before) ? widened : narrowed).add(p.tool().name() + " on " + p.connectionName() + ": "
            + ceilingWords(ceiling));
      }
    }
    if (widened.isEmpty() && narrowed.isEmpty()) {
      throw ProblemException.conflict("Nothing to change", "“" + s.title() + "” already shares these tools so.");
    }
    if (pairs.stream().noneMatch(x -> x.ceiling() != Mode.OFF)) {
      throw ProblemException.conflict("Nothing left to share", "Keep at least one tool on, or stop sharing “"
          + s.title() + "” instead.");
    }
    return new ToolChange(pairs, List.copyOf(widened), List.copyOf(narrowed));
  }

  /** Whether {@code mode} lets more run without a person than {@code than}, as the gate takes the modes. */
  private static boolean looser(Mode mode, Mode than) {
    return com.gaterook.core.teams.internal.RestrictedEndpoints.permissiveness(mode)
        > com.gaterook.core.teams.internal.RestrictedEndpoints.permissiveness(than);
  }

  private static String ceilingWords(Mode ceiling) {
    return switch (ceiling) {
      case OFF -> "not shared";
      case READ_ONLY -> "Read only";
      case APPROVAL -> "Approval";
      case BYPASS -> "Bypass";
    };
  }

  /**
   * Makes {@code share}'s tools stricter, as the page may by itself: a tool no longer shared, or one that runs less
   * freely, applies at once. A change that widens anything is the desktop's confirmed action ({@link #setTools}).
   */
  public Share narrowTools(String share, List<Offered> changes) {
    return announceTools(saveTools(share, changes, null), false);
  }

  /**
   * Changes {@code share}'s tools as the person confirmed in the desktop's prompt: {@code widened} is what that prompt
   * said the change widens, which must still be exactly what it widens now. The person must still be allowed to share
   * there.
   */
  public Share setTools(String share, List<Offered> changes, List<String> widened) {
    List<String> confirmed = widened == null ? List.of() : widened;
    return announceTools(saveTools(share, changes, confirmed), !confirmed.isEmpty());
  }

  private TeamShareEntity saveTools(String share, List<Offered> tools, List<String> confirmed) {
    for (int attempt = 0; ; attempt++) {
      TeamShareEntity s = changeable(share);
      if (confirmed != null) {
        Distribution plan = ShareAssignments.offer(s);
        if (plan == null || plan.parentGrant() == null) mayOffer(s.orgId(), s.teamId(), "copy".equals(s.mode()));
      }
      ToolChange change = toolChange(s, tools);
      if (confirmed == null && !change.widened().isEmpty()) {
        throw ProblemException.unprocessable("Confirm in the desktop app", "Sharing a tool, or letting one run more "
            + "freely, needs your confirmation in the GateRook desktop app.", "/tools");
      }
      if (confirmed != null && !change.widened().equals(confirmed)) throw toolsChanged(s);
      s.pairs(ShareStore.pairs(change.pairs()));
      s.catalog(versions.hash(s, s.shareVersion() + 1), s.shareVersion() + 1);
      try {
        return change.narrowed().isEmpty() ? store.save(s) : changes.narrowing(() -> store.save(s));
      } catch (OptimisticLockingFailureException conflict) {
        // A page may narrow the latest policy. The desktop confirmation belongs to the state it presented.
        if (attempt > 0 || confirmed != null) throw toolsChanged(s);
      }
    }
  }

  private static ProblemException toolsChanged(TeamShareEntity s) {
    return ProblemException.conflict("Changed meanwhile", "The tools of “" + s.title() + "” changed. "
        + "Look at them again, then save.");
  }

  private Share announceTools(TeamShareEntity saved, boolean widens) {
    announce(saved, widens);
    // A route this computer serves of this share, as its original computer, follows it at once.
    for (TeamShareEntity route : store.shares()) {
      Distribution plan = ShareAssignments.offer(route);
      if (plan != null && plan.parentGrant() == null && saved.id().equals(plan.root()) && !route.id().equals(saved.id())
          && "active".equals(route.state())) {
        reconcileRouteTools(route, plan);
      }
    }
    return view(saved);
  }

  /**
   * Keeps the tools of a route this computer serves in step with the administrator's share behind it (the owner's
   * decision of 2026-11-20: the administrator decides, the host carries it out): the tools and modes the copy's
   * package now holds on a host, or the administrator's own choices on the share's original computer. Only those are
   * served; every other tool of the endpoint is decided off.
   */
  private void reconcileRouteTools(TeamShareEntity route, Distribution plan) {
    EndpointSnapshot endpoint = route.endpointId() == null ? null : snapshots.get(route.endpointId()).orElse(null);
    if (endpoint == null) {
      return;
    }
    List<ShareStore.Pair> source = null;
    if (plan.parentGrant() == null) {
      TeamShareEntity root = store.share(plan.root()).orElse(null);
      if (root == null || !"active".equals(root.state())) {
        return;
      }
      source = ShareStore.pairs(root.pairs());
    }
    List<ShareStore.Pair> desired = new ArrayList<>();
    for (EndpointSnapshot.Pair p : endpoint.pairs()) {
      if (!p.on()) {
        continue;
      }
      Mode ceiling = Mode.OFF;
      if (plan.parentGrant() != null) {
        if (plan.parentGrant().equals(com.gaterook.core.connectors.TeamCopies.grant(p.config()))) {
          ceiling = p.mode();
        }
      } else {
        ceiling = source.stream().filter(c -> c.connectionId().equals(p.config().id()) && c.tool().equals(p.tool().name()))
            .map(ShareStore.Pair::ceiling).findFirst().orElse(Mode.OFF);
      }
      desired.add(new ShareStore.Pair(p.config().id(), p.tool().name(), ceiling));
    }
    java.util.Map<String, Mode> before = new java.util.HashMap<>();
    ShareStore.pairs(route.pairs()).forEach(x -> before.put(x.connectionId() + "/" + x.tool(), x.ceiling()));
    boolean widens = false;
    boolean narrows = false;
    for (ShareStore.Pair d : desired) {
      Mode was = before.remove(d.connectionId() + "/" + d.tool());
      Mode old = was == null ? Mode.OFF : was;
      widens |= looser(d.ceiling(), old);
      narrows |= looser(old, d.ceiling());
    }
    narrows |= before.values().stream().anyMatch(m -> m != Mode.OFF);
    if (!widens && !narrows) {
      return;
    }
    route.pairs(ShareStore.pairs(desired));
    route.catalog(versions.hash(route, route.shareVersion() + 1), route.shareVersion() + 1);
    TeamShareEntity saved = narrows ? changes.narrowing(() -> store.save(route)) : store.save(route);
    announce(saved, widens);
  }

  /**
   * Changes how an administrator's managed share runs, who approves calls and whether people ask before each use (the
   * owner's request of 2026-11-21): the signed distribution carries those terms, so the change is a new revision of it,
   * as a change of roles is, signed on the share's original computer by an administrator. Its grants end, and the
   * people it assigns are let in again by themselves.
   */
  private Share updateTerms(TeamShareEntity s, Distribution plan, String access, String approvals) {
    synchronized (offering) {
      var owner = accounts.current().orElseThrow(() -> invalidRoster("Sign in before changing this share"));
      if (!hosts.adminHere(s.orgId()) || !owner.deviceId().equals(store.offeredBy(s)) || !"active".equals(s.state())
          || !clock.instant().isBefore(s.expiresAt())) {
        throw invalidRoster("Only the source administrator changes how an active share runs");
      }
      Distribution amended = new Distribution(plan.root(), plan.audience(), plan.participants(),
          access == null ? plan.access() : access, approvals == null ? plan.approvals() : approvals, plan.parentGrant(),
          plan.revision() + 1);
      if (amended.access().equals(plan.access()) && amended.approvals().equals(plan.approvals())) {
        return view(s);
      }
      return replaceAssignment(s, ownOffer(s), amended, null);
    }
  }

  /**
   * Invites more people to a share of this computer's own that no administrator's distribution assigns (the owner's
   * request of 2026-11-21: people are added after sharing, as at creation): a host chooses from the members of the
   * share's team, an administrator invites anybody the organization admits. A confirmed action, since it gives more
   * people access; nobody gets any before their request is approved.
   */
  public Share invite(String share, List<Invitee> more) {
    synchronized (offering) {
      TeamShareEntity s = changeable(share);
      List<Invitee> all = inviteesWith(s, more);
      Statements.Statement current = ownOffer(s);
      ObjectNode body = current.payload().deepCopy();
      for (String signed : new String[] {"v", "id", "type", "iat", "org", "team"}) {
        body.remove(signed);
      }
      body.set("invitees", invitees(all));
      Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
      Instant at = now.isAfter(current.issuedAt()) ? now : current.issuedAt().plusSeconds(1);
      Statements.Statement offer = Statements.sign(accounts.key(), Statements.Type.OFFER, s.orgId(), s.teamId(),
          body, at, random);
      Teams.service(() -> accounts.call("PUT", "/v1/shares/" + Teams.segment(s.id()) + "/offer",
          TeamsJson.object().put("offer", offer.jws())));
      s.offer(offer.jws());
      return view(store.save(s));
    }
  }

  /** Refuses, in the person's words, people who can't be added to {@code share} ({@link #invite}), before a prompt. */
  public void requireInvitable(String share, List<Invitee> more) {
    inviteesWith(changeable(share), more);
  }

  /** The share's invitees with {@code more} added, by the rules of {@link #invite}. */
  private List<Invitee> inviteesWith(TeamShareEntity s, List<Invitee> more) {
    if (!"active".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
      throw ProblemException.conflict("Share ended", "“" + s.title() + "” is paused, revoked or expired.");
    }
    if (ShareAssignments.offer(s) != null) {
      throw invalidRoster("An administrator's share adds people through its audience");
    }
    if (more == null || more.isEmpty()) {
      throw ProblemException.unprocessable("Who to add", "Choose the people to add.", "/invitees");
    }
    boolean byAdmin = mayOffer(s.orgId(), s.teamId(), "copy".equals(s.mode()));
    boolean holdsCopies = s.endpointId() != null && snapshots.get(s.endpointId())
        .filter(EndpointSnapshot::holdsCopies).isPresent();
    if (holdsCopies || !byAdmin) {
      servedTo(s.orgId(), s.teamId(), more, holdsCopies);
    }
    Statements.Statement current = ownOffer(s);
    List<Invitee> all = new ArrayList<>();
    for (JsonNode i : current.payload().path("invitees")) {
      all.add(new Invitee(i.path("address").asString(""), i.path("external").asBoolean(false)));
    }
    int before = all.size();
    for (Invitee i : more) {
      if (i != null && all.stream().noneMatch(x -> Addresses.same(x.address(), i.address()))) {
        all.add(i);
      }
    }
    if (all.size() == before) {
      throw ProblemException.conflict("Nothing to add", "Everybody chosen is invited to “" + s.title() + "” already.");
    }
    invitees(all);
    return all;
  }

  /**
   * Tells the recipients of {@code share} that its version rose ({@code widens}: it shares more than before): the
   * Team Service passes it on as {@code share.version}, a recipient with a session open to this computer hears it
   * over the session, and a copy's recipients get the new package from here.
   */
  void announce(TeamShareEntity share, boolean widens) {
    if ("remote".equals(share.mode())) {
      store.grantsOf(share.id()).stream().filter(g -> "source".equals(g.role()) && store.usable(g))
          .forEach(g -> sessions.catalogChanged(g.id(), share.shareVersion()));
    }
    try {
      accounts.call("POST", "/v1/shares/" + Teams.segment(share.id()) + "/versions", TeamsJson.object()
          .put("version", share.shareVersion()).put("widens", widens));
    } catch (RuntimeException e) {
      // Recipients read the version again at their next session, and a copy's package goes out below anyway.
    }
    if ("copy".equals(share.mode())) {
      store.grantsOf(share.id()).stream().filter(g -> "source".equals(g.role()) && store.usable(g))
          .forEach(g -> transfers.deliverSoon(g.id()));
    }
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
    // One route closes access that was open, and declines a request that waits: only the second is a "not now".
    if (!g.windowOpen() && ingress.asks(g.id())) {
      ingress.windowDeclined(g.id());
    } else {
      ingress.windowDecided(g.id());
    }
    g.window(false, null);
    TeamGrantEntity saved = changes.narrowing(() -> store.save(g));
    store.share(g.shareId()).ifPresentOrElse(s -> ends.stop(s, saved, "Access through this computer was closed"),
        () -> sessions.closeAll(g.id(), "Access through this computer was closed"));
    return grant(saved);
  }

  /** Teammates of "ask me each time" shares waiting for the host to open access, oldest first. */
  public List<WindowRequest> windowRequests() {
    List<WindowRequest> out = new ArrayList<>();
    ingress.windowRequests().forEach((grantId, at) -> store.grant(grantId).ifPresent(g -> out.add(new WindowRequest(
        g.id(), g.shareId(), g.title(), g.counterpartEmail() != null ? g.counterpartEmail() : g.counterpartName(),
        g.counterpartName(), at))));
    out.sort(Comparator.comparing(WindowRequest::at));
    return out;
  }

  /**
   * The invitations of the shares this home offers that wait for their people (docs/teams.md §8). The Team Service
   * keeps them, with their ids, states and ends, and they are read from it each time: nothing of them is stored here.
   * Only an address this home's own signed offer names counts, so the service can't put anybody on the list.
   */
  public List<Invitation> invitations() {
    if (!accounts.active()) {
      return List.of();
    }
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/shares?role=source", null));
    Instant now = clock.instant();
    List<Invitation> out = new ArrayList<>();
    if (list == null || !list.isArray()) {
      return out;
    }
    for (JsonNode share : list) {
      TeamShareEntity s = store.share(share.path("id").asString("")).orElse(null);
      if (s == null || "revoked".equals(s.state()) || !now.isBefore(s.expiresAt())) {
        continue;
      }
      java.util.Map<String, Boolean> offered;
      try {
        offered = offeredTo(s);
      } catch (ProtocolException | IllegalArgumentException e) {
        continue;
      }
      for (JsonNode i : share.path("invitations")) {
        String id = i.path("id").asString("");
        String address = normalized(i.path("address").asString(""));
        Instant until = instant(i.path("expiresAt").asString(""));
        if (id.isEmpty() || address == null || !offered.containsKey(address)
            || !"sent".equals(i.path("state").asString("")) || until == null || !until.isAfter(now)) {
          continue;
        }
        out.add(new Invitation(id, s.id(), address, offered.get(address), until));
      }
    }
    return out;
  }

  /**
   * Withdraws invitation {@code invitationId} of {@code share} while it waits (docs/teams.md §8): this home signs the
   * share's offer again without that address, and the Team Service cancels the invitation when it takes the new
   * offer. It narrows who may ask, so it applies at once, and a request from that address can't be approved any
   * more. Everything else the offer says stays as it was signed.
   *
   * @throws ProblemException 409 when the share invites nobody else: it is stopped instead
   */
  public void withdraw(String share, String invitationId) {
    synchronized (offering) {
      TeamShareEntity s = changeable(share);
      if ("revoked".equals(s.state()) || !clock.instant().isBefore(s.expiresAt())) {
        throw ProblemException.conflict("Share ended", "“" + s.title() + "” ended, and its invitations with it.");
      }
      Invitation waiting = invitations().stream().filter(i -> i.share().equals(s.id())
          && i.id().equals(invitationId)).findFirst().orElseThrow(() -> ProblemException.notFound(
              "No such invitation", "This invitation isn't waiting any more: they asked or declined, it ran out, or it "
                  + "was withdrawn."));
      Statements.Statement current = ownOffer(s);
      ArrayNode kept = TeamsJson.MAPPER.createArrayNode();
      for (JsonNode i : current.payload().path("invitees")) {
        if (!Addresses.same(i.path("address").asString(""), waiting.address())) {
          kept.add(i.deepCopy());
        }
      }
      if (kept.isEmpty()) {
        throw ProblemException.conflict("Nobody else is invited", "“" + s.title() + "” invites only "
            + waiting.address() + ". Stop sharing it instead.");
      }
      ObjectNode body = current.payload().deepCopy();
      for (String signed : new String[] {"v", "id", "type", "iat", "org", "team"}) {
        body.remove(signed);
      }
      body.set("invitees", kept);
      // The Team Service takes an offer only when it is newer than the one it holds.
      Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
      Instant at = now.isAfter(current.issuedAt()) ? now : current.issuedAt().plusSeconds(1);
      Statements.Statement offer = Statements.sign(accounts.key(), Statements.Type.OFFER, s.orgId(), s.teamId(),
          body, at, random);
      Teams.service(() -> accounts.call("PUT", "/v1/shares/" + Teams.segment(s.id()) + "/offer",
          TeamsJson.object().put("offer", offer.jws())));
      s.offer(offer.jws());
      store.save(s);
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────────────────────────────────────

  private record Verified(VerifiedIdentity identity, String device, ECPublicKey key, String address, String certificateHash,
      boolean external, boolean newDevice, String problem, Admission admission) {}

  /**
   * What approving a request adds to the organization's history beyond the grant (docs/teams.md §6, §11): the person
   * becomes a member ({@code orgName}), joins the share's team ({@code teamName}), both or neither. {@code problem}
   * says why this computer can't sign what it takes.
   */
  private record Admission(String orgName, String teamName, boolean ofCompany, String problem) {
    static final Admission NOTHING = new Admission(null, null, false, null);
  }

  /**
   * What approving the request of {@code who} from {@code address} takes, by the history this home verified. Only an
   * admin's computer adds a person to the organization (the owner's decision of 2026-11-20): anybody else waits for an
   * admin, and so does a place in a team that only an admin or the team's admin gives.
   */
  private Admission admission(TeamShareEntity s, VerifiedIdentity who, String address) {
    com.gaterook.teams.protocol.OrgState state = logs.trusted(s.orgId()).orElse(null);
    if (state == null) {
      return new Admission(null, null, false, "This computer can't verify the organization's history right now, so "
          + "it gives nobody access in it.");
    }
    String key = who.accountKey();
    String here = accounts.key().id();
    Instant now = clock.instant();
    boolean admin = state.roots().containsKey(here);
    String organization = who.ownOrganization() == null ? null
        : com.gaterook.teams.protocol.OrgText.lowerAscii(who.ownOrganization());
    boolean ofCompany = state.company() && organization != null && state.sources().contains(
        new com.gaterook.teams.protocol.OrgState.Source(who.provider(), organization));
    String orgName = null;
    if (!state.member(key)) {
      if (!admin) {
        return new Admission(null, null, ofCompany, address + " isn't a member of " + state.name()
            + ". An admin invites them, or admits them, first.");
      }
      orgName = state.name();
    }
    String teamName = null;
    Distribution distribution = ShareAssignments.offer(s);
    boolean creator = distribution != null && (distribution.parentGrant() == null
        ? accounts.current().map(a -> Addresses.same(a.email(), address)).orElse(false)
        : store.grant(distribution.parentGrant()).filter(g -> Addresses.same(g.counterpartEmail(), address)).isPresent());
    if (!creator && s.teamId() != null && state.teamRole(s.teamId(), key) == null) {
      String me = accounts.current().map(TeamAccounts.Account::accountKey).orElse("");
      boolean teamAdmin = "admin".equals(state.teamRole(s.teamId(), me))
          && state.devices(me, now).containsKey(here);
      if (!admin && !teamAdmin) {
        return new Admission(null, null, ofCompany, address + " isn't in the team this is shared with. An admin, or "
            + "the team's admin, adds them first.");
      }
      com.gaterook.teams.protocol.OrgState.Team team = state.teams().get(s.teamId());
      teamName = team == null ? "" : team.name();
    }
    return new Admission(orgName, teamName, ofCompany, null);
  }

  /**
   * Makes the approved person a member of the share's organization, and of its team, when the history doesn't name
   * them yet: what {@link #admission} said approving takes. The member.add attests the very computer that asked,
   * with the certificate this computer verified.
   */
  private void admit(TeamShareEntity s, Verified v) {
    Admission a = v.admission();
    if (a.problem() != null) {
      throw ProblemException.conflict("Can't approve", a.problem());
    }
    String key = v.identity().accountKey();
    if (a.orgName() != null) {
      com.gaterook.teams.protocol.OrgState state = logs.trusted(s.orgId()).orElseThrow(() ->
          ProblemException.conflict("History can't be trusted", "This computer can't verify the organization's "
              + "history right now, so it gives nobody access in it."));
      ObjectNode f = TeamsJson.object().put("address", v.address())
          .put("external", state.company() && !a.ofCompany()).put("certificate", v.certificateHash())
          .put("offer", s.id());
      if (v.identity().ownOrganization() != null) {
        // The organization the certificate names: every reader checks the member's standing against the sources.
        f.put("organization", com.gaterook.teams.protocol.OrgText.lowerAscii(v.identity().ownOrganization()));
      }
      f.set("account", com.gaterook.teams.protocol.OrgOperation.account(v.identity().provider(), key));
      f.set("device", com.gaterook.teams.protocol.OrgOperation.device(v.key()));
      change(s.orgId(), com.gaterook.teams.protocol.OrgOperation.Op.MEMBER_ADD, f);
    }
    if (a.teamName() != null) {
      ObjectNode f = TeamsJson.object().put("team", s.teamId()).put("role", "member");
      f.set("account", com.gaterook.teams.protocol.OrgOperation.account(v.identity().provider(), key));
      change(s.orgId(), com.gaterook.teams.protocol.OrgOperation.Op.TEAM_ADD, f);
    }
  }

  private void change(String org, com.gaterook.teams.protocol.OrgOperation.Op op, ObjectNode fields) {
    try {
      logs.append(org, op, fields);
    } catch (com.gaterook.core.teams.internal.TeamServiceClient.Failure f) {
      throw Teams.problem(f);
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "What the Team Service answered doesn't verify: "
          + e.getMessage());
    }
  }

  private List<JsonNode> fetchRequests(TeamShareEntity s) {
    // Only requests that still wait: decided ones need nothing from this home, and their certificates add up.
    JsonNode list = Teams.service(() -> accounts.call("GET", "/v1/shares/" + Teams.segment(s.id())
        + "/requests?state=pending", null));
    List<JsonNode> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      list.forEach(out::add);
    }
    return out;
  }

  private JsonNode find(TeamShareEntity s, String requestId) {
    return fetchRequests(s).stream().filter(x -> requestId != null && requestId.equals(x.path("id").asString("")))
        .findFirst().orElseThrow(() -> ProblemException.notFound("No such request",
            "This request isn't waiting any more."));
  }

  private Request request(TeamShareEntity s, JsonNode r) {
    return request(s, r, false);
  }

  private Request request(TeamShareEntity s, JsonNode r, boolean freshHosts) {
    String id = r.path("id").asString("");
    try {
      Verified v = verify(s, r, false, freshHosts);
      VerifiedIdentity who = v.identity();
      return new Request(id, s.id(), s.title(), who.name(), v.address(), who.organization(), who.provider(),
          v.external(), v.newDevice(), v.device(), SecurityCode.of(accounts.key().id(), v.device()),
          r.path("state").asString(""), v.problem(), v.admission().orgName(), v.admission().teamName());
    } catch (ProtocolException | IllegalArgumentException e) {
      return new Request(id, s.id(), s.title(), null, null, null, null, true, false, null, null,
          r.path("state").asString(""), "This request doesn't verify: " + e.getMessage(), null, null);
    } catch (ProblemException e) {
      throw e;
    } catch (RuntimeException e) {
      // Whatever a malformed request trips over, it is that one request that fails, not the list.
      return new Request(id, s.id(), s.title(), null, null, null, null, true, false, null, null,
          r.path("state").asString(""), "This request doesn't verify.", null, null);
    }
  }

  /**
   * The request's certificate and statement, checked here; {@code problem} says why it can't be approved. With
   * {@code pin}, the requester's device is pinned (an approval is about to name it).
   */
  private Verified verify(TeamShareEntity s, JsonNode r, boolean pin) {
    return verify(s, r, pin, pin);
  }

  /** {@link #verify(TeamShareEntity, JsonNode, boolean)}; {@code freshHosts}: who hosts is read from the service now. */
  private Verified verify(TeamShareEntity s, JsonNode r, boolean pin, boolean freshHosts) {
    String requestId = r.path("id").asString("");
    if (!r.path("certificate").isObject()) {
      throw new ProtocolException("malformed", "The request has no device certificate");
    }
    DeviceCertificates.Certificate certificate = DeviceCertificates.Certificate.fromJson(r.get("certificate"));
    boolean enrolled = Cic.parse(certificate.cic()).purpose() == Cic.Purpose.ENROLL;
    DeviceCertificates.Expectation expected = enrolled ? DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL)
        : new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT, requestId, ACCEPT_MAX_AGE);
    TeamPins.Pinned pinned = pin ? pins.verify(certificate, expected) : pins.check(certificate, expected);
    Statements.Statement request = Statements.verify(r.path("request").asString(""),
        Statements.Type.ACCESS_REQUEST, device -> device.equals(pinned.deviceId()) ? pinned.key() : null,
        REQUEST_MEMBERS, clock.instant());
    ObjectNode p = request.payload();
    if (!s.id().equals(p.path("share").asString("")) || !requestId.equals(p.path("request").asString(""))
        || !s.orgId().equals(request.org())) {
      throw new ProtocolException("wrong-context", "The request names another share");
    }
    if (enrolled && (!certificate.hash().equals(p.path("certificate").asString(""))
        || !pinned.deviceId().equals(p.path("device").asString(""))
        || !pinned.identity().accountKey().equals(p.path("account").asString(""))
        || !java.util.Objects.equals(s.teamId(), request.team())
        || request.issuedAt().isBefore(clock.instant().minus(ACCEPT_MAX_AGE)))) {
      throw new ProtocolException("wrong-request", "The signed request does not match the enrolled recipient or is too old");
    }
    String address = Addresses.normalize(p.path("address").asString(""));
    String own = accounts.current().map(TeamAccounts.Account::organization).orElse(null);
    VerifiedIdentity who = pinned.identity();
    VerifiedIdentity.Relation relation = who.relationTo(address, own);
    String problem = null;
    Distribution distribution = ShareAssignments.offer(s);
    String creator = distribution == null || distribution.parentGrant() == null
        ? accounts.current().map(TeamAccounts.Account::email).orElse("")
        : store.grant(distribution.parentGrant()).map(TeamGrantEntity::counterpartEmail).orElse("");
    var physicalOffer = ownOffer(s).payload();
    if (physicalOffer.has("hostAuthority")) {
      creator = AssignedAuthorities.anchor(authorities.trusted(s.orgId()), physicalOffer.path("hostAuthority").path("anchor").asString(""),
          clock.instant()).address();
    }
    if (distribution != null && !distribution.roster(trusted(s.orgId()), creator, clock.instant()).containsKey(address)) {
      problem = "This person is no longer in the share's selected audience.";
    } else if (relation == VerifiedIdentity.Relation.NO_MATCH) {
      problem = "The identity provider doesn't vouch for " + address + " as this person's address.";
    } else if (!invited(s, address, relation == VerifiedIdentity.Relation.EXTERNAL)) {
      problem = relation == VerifiedIdentity.Relation.EXTERNAL
          ? address + " is outside your organization, and this share invites only people inside it. Share it "
              + "again and let people outside your organization accept."
          : address + " wasn't invited to this share.";
    } else if (relation == VerifiedIdentity.Relation.EXTERNAL && !logs.sharingAllowed(s, true)
        && logs.sharingAllowed(s, false)) {
      // People outside the organization are no exception in production any more (the owner's decision of
      // 2026-11-21): the signed policy says per environment whether they may accept, and an admin locks it there.
      problem = "The organization's policy keeps people outside it out of " + envWords(s.env()) + " shares.";
    } else if ("remote".equals(s.mode()) && distribution != null) {
      var state = trusted(s.orgId());
      if (AssignedAuthorities.hostAddress(state, distribution, address)) {
        problem = "This invitation is for a client. The company now assigns this person as a host.";
      } else if (physicalOffer.has("hostAuthority")) {
        var me = accounts.current().orElseThrow();
        try {
          AssignedAuthorities.verify(authorities.trusted(s.orgId()), distribution, physicalOffer.get("hostAuthority"), s.orgId(),
              s.teamId(), s.env(), s.mode(), me.accountKey(), me.deviceId(), who.accountKey(), pinned.deviceId(), address,
              s.expiresAt(), authorities.now());
        } catch (ProtocolException denied) {
          problem = "The company's current host assignment could not be verified.";
        }
      }
    } else if ("copy".equals(s.mode())) {
      // A copy goes only to a host of the share's team or organization, on the computer that accepted the role.
      Distribution assignment = ShareAssignments.offer(s);
      var physical = ownOffer(s).payload();
      Hosts.Verdict host;
      if (physical.has("hostAuthority")) {
        var me = accounts.current().orElseThrow();
        try {
          AssignedAuthorities.verify(authorities.trusted(s.orgId()), assignment, physical.get("hostAuthority"), s.orgId(),
              s.teamId(), s.env(), s.mode(), me.accountKey(), me.deviceId(), who.accountKey(), pinned.deviceId(), address,
              s.expiresAt(), clock.instant());
          host = Hosts.Verdict.HOST;
        } catch (ProtocolException denied) {
          host = Hosts.Verdict.NOT_HOST;
        }
      } else if (assignment == null) {
        host = hosts.verdict(s.orgId(), s.teamId(), who.accountKey(), pinned.deviceId(), pinned.key(), freshHosts);
      } else {
        var state = trusted(s.orgId());
        var member = state.members().get(who.accountKey());
        boolean enrolledHere = member == null || state.attested(pinned.deviceId(), clock.instant())
            .filter(d -> who.accountKey().equals(d.account())).isPresent();
        host = assignment.assigned(address, "host") && AssignedAuthorities.hostAddress(state, assignment, address)
            && !state.removed(pinned.deviceId()) && enrolledHere ? Hosts.Verdict.HOST : Hosts.Verdict.NOT_HOST;
      }
      if (host == Hosts.Verdict.UNKNOWN) {
        problem = "Whether " + address + " hosts " + scope(s) + " couldn't be read from GateRook Teams. Try again in "
            + "a moment.";
      } else if (host == Hosts.Verdict.NOT_HOST) {
        problem = "A copy goes only to a host, and " + address + " doesn't host " + scope(s) + " on the computer "
            + "that asks. " + (assignment == null
            ? "An admin can choose a host on the organization's Team page."
            : "Check the host assignment under Endpoint sharing.")
            + " The recipient must use a computer authorized for that role.";
      }
    }
    Admission admission = Admission.NOTHING;
    if (problem == null) {
      admission = admission(s, who, address);
      if (freshHosts && (admission.problem() != null || admission.orgName() != null
          || admission.teamName() != null)) {
        // Somebody may have been admitted, or added to the team, a moment ago: the history is read again before
        // this computer says what approving takes. What it holds decides when the Team Service can't be asked.
        try {
          logs.sync(s.orgId());
        } catch (RuntimeException e) {
          // What this computer holds decides; the Team Service refuses an operation the newest history forbids.
        }
        admission = admission(s, who, address);
      }
      problem = admission.problem();
    }
    return new Verified(who, pinned.deviceId(), pinned.key(), address, pinned.certificateHash(),
        relation != VerifiedIdentity.Relation.INTERNAL, pinned.newDevice(), problem, admission);
  }

  /**
   * The organization's roles (docs/teams.md §6, the owner's decisions of 2026-11-18 and 2026-11-20): an admin shares
   * anything. A host shares remote access with a team they are a member of, from the computer that holds their host
   * role, and only with people already in that team ({@link #servedTo}); never a copy, never with the whole
   * organization, and never in place of an admin's share, which its admin changes alone. A client shares nothing. The
   * Team Service applies the same rules; this says them in the person's words first.
   *
   * @return whether the person shares here as an admin
   */
  private boolean mayOffer(String org, String team, boolean copy) {
    Organizations.Org o;
    try {
      o = orgs.get(org);
    } catch (ProblemException e) {
      throw ProblemException.conflict("Organization unavailable", "Verify your role before sharing this endpoint.");
    }
    if (!o.followed() || o.key().problem() != null) {
      throw ProblemException.conflict("Check the company code first", "This computer hasn't verified the history of "
          + (o.name().isEmpty() ? "this organization" : o.name()) + ", so it can't tell what you may share there. "
          + "Open the organization's Team page to check its code.");
    }
    var owner = accounts.current().orElseThrow(() -> ProblemException.conflict("Role unavailable", "Sign in before sharing."));
    OrgState state = logs.trusted(org).filter(h -> !h.deleted() && !h.removed(owner.deviceId())).orElseThrow(() ->
        ProblemException.conflict("Device unavailable", "This computer cannot share in the organization."));
    if (o.access() == null) throw ProblemException.conflict("Role unavailable", "Verify your role before sharing.");
    if ("admin".equals(o.access())) {
      return true;
    }
    if (copy) {
      throw ProblemException.conflict("Only an admin gives a copy", "A copy puts credentials on a host's computer, "
          + "so only an admin of " + o.name() + " offers one. Share it by remote access instead.");
    }
    if (!"host".equals(o.access())) {
      throw ProblemException.conflict("Only a host shares here", "Clients use what hosts and admins share. An admin "
          + "of " + o.name() + " can make you a host on the organization's Team page.");
    }
    if (team == null) {
      throw ProblemException.conflict("Only an admin shares with everyone", "Sharing with the whole of " + o.name()
          + " takes an admin. A host shares with a team they're in: choose one of your teams.");
    }
    Organizations.Team chosen = o.teams().stream().filter(t -> team.equals(t.id())).findFirst().orElse(null);
    if (chosen == null || chosen.role() == null) {
      throw ProblemException.conflict("Not one of your teams", "A host shares with the teams they're in, and you "
          + "aren't in " + (chosen == null ? "this team" : "“" + chosen.name() + "”") + ". Choose one of your teams, "
          + "or ask an admin of " + o.name() + ".");
    }
    Instant now = clock.instant();
    if (state.heldBy(owner.deviceId(), now).filter(r -> r.serves(now) && r.account().equals(owner.accountKey()))
        .isEmpty()) {
      throw ProblemException.conflict("Share from your host computer", "Your host role in " + o.name() + " is held "
          + "by another computer of yours: share from that one.");
    }
    return false;
  }

  private static String scope(TeamShareEntity s) {
    return s.teamId() == null ? "the organization" : "the share's team";
  }

  /** An environment as a sentence names it: development, staging or production. */
  private static String envWords(String env) {
    return switch (env) {
      case "prod" -> "production";
      case "stage" -> "staging";
      default -> "development";
    };
  }

  /**
   * Whether this computer hosts what {@code endpoint} holds for {@code team} of {@code org} ({@code null}: the whole
   * organization): every copy on it is a live grant of that organization, for that team or for the whole
   * organization, and this computer accepted the serve role there.
   */
  private boolean hosting(EndpointSnapshot endpoint, String org, String team) {
    List<TeamGrantEntity> held = copies.all().stream().filter(c -> endpoint.id().equals(c.endpointId()))
        .map(c -> store.grant(c.grantId()).orElse(null)).toList();
    if (held.isEmpty()) {
      return false;
    }
    for (TeamGrantEntity g : held) {
      if (!given(g, org, team) || ShareAssignments.grant(g) != null) {
        return false;
      }
    }
    return proxies.hosts(org, team);
  }

  /** Whether {@code g} is a live copy this home received for organization {@code org} and {@code team}. */
  private boolean given(TeamGrantEntity g, String org, String team) {
    if (g == null || !"recipient".equals(g.role()) || !"copy".equals(g.mode()) || !store.usable(g)
        || !org.equals(g.orgId())) {
      return false;
    }
    String given = CopyLeases.team(g);
    return given == null || given.equals(team);
  }

  /**
   * The host's rule, asked for each call and catalog (docs/teams.md §6): the copy behind connection {@code config} is
   * served on for {@code share} while its grant is live, was given for the share's organization and team, and this
   * computer hosts them.
   */
  private boolean servesCopy(TeamShareEntity share, com.gaterook.connector.api.ConnectionConfig config) {
    String grantId = com.gaterook.core.connectors.TeamCopies.grant(config);
    TeamGrantEntity g = grantId == null ? null : store.grant(grantId).orElse(null);
    if (!"remote".equals(share.mode()) || !given(g, share.orgId(), share.teamId())) return false;
    Distribution parent = ShareAssignments.grant(g);
    if (parent == null) return proxies.hosts(share.orgId(), share.teamId());
    Distribution child = ShareAssignments.offer(share);
    if (child == null || !g.id().equals(child.parentGrant()) || !parent.withParent(null).equals(child.withParent(null))) return false;
    try {
      requireParent(child, share.orgId(), share.endpointId());
      return true;
    } catch (RuntimeException unavailable) {
      return false;
    }
  }

  /**
   * A copy a host serves on goes to people already in the team (or the organization) it was given for, and so does
   * every share a host makes ({@code copyHeld} false): accepting a team's share makes someone a member, and who joins
   * isn't the host's to decide (the owner's decision of 2026-11-20: only an admin adds people).
   */
  private void servedTo(String org, String team, List<Invitee> invitees, boolean copyHeld) {
    Organizations.Org o = orgs.get(org);
    List<String> members = team == null
        ? o.members().stream().map(m -> m.person().email()).toList()
        : o.teams().stream().filter(t -> team.equals(t.id())).flatMap(t -> t.members().stream())
            .map(m -> m.person().email()).toList();
    for (Invitee i : invitees == null ? List.<Invitee>of() : invitees) {
      if (i == null || members.stream().noneMatch(m -> Addresses.same(m, i.address()))) {
        String who = i == null ? "Someone" : i.address();
        String where = team == null ? o.name() : o.teams().stream().filter(t -> team.equals(t.id())).findFirst()
            .map(t -> "“" + t.name() + "”").orElse("the team");
        throw ProblemException.unprocessable("Not in the team", copyHeld
            ? who + " isn't a member of " + (team == null ? o.name() : "the team") + ". A host serves its copy to the "
                + "people it was given for; an admin adds others first."
            : who + " isn't in " + where + ". A host shares with people already in the team: only an admin of "
                + o.name() + " adds people to it.", "/invitees");
      }
    }
  }

  /** Whether this home's own signed offer invites {@code address}, as external when {@code external}. */
  private boolean invited(TeamShareEntity s, String address, boolean external) {
    for (JsonNode i : ownOffer(s).payload().path("invitees")) {
      if (Addresses.same(i.path("address").asString(""), address)) {
        return !external || i.path("external").asBoolean(false);
      }
    }
    return false;
  }

  /** The share's offer as this home signed it, verified against this device's own key. */
  private Statements.Statement ownOffer(TeamShareEntity s) {
    return Statements.verify(s.offerJws(), Statements.Type.OFFER,
        device -> device.equals(accounts.key().id()) ? accounts.key().publicKey() : null);
  }

  /** Whom this home's own signed offer of {@code s} invites, by address, each with whether it may be external. */
  private java.util.Map<String, Boolean> offeredTo(TeamShareEntity s) {
    java.util.Map<String, Boolean> out = new java.util.LinkedHashMap<>();
    for (JsonNode i : ownOffer(s).payload().path("invitees")) {
      String address = normalized(i.path("address").asString(""));
      if (address != null) {
        out.put(address, i.path("external").asBoolean(false));
      }
    }
    return out;
  }

  /** {@code address} as an offer writes it, or {@code null} when it isn't one. */
  private static String normalized(String address) {
    try {
      return Addresses.normalize(address);
    } catch (RuntimeException e) {
      return null;
    }
  }

  private static Instant instant(String text) {
    try {
      return text == null || text.isEmpty() ? null : Instant.parse(text);
    } catch (java.time.format.DateTimeParseException e) {
      return null;
    }
  }

  /**
   * The invitees as an offer writes them. Someone marked external is no exception in production (the owner's decision
   * of 2026-11-21): the organization's policy decides, where the core and the Team Service apply it.
   */
  private ArrayNode invitees(List<Invitee> invitees) {
    if (invitees == null || invitees.isEmpty() || invitees.size() > MAX_INVITEES) {
      throw ProblemException.unprocessable("Who to share with", "Enter between 1 and " + MAX_INVITEES
          + " addresses.", "/invitees");
    }
    ArrayNode list = TeamsJson.MAPPER.createArrayNode();
    Set<String> seen = new LinkedHashSet<>();
    for (Invitee i : invitees) {
      String address;
      try {
        address = Addresses.normalize(i.address());
      } catch (RuntimeException e) {
        throw ProblemException.unprocessable("Not an address", "“" + clip(i.address()) + "” isn't an email "
            + "address.", "/invitees");
      }
      if (seen.add(address)) {
        list.addObject().put("address", address).put("external", i.external());
      }
    }
    return list;
  }

  /**
   * The host's decision about every pair that is on in the endpoint now: the chosen ones with their ceiling, the
   * others left out. A pair that isn't listed appeared later.
   */
  private List<ShareStore.Pair> pairs(EndpointSnapshot endpoint, List<Offered> offered, boolean prod) {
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
        throw ProblemException.unprocessable("Unknown mode", "A shared tool runs in Read only, Approval or, outside "
            + "production, Bypass.", "/tools");
      }
      if (ceiling == Mode.OFF || (ceiling == Mode.BYPASS && prod)) {
        throw ProblemException.unprocessable("Not for teammates", "In production a shared tool runs in Read only or "
            + "Approval.", "/tools");
      }
      if (out.stream().anyMatch(x -> x.connectionId().equals(p.get().config().id()) && x.tool().equals(o.tool()))) {
        continue;
      }
      out.add(new ShareStore.Pair(p.get().config().id(), o.tool(), ceiling));
    }
    // Only what was on is a decision: a tool that was Off on the endpoint, and is turned on later, is new then.
    for (EndpointSnapshot.Pair p : endpoint.pairs()) {
      if (p.on() && out.stream().noneMatch(x -> x.connectionId().equals(p.config().id())
          && x.tool().equals(p.tool().name()))) {
        out.add(new ShareStore.Pair(p.config().id(), p.tool().name(), Mode.OFF));
      }
    }
    return out;
  }

  private TeamShareEntity share(String id) {
    return store.share(id).orElseThrow(() -> ProblemException.notFound("No such share",
        "This share isn't offered from this computer."));
  }

  /**
   * A share this computer offered that its person may change: not a route it serves for an admin's distribution
   * (the owner's decision of 2026-11-20). Its admin decides who uses it and how it runs; its host serves it and
   * approves the calls that need approval, and nothing a host does here changes it.
   */
  private TeamShareEntity changeable(String id) {
    TeamShareEntity s = share(id);
    Distribution plan = ShareAssignments.offer(s);
    if (plan != null && !plan.root().equals(s.id()) && !hosts.adminHere(s.orgId())) {
      String name = logs.trusted(s.orgId()).map(OrgState::name).orElse("the organization");
      throw ProblemException.conflict("An admin's share", "“" + s.title() + "” is an admin's share that this "
          + "computer serves. Only an admin of " + name + " changes it: you serve it and approve the calls that need "
          + "approval.");
    }
    return s;
  }

  private Share view(TeamShareEntity s) {
    EndpointSnapshot endpoint = s.endpointId() == null ? null : snapshots.get(s.endpointId()).orElse(null);
    List<String> added = new ArrayList<>();
    if (endpoint != null && !"revoked".equals(s.state())) {
      List<ShareStore.Pair> decided = ShareStore.pairs(s.pairs());
      Set<String> left = ShareStore.leftOut(decided);
      for (EndpointSnapshot.Pair p : endpoint.pairs()) {
        if (p.on() && !com.gaterook.core.connectors.PeerEndpoints.is(p.config().type())
            && !left.contains(p.config().id())
            && decided.stream().noneMatch(x -> x.connectionId().equals(p.config().id())
                && x.tool().equals(p.tool().name()))) {
          added.add(p.tool().name() + " on " + p.connectionName());
        }
      }
    }
    // What a teammate can call now, tools that joined by themselves included; for a share whose endpoint is gone
    // or moved, what the host chose.
    List<ShareStore.Pair> offered = ShareStore.pairs(s.pairs()).stream().filter(x -> x.ceiling() != Mode.OFF)
        .toList();
    int tools = offered.size();
    // By the ceilings, not today's modes: the host may set the endpoint's own mode to Bypass later, asking nobody.
    int bypass = (int) offered.stream().filter(x -> x.ceiling() == Mode.BYPASS).count();
    Optional<EndpointSnapshot> restricted = endpoint == null ? Optional.empty() : restrictedEndpoints.describe(endpoint, s);
    if (restricted.isPresent()) {
      tools = restricted.get().pairs().size();
    }
    Optional<com.gaterook.teams.protocol.OrgState> history = logs.followed(s.orgId())
        .map(com.gaterook.core.teams.internal.OrgLogs.Followed::state);
    Distribution signed = ShareAssignments.offer(s);
    Distribution plan = signed == null ? adoptable(s) : signed;
    return new Share(s.id(), s.orgId(), s.teamId(), s.endpointId(), endpoint == null ? null : endpoint.slug(),
        s.mode(), s.env(), s.title(), "remote".equals(s.mode()) && ingress.requiresWindow(s) ? "ask" : s.access(),
        s.updates(), s.approvals(), s.state(), s.expiresAt(),
        s.shareVersion(), store.grantsOf(s.id()).stream().map(this::grant).toList(), List.copyOf(added),
        tools, bypass, history.map(com.gaterook.teams.protocol.OrgState::name).orElse(null),
        history.map(com.gaterook.teams.protocol.OrgState::deleted).orElse(false), revocations.pending(s.id()),
        restricted.stream().flatMap(snapshot -> snapshot.connections().stream()).map(wired -> wired.config().name())
            .distinct().sorted().toList(), plan == null ? null : plan.audience(),
        plan == null ? List.of() : visibleParticipants(s, plan), signed == null ? 0 : signed.revision(), plan == null ? null : plan.root(), revocations.rejected(s.id()),
        restricted.map(snapshot -> snapshot.pairs().stream().map(p -> new ToolAccess(p.connectionName(), p.tool().name(), p.mode()))
            .toList()).orElse(null), toolChoices(s, endpoint, signed), leftOut(s));
  }

  /**
   * The connections {@code s} leaves out: for good, the ones a copy couldn't take when it was shared; and for now,
   * the ones its last package left out because what they read here changed since (docs/teams.md §8).
   */
  private List<Left> leftOut(TeamShareEntity s) {
    List<Left> out = new ArrayList<>();
    com.gaterook.core.teams.internal.SharePlans.confirmed(s).ifPresent(c -> c.skipped().forEach((id, reason) ->
        out.add(new Left(c.names().getOrDefault(id, id), reason))));
    packages.leftOut(s).forEach((name, reason) -> out.add(new Left(name, reason)));
    return List.copyOf(out);
  }

  /**
   * The tools of the share's endpoint that its owner may share, each with the share's decision: none for a share that
   * ended or lost its endpoint, and none for a route this computer serves for an administrator's distribution, which
   * follows the administrator's share (the owner's decision of 2026-11-20).
   */
  private List<ToolChoice> toolChoices(TeamShareEntity s, EndpointSnapshot endpoint, Distribution signed) {
    if (endpoint == null || "revoked".equals(s.state()) || signed != null && !signed.root().equals(s.id())) {
      return List.of();
    }
    List<ShareStore.Pair> decided = ShareStore.pairs(s.pairs());
    Set<String> left = ShareStore.leftOut(decided);
    List<ToolChoice> out = new ArrayList<>();
    for (EndpointSnapshot.Pair p : endpoint.pairs()) {
      if (!p.on() || com.gaterook.core.connectors.PeerEndpoints.is(p.config().type()) || left.contains(p.config().id())) {
        continue;
      }
      Optional<ShareStore.Pair> o = decided.stream().filter(x -> x.connectionId().equals(p.config().id())
          && x.tool().equals(p.tool().name())).findFirst();
      out.add(new ToolChoice(p.connectionName(), p.config().type(), p.tool().name(), p.mode(),
          o.map(ShareStore.Pair::ceiling).orElse(Mode.OFF), p.tool().readOnlyModeAllowed(), p.tool().mutating(),
          o.isEmpty()));
    }
    return out;
  }

  private Grant grant(TeamGrantEntity g) {
    boolean copy = "copy".equals(g.mode());
    return new Grant(g.id(), g.shareId(), g.counterpartName(), g.counterpartEmail(), g.external(), g.state(),
        g.expiresAt(), g.windowOpen(), g.windowUntil(), sessions.open(g.id()), copy ? g.leaseUntil() : null,
        copy && !transfers.undelivered(g));
  }

  private byte[] randomBytes(int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }

  private static String clip(String s) {
    String t = s == null ? "" : s.strip();
    return t.length() > 60 ? t.substring(0, 60) + "…" : t;
  }
}
