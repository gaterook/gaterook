package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Device-bound share hosting authorized by the organization's signed history and the owner's original offer. */
@Component
public class AssignedAuthorities {
  public record Authority(String root, String ownerDevice, ECPublicKey ownerKey, String env, Instant expiresAt, String donorGrant) {}
  public record Anchor(Statements.Statement offer, Distribution plan, OrgState.Attested owner, String address, Instant expiresAt) {}

  private final OrgLogs logs;
  private final ShareStore store;
  private final TeamAccounts accounts;
  private final TrustedTime time;

  public AssignedAuthorities(OrgLogs logs, ShareStore store, TeamAccounts accounts, TrustedTime time) {
    this.logs = logs;
    this.store = store;
    this.accounts = accounts;
    this.time = time;
  }

  public static String hash(String offer) { return B64.encode(Hashes.sha256(offer)); }

  public static Anchor anchor(OrgState state, String jws, Instant now) {
    if (state.deleted()) throw invalid();
    var offer = Statements.verify(jws, Statements.Type.OFFER, id -> state.attested(id, now)
        .filter(a -> state.admin(a.account())).map(OrgState.Attested::key).orElse(null));
    var body = offer.payload();
    var plan = ShareAssignments.of(body);
    var end = Instant.ofEpochSecond(TeamsJson.integer(body, "expiresAt", "The original offer"));
    if (plan == null || plan.parentGrant() != null || !plan.root().equals(body.path("share").asString(""))
        || !state.id().equals(offer.org()) || !Objects.equals(offer.team(), plan.audience().team())
        || !now.isBefore(end) || offer.issuedAt().isAfter(now.plus(Statements.CLOCK_SKEW))) throw invalid();
    var owner = state.attested(offer.signer(), now).orElseThrow(AssignedAuthorities::invalid);
    return new Anchor(offer, plan, owner, state.members().get(owner.account()).address(), end);
  }

  public static boolean exchangeAllowed(Anchor root) {
    var body = root.offer().payload();
    return !"prod".equals(body.path("env").asString("")) && "host".equals(root.plan().approvals())
        && ("copy".equals(body.path("mode").asString("")) || body.path("hostExchange").isBoolean() && body.get("hostExchange").asBoolean());
  }

  public static OrgState.ShareHosts changes(OrgState state, Anchor root) {
    if (!state.adminsApproveHosts() || !exchangeAllowed(root)) throw invalid();
    return state.shareHosts(root.plan().root()).filter(s -> s.owner().equals(root.owner().device())
        && s.anchor().equals(hash(root.offer().jws())) && s.baseRevision() == root.plan().revision())
        .orElseThrow(AssignedAuthorities::invalid);
  }

  public static boolean host(OrgState state, Anchor root, String account, String device, Instant now) {
    var person = state.members().get(account);
    if (person == null || state.attested(device, now).filter(d -> account.equals(d.account())).isEmpty()
        || !root.plan().roster(state, root.address(), now).containsKey(person.address())) return false;
    var override = changes(state, root).members().get(account);
    if (override != null) return "host".equals(override.role()) && device.equals(override.device());
    return root.plan().assigned(person.address(), "host") && (person.device().equals(device) || root.owner().device().equals(device));
  }

  public static boolean hostAddress(OrgState state, Distribution plan, String address) {
    var assignments = state.shareHosts(plan.root()).filter(s -> s.baseRevision() == plan.revision()).orElse(null);
    if (assignments != null) for (var member : assignments.members().values()) {
      if (Addresses.same(member.address(), address)) return state.adminsApproveHosts() && "host".equals(member.role());
    }
    return plan.assigned(address, "host");
  }

