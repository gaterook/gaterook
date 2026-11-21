package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.OrgPolicies;
import com.gaterook.core.teams.internal.AssignedAuthorities;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.core.teams.internal.ShareAssignments;
import com.gaterook.core.teams.internal.ReceivedGrants;
import com.gaterook.core.teams.internal.ShareStore;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamEvents;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;

/** Cross-administrator share assignments. Only the original source signs a new root offer. */
@Service
public class ShareRoleRequests implements DisposableBean {
  public record Managed(String id, String title, String env, long revision, Distribution.Audience audience,
      List<Distribution.Participant> participants, String owner, String ownerDevice, boolean ownedHere,
      String mode, Instant expiresAt, long assignmentRevision, boolean hostExchange) {
    public Managed(String id, String title, String env, long revision, Distribution.Audience audience,
        List<Distribution.Participant> participants, String owner, String ownerDevice, boolean ownedHere, String mode,
        Instant expiresAt) {
      this(id, title, env, revision, audience, participants, owner, ownerDevice, ownedHere, mode, expiresAt, 0, "copy".equals(mode));
    }
  }

  public record Request(String id, String org, String root, String address, String role, long revision,
      String state, String requester, String requesterName, String title) {}

  private static final Set<String> FIELDS = Set.of("share", "address", "role", "revision");
  private final TeamAccounts accounts;
  private final OrgLogs logs;
  private final AssignedAuthorities authorities;
  private final ShareStore store;
  private final Shares shares;
  private final ReceivedGrants received;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final AtomicBoolean queued = new AtomicBoolean();
  private final java.util.concurrent.ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("share-role-requests").factory());

  public ShareRoleRequests(TeamAccounts accounts, OrgLogs logs, AssignedAuthorities authorities, ShareStore store,
      Shares shares, ReceivedGrants received, TeamEvents events, Clock clock) {
    this.accounts = accounts;
    this.logs = logs;
    this.authorities = authorities;
    this.store = store;
    this.shares = shares;
    this.received = received;
    this.clock = clock;
    events.on("share.role-request", event -> {
      if ("client".equals(event.path("role").asString("")) && "pending".equals(event.path("state").asString(""))) {
        worker.execute(() -> receivedDemotion(event.path("org").asString(""), event));
      }
      if (queued.compareAndSet(false, true)) worker.execute(() -> {
        queued.set(false);
        reconcile();
      });
    });
  }

  @EventListener(ApplicationReadyEvent.class)
  public void start() {
    worker.scheduleWithFixedDelay(this::reconcile, 10, 30, TimeUnit.SECONDS);
  }

  private void reconcile() {
    try {
      if (!accounts.mayServe()) return;
      var device = accounts.key().id();
      var holding = store.grants("recipient").stream().filter(g -> "live".equals(g.state()) && "copy".equals(g.mode())
          && ShareAssignments.grant(g) != null && device.equals(received.recipientDevice(g)))
          .map(g -> g.orgId()).distinct().toList();
      for (String org : holding) {
        try {
          JsonNode rows = accounts.call("GET", "/v1/share-role-requests?org=" + Teams.segment(org), null);
          if (rows != null && rows.isArray()) for (var row : rows) receivedDemotion(org, row);
        } catch (RuntimeException e) {
          LoggerFactory.getLogger(ShareRoleRequests.class).debug("A host's assignment changes will be retried", e);
        }
      }
      var owned = store.shares().stream().filter(s -> "active".equals(s.state()) && device.equals(store.offeredBy(s)))
          .filter(s -> {
            var plan = ShareAssignments.offer(s);
            return plan != null && s.id().equals(plan.root());
          }).map(s -> s.orgId()).distinct().toList();
      for (String org : owned) {
        try {
          var managed = owned(org);
          for (Request request : pending(org, managed)) {
            if (!"client".equals(request.role())) continue;
            Managed root = managed.get(request.root());
            if (root == null || !root.ownedHere() || request.revision() > root.revision()
                || !shares.demotable(root.id(), request.address(), request.revision())) continue;
            shares.participant(root.id(), request.address(), "client", root.revision());
            // Another demotion may now apply to a newer revision of the same root.
            managed = owned(org);
          }
        } catch (RuntimeException e) {
          LoggerFactory.getLogger(ShareRoleRequests.class).debug("Share role requests in {} will be retried", org, e);
        }
      }
    } catch (RuntimeException e) {
      LoggerFactory.getLogger(ShareRoleRequests.class).debug("Share role requests will be retried", e);
    }
  }

  /** A current co-administrator can stop an assigned host even while the original source is offline. */
  private void receivedDemotion(String org, JsonNode row) {
    try {
      var me = accounts.current().orElse(null);
      if (me == null || !"pending".equals(row.path("state").asString("")) || !"client".equals(row.path("role").asString(""))
          || !Addresses.same(me.email(), row.path("address").asString(""))) return;
      var state = logs.trusted(org).filter(s -> !s.deleted() && !s.removed(me.deviceId()) && s.member(me.accountKey())).orElse(null);
      if (state == null) return;
      for (var grant : store.grants("recipient")) {
        if (!"copy".equals(grant.mode()) || !"live".equals(grant.state()) || !org.equals(grant.orgId())
            || !me.deviceId().equals(received.recipientDevice(grant))) continue;
        var plan = ShareAssignments.grant(grant);
        if (plan == null || !plan.root().equals(row.path("root").asString(""))
            || !plan.assigned(me.email(), "host") || !received.sourced(grant)) continue;
        var request = verified(row, state, plan.root(), grant.title());
        // A later copy grant has a fresh root approval. Replaying a demotion of an older grant cannot erase it.
        if (request.revision() != plan.revision()) continue;
        received.end(grant, "host-ended");
        for (var child : store.shares()) {
          if (!"active".equals(child.state()) || !me.deviceId().equals(store.offeredBy(child))) continue;
          var route = ShareAssignments.offer(child);
          if (route != null && grant.id().equals(route.parentGrant())) shares.endRoute(child.id());
        }
      }
    } catch (RuntimeException denied) {
      LoggerFactory.getLogger(ShareRoleRequests.class).debug("A host role change could not be verified", denied);
    }
  }

  public List<Managed> managed(String org) {
    OrgState state = state(org);
    Map<String, Managed> roots = new LinkedHashMap<>(owned(org));
    var rows = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/shares?view=directory", null));
    if (rows == null || !rows.isArray()) throw conflict("The company share directory is unavailable.");
    for (JsonNode row : rows) {
      String root = row.path("root").asString("");
      if (!root.equals(row.path("id").asString("")) || roots.containsKey(root)
          || !"active".equals(row.path("state").asString(""))) continue;
      String proof = row.path("rootOffer").asString("");
      if (proof.isEmpty()) continue;
      try {
        var m = fromOffer(state, proof);
        if (m != null && m.id().equals(root)) roots.put(root, m);
      } catch (ProtocolException malformed) {
        // Directory metadata cannot grant an administrator control of an unverified endpoint.
      }
    }
    return List.copyOf(roots.values());
  }

  private Map<String, Managed> owned(String org) {
    var state = state(org);
    var device = accounts.key().id();
    Map<String, Managed> roots = new LinkedHashMap<>();
    for (var share : store.shares()) {
      if (!org.equals(share.orgId()) || !device.equals(store.offeredBy(share)) || !"active".equals(share.state())) continue;
      var m = fromOffer(state, share.offerJws());
      if (m != null) roots.put(m.id(), m);
    }
    return roots;
  }

  private Managed fromOffer(OrgState state, String proof) {
    var now = clock.instant();
    var offer = Statements.verify(proof, Statements.Type.OFFER, signer -> state.attested(signer, now)
        .filter(d -> state.admin(d.account())).map(OrgState.Attested::key).orElse(null));
    var body = offer.payload();
    var plan = ShareAssignments.of(body);
    if (plan == null || plan.parentGrant() != null || !plan.root().equals(body.path("share").asString(""))
        || !state.id().equals(offer.org()) || !java.util.Objects.equals(offer.team(), plan.audience().team())
        || offer.issuedAt().isAfter(now.plus(Statements.CLOCK_SKEW))) return null;
    Instant expiry = Instant.ofEpochSecond(TeamsJson.integer(body, "expiresAt", "The share"));
    if (!now.isBefore(expiry)) return null;
    String account = state.attested(offer.signer(), now).orElseThrow().account();
    String owner = state.members().get(account).address();
    var changes = state.shareHosts(plan.root()).filter(c -> state.adminsApproveHosts() && c.owner().equals(offer.signer())
        && c.baseRevision() == plan.revision()).orElse(null);
    var participants = plan.roster(state, owner, now).keySet().stream().sorted()
        .map(address -> new Distribution.Participant(address, AssignedAuthorities.hostAddress(state, plan, address) ? "host" : "client")).toList();
    return new Managed(plan.root(), TeamsJson.text(body, "title", 80, "The share"), body.path("env").asString(""),
        plan.revision(), plan.audience(), participants, owner, offer.signer(), offer.signer().equals(accounts.key().id()),
        body.path("mode").asString(""), expiry, changes == null ? 0 : changes.revision(), !"prod".equals(body.path("env").asString("")) && "host".equals(plan.approvals())
        && ("copy".equals(body.path("mode").asString("")) || body.path("hostExchange").isBoolean() && body.get("hostExchange").asBoolean()));
  }

  public Managed describe(String org, String root) {
    return managed(org).stream().filter(r -> r.id().equals(root)).findFirst()
        .orElseThrow(() -> conflict("This endpoint's current assignments cannot be verified."));
  }

  String reviewHead(String org) {
    return currentState(org).head();
  }

  Request submitConfirmed(String org, String root, String address, String role, long revision,
      long assignmentRevision, String head) {
    var state = currentState(org);
    if (!state.head().equals(head)) throw conflict("The company history changed. Review the share roles again.");
    return logs.atHead(org, head, () -> submit(org, root, address, role, revision, assignmentRevision, state));
  }

  public Request submit(String org, String root, String address, String role, long revision) {
    return submit(org, root, address, role, revision, describe(org, root).assignmentRevision());
  }

  public Request submit(String org, String root, String address, String role, long revision, long expectedAssignmentRevision) {
    var state = currentState(org);
    return logs.atHead(org, state.head(), () -> submit(org, root, address, role, revision, expectedAssignmentRevision, state));
  }

  private Request submit(String org, String root, String address, String role, long revision,
      long expectedAssignmentRevision, OrgState state) {
    Managed route = describe(org, root);
    if (route.ownedHere() && !state.adminsApproveHosts() || route.revision() != revision
        || route.assignmentRevision() != expectedAssignmentRevision) throw conflict("Review the current share roles.");
    var target = new Distribution.Participant(address, role);
    var existing = route.participants().stream().filter(p -> p.address().equals(target.address())).findFirst()
        .orElseThrow(() -> conflict("This person is outside the share's audience."));
    if (existing.role().equals(role)) throw conflict("This person already has the selected role.");
    if ("host".equals(role) && Distribution.byEmailCode(state, target.address())) {
      // A host of a managed share gets a sealed copy and serves its clients: never somebody only GateRook's emailed
      // code vouches for (the owner's decision of 2026-11-21).
      throw ProblemException.conflict("Not as a host", target.address() + " signs in with a code GateRook emails, so "
          + "can't be a host. Keep them a client.");
    }
    if ("client".equals(role) && route.participants().stream().filter(p -> "host".equals(p.role())).count() < 2) {
      throw conflict("The share needs at least one host.");
    }
    if ("host".equals(role) && "prod".equals(route.env()) && !Addresses.same(target.address(), route.owner())) {
      throw conflict("A production share runs on the original host.");
    }
    if (state.adminsApproveHosts() && !"prod".equals(route.env()) && ("client".equals(role) || route.hostExchange())) {
      var member = state.members().values().stream().filter(m -> m.address().equals(target.address())).findFirst()
          .orElseThrow(() -> conflict("The selected host must first enroll a device with the company."));
      if ("host".equals(role) && !Addresses.same(route.owner(), member.address())
          && !OrgPolicies.hostCopiesAllowed(state, route.audience(), route.env(), member.external())) {
        throw conflict("The company or a selected team does not allow an additional host for this endpoint.");
      }
      var active = state.shareHosts(root).filter(g -> g.baseRevision() == revision).orElse(null);
      var prior = active == null ? null : active.members().get(member.account().key());
      String device = prior != null && "client".equals(role) ? prior.device()
          : Addresses.same(route.owner(), member.address()) ? route.ownerDevice() : member.device();
      if (state.attested(device, clock.instant()).filter(a -> member.account().key().equals(a.account())).isEmpty()) {
        throw conflict("The company no longer verifies this member's enrolled computer.");
      }
      String anchor;
      if (active == null) {
        String offer = store.share(root).map(s -> s.offerJws()).orElseGet(() -> {
          var list = Teams.service(() -> accounts.call("GET", "/v1/orgs/" + Teams.segment(org) + "/shares?view=directory", null));
          for (var item : list) if (root.equals(item.path("id").asString(""))) return item.path("rootOffer").asString("");
          throw conflict("The original endpoint offer is unavailable.");
        });
        var checked = AssignedAuthorities.anchor(state, offer, clock.instant());
        if (!root.equals(checked.plan().root()) || revision != checked.plan().revision()
            || !route.ownerDevice().equals(checked.owner().device())) throw conflict("The share changed after confirmation.");
        anchor = AssignedAuthorities.hash(offer);
      } else {
        anchor = active.anchor();
      }
      var fields = TeamsJson.object().put("share", root).put("owner", route.ownerDevice()).put("anchor", anchor)
          .put("baseRevision", revision).put("revision", expectedAssignmentRevision + 1).put("address", member.address())
          .put("device", device).put("role", role);
      fields.set("account", member.account().toJson());
      var applied = logs.append(org, OrgOperation.Op.SHARE_HOST, fields);
      var me = accounts.current().orElseThrow();
      return new Request(applied.op().id(), org, root, target.address(), role, revision, "approved",
          me.email(), me.name(), route.title());
    }
    var body = TeamsJson.object().put("share", root).put("role", role).put("address", target.address()).put("revision", revision);
    var intent = Statements.sign(accounts.key(), Statements.Type.SHARE_ROLE, org, null, body, clock.instant(), random);
    var response = Teams.service(() -> accounts.call("POST", "/v1/shares/" + Teams.segment(root) + "/role-requests",
        TeamsJson.object().put("request", intent.jws())));
    if (response == null || !intent.jws().equals(response.path("request").asString(""))) {
      throw conflict("The service did not acknowledge this signed request.");
    }
    return verified(response, state, route.id(), route.title());
  }

  public List<Request> list(String org) {
    Map<String, Managed> roots = new LinkedHashMap<>();
    managed(org).forEach(r -> roots.put(r.id(), r));
    return pending(org, roots);
  }

  public List<Request> forOwner(String org) {
    var mine = owned(org);
    if (mine.isEmpty()) return List.of();
    return pending(org, mine).stream().filter(r -> "host".equals(r.role())
        && (!state(org).adminsApproveHosts() || !mine.get(r.root()).hostExchange())).toList();
  }

  private List<Request> pending(String org, Map<String, Managed> roots) {
    var state = state(org);
    if (roots.isEmpty()) return List.of();
    JsonNode rows = Teams.service(() -> accounts.call("GET", "/v1/share-role-requests?org=" + Teams.segment(org), null));
    if (rows == null || !rows.isArray()) throw conflict("The company role requests could not be read.");
    List<Request> requests = new ArrayList<>();
    for (var row : rows) {
      Managed root = roots.get(row.path("root").asString(""));
      if (root == null || !"pending".equals(row.path("state").asString(""))) continue;
      try {
        Request r = verified(row, state, root.id(), root.title());
        if (r.revision() > root.revision() || "host".equals(r.role()) && r.revision() != root.revision()) continue;
        if (root.participants().stream().anyMatch(p -> p.address().equals(r.address()) && !p.role().equals(r.role()))) {
          requests.add(r);
        }
      } catch (ProtocolException malformed) {
        // A response or old signature that no longer verifies cannot authorize a role change.
      }
    }
    return List.copyOf(requests);
  }

  private Request verified(JsonNode row, OrgState state, String root, String title) {
    var now = clock.instant();
    var statement = Statements.verify(row.path("request").asString(""), Statements.Type.SHARE_ROLE,
        id -> state.attested(id, now).filter(a -> state.admin(a.account())).map(OrgState.Attested::key).orElse(null),
        FIELDS, now);
    var p = statement.payload();
    var target = new Distribution.Participant(TeamsJson.text(p, "address", 320, "The request"), p.path("role").asString(""));
    var admin = state.attested(statement.signer(), now).orElseThrow();
    long revision = TeamsJson.integer(p, "revision", "The request");
    if (!state.id().equals(statement.org()) || statement.team() != null || revision < 1
        || !statement.id().equals(row.path("id").asString("")) || !root.equals(p.path("share").asString(""))
        || row.has("requester") && !admin.account().equals(row.path("requester").asString("")) || !target.role().equals(row.path("role").asString(""))
        || !target.address().equals(row.path("address").asString("")) || revision != row.path("revision").asLong()
        || !root.equals(row.path("root").asString(""))) {
      throw new ProtocolException("wrong-context", "The share role request is for a different participant or revision");
    }
    return new Request(statement.id(), state.id(), root, target.address(), target.role(), revision,
        row.path("state").asString(), state.members().get(admin.account()).address(),
        row.path("requesterName").asString(null), title);
  }

  public Request get(String org, String id) {
    return forOwner(org).stream().filter(r -> r.id().equals(id)).findFirst()
        .orElseThrow(() -> conflict("This promotion no longer needs the endpoint owner's decision."));
  }

  public Shares.Share approve(String org, String id) {
    var r = get(org, id);
    return shares.participant(r.root(), r.address(), "host", r.revision());
  }

  public void decline(String org, String id) {
    get(org, id);
    Teams.service(() -> accounts.call("POST", "/v1/share-role-requests/" + Teams.segment(id) + "/decision",
        TeamsJson.object().put("decision", "denied")));
  }

  private OrgState state(String org) {
    return administrator(logs.trusted(Teams.segment(org))
        .orElseThrow(() -> conflict("Verify the company's signed history before managing share roles.")));
  }

  private OrgState currentState(String org) {
    try {
      return administrator(authorities.trusted(Teams.segment(org)));
    } catch (ProtocolException e) {
      throw conflict("The current company history could not be verified. Reconnect and review the share roles again.");
    }
  }

  private OrgState administrator(OrgState state) {
    var me = accounts.current().orElseThrow(() -> conflict("Sign in to view share assignments."));
    if (state.deleted() || !state.admin(me.accountKey())
        || state.attested(me.deviceId(), clock.instant()).filter(a -> me.accountKey().equals(a.account())).isEmpty()) {
      throw conflict("A current administrator on an enrolled device is required.");
    }
    return state;
  }

  private static ProblemException conflict(String detail) {
    return ProblemException.conflict("Share roles changed", detail);
  }

  @Override public void destroy() { worker.shutdownNow(); }
}
