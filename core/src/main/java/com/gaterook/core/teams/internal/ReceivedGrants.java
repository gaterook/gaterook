package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.EventBus;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Instant;
import tools.jackson.databind.JsonNode;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * The grants this home received (docs/teams.md §7): what each approval says, read from the signed statement the row
 * keeps under its MAC, and whether a grant may be used now. A grant is used only with the device key its approval
 * names: what another account received on this home before serves nobody.
 */
@Component
public class ReceivedGrants {

  /** What an approval says about how the share runs. */
  public record Terms(String access, String approvals, String updates) {

    /** Whether this computer asks its own person before a call that changes data leaves it. */
    public boolean recipientApproves() {
      return "recipient".equals(approvals);
    }
  }

  /** What is read from one approval: an approval never changes, so it is read once per row. */
  private record Read(String jws, String id, String device, String team, Terms terms) {}

  private static final Terms STRICT = new Terms("ask", "recipient", "confirm");

  /** The event the Teams page reloads on: what this computer asked for or received changed. */
  public static final String EVENT = "team.received";

  private final ShareStore store;
  private final TeamAccounts accounts;
  private final OrgLogs logs;
  private final EventBus events;
  private final Clock clock;
  private final AssignedAuthorities authorities;
  private final Map<String, Read> read = new ConcurrentHashMap<>();
  private final List<Consumer<String>> onApproved = new CopyOnWriteArrayList<>();
  private final List<Consumer<TeamGrantEntity>> onEnded = new CopyOnWriteArrayList<>();
  private final List<java.util.function.BiConsumer<TeamGrantEntity, String>> onEnding = new CopyOnWriteArrayList<>();
  /** The signed statement that is ending a grant, while those who hear of the ending act on it. */
  private final Map<String, String> endingBy = new ConcurrentHashMap<>();
  private volatile java.util.function.Function<TeamGrantEntity, Optional<String>> connectionNames = g ->
      Optional.empty();

  public ReceivedGrants(ShareStore store, TeamAccounts accounts, OrgLogs logs, EventBus events, Clock clock, AssignedAuthorities authorities) {
    this.authorities = authorities;
    this.store = store;
    this.accounts = accounts;
    this.logs = logs;
    this.events = events;
    this.clock = clock;
  }

  /**
   * Ends a received grant on this computer for {@code reason} (a code): it serves no call any more, its session
   * closes and its connection goes. Only for what this home verified itself: the person's own removal, a revocation
   * the host's device signed, the host's answer over an authenticated session, a device removal that verifies.
   *
   * @return whether the grant was live before
   */
  public boolean end(TeamGrantEntity grant, String reason) {
    return end(grant, reason, null);
  }

  /**
   * {@link #end(TeamGrantEntity, String)} for a signed statement that this home verified: {@code statement} is its id
   * (a revocation, a device's revocation), which the receipt of a copy's wipe refers to (docs/teams.md §8).
   */
  public boolean end(TeamGrantEntity grant, String reason, String statement) {
    TeamGrantEntity g = store.grant(grant.id()).orElse(grant);
    boolean live = "live".equals(g.state());
    if (live) {
      // Heard while the grant still serves: what its tools were is noted before anything stops offering them.
      for (java.util.function.BiConsumer<TeamGrantEntity, String> l : onEnding) {
        try {
          l.accept(g, reason);
        } catch (RuntimeException e) {
          org.slf4j.LoggerFactory.getLogger(ReceivedGrants.class).warn("The end of grant {} wasn't prepared for: {}",
              g.id(), e.toString());
        }
      }
      g.revoked(clock.instant().truncatedTo(ChronoUnit.SECONDS), reason);
      g = store.save(g);
    }
    if (statement != null) {
      endingBy.put(g.id(), statement);
    }
    try {
      ended(g);
    } finally {
      endingBy.remove(g.id());
    }
    changed();
    return live;
  }

  /**
   * The statement a receipt about the end of {@code g} answers (spec: a receipt {@code refers} to the statement it
   * answers): the signed statement that is ending it now, when one is; else the approval, whose own terms (its end, its
   * lease) or this computer ended it.
   */
  public Optional<String> endedBy(TeamGrantEntity g) {
    String statement = endingBy.get(g.id());
    if (statement != null) {
      return Optional.of(statement);
    }
    String approval = read(g).id();
    return approval == null || approval.isEmpty() ? Optional.empty() : Optional.of(approval);
  }