  /** Verifies a particular physical offer; copies name exactly the device the admin assigned. */
  public static Authority verify(OrgState state, Distribution d, JsonNode proof, String org, String team,
      String env, String mode, String sourceAccount, String sourceDevice, String targetAccount, String targetDevice,
      String targetAddress, Instant expiry, Instant now) {
    TeamsJson.onlyMembers(proof, Set.of("anchor", "assignment", "donorGrant"), "The host authority");
    String original = TeamsJson.text(proof, "anchor", Statements.MAX_CHARS, "The host authority");
    Anchor root = anchor(state, original, now);
    OrgState.ShareHosts changes = changes(state, root);
    String donor = proof.has("donorGrant") ? TeamsJson.id(proof, "donorGrant", "The host authority") : null;
    boolean ownerOrigin = donor == null && root.owner().device().equals(sourceDevice) && root.owner().account().equals(sourceAccount) && "copy".equals(mode);
    if ((donor == null ? !ownerOrigin : !donor.startsWith("gr_")) || !org.equals(state.id()) || !d.withParent(null).equals(root.plan())
        || !Objects.equals(donor, d.parentGrant()) || !Objects.equals(team, root.offer().team())
        || !env.equals(root.offer().payload().path("env").asString("")) || "prod".equals(env)
        || expiry.isAfter(root.expiresAt()) || !now.isBefore(expiry)
        || !ownerOrigin && !host(state, root, sourceAccount, sourceDevice, now)) throw invalid();
    String assignment = TeamsJson.id(proof, "assignment", "The host authority");
    String subject = "copy".equals(mode) ? targetAccount : sourceAccount;
    String device = "copy".equals(mode) ? targetDevice : sourceDevice;
    if (!host(state, root, subject, device, now)
        || !OrgPolicies.hostCopiesAllowed(state, root.plan().audience(), env, state.members().get(subject).external())) throw invalid();
    var role = changes.members().get(subject);
    if (!assignment.equals(role == null ? root.offer().id() : role.assignment())) throw invalid();
    if ("copy".equals(mode)) {
      if (Objects.equals(sourceDevice, targetDevice) || !Addresses.same(state.members().get(subject).address(), targetAddress)) throw invalid();
    } else {
      var target = state.members().get(targetAccount);
      if (!"remote".equals(mode) || state.removed(targetDevice)
          || target != null && !Addresses.same(target.address(), targetAddress)
          || !root.plan().roster(state, root.address(), now).containsKey(targetAddress)
          || hostAddress(state, root.plan(), targetAddress)) throw invalid();
    }
    return new Authority(root.plan().root(), root.owner().device(), root.owner().key(), env, expiry, donor);
  }

  /** Owner and expiry for a direct copy the original administrator approved on this computer. */
  public Optional<Authority> origin(TeamGrantEntity grant) {
    return checked(() -> {
      var d = ShareAssignments.grant(grant);
      var state = logs.trusted(grant.orgId()).orElseThrow(AssignedAuthorities::invalid);
      var now = time.now();
      var body = ShareAssignments.payload(grant.approvalJws());
      var me = accounts.current().orElseThrow(AssignedAuthorities::invalid);
      if (!store.usable(grant) || !"copy".equals(grant.mode()) || !"recipient".equals(grant.role()) || "prod".equals(grant.env())
          || d == null || d.parentGrant() != null || !grant.shareId().equals(d.root())
          || !me.deviceId().equals(body.path("recipient").path("device").asString(""))
          || !me.accountKey().equals(body.path("recipient").path("account").asString(""))
          || state.attested(me.deviceId(), now).filter(a -> me.accountKey().equals(a.account())).isEmpty()
          || !d.assigned(me.email(), "host") || !hostAddress(state, d, me.email())
          || !OrgPolicies.hostCopiesAllowed(state, d.audience(), grant.env(), grant.external())) throw invalid();
      var owner = state.attested(grant.counterpartDevice(), now)
          .filter(a -> a.account().equals(grant.counterpartAccount()) && state.admin(a.account())).orElseThrow(AssignedAuthorities::invalid);
      return new Authority(d.root(), owner.device(), owner.key(), grant.env(), grant.expiresAt(), null);
    });
  }

