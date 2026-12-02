package com.gaterook.core.teams;

import com.gaterook.core.endpoints.EndpointService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgPolicies;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The team actions a person confirms to the operating system before they happen (docs/teams.md §6): everything that
 * gives someone access to this computer or widens it. Approving a teammate's request, opening access for one use of
 * an "ask me each time" share, resuming a paused share, loosening how a share runs, sharing more tools, adding a
 * copy that this computer then serves to a share's people as its host; and, in an
 * organization, the operations that give or widen access (docs/teams.md §11): creating it, inviting
 * people, making someone's computer a host, accepting that role on the computer it names, everything about the
 * admins, recovering admin access, and what lets more people in or gives them more: turning external members on,
 * letting hosts admit colleagues, trusting a domain or tenant, loosening a policy, and putting a member in a team. The
 * desktop's main process asks for the action's description, shows it in the system's verification prompt, and only
 * then runs it.
 *
 * <p>The description is made here, from what this home verified itself, never from words the page sent. It comes
 * with {@code confirmed}, a digest of everything the description stands for (the share's terms, the requester's
 * device and address, the designation, the tools to add, the operation a proposal carries, the members a trusted
 * domain makes the company's own, the policy and what it loosens). Running the action takes that digest back and
 * happens only if the same facts still hold, so what the Team Service or the page changed in between is never what
 * runs.
 */
@Service
public class TeamActions {

  /**
   * One action. {@code kind}: {@code approve-request} ({@code share}, {@code request}), {@code open-window}
   * ({@code grant}, {@code duration}: {@code 1h}, {@code 8h} or {@code forever}), {@code resume-share}
   * ({@code share}), {@code share-settings} ({@code share} and the settings to change), {@code share-new-tools}
   * ({@code share}), {@code share-tools} ({@code share} and {@code tools}: the ceilings to set, a change that widens
   * access), {@code share-invite} ({@code share} and {@code invitees}: people added to a share without roles), {@code share-participant} and {@code org-share-participant} (participant, role and share revision),
   * {@code share-role-approve} (the source approves an administrator's signed promotion request), {@code copy-host}
   * ({@code grant} and {@code copy}: adding a copy an admin's share gives this computer as a host), and the
   * organization's: {@code org-create}, {@code org-admit}, {@code org-host},
   * {@code accept-host}, {@code org-root}, {@code org-recovery} and {@code org-widen} ({@code org}, with
   * {@code change}).
   */
  public record Action(String kind, String share, String request, String org, String approvals, String access,
      String updates, String grant, String duration, OrgChange change, String address, String role, Long revision,
      Shares.Create create, Distribution.Audience audience, List<Shares.Offered> tools, List<Shares.Invitee> invitees,
      Copy copy) {

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration, OrgChange change, String address, String role, Long revision,
        Shares.Create create, Distribution.Audience audience, List<Shares.Offered> tools, List<Shares.Invitee> invitees) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, change, address, role, revision, create,
          audience, tools, invitees, null);
    }

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration, OrgChange change, String address, String role, Long revision,
        Shares.Create create, Distribution.Audience audience, List<Shares.Offered> tools) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, change, address, role, revision, create,
          audience, tools, null);
    }

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration, OrgChange change, String address, String role, Long revision,
        Shares.Create create, Distribution.Audience audience) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, change, address, role, revision, create,
          audience, null, null);
    }

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration, OrgChange change, String address, String role, Long revision,
        Shares.Create create) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, change, address, role, revision, create,
          null, null, null);
    }

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration, OrgChange change, String address, String role, Long revision) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, change, address, role, revision, null);
    }

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration, OrgChange change) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, change, null, null, null);
    }

    public Action(String kind, String share, String request, String org, String approvals, String access,
        String updates, String grant, String duration) {
      this(kind, share, request, org, approvals, access, updates, grant, duration, null);
    }
  }

  /** For {@code copy-host}: the package the person looked at, by version and hash, and the endpoint name they chose. */
  public record Copy(String endpoint, Long version, String hash) {}

  /**
   * What an organization's action changes; each kind reads the members it needs.
   *
   * <ul>
   * <li>{@code org-create}: {@code name}, {@code orgKind} ({@code company}, {@code group}), {@code recovery};</li>
   * <li>{@code org-admit}: {@code what} {@code invite} with {@code addresses}, an optional {@code team} and an
   * optional {@code role} ({@code host} or {@code admin}: what they take once they join; without one, clients),
   * {@code accepted} with the action's {@code request}, the id of an invitation that somebody whose address only an
   * emailed code vouches for accepted (an admin lets them in by hand), or {@code device} with {@code member} and
   * {@code device} (another computer of a member in the place of the one the history names);</li>
   * <li>{@code org-host}: {@code member}, {@code roles}, optional {@code team}, {@code device} and {@code until};</li>
   * <li>{@code org-root}: {@code what} {@code admin} or {@code member} with {@code member}, {@code computer} with
   * {@code device} (one computer leaves the root set), {@code threshold} with {@code threshold}, {@code recovery},
   * {@code delete}, or {@code sign} with {@code proposal};</li>
   * <li>{@code org-recovery}: {@code code};</li>
   * <li>{@code org-widen}: {@code what} {@code external} (external members on), {@code admission} (hosts admit
   * colleagues again), {@code source} (the company trusts the signed-in person's own domain or tenant), {@code domain}
   * with {@code domain} (the company trusts a domain an admin typed), {@code policy} with
   * {@code policy} and an optional {@code team} (a looser policy), or {@code team} with {@code team}, {@code member}
   * and an optional {@code role} (somebody put in a team, or made its admin).</li>
   * </ul>
   */
  public record OrgChange(String what, String name, String orgKind, Boolean recovery, List<String> addresses,
      String team, String member, List<String> roles, String device, String until, Integer threshold,
      String proposal, String code, String role, JsonNode policy, String invitation, List<String> teams, String version,
      String domain) {

    public OrgChange(String what, String name, String orgKind, Boolean recovery, List<String> addresses,
        String team, String member, List<String> roles, String device, String until, Integer threshold,
        String proposal, String code, String role, JsonNode policy, String invitation, List<String> teams,
        String version) {
      this(what, name, orgKind, recovery, addresses, team, member, roles, device, until, threshold, proposal, code,
          role, policy, invitation, teams, version, null);
    }

    public OrgChange(String what, String name, String orgKind, Boolean recovery, List<String> addresses,
        String team, String member, List<String> roles, String device, String until, Integer threshold,
        String proposal, String code, String role, JsonNode policy) {
      this(what, name, orgKind, recovery, addresses, team, member, roles, device, until, threshold, proposal, code,
          role, policy, null, null, null);
    }

    public OrgChange(String what, String name, String orgKind, Boolean recovery, List<String> addresses,
        String team, String member, List<String> roles, String device, String until, Integer threshold,
        String proposal, String code) {
      this(what, name, orgKind, recovery, addresses, team, member, roles, device, until, threshold, proposal, code,
          null, null);
    }
  }

  /**
   * What the person is asked to confirm.
   *
   * @param text      the rest of the sentence "GateRook is trying to …"
   * @param confirmed what the text stands for; {@link #run} takes it back
   */
  public record Described(String text, String confirmed, String comparison, String detail) {}

  /**
   * The description and the facts an action will be run with. {@code facts}: what else the description stands for,
   * which the digest covers; {@code basis}: what this computer verified to describe it (a proposal, a domain to
   * trust, a policy), which the action then does as it is.
   */
  private record Prepared(String text, String device, String address, String designation, String certificate,
      List<String> tools, ObjectNode facts, Object basis) {

    Prepared(String text, String device, String address, String designation, String certificate,
        List<String> tools) {
      this(text, device, address, designation, certificate, tools, null, null);
    }
  }

  private static final Set<String> KINDS = Set.of("approve-request", "open-window", "resume-share",
      "share-settings", "share-new-tools", "share-tools", "share-invite", "share-audience", "share-participant", "org-share-participant", "share-role-approve", "share-create-hosts",
      "copy-host", "org-create", "org-admit", "org-host", "accept-host", "org-root", "org-recovery", "org-widen");
  private static final Set<String> ORG_KINDS = Set.of("org-create", "org-admit", "org-host", "accept-host",
      "org-root", "org-recovery", "org-widen");
  private static final Set<String> WIDENINGS = Set.of("external", "admission", "source", "domain", "policy", "team",
      "invite-teams");
  private static final Map<String, Duration> WINDOWS = Map.of("1h", Duration.ofHours(1), "8h", Duration.ofHours(8));
  private static final int LABEL = 80;
  /** Code points that are letters or marks by category and draw nothing. */
  private static final String BLANK = "\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0";
  /** Double quotation marks and what looks like them. */
  private static final String QUOTES = "\"\u00AB\u00BB\u201C\u201D\u201E\u201F\u2033\u2036\u275D\u275E\u301D"
      + "\u301E\u301F\uFF02";

  private final Teams teams;
  private final Shares shares;
  private final Proxies proxies;
  private final Organizations orgs;
  private final ShareRoleRequests roles;
  private final HostCreation hostCreation;
  private final ReceivedShares received;

  public TeamActions(Teams teams, Shares shares, Proxies proxies, Organizations orgs, ShareRoleRequests roles) {
    this(teams, shares, proxies, orgs, roles, null, null);
  }

  @org.springframework.beans.factory.annotation.Autowired
  public TeamActions(Teams teams, Shares shares, Proxies proxies, Organizations orgs, ShareRoleRequests roles, HostCreation hostCreation,
      ReceivedShares received) {
    this.received = received;
    this.hostCreation = hostCreation;
    this.teams = teams;
    this.shares = shares;
    this.proxies = proxies;
    this.orgs = orgs;
    this.roles = roles;
  }

  /**
   * What the action does, for the system's prompt.
   *
   * @throws ProblemException when the action can't be taken (an unknown request, a request that doesn't verify)
   */
  public Described describe(Action a) {
    Prepared p = prepare(a);
    return new Described(p.text(), digest(a, p), p.facts() == null ? null : p.facts().path("comparison").asString(null),
        p.facts() == null ? null : p.facts().path("detail").asString(null));
  }

  /**
   * Runs the action the person confirmed; the desktop called {@link #describe} and verified the person first.
   *
   * @throws ProblemException 409 when what {@code confirmed} stands for no longer holds
   */
  public Object run(Action a, String confirmed) {
    Prepared p = prepare(a);
    if (confirmed == null || !Hashes.same(digest(a, p).getBytes(StandardCharsets.US_ASCII),
        confirmed.getBytes(StandardCharsets.US_ASCII))) {
      throw ProblemException.conflict("Changed meanwhile", "This changed while you were confirming it. Look at it "
          + "again, then confirm.");
    }
    return switch (a.kind()) {
      case "approve-request" -> shares.approve(a.share(), a.request(), p.device(), p.address(), p.facts().get("head").asString());
      case "open-window" -> shares.allowWindow(a.grant(), WINDOWS.get(a.duration()));
      case "resume-share" -> shares.resume(a.share());
      case "share-settings" -> shares.update(a.share(), a.approvals(), a.access(), a.updates());
      case "share-audience" -> shares.updateAudience(a.share(), a.audience(), a.revision(), (ObjectNode) p.basis());
      case "share-participant" -> shares.participant(a.share(), p.address(), a.role(), a.revision());
      case "org-share-participant" -> roles.submitConfirmed(a.org(), a.share(), p.address(), a.role(), a.revision(),
          p.facts().path("assignmentRevision").asLong(), p.facts().get("head").asString());
      case "share-role-approve" -> roles.approve(a.org(), a.request());
      case "share-create-hosts" -> hostCreation.create(a.create());
      case "share-new-tools" -> shares.shareNewTools(a.share(), p.tools());
      case "share-tools" -> shares.setTools(a.share(), a.tools(), p.tools());
      case "share-invite" -> shares.invite(a.share(), a.invitees());
      case "copy-host" -> received.addHostCopy(a.grant(), a.copy().endpoint(), a.copy().version(), a.copy().hash());
      case "accept-host" -> proxies.accept(a.org(), p.designation());
      default -> runOrg(a, p);
    };
  }

  /** Runs an organization's action; what it found when it described it is what it does now, or nothing. */
  private Object runOrg(Action a, Prepared p) {
    OrgChange c = a.change();
    return switch (a.kind()) {
      case "org-create" -> orgs.create(c.name(), c.orgKind(), Boolean.TRUE.equals(c.recovery()));
      case "org-admit" -> {
        if ("device".equals(c.what())) {
          orgs.replaceComputer(a.org(), c.member(), c.device());
        } else if ("accepted".equals(c.what())) {
          orgs.admit(a.org(), (Organizations.Admission) p.basis());
        } else {
          orgs.inviteTeams(a.org(), c.addresses(), Organizations.invitationTeams(c.team(), c.teams()), inviteRole(c.role()));
        }
        yield orgs.get(a.org());
      }
      case "org-host" -> {
        proxies.designate(a.org(), c.member(), c.roles(), c.team(), until(c), c.device());
        yield proxies.list(a.org());
      }
      case "org-recovery" -> result(orgs.recover(a.org(), c.code()));
      case "org-widen" -> {
        switch (c.what()) {
          case "invite-teams" -> orgs.setInvitationTeams(a.org(), c.invitation(), c.teams(), c.version());
          case "external" -> orgs.allowExternal(a.org());
          case "admission" -> orgs.letHostsAdmit(a.org());
          case "source" -> orgs.bindSource(a.org(), (Organizations.Source) p.basis());
          case "domain" -> orgs.bindTrusted(a.org(), (Organizations.TrustedDomain) p.basis());
          case "policy" -> orgs.putPolicy(a.org(), (Organizations.PolicyChange) p.basis());
          default -> orgs.putTeamMember(a.org(), (Organizations.TeamChange) p.basis());
        }
        yield orgs.get(a.org());
      }
      default -> switch (c.what()) {
        case "admin", "member" -> result(orgs.setRole(a.org(), c.member(), c.what()));
        case "computer" -> result(orgs.removeRootComputer(a.org(), c.device()));
        case "threshold" -> result(orgs.setThreshold(a.org(), c.threshold()));
        case "recovery" -> orgs.replaceRecovery(a.org());
        case "delete" -> result(orgs.delete(a.org()));
        default -> orgs.signProposal(a.org(), (Organizations.Checked) p.basis());
      };
    };
  }

  /** A root operation's answer: the proposal that waits, or that the change is made. */
  private static Object result(Organizations.Proposal waiting) {
    return waiting != null ? waiting : TeamsJson.object().put("state", "done");
  }

  private static java.time.Instant until(OrgChange c) {
    if (c.until() == null || c.until().isBlank()) {
      return null;
    }
    try {
      return java.time.Instant.parse(c.until());
    } catch (java.time.format.DateTimeParseException e) {
      throw ProblemException.unprocessable("Until when", "The end isn't a time.", "/until");
    }
  }

  private Prepared prepare(Action a) {
    check(a);
    return switch (a.kind()) {
      case "approve-request" -> {
        String head = shares.approvalHead(a.share());
        Shares.Request r = shares.requestToApprove(a.share(), a.request());
        if (r.problem() != null) {
          throw ProblemException.conflict("Can't approve", r.problem());
        }
        Shares.Share s = share(a.share());
        // What approving does beyond the share is part of what the person confirms: somebody who isn't in the
        // organization, or in the share's team, is signed into it by this computer.
        List<String> notes = new ArrayList<>();
        if (r.external()) {
          notes.add("is outside your organization");
        }
        if (r.joinsOrg() != null) {
          notes.add("becomes a member of " + quoted(r.joinsOrg()));
        }
        if (r.joinsTeam() != null) {
          notes.add("joins the team " + quoted(r.joinsTeam()));
        }
        ObjectNode facts = TeamsJson.object().put("head", head);
        if (shares.compareCode(s, r)) facts.put("comparison", "confirm that the code " + r.securityCode()
            + " matches the code compared with " + label(r.email()));
        // A copy sends what its person confirmed when sharing it: named again here, where it is released.
        List<String> sealed = "copy".equals(s.mode()) ? shares.sealedWords(s.id()) : List.of();
        yield new Prepared("share " + quoted(s.title()) + " with " + label(r.email())
            + (notes.isEmpty() ? "" : ", who " + String.join(" and ", notes)) + ": "
            + terms(s, shares.leaseDays(s.id())) + (sealed.isEmpty() ? "" : "; it sends, encrypted, for their "
                + "GateRook to keep: " + String.join("; ", sealed)), r.device(), r.email(), null, null, List.of(),
            facts, null);
      }
      case "open-window" -> {
        Shares.Share s = shareOfGrant(a.grant());
        Shares.Grant g = s.grants().stream().filter(x -> x.id().equals(a.grant())).findFirst().orElseThrow();
        if (!"live".equals(g.state())) {
          throw ProblemException.conflict("No access to open", "This person's access to " + quoted(s.title())
              + " has ended.");
        }
        String who = g.email() != null ? g.email() : g.person();
        yield new Prepared("let " + label(who) + " use " + quoted(s.title()) + " through this computer "
            + switch (a.duration()) {
              case "1h" -> "for 1 hour";
              case "8h" -> "for 8 hours";
              default -> "until you close access";
            }, null, who, null, null, List.of());
      }
      case "resume-share" -> {
        shares.requireChangeable(a.share());
        Shares.Share s = share(a.share());
        if (!"paused".equals(s.state())) {
          throw ProblemException.conflict("Not paused", quoted(s.title()) + " isn't paused.");
        }
        long people = live(s);
        yield new Prepared("resume " + quoted(s.title()) + (people == 0 ? "" : " for " + people
            + (people == 1 ? " person" : " people")) + ": " + terms(s), null, null, null, null, List.of());
      }
      case "org-share-participant", "share-role-approve" -> remoteRole(a);
      case "share-create-hosts" -> {
        var preview = hostCreation.preview(a.org(), a.create());
        yield new Prepared(preview.text(), null, null, null, null, List.of(), preview.facts(), null);
      }
      case "share-audience" -> {
        var change = shares.previewAudience(a.share(), a.audience(), a.revision());
        String scope = audience(a.audience().kind(), change.scope());
        String before = String.join(", ", change.before());
        String after = String.join(", ", change.plan().participants().stream().map(p -> p.address() + " (" + p.role() + ")").toList());
        String detail = "Audience: " + scope + ". Current people: " + before + ". People after this change: " + after
            + ". All existing grants, pending requests and hosted routes end. Eligible people must request access again."
            + " A disconnected computer can use its existing copy until its signed lease expires.";
        var facts = change.facts().deepCopy().put("detail", detail);
        yield new Prepared("change who can access " + quoted(change.title()) + " and end its existing grants", null, null,
            null, null, List.of(), facts, change.facts());
      }
      case "share-participant" -> {
        Shares.Share s = share(a.share());
        if (s.audience() == null || !s.id().equals(s.root()) || s.revision() != a.revision()) {
          throw ProblemException.conflict("Participants changed", "Open the current share roles before changing one.");
        }
        String who = address(a.address());
        var participant = s.participants().stream().filter(p -> who.equals(p.address())).findFirst().orElseThrow(() ->
            ProblemException.notFound("No such participant", "This person no longer participates in the share."));
        boolean host = "host".equals(a.role());
        ObjectNode facts = TeamsJson.object().put("revision", s.revision()).put("version", s.version())
            .put("org", s.org()).put("endpoint", s.endpointId()).put("from", participant.role()).put("to", a.role());
        String detail = host
            ? "a host can receive a sealed copy of the endpoint’s credentials and serve its tools to clients"
            : "their computer will stop hosting this share";
        yield new Prepared("make " + who + " a " + a.role() + " of " + quoted(s.title()) + ": " + detail,
            null, who, null, null, List.of(), facts, null);
      }
      case "share-settings" -> {
        shares.requireChangeable(a.share());
        Shares.Share s = share(a.share());
        List<String> changes = new ArrayList<>();
        if (a.approvals() != null && !a.approvals().equals(s.approvals())) {
          changes.add("recipient".equals(a.approvals()) ? "teammates' calls run on this computer without your "
              + "approval" : "you approve teammates' calls again");
        }
        if (a.access() != null && !a.access().equals(s.access())) {
          changes.add("anytime".equals(a.access()) ? "approved people connect at any time"
              : "people ask you before each use");
        }
        if (a.updates() != null && !a.updates().equals(s.updates())) {
          changes.add("auto".equals(a.updates()) ? "tools added later are shared automatically"
              : "tools added later wait for your confirmation");
        }
        if (changes.isEmpty()) {
          throw ProblemException.conflict("Nothing to change", quoted(s.title()) + " already has these settings.");
        }
        yield new Prepared("change " + quoted(s.title()) + ": " + String.join("; ", changes), null, null, null,
            null, List.of());
      }
      case "share-invite" -> {
        // Adding people to a share gives them a way in: who is added is the prompt's, and their addresses are the facts
        // the confirmation binds. Each still asks from their own GateRook, and is approved before any access.
        shares.requireInvitable(a.share(), a.invitees());
        Shares.Share s = share(a.share());
        if (a.invitees() == null || a.invitees().isEmpty() || a.invitees().size() > 50) {
          throw ProblemException.unprocessable("Who to add", "Choose between 1 and 50 people to add.", "/invitees");
        }
        List<String> who = new ArrayList<>();
        ObjectNode facts = TeamsJson.object();
        tools.jackson.databind.node.ArrayNode list = facts.putArray("invitees");
        for (Shares.Invitee i : a.invitees()) {
          if (i == null || i.address() == null) {
            throw ProblemException.unprocessable("Who to add", "Choose the people to add.", "/invitees");
          }
          who.add(i.address() + (i.external() ? " (outside your organization)" : ""));
          list.addObject().put("address", i.address()).put("external", i.external());
        }
        if (who.size() > 5) facts.put("detail", "Everyone it invites: " + String.join(", ", who) + ".");
        yield new Prepared("invite " + String.join(", ", who.subList(0, Math.min(5, who.size())))
            + (who.size() > 5 ? " and " + (who.size() - 5) + " more" : "") + " to " + quoted(s.title())
            + ": each asks from their own GateRook, and you approve them before they get any access", null, null, null,
            null, List.of(), facts, null);
      }
      case "share-tools" -> {
        // Sharing a tool, or letting one run more freely, gives teammates more: what it widens is the prompt's, and
        // the whole change is among the facts the confirmation binds. A change that only narrows is the page's.
        Shares.ToolChange change = shares.toolChange(a.share(), a.tools());
        if (change.widened().isEmpty()) {
          throw ProblemException.conflict("Nothing to confirm", "This change only makes the share stricter: save it "
              + "from the page.");
        }
        Shares.Share s = share(a.share());
        long people = live(s);
        ObjectNode facts = TeamsJson.object();
        tools.jackson.databind.node.ArrayNode list = facts.putArray("change");
        a.tools().forEach(t -> list.addObject().put("connection", t.connection()).put("tool", t.tool())
            .put("ceiling", t.ceiling()));
        change.narrowed().forEach(facts.putArray("narrowed")::add);
        if (change.widened().size() > 3) {
          facts.put("detail", "Everything it widens: " + String.join("; ", change.widened()) + ".");
        }
        String more = String.join("; ", change.widened().subList(0, Math.min(3, change.widened().size())))
            + (change.widened().size() > 3 ? " and " + (change.widened().size() - 3) + " more" : "");
        yield new Prepared("let " + (people == 0 ? "the people of " : people + (people == 1 ? " person of " : " people of "))
            + quoted(s.title()) + " call more: " + more, null, null, null, null, change.widened(), facts, null);
      }
      case "share-new-tools" -> {
        shares.requireChangeable(a.share());
        Shares.Share s = share(a.share());
        List<String> added = s.newTools();
        if (added.isEmpty()) {
          throw ProblemException.conflict("Nothing new", quoted(s.title()) + " already shares every tool that is "
              + "on.");
        }
        long people = live(s);
        yield new Prepared("share " + added.size() + (added.size() == 1 ? " more tool" : " more tools") + " of "
            + quoted(s.title()) + (people == 0 ? "" : " with " + people + (people == 1 ? " person" : " people"))
            + ": " + String.join(", ", added.subList(0, Math.min(3, added.size()))
                .stream().map(TeamActions::label).toList()) + (added.size() > 3 ? " and others" : ""),
            null, null, null, null, added);
      }
      case "copy-host" -> {
        // Added, a copy an admin's share gives this computer as a host serves the share's people from here, from this
        // computer's network: whom, and what runs without approval, is the prompt's; the package looked at, the facts'.
        JsonNode shown = received.copyPreview(a.grant());
        ReceivedShares.HostCopy host = received.hostCopy(a.grant()).orElseThrow(() -> ProblemException.conflict(
            "Nothing to confirm", "This copy serves nobody from this computer: add it from the page."));
        if (shown.path("version").asLong() != a.copy().version()
            || !a.copy().hash().equals(shown.path("hash").asString(""))) {
          throw ProblemException.conflict("Changed meanwhile", "A newer version of " + quoted(host.title())
              + " arrived while you were looking at it. Look at it again.");
        }
        List<String> modes = new ArrayList<>();
        shown.path("connections").forEach(c -> c.path("tools").forEach(t -> modes.add(t.path("mode").asString(""))));
        long tools = modes.stream().filter(m -> !"OFF".equals(m)).count();
        long bypass = modes.stream().filter("BYPASS"::equals).count();
        long reads = modes.stream().filter("READ_ONLY"::equals).count();
        List<String> free = new ArrayList<>();
        if (bypass > 0) free.add(bypass + (bypass == 1 ? " runs" : " run") + " without approval");
        if (reads > 0) free.add("reads of " + reads + " run without approval");
        String endpoint = a.copy().endpoint() != null ? a.copy().endpoint() : shown.path("suggestedSlug").asString("");
        yield new Prepared("serve " + quoted(host.title()) + " (" + host.env() + ") from this computer as endpoint "
            + label(endpoint) + ": its " + tools + (tools == 1 ? " tool runs" : " tools run") + " here for "
            + host.people() + (host.people() == 1 ? " person" : " people") + " of " + quoted(host.company())
            + (host.later() ? " and those who join it later" : "") + ", from this computer's network; "
            + (free.isEmpty() ? "every call waits for your approval" : String.join(", and ", free)), null, null, null,
            null, List.of(), TeamsJson.object().put("version", a.copy().version()).put("hash", a.copy().hash())
                .put("endpoint", endpoint), null);
      }
      case "accept-host" -> {
        Proxies.Designation d = proxies.designation(a.org());
        Organizations.Org org = orgs.get(a.org());
        // Who asked, the organization's name and its admins are all in the history this computer verified: the
        // prompt names the admin by the address the history holds for them.
        if (d.admin() == null) {
          throw ProblemException.conflict("Can't verify", "The organization's history doesn't say who asked.");
        }
        String mine = teams.status().account() == null ? null : teams.status().account().organization();
        boolean outside = mine != null && !Objects.equals(mine, d.adminOrganization());
        boolean serve = d.roles().contains("serve");
        String team = d.team() == null ? null : org.teams().stream().filter(t -> d.team().equals(t.id()))
            .map(Organizations.Team::name).findFirst().orElse("a team");
        // A host holds what admins give and serves it to clients (docs/teams.md §6); a relay only passes sessions on.
        yield new Prepared((serve ? "make this computer a host" + (team == null ? " of " + quoted(org.name())
            : " of " + quoted(team) + " in " + quoted(org.name())) + ": it holds credentials admins give and "
            + "serves them to clients" : "let " + quoted(org.name()) + " use this computer to relay encrypted "
            + "sessions") + ", as " + label(d.admin()) + " asked" + (outside ? ", who is outside your organization"
            : ""), null, null, d.hash(), null, List.of());
      }
      default -> prepareOrg(a);
    };
  }

  /** What an organization's action will do, in words made from what this computer verified. */
  private Prepared prepareOrg(Action a) {
    OrgChange c = a.change();
    if (a.kind().equals("org-create")) {
      String name = c.name() == null ? "" : c.name().strip();
      return new Prepared("create the " + ("group".equals(c.orgKind()) ? "group " : "company ") + quoted(name)
          + ", with this computer as its admin's" + (Boolean.TRUE.equals(c.recovery()) ? ", and a recovery code"
              : ""), null, null, null, null, List.of());
    }
    Organizations.Org org = orgs.get(a.org());
    if (!org.followed() || org.key().problem() != null) {
      throw ProblemException.conflict("Check the company code first", "This computer hasn't verified the history "
          + "of this organization.");
    }
    String name = quoted(org.name());
    return switch (a.kind()) {
      case "org-admit" -> {
        if ("device".equals(c.what())) {
          // Another computer of a member in the place of the one the history names for them: the computer is the
          // admin's choice among theirs, and the prompt names the person by the address the history holds and both
          // computers by the names they are listed with, as the admin chose among them; the one the history names
          // may have been removed from their account, and then it says so.
          Organizations.Member m = member(org, c.member());
          List<Proxies.Computer> theirs = proxies.computers(a.org(), c.member());
          Proxies.Computer computer = theirs.stream().filter(x -> x.id().equals(c.device()) && !x.admittedFrom())
              .findFirst().orElseThrow(() -> ProblemException.notFound("No such computer",
                  "That isn't another computer of theirs."));
          Proxies.Computer before = theirs.stream().filter(Proxies.Computer::admittedFrom).findFirst().orElse(null);
          String place = m.computerRemoved() ? "the one that was removed from their account"
              : before != null && named(before) ? "their computer " + quoted(before.name())
              : "the one its history names for them";
          yield new Prepared("let " + label(m.person().email()) + " act in " + name + " from " + (named(computer)
              ? "their computer " + quoted(computer.name()) : "another computer of theirs") + ", in place of "
              + place, computer.id(), m.person().email(), null, null, List.of());
        }
        if ("accepted".equals(c.what())) {
          // An invitation accepted by somebody whose address only an emailed code vouches for: an admin lets them in
          // by hand (the owner's decision of 2026-11-21), and the prompt says so, since the admin's word is the one
          // check of who they are besides that code. The person as the certificate the admission will name says,
          // never as the Team Service lists them: the address, whether that makes them external, the computer.
          Organizations.Admission r = orgs.accepted(a.org(), a.request());
          ObjectNode facts = TeamsJson.object().put("account", r.identity().accountKey())
              .put("organization", r.organization()).put("external", r.external())
              .put("invitation", r.invitation().id());
          yield new Prepared("let " + label(r.address()) + " join " + name + (r.external() ? " as an external "
              + "member, from outside its own domains" : "") + ", who accepted its invitation; only a code GateRook "
              + "emailed vouches for the address, not Google or Microsoft", r.device(), r.address(), null,
              r.certificate(), List.of(), facts, r);
        }
        if (!"invite".equals(c.what())) {
          // Joining is by invitation only (docs/teams.md §11): nobody asks to join, so nothing else admits anybody.
          throw ProblemException.unprocessable("Unknown change", "People join an organization by accepting an "
              + "invitation.", "/change/what");
        }
        // The addresses as they will be signed: what the prompt shows is what the invitations say.
        List<String> who = c.addresses() == null ? List.of() : c.addresses().stream().map(TeamActions::address)
            .distinct().sorted().toList();
        if (who.isEmpty()) {
          throw ProblemException.unprocessable("Addresses needed", "Say whom to invite.", "/addresses");
        }
        var selected = Organizations.invitationTeams(c.team(), c.teams());
        String team = selected.isEmpty() ? null : teamNames(org, selected);
        // A role the invited take once they join is given by this computer then, without asking again: the prompt
        // says it, and what it lets them do.
        String role = inviteRole(c.role());
        if ("host".equals(role) && selected.size() > 1) {
          throw ProblemException.unprocessable("Choose one host scope", "A host serves one team or the entire organization.", "/teams");
        }
        boolean several = who.size() > 1;
        String as = role == null ? "" : "host".equals(role)
            ? " as " + (several ? "hosts" : team == null ? "a host" : "its host") + ": the computer " + (several
                ? "each joins" : "they join") + " from is asked to hold credentials admins give and serve them to "
                + "clients"
            : " as " + (several ? "admins" : "an admin") + ": the computer " + (several ? "each joins" : "they join")
                + " from signs for " + name + " as an admin's" + (org.key().threshold() > 1 ? ", once the other "
                + "admins sign too" : "");
        ObjectNode facts = who.size() <= 3 ? null : TeamsJson.object().put("detail", "Everyone it invites: "
            + String.join(", ", who.stream().map(TeamActions::label).toList()) + ".");
        yield new Prepared("invite " + String.join(", ", who.subList(0, Math.min(3, who.size())).stream()
            .map(TeamActions::label).toList()) + (who.size() > 3 ? " and " + (who.size() - 3) + " more" : "")
            + " to " + (team == null ? name : team + " in " + name) + as, null, null, null, null, who, facts, null);
      }
      case "org-host" -> {
        Organizations.Member m = member(org, c.member());
        List<String> roles = c.roles() == null ? List.of() : c.roles().stream().sorted().toList();
        String team = c.team() == null ? null : org.teams().stream().filter(t -> c.team().equals(t.id()))
            .map(Organizations.Team::name).findFirst().orElseThrow(() -> ProblemException.notFound("No such team",
                "The organization has no such team."));
        String computer = proxies.computers(a.org(), c.member()).stream().filter(x -> c.device() == null
            ? x.admittedFrom() : x.id().equals(c.device())).findFirst().orElseThrow(() ->
                ProblemException.notFound("No such computer", "That isn't one of their computers.")).id();
        yield new Prepared(roles.contains("serve") ? "make a computer of " + label(m.person().email()) + " a host of "
            + (team == null ? name : quoted(team) + " in " + name) + ": it holds credentials admins give and serves "
            + "them to clients" : "let " + name + " relay encrypted sessions through a computer of "
            + label(m.person().email()), computer, m.person().email(), null, null, roles);
      }
      case "org-recovery" -> new Prepared("recover admin access to " + name + " with its recovery code: this "
          + "computer becomes an admin's", null, null, null, null, List.of());
      case "org-widen" -> prepareWidening(a, org, name);
      default -> {
        boolean several = org.key().threshold() > 1;
        String lead = several ? "propose to " : "";
        yield switch (c.what() == null ? "" : c.what()) {
          case "admin" -> new Prepared(lead + "make " + label(member(org, c.member()).person().email())
              + " an admin of " + name, null, member(org, c.member()).person().email(), null, null, List.of());
          case "member" -> new Prepared(lead + "stop " + label(member(org, c.member()).person().email())
              + " being an admin of " + name, null, member(org, c.member()).person().email(), null, null,
              List.of());
          case "computer" -> {
            Organizations.Signer signer = org.key().admins().stream().filter(x -> x.device().equals(c.device()))
                .findFirst().orElseThrow(() -> ProblemException.notFound("Not a signing computer", "That computer "
                    + "doesn't sign for this organization."));
            // The computer is named by whose it is: the history holds its key, not a name anybody gave it.
            yield new Prepared(lead + "stop a computer of " + label(signer.address()) + " signing for " + name
                + (signer.removed() ? ", since it was removed from their account" : ""), signer.device(),
                signer.address(), null, null, List.of());
          }
          case "threshold" -> {
            int admins = org.key().admins().size();
            if (c.threshold() == null || c.threshold() < 1 || c.threshold() > admins) {
              throw ProblemException.unprocessable("How many", "Between 1 and " + admins + " admins' computers "
                  + "can be asked for.", "/threshold");
            }
            yield new Prepared(lead + "make changes to the admins of " + name + " need " + c.threshold() + " of "
                + admins + " admins' computers", null, null, null, null, List.of());
          }
          case "recovery" -> new Prepared(lead + "make a new recovery code for " + name + (org.key().recovery()
              ? ", replacing the one it has" : ""), null, null, null, null, List.of());
          case "delete" -> {
            boolean company = "company".equals(org.kind());
            if (company && !org.key().creatorCanSign()) {
              throw ProblemException.conflict("Creator signature unavailable", "The company creator needs an authorized signing computer.");
            }
            String action = company && !org.key().creatorSignsHere() ? "ask the company creator to sign a request to " : lead;
            yield new Prepared(action + "delete " + name + " with its teams, and end everything shared in it",
                null, null, null, null, List.of());
          }
          case "sign" -> {
            // What this computer would sign: the operation the proposal's signatures carry, verified against the
            // history and replayed with them, never how the Team Service lists it. The digest covers the
            // operation's id, the hash of its very payload.
            Organizations.Checked p = orgs.proposal(a.org(), c.proposal());
            yield new Prepared("sign a change of " + name + " that another admin proposed: "
                + Organizations.words(org, p.proposal()), null, null, null, null, List.of(),
                TeamsJson.object().put("operation", p.op().id()), p);
          }
          default -> throw ProblemException.unprocessable("Unknown change", "GateRook doesn't know this change.",
              "/change/what");
        };
      }
    };
  }

  /**
   * What an organization's widening does, in words made from the history this computer verified: who comes in that
   * didn't before, or what people get. A change that widens nothing is the page's, and is refused here.
   */
  private Prepared prepareWidening(Action a, Organizations.Org org, String name) {
    OrgChange c = a.change();
    return switch (c.what()) {
      case "external" -> {
        if (!"company".equals(org.kind())) {
          throw ProblemException.conflict("A company's", "Only a company tells its own people from external ones.");
        }
        if (org.allowExternal()) {
          throw ProblemException.conflict("Nothing to change", name + " lets people from outside be invited "
              + "already.");
        }
        yield new Prepared("let people outside the domains of " + name + " be invited to it as external members",
            null, null, null, null, List.of());
      }
      // Only an admin adds people (the owner's decision of 2026-11-20): hosts admit nobody, and the Team Service takes
      // no entry that would let them.
      case "admission" -> throw ProblemException.conflict("Only an admin adds people", "Only an admin of " + name
          + " adds people to it: hosts admit nobody.");
      case "invite-teams" -> {
        if (!"admin".equals(org.role()) || !org.key().signsHere() || !org.version().equals(c.version())) {
          throw ProblemException.conflict("Review the current invitation", "Use a current signing computer of an organization admin.");
        }
        var invite = org.invitations().stream().filter(i -> i.id().equals(c.invitation())).findFirst().orElseThrow(() ->
            ProblemException.notFound("No open invitation", "This invitation no longer waits for admission."));
        if (c.teams() == null) throw ProblemException.unprocessable("Teams needed", "Choose the teams for this invitation.", "/teams");
        var selected = Organizations.invitationTeams(null, c.teams());
        String teamList = selected.isEmpty() ? "no teams" : teamNames(org, selected);
        yield new Prepared("change the pending invitation of " + label(invite.address()) + " in " + name
            + " so they join " + teamList + " upon admission", null, invite.address(), null, null, selected);
      }
      case "source" -> {
        // The signed-in person's own domain or tenant, which the rules let an admin bind from their enrollment. A
        // domain brings nobody in: it only says which of the people the company invites are its own.
        Organizations.Source s = orgs.ownSource(a.org());
        List<String> internal = orgs.becomeInternal(a.org(), s);
        ObjectNode facts = TeamsJson.object().put("provider", s.provider()).put("source", s.id());
        internal.forEach(facts.withArray("internal")::add);
        yield new Prepared(s.domain() != null
            ? "trust " + label(s.domain()) + ", your account's domain, in " + name + ": people it invites at "
                + label(s.domain()) + " count as its own" + alsoInternal(internal)
            : "trust your Microsoft tenant " + label(s.tenant()) + " in " + name + ": people it invites from that "
                + "tenant count as its own" + alsoInternal(internal), null, null, null, null, List.of(), facts, s);
      }
      case "domain" -> {
        // Any domain an admin types, without proof (the owner's decision of 2026-11-21): joining is by invitation
        // only, so a trusted domain admits nobody; it only classifies the invited.
        Organizations.TrustedDomain d = orgs.trustedDomain(a.org(), c.domain());
        Organizations.Source s = d.source();
        ObjectNode facts = TeamsJson.object().put("provider", s.provider()).put("source", s.id())
            .put("own", d.own());
        d.becomeInternal().forEach(facts.withArray("internal")::add);
        String domain = label(s.unicode() != null ? s.unicode() : s.domain());
        yield new Prepared("trust " + domain + " in " + name + ": people it invites at " + domain + " count as its "
            + "own" + alsoInternal(d.becomeInternal()), null, null, null, null, List.of(), facts, d);
      }
      case "policy" -> {
        Organizations.PolicyChange p = orgs.policyChange(a.org(), c.team(), c.policy());
        if (p.loosened().isEmpty()) {
          throw ProblemException.conflict("Nothing to confirm", "This policy is as strict as the one in force, or "
              + "stricter: change it without confirming.");
        }
        ObjectNode facts = TeamsJson.object().put("team", p.team()).put("version", p.version())
            .put("policy", B64.encode(Hashes.sha256(Jcs.bytes(p.policy()))));
        p.loosened().forEach(l -> facts.withArray("loosened").add(l.path()));
        // The prompt names the first few settings (OrgPolicies.words); when it leaves any out, main shows them all.
        String all = String.join("; ", p.loosened().stream().map(l -> l.words() != null ? l.words()
            : label(l.path()) + ", which GateRook can't name").toList());
        if (!all.equals(OrgPolicies.words(p.loosened()))) facts.put("detail", "Every setting it loosens: " + all + ".");
        yield new Prepared("loosen the policy of " + (p.team() == null ? name : "the team " + quoted(p.teamName())
            + " in " + name) + ": " + OrgPolicies.words(p.loosened()), null, null,
            null, null, List.of(), facts, p);
      }
      default -> {
        Organizations.TeamChange t = orgs.teamChange(a.org(), c.team(), c.member(), c.role());
        if (!t.widens()) {
          throw ProblemException.conflict("Nothing to confirm", "Making a team's admin a member of it is done "
              + "without confirming.");
        }
        String team = "the team " + quoted(t.teamName()) + " in " + name;
        String who = label(t.address());
        String text = t.now() != null ? "make " + who + " an admin of " + team + ", who adds people to it"
            : "add " + who + " to " + team + ("admin".equals(t.role()) ? " as its admin, who adds people to it" : "");
        yield new Prepared(text, null, t.address(), null, null, List.of(), TeamsJson.object()
            .put("team", t.team()).put("account", t.account().key()).put("now", t.now()), t);
      }
    };
  }

  /**
   * The members a trusted domain or tenant makes the company's own, as the prompt names them: nothing when there are none, otherwise
   * ", including X, who was external until now", naming three at most.
   */
  static String alsoInternal(List<String> addresses) {
    if (addresses.isEmpty()) {
      return "";
    }
    List<String> named = addresses.stream().limit(3).map(TeamActions::label).toList();
    String who;
    if (addresses.size() > 3) {
      who = String.join(", ", named) + " and " + (addresses.size() - 3) + " more";
    } else if (named.size() == 1) {
      who = named.getFirst();
    } else {
      who = String.join(", ", named.subList(0, named.size() - 1)) + " and " + named.getLast();
    }
    return ", including " + who + (addresses.size() == 1 ? ", who was" : ", who were") + " external until now";
  }

  private static String teamNames(Organizations.Org org, List<String> ids) {
    return String.join(", ", ids.stream().map(id -> org.teams().stream().filter(team -> id.equals(team.id()))
        .map(team -> quoted(team.name())).findFirst().orElseThrow(() ->
            ProblemException.notFound("No such team", "The organization has no such team."))).toList());
  }

  /** The role an invitation names: {@code host} or {@code admin}; {@code null} (or {@code client}) for clients. */
  private static String inviteRole(String role) {
    if (role == null || role.isBlank() || "client".equals(role)) {
      return null;
    }
    if (!"host".equals(role) && !"admin".equals(role)) {
      throw ProblemException.unprocessable("Unknown role", "People join as clients, hosts or admins.",
          "/change/role");
    }
    return role;
  }

  private static Organizations.Member member(Organizations.Org org, String member) {
    return org.members().stream().filter(m -> m.person().id().equals(member)).findFirst().orElseThrow(() ->
        ProblemException.notFound("Not a member", "That person isn't a member of this organization."));
  }

  /** A proposed root operation in words: who joins or leaves the admins, and how many sign. */
  private static String address(String typed) {
    try {
      return Addresses.normalize(typed);
    } catch (RuntimeException e) {
      throw ProblemException.unprocessable("Not an address", "One of these isn't an email address.", "/addresses");
    }
  }

  /** Signed participant and owner identities, re-read before running either half of a remote role change. */
  private Prepared remoteRole(Action a) {
    boolean ownerApproval = "share-role-approve".equals(a.kind());
    var request = ownerApproval ? roles.get(a.org(), a.request()) : null;
    if (ownerApproval && (!a.org().equals(request.org()) || !a.request().equals(request.id())
        || !"pending".equals(request.state()) || !"host".equals(request.role()))) {
      throw ProblemException.conflict("Request changed", "This request no longer awaits the share owner's approval.");
    }
    String share = ownerApproval ? request.root() : a.share();
    String who = address(ownerApproval ? request.address() : a.address());
    String role = ownerApproval ? request.role() : a.role();
    long revision = ownerApproval ? request.revision() : a.revision();
    var root = roles.describe(a.org(), share);
    var organization = orgs.get(a.org());
    boolean delegated = !ownerApproval && organization.followed() && "admins".equals(organization.hostApproval());
    if (!share.equals(root.id()) || ownerApproval != root.ownedHere() && !delegated || root.revision() != revision) {
      throw ProblemException.conflict("Share changed", "Open the current share roles before confirming this change.");
    }
    var participant = root.participants().stream().filter(p -> who.equals(p.address())).findFirst().orElseThrow(() ->
        ProblemException.conflict("Participant changed", "This person no longer participates in the share."));
    if (role.equals(participant.role()) || "client".equals(role)
        && root.participants().stream().noneMatch(p -> "host".equals(p.role()) && !p.address().equals(who))) {
      throw ProblemException.conflict("Role unavailable", "Choose a different role and keep at least one host.");
    }
    var facts = TeamsJson.object().put("org", a.org()).put("share", share).put("revision", revision)
        .put("owner", root.owner()).put("ownerDevice", root.ownerDevice()).put("from", participant.role()).put("to", role);
    facts.put("adminsApproveHosts", delegated).put("hostExchange", root.hostExchange())
        .put("assignmentRevision", root.assignmentRevision());
    if (!ownerApproval) facts.put("head", roles.reviewHead(a.org()));
    String shareName = quoted(root.title()) + " in " + quoted(organization.name());
    String text;
    if (ownerApproval) {
      facts.put("request", request.id()).put("requester", request.requester());
      text = "approve " + label(request.requester()) + "’s request to make " + label(who) + " a host of " + shareName;
    } else if (delegated && "host".equals(role) && root.hostExchange()) {
      text = "authorize " + label(who) + " to host " + shareName
          + ". Current hosts may send the original owner's signed credential package even while the owner is offline";
    } else if (delegated && "client".equals(role)) {
      text = "remove host access for " + label(who) + " on " + shareName;
    } else if ("client".equals(role)) {
      text = "suspend hosting by " + label(who) + " on " + shareName + " and ask " + label(root.owner())
          + " to change their role to client";
    } else {
      text = "request that " + label(root.owner()) + " change " + label(who) + " from " + participant.role() + " to "
          + role + " on " + shareName;
    }
    text += "host".equals(role) ? ". A host can receive a sealed copy of the endpoint’s credentials and serve its tools to clients."
        : ". Their computer will stop hosting this share.";
    return new Prepared(text, null, who, null, null, List.of(), facts, null);
  }

  /**
   * A share's terms as the prompt says them: how many tools of which endpoint, how many may run without approval,
   * when people connect, and whether tools added later join.
   */
  private static String terms(Shares.Share s) {
    return terms(s, 0);
  }

  /** The terms in words; {@code leaseDays}: how long one lease of a copy lets it run (0: not said). */
  private static String terms(Shares.Share s, int leaseDays) {
    StringBuilder t = new StringBuilder();
    if ("copy".equals(s.mode())) {
      // What a copy gives away can't be taken back from a computer someone fully controls: the prompt says so.
      t.append("a copy of endpoint ").append(s.endpoint() == null ? "(deleted)" : label(s.endpoint()))
          .append(" (").append(s.env()).append(") with ").append(s.tools()).append(s.tools() == 1 ? " tool" : " tools")
          .append(" and the credentials of its connections, which run on their computer, a host that serves ")
          .append(s.team() == null ? "the organization's" : "its team's").append(" clients; it lasts while this "
              + "computer renews its lease");
      if (leaseDays > 0) {
        t.append(", and ").append(leaseDays).append(leaseDays == 1 ? " day" : " days").append(" after the last renewal");
      }
      if ("auto".equals(s.updates())) {
        t.append("; tools added later are sent automatically");
      }
      return t.toString();
    }
    return terms(s.endpoint(), s.env(), s.tools(), s.bypass(), s.approvals(), s.access(), s.updates());
  }

  /**
   * A remote share's terms in words; {@code bypass}: how many tools have the ceiling Bypass, which may run without
   * anyone's approval.
   */
  static String terms(String endpoint, String env, int tools, int bypass, String approvals, String access,
      String updates) {
    // The endpoint's own tools (listing its connections, asking about an approval) travel with the share's: named
    // here as the recipient's GateRook names them when it adds the share.
    StringBuilder t = new StringBuilder();
    t.append(tools).append(tools == 1 ? " tool" : " tools").append(" of endpoint ")
        .append(endpoint == null ? "(deleted)" : label(endpoint)).append(" (").append(env)
        .append(") and the endpoint's own tools");
    if ("recipient".equals(approvals)) {
      t.append(", all without your approval");
    } else if (bypass > 0) {
      t.append(", ").append(bypass).append(" without approval");
    }
    t.append("anytime".equals(access) ? "; they connect at any time" : "; they ask before each use");
    if ("auto".equals(updates)) {
      t.append("; tools added later are shared automatically");
    }
    return t.toString();
  }

  /**
   * Whom an audience lets in, in the prompt's words; {@code names}: the organization's name, the teams' names or the
   * people's addresses.
   */
  static String audience(String kind, List<String> names) {
    return switch (kind) {
      case "organization" -> "everyone in " + quoted(names.getFirst()) + ", including future members";
      case "teams" -> "current and future members of " + String.join(", ", names.stream().map(TeamActions::quoted).toList());
      default -> String.join(", ", names.stream().map(TeamActions::label).toList());
    };
  }

  private static long live(Shares.Share s) {
    return s.grants().stream().filter(g -> "live".equals(g.state())).count();
  }

  /** A digest of the action and of everything its description stands for. */
  private static String digest(Action a, Prepared p) {
    ObjectNode facts = TeamsJson.object();
    facts.put("kind", a.kind()).put("share", a.share()).put("request", a.request()).put("org", a.org())
        .put("approvals", a.approvals()).put("access", a.access()).put("updates", a.updates())
        .put("grant", a.grant()).put("duration", a.duration()).put("text", p.text()).put("device", p.device())
        .put("address", p.address()).put("designation", p.designation()).put("certificate", p.certificate());
    p.tools().forEach(facts.putArray("tools")::add);
    if (p.facts() != null) {
      facts.set("facts", p.facts());
    }
    OrgChange c = a.change();
    if (c != null) {
      ObjectNode change = facts.putObject("change");
      change.put("what", c.what()).put("name", c.name()).put("orgKind", c.orgKind())
          .put("recovery", c.recovery()).put("team", c.team()).put("member", c.member()).put("device", c.device())
          .put("until", c.until()).put("threshold", c.threshold()).put("proposal", c.proposal())
          .put("role", c.role());
      // The recovery code is a secret: the digest stands for it without holding it.
      change.put("code", c.code() == null ? null : B64.encode(Hashes.sha256(c.code().getBytes(
          StandardCharsets.UTF_8))));
      // A policy stands in it by a hash (its canonical form, which is what is set, is among the facts).
      change.put("policy", c.policy() == null ? null : B64.encode(Hashes.sha256(TeamsJson.MAPPER.writeValueAsBytes(
          c.policy()))));
      (c.addresses() == null ? List.<String>of() : c.addresses()).forEach(change.putArray("addresses")::add);
      if (c.teams() != null) c.teams().forEach(change.putArray("teams")::add);
      if (c.invitation() != null) change.put("invitation", c.invitation());
      if (c.version() != null) change.put("version", c.version());
      if (c.domain() != null) change.put("domain", c.domain());
      (c.roles() == null ? List.<String>of() : c.roles()).forEach(change.putArray("roles")::add);
    }
    return B64.encode(Hashes.sha256(TeamsJson.MAPPER.writeValueAsBytes(facts)));
  }

  private Shares.Share share(String id) {
    return shares.list().stream().filter(s -> s.id().equals(id)).findFirst().orElseThrow(() ->
        ProblemException.notFound("No such share", "This share isn't offered from this computer."));
  }

  private Shares.Share shareOfGrant(String grant) {
    return shares.list().stream().filter(s -> s.grants().stream().anyMatch(g -> g.id().equals(grant))).findFirst()
        .orElseThrow(() -> ProblemException.notFound("No such grant", "This grant isn't known here."));
  }

  static String quoted(String name) {
    return "“" + label(name) + "”";
  }

  /** Whether a computer was listed with a name the prompt can show. */
  private static boolean named(Proxies.Computer c) {
    return c.name() != null && !c.name().isBlank();
  }

  /**
   * A name as the system's prompt may show it: one line of at most {@value #LABEL} characters, without control or
   * formatting characters (which could reorder or hide the prompt's words).
   */
  static String label(String name) {
    if (name == null) {
      return "this person";
    }
    StringBuilder out = new StringBuilder();
    name.codePoints().forEach(c -> {
      int type = Character.getType(c);
      boolean hidden = type == Character.CONTROL || type == Character.FORMAT || type == Character.SURROGATE
          || type == Character.PRIVATE_USE || type == Character.UNASSIGNED || type == Character.LINE_SEPARATOR
          || type == Character.PARAGRAPH_SEPARATOR;
      if (hidden) {
        return;
      }
      // Letters that draw nothing count as space, and whatever could pass for the quotes around a name is dropped
      // from it: a name can't end its own quotation and add words of its own.
      out.appendCodePoint(Character.isWhitespace(c) || Character.isSpaceChar(c) || BLANK.indexOf(c) >= 0
          || QUOTES.indexOf(c) >= 0 ? ' ' : c);
    });
    String t = out.toString().strip().replaceAll(" {2,}", " ");
    if (t.isEmpty()) {
      return "(no name)";
    }
    return t.codePointCount(0, t.length()) > LABEL ? t.substring(0, t.offsetByCodePoints(0, LABEL)) + "…" : t;
  }

  private static void check(Action a) {
    if (a == null || a.kind() == null || !KINDS.contains(a.kind())) {
      throw ProblemException.unprocessable("Unknown action", "GateRook doesn't know this action.", "/kind");
    }
    boolean approveRole = "share-role-approve".equals(a.kind());
    boolean remoteParticipant = "org-share-participant".equals(a.kind());
    boolean creation = "share-create-hosts".equals(a.kind());
    boolean copyHost = "copy-host".equals(a.kind());
    if ((remoteParticipant || approveRole || creation) && (a.org() == null || a.org().isBlank())) {
      throw ProblemException.unprocessable("Organization needed", "Name the organization.", "/org");
    }
    if (approveRole && (a.request() == null || !a.request().matches("[A-Za-z0-9_-]{22}"))) {
      throw ProblemException.unprocessable("Request needed", "Name the signed role request.", "/request");
    }
    if (copyHost && (a.grant() == null || a.copy() == null || a.copy().version() == null || a.copy().hash() == null
        || a.copy().endpoint() != null && !EndpointService.SLUG.matcher(a.copy().endpoint()).matches())) {
      throw ProblemException.unprocessable("Copy needed", "Name the copy, the version you looked at and a lowercase "
          + "endpoint name.", "/copy");
    }
    boolean needsShare = !ORG_KINDS.contains(a.kind()) && !a.kind().equals("open-window") && !approveRole && !creation
        && !copyHost;
    if (needsShare && (a.share() == null || a.share().isBlank())) {
      throw ProblemException.unprocessable("Share needed", "Name the share.", "/share");
    }
    if (a.kind().equals("share-audience") && (a.audience() == null || a.revision() == null || a.revision() < 0)) {
      throw ProblemException.unprocessable("Audience needed", "Choose an audience and the current share revision.", "/audience");
    }
    if (a.kind().equals("share-participant") || remoteParticipant) {
      if (!"host".equals(a.role()) && !"client".equals(a.role())) {
        throw ProblemException.unprocessable("Unknown share role", "Choose host or client.", "/role");
      }
      if (a.revision() == null || a.revision() < (remoteParticipant ? 1 : 0)) {
        throw ProblemException.unprocessable("Revision needed", "Use the current share revision.", "/revision");
      }
      address(a.address());
    }
    if (a.kind().equals("approve-request") && (a.request() == null || a.request().isBlank())) {
      throw ProblemException.unprocessable("Request needed", "Name the request.", "/request");
    }
    if (ORG_KINDS.contains(a.kind())) {
      if (!a.kind().equals("org-create") && (a.org() == null || a.org().isBlank())) {
        throw ProblemException.unprocessable("Organization needed", "Name the organization.", "/org");
      }
      if (!a.kind().equals("accept-host") && a.change() == null) {
        throw ProblemException.unprocessable("Change needed", "Say what to change.", "/change");
      }
      if (a.kind().equals("org-widen") && !WIDENINGS.contains(String.valueOf(a.change().what()))) {
        throw ProblemException.unprocessable("Unknown change", "GateRook doesn't know this change.",
            "/change/what");
      }
    }
    if (a.kind().equals("open-window")) {
      if (a.grant() == null || a.grant().isBlank()) {
        throw ProblemException.unprocessable("Grant needed", "Name whose access to open.", "/grant");
      }
      if (a.duration() == null || (!a.duration().equals("forever") && !WINDOWS.containsKey(a.duration()))) {
        throw ProblemException.unprocessable("How long", "Allow access for 1 hour, 8 hours or until you close it.",
            "/duration");
      }
    }
  }
}