  /**
   * Why a received grant has ended, as a teammate's agent reads it: what ended and who ended it, in the words of the
   * host's endings ({@code “Stage data” was revoked by alice@example.com}), a sentence without its full stop.
   */
  public static String ending(TeamGrantEntity g) {
    return ending(g, g.endReason());
  }

  /**
   * Why received grant {@code grantId} serves no call any more, as a sentence of {@link #ending(TeamGrantEntity)},
   * when it ended here for a reason this home recorded; empty otherwise.
   */
  public Optional<String> endedWords(String grantId) {
    return store.grant(grantId).filter(g -> "recipient".equals(g.role()) && "revoked".equals(g.state())
        && g.endReason() != null).map(g -> ending(g) + ".");
  }

  /** {@link #ending(TeamGrantEntity)} for a grant that is about to end for {@code reason}. */
  public static String ending(TeamGrantEntity g, String reason) {
    String who = g.counterpartEmail() != null && !g.counterpartEmail().isBlank() ? g.counterpartEmail()
        : g.counterpartName() != null && !g.counterpartName().isBlank() ? g.counterpartName()
            : "the person who shared it";
    String share = "“" + g.title() + "”";
    return switch (reason == null ? "" : reason) {
      case "source-revoked" -> share + " was revoked by " + who;
      case "expired" -> share + ", shared by " + who + ", expired";
      case "removed-here" -> share + " was removed by the person at this computer";
      case "device-removed" -> share + " ended because " + who + " removed the computer it was shared from";
      case "this-device-removed" -> share + " ended because this computer was removed from GateRook Teams";
      case "another-account" -> share + " ended because another account signed in to GateRook Teams on this "
          + "computer";
      case "lease-lapsed" -> share + " ended because " + who + "'s GateRook didn't renew its lease in time";
      // What an organization's history ends, here or as the Team Service acts on it.
      case "org-deleted" -> share + " ended because the organization it was shared in was deleted";
      case "org-abandoned" -> share + " ended because the organization it was shared in has no admin left who "
          + "could run it";
      case "member-removed", "member-left" -> share + " ended because the person at this computer is no longer a "
          + "member of the organization it was shared in";
      case "team-deleted" -> share + " ended because the team it was shared with was deleted";
      case "team-removed", "team-left" -> share + " ended because the person at this computer is no longer in the "
          + "team it was shared with";
      case "host-ended" -> share + " ended because this computer is no longer a host of the team it was given for";
      case "share-roles-changed" -> share + " changed: " + who + " changed who uses it or how it runs, so this computer "
          + "asks again";
      case "account-deleted" -> share + " ended because " + who + " deleted their GateRook Teams account";
      case "device-revoked" -> share + " ended because a computer it needs was removed from GateRook Teams";
      case "computer-removed" -> share + " ended because this computer was removed from your account";
      default -> share + " was ended by " + who;
    };
  }

  /** Tells the Teams page that what this computer asked for or received changed. */
  public void changed() {
    events.publish(EVENT, TeamsJson.object());
  }

  /** The device the grant's approval was made for. */
  public String recipientDevice(TeamGrantEntity g) {
    return read(g).device();
  }

  /** The team the grant's share belongs to, or {@code null} for the whole organization. */
  public String team(TeamGrantEntity g) {
    return read(g).team();
  }

  /** The distribution accepted on this computer, from the locally authenticated grant row. */
  public ObjectNode distribution(TeamGrantEntity g) {
    var plan = ShareAssignments.grant(g);
    return plan == null ? null : plan.toJson();
  }