  public Optional<Authority> receiving(TeamGrantEntity grant) {
    return checked(() -> {
      var terms = ShareAssignments.payload(grant.approvalJws()).path("terms");
      if (!terms.has("hostAuthority") || !store.usable(grant) || !"copy".equals(grant.mode()) || !"recipient".equals(grant.role())) throw invalid();
      var me = accounts.current().orElseThrow(AssignedAuthorities::invalid);
      var result = verify(trusted(grant.orgId()), ShareAssignments.of(terms), terms.get("hostAuthority"), grant.orgId(),
          CopyLeases.team(grant), grant.env(), grant.mode(), grant.counterpartAccount(), grant.counterpartDevice(),
          me.accountKey(), me.deviceId(), me.email(), grant.expiresAt(), time.now());
      return result;
    });
  }

  public Optional<Authority> sending(TeamShareEntity share, TeamGrantEntity grant) {
    return checked(() -> {
      var body = ShareAssignments.payload(share.offerJws());
      if (!body.has("hostAuthority") || !store.usable(grant) || !"copy".equals(share.mode())
          || !"source".equals(grant.role()) || !share.id().equals(grant.shareId())) throw invalid();
      var me = accounts.current().orElseThrow(AssignedAuthorities::invalid);
      var auth = verify(trusted(share.orgId()), ShareAssignments.of(body), body.get("hostAuthority"), share.orgId(),
          share.teamId(), share.env(), share.mode(), me.accountKey(), me.deviceId(), grant.counterpartAccount(),
          grant.counterpartDevice(), grant.counterpartEmail(), grant.expiresAt(), time.now());
      if (auth.donorGrant() == null) {
        var source = store.share(auth.root()).filter(r -> "active".equals(r.state()) && r.orgId().equals(share.orgId())
            && r.endpointId().equals(share.endpointId()) && me.deviceId().equals(store.offeredBy(r))
            && ShareAssignments.offer(r).equals(ShareAssignments.offer(share))).orElseThrow(AssignedAuthorities::invalid);
        if (source.expiresAt().isBefore(auth.expiresAt())) throw invalid();
        return auth;
      }
      var donor = store.grant(auth.donorGrant()).orElseThrow(AssignedAuthorities::invalid);
      requireHolding(donor);
      if (!share.orgId().equals(donor.orgId()) || !auth.root().equals(ShareAssignments.grant(donor).root())) throw invalid();
      return new Authority(auth.root(), auth.ownerDevice(), auth.ownerKey(), auth.env(),
          donor.leaseUntil().isBefore(auth.expiresAt()) ? donor.leaseUntil() : auth.expiresAt(), auth.donorGrant());
    });
  }

  /** Verifies the local source of a physical offer against its signed owner and any upstream leased copy. */
  public boolean source(TeamShareEntity share) {
    return checked(() -> {
      var body = ShareAssignments.payload(share.offerJws());
      var signed = body.path("hostAuthority");
      var state = trusted(share.orgId());
      var now = time.now();
      var root = anchor(state, signed.path("anchor").asString(""), now);
      changes(state, root);
      var plan = ShareAssignments.of(body);
      var me = accounts.current().orElseThrow();
      if (!me.deviceId().equals(store.offeredBy(share)) || !plan.withParent(null).equals(root.plan())
          || "confirm".equals(root.offer().payload().path("updates").asString()) && !"confirm".equals(share.updates())
          || !Objects.equals(share.teamId(), root.offer().team()) || !share.env().equals(root.offer().payload().path("env").asString(""))
          || "prod".equals(share.env()) || !now.isBefore(share.expiresAt()) || share.expiresAt().isAfter(root.expiresAt())
          || !Objects.equals(signed.path("donorGrant").asString(null), plan.parentGrant())) throw invalid();
      if (plan.parentGrant() == null) {
        return "copy".equals(share.mode()) && me.deviceId().equals(root.owner().device()) && store.share(plan.root())
            .filter(r -> "active".equals(r.state()) && share.endpointId().equals(r.endpointId()) && plan.equals(ShareAssignments.offer(r))).isPresent();
      }
      var holding = store.grant(plan.parentGrant()).orElseThrow();
      requireHolding(holding);
      var original = origin(holding).or(() -> receiving(holding)).orElseThrow();
      return host(state, root, me.accountKey(), me.deviceId(), now) && root.owner().device().equals(original.ownerDevice())
          && share.orgId().equals(holding.orgId()) && root.plan().equals(ShareAssignments.grant(holding).withParent(null));
    }).orElse(false);
  }