  public String assignmentProblem(JsonNode body, String org, String team, String account, String device, String address) {
    try {
      var plan = ShareAssignments.of(body);
      String mode = body.path("mode").asString("");
      String id = body.path("share").asString("");
      if (body.has("hostAuthority")) {
        if (plan == null || body.has("parentApproval")) return "The signed host authority is incomplete.";
        var me = accounts.current().orElseThrow();
        var state = authorities.trusted(org);
        AssignedAuthorities.verify(state, plan, body.get("hostAuthority"), org, team, body.path("env").asString(""),
            mode, account, device, me.accountKey(), me.deviceId(), address,
            Instant.ofEpochSecond(body.path("expiresAt").asLong()), authorities.now());
        var original = ShareAssignments.payload(body.path("hostAuthority").path("anchor").asString());
        if ("confirm".equals(original.path("updates").asString()) && !"confirm".equals(body.path("updates").asString())) {
          return "The original owner requires confirmation for updates to this share.";
        }
        if ("remote".equals(mode) && ("ask".equals(plan.access()) && !"ask".equals(body.path("access").asString(""))
            || "host".equals(plan.approvals()) && !"host".equals(body.path("approvals").asString("")))) {
          return "The host's offer exceeds the share's access settings.";
        }
        return null;
      }
      if (plan == null || !java.util.Objects.equals(team, plan.audience().team())
          || body.has("parentApproval") != (plan.parentGrant() != null)
          || "copy".equals(mode) && (!plan.root().equals(id) || plan.parentGrant() != null || !plan.assigned(address, "host"))
          || "remote".equals(mode) && ("ask".equals(plan.access()) && !"ask".equals(body.path("access").asString(""))
              || "host".equals(plan.approvals()) && !"host".equals(body.path("approvals").asString("")))) {
        return "The share does not authorize this participant or host.";
      }
      var state = logs.trusted(org).orElse(null);
      if (state == null) return null;
      if ("copy".equals(mode)) return state.admin(account) && !state.removed(device) && AssignedAuthorities.hostAddress(state, plan, address) ? null : "Only an administrator assigns a host.";
      String creator = ShareAssignments.authority(state, plan, body.path("parentApproval").asString(""), org, team,
          account, device, Instant.ofEpochSecond(body.path("expiresAt").asLong()), clock.instant());
      return plan.roster(state, creator, clock.instant()).containsKey(address) && !AssignedAuthorities.hostAddress(state, plan, address) ? null : "This recipient is outside the share's audience.";
    } catch (RuntimeException denied) {
      return "The administrator's assignment of this host cannot be verified.";
    }
  }

  /** The share's terms as the approval states them; the strictest when the approval can't be read. */
  public Terms terms(TeamGrantEntity g) {
    return read(g).terms();
  }

  /**
   * The grant {@code grantId} when this home may use it now: received, for remote access, live, not expired, made
   * for the device key this home is signed in with.
   */
  public Optional<TeamGrantEntity> usable(String grantId) {
    if (!accounts.active()) {
      return Optional.empty();
    }
    String device;
    try {
      device = accounts.key().id();
    } catch (RuntimeException e) {
      return Optional.empty();
    }
    Optional<TeamGrantEntity> grant = store.grant(grantId).filter(g -> "recipient".equals(g.role())
        && "remote".equals(g.mode()) && "live".equals(g.state()) && device.equals(recipientDevice(g)));
    if (grant.isPresent() && !clock.instant().isBefore(grant.get().expiresAt())) {
      // The approval's own end: the first use after it ends the grant, and its tools leave the endpoints.
      end(grant.get(), "expired");
      return Optional.empty();
    }
    return grant.filter(this::sourced);
  }

  /**
   * Whether {@code grantId} is a live grant of this home that it can't use only because it holds no history of the
   * share's organization that it trusts: the history forked, broke a rule, or was never read here.
   */
  public boolean unverified(String grantId) {
    return store.grant(grantId).filter(g -> "recipient".equals(g.role()) && "live".equals(g.state())
        && clock.instant().isBefore(g.expiresAt()) && logs.trusted(g.orgId()).isEmpty()).isPresent();
  }

  /** Follow the organization identified by both the accepted offer and its verified approval. */
  void followApprovedOrganization(TeamGrantEntity grant) {
    logs.followApproved(grant.orgId());
  }

  /**
   * Whether the computer this grant comes from may serve it, by the organization's history as this home verified
   * it (docs/teams.md §6, §11): what an admin's signed distribution assigns, a share an admin made, or remote access
   * a host made of a team they are in, from the very computer the history attests as holding the role
   * ({@link #hostsOwnShare}). A history this home doesn't hold, or no longer trusts, vouches for nobody.
   */
  public boolean sourced(TeamGrantEntity g) {
    OrgState s = logs.trusted(g.orgId()).orElse(null);
    if (s == null) {
      return false;
    }
    var approval = ShareAssignments.payload(g.approvalJws());
    JsonNode terms = approval.path("terms");
    if (terms.has("distribution") || terms.has("parentApproval") || terms.has("hostAuthority")) {
      if (terms.has("hostAuthority")) {
        var me = accounts.current().orElse(null);
        if (me == null || !s.member(me.accountKey()) || s.removed(me.deviceId())) return false;
      }
      var body = approval.deepCopy().put("env", g.env());
      if (terms.has("hostAuthority")) body.set("hostAuthority", terms.get("hostAuthority"));
      body.set("distribution", terms.get("distribution"));
      body.set("access", terms.get("access"));
      body.set("approvals", terms.get("approvals"));
      body.set("updates", terms.get("updates"));
      if (terms.has("parentApproval")) body.set("parentApproval", terms.get("parentApproval"));
      return assignmentProblem(body, g.orgId(), team(g), g.counterpartAccount(), g.counterpartDevice(),
          approval.path("recipient").path("address").asString("")) == null;
    }
    return s.admin(g.counterpartAccount())
        || hostsOwnShare(s, team(g), "copy".equals(g.mode()), g.counterpartAccount(), g.counterpartDevice());
  }