  public OrgState trusted(String org) {
    if (!fresh(org)) logs.refresh(org, Duration.ofSeconds(10));
    if (!fresh(org)) throw invalid();
    return logs.trusted(org).orElseThrow(AssignedAuthorities::invalid);
  }

  private boolean fresh(String org) {
    Instant now = time.now();
    return logs.followed(org).filter(f -> f.trusted() && f.checkpointAt() != null
        && !f.checkpointAt().isBefore(now.minus(Duration.ofMinutes(10)))
        && !f.checkpointAt().isAfter(now.plus(Statements.CLOCK_SKEW))).isPresent();
  }

  public Instant now() { return time.now(); }

  public String original(String org, String root, String hash) {
    String jws = store.share(root).map(TeamShareEntity::offerJws).filter(offer -> hash.equals(hash(offer))).orElseGet(() -> {
      var body = accounts.call("GET", "/v1/shares/" + root + "/anchors/" + hash, null);
      return body == null ? "" : body.path("offer").asString("");
    });
    if (!hash.equals(hash(jws)) || !anchor(trusted(org), jws, time.now()).plan().root().equals(root)) throw invalid();
    return jws;
  }

  public void requireHolding(TeamGrantEntity copy) {
    if (copy.leaseUntil() == null || !time.now().isBefore(copy.leaseUntil())
        || origin(copy).isEmpty() && receiving(copy).isEmpty()) throw invalid();
  }

  public List<String> targets(TeamGrantEntity copy) {
    return checked(() -> {
      requireHolding(copy);
      var me = accounts.current().orElseThrow(AssignedAuthorities::invalid);
      var d = ShareAssignments.grant(copy);
      var state = trusted(copy.orgId());
      var group = state.shareHosts(d.root()).filter(s -> state.adminsApproveHosts() && s.baseRevision() == d.revision()).orElseThrow(AssignedAuthorities::invalid);
      return group.members().values().stream().filter(h -> "host".equals(h.role()) && !h.device().equals(me.deviceId()))
          .map(OrgState.ShareHost::address).toList();
    }).orElse(List.of());
  }

  public ObjectNode proof(TeamGrantEntity holding, String address) {
    requireHolding(holding);
    var state = trusted(holding.orgId());
    var d = ShareAssignments.grant(holding);
    var group = state.shareHosts(d.root()).orElseThrow(AssignedAuthorities::invalid);
    var anchor = anchor(state, original(holding.orgId(), d.root(), group.anchor()), time.now());
    var member = state.members().values().stream().filter(m -> Addresses.same(m.address(), address)).findFirst().orElseThrow(AssignedAuthorities::invalid);
    var change = changes(state, anchor).members().get(member.account().key());
    return TeamsJson.object().put("anchor", anchor.offer().jws()).put("donorGrant", holding.id())
        .put("assignment", change == null ? anchor.offer().id() : change.assignment());
  }

  private static <T> Optional<T> checked(java.util.function.Supplier<T> read) {
    try { return Optional.of(read.get()); } catch (RuntimeException denied) { return Optional.empty(); }
  }
  private static ProtocolException invalid() { return new ProtocolException("wrong-context", "The current company and owner signatures do not authorize this host."); }
}