  /**
   * Whether a host may have made this share of their own (the owner's decisions of 2026-11-18 and 2026-11-20): remote
   * access, of a team they are a member of, offered from the computer that holds their host role now. Never a copy,
   * and never a share of the whole organization: those are an admin's.
   */
  private boolean hostsOwnShare(OrgState s, String team, boolean copy, String account, String device) {
    if (copy || team == null || s.teamRole(team, account) == null) {
      return false;
    }
    java.time.Instant now = clock.instant();
    return s.heldBy(device, now).filter(r -> r.account().equals(account) && r.serves(now)).isPresent();
  }

  /**
   * Why the source of an offer may not make it, by the organization's history as this home verified it
   * (docs/teams.md §6): only an admin gives a copy or shares with the whole organization, and a host shares remote
   * access of a team they are in, from the computer that holds the role ({@link #hostsOwnShare}); what an admin's
   * distribution assigns to a host {@code assignmentProblem} checks. {@code null} when it may, and when this home holds
   * no history of the organization that it trusts: then the question is asked again before anything received is
   * used.
   */
  public String offerProblem(String org, String team, boolean copy, String account, String device, String who) {
    OrgState s = org == null ? null : logs.trusted(org).orElse(null);
    if (s == null || s.admin(account)) {
      return null;
    }
    if (copy) {
      return who + " isn't an admin of " + s.name() + ", and only an admin gives a copy. This share can only be "
          + "declined.";
    }
    if (team == null) {
      return who + " isn't an admin of " + s.name() + ", and only an admin shares with all of it. This share can only "
          + "be declined.";
    }
    return hostsOwnShare(s, team, false, account, device) ? null : who + " isn't a host in this team of " + s.name()
        + ", so this share can only be declined.";
  }

  /** The name of the connection that brings the grant's tools, when there is one. */
  public Optional<String> connectionName(TeamGrantEntity g) {
    return g.connectionId() == null ? Optional.empty() : connectionNames.apply(g);
  }

  /** Who knows the names of connections (the peer endpoint connections). */
  public void connectionNames(java.util.function.Function<TeamGrantEntity, Optional<String>> names) {
    this.connectionNames = names;
  }

  /** A grant was just taken: whoever fetches its catalog hears of it. */
  public void approved(String grantId) {
    onApproved.forEach(l -> l.accept(grantId));
  }

  public void onApproved(Consumer<String> listener) {
    onApproved.add(listener);
  }

  /** A received grant ended here: whoever holds its sessions and its connection hears of it. */
  public void ended(TeamGrantEntity grant) {
    read.remove(grant.id());
    onEnded.forEach(l -> l.accept(grant));
  }

  public void onEnded(Consumer<TeamGrantEntity> listener) {
    onEnded.add(listener);
  }

  /**
   * Who hears that a live received grant is about to end, with the reason's code, while it still serves: before its
   * state changes, so that nothing has stopped offering its tools yet.
   */
  public void onEnding(java.util.function.BiConsumer<TeamGrantEntity, String> listener) {
    onEnding.add(listener);
  }

  private Read read(TeamGrantEntity g) {
    Read known = read.get(g.id());
    if (known != null && known.jws().equals(g.approvalJws())) {
      return known;
    }
    Read fresh;
    try {
      ObjectNode p = TeamsJson.parseObject(Jws.parse(g.approvalJws(), Statements.MAX_CHARS).payload(),
          Statements.MAX_CHARS, "The approval");
      fresh = new Read(g.approvalJws(), p.path("id").asString(""), p.path("recipient").path("device").asString(""),
          p.path("team").asString(null), new Terms(p.path("terms").path("access").asString("ask"),
              p.path("terms").path("approvals").asString("recipient"),
              p.path("terms").path("updates").asString("confirm")));
    } catch (RuntimeException e) {
      // A row whose approval can't be read is used by no device, under the strictest terms.
      fresh = new Read(g.approvalJws(), "", "", null, STRICT);
    }
    read.put(g.id(), fresh);
    return fresh;
  }
}
