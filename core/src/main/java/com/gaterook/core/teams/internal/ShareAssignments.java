package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Instant;
import java.util.Objects;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** Reads statements already authenticated by the local row MAC; checks the administrator's authority for a child. */
public final class ShareAssignments {
  private ShareAssignments() {}

  public static ObjectNode payload(String jws) {
    return TeamsJson.parseObject(Jws.parse(jws, Statements.MAX_CHARS).payload(), Statements.MAX_CHARS, "The statement");
  }

  public static Distribution of(JsonNode body) {
    return body.has("distribution") ? Distribution.parse(body.get("distribution")) : null;
  }

  public static String hash(JsonNode body) {
    if (!body.has("distribution") && !body.has("parentApproval") && !body.has("hostAuthority")) return null;
    var binding = TeamsJson.object();
    Distribution plan = of(body);
    if (plan == null || body.has("parentApproval") && body.has("hostAuthority")) throw invalid();
    binding.set("distribution", plan.toJson());
    if (body.has("hostAuthority")) binding.set("hostAuthority", body.get("hostAuthority"));
    if (body.has("parentApproval")) binding.set("parentApproval", body.get("parentApproval"));
    return com.gaterook.teams.protocol.B64.encode(com.gaterook.teams.protocol.Hashes.sha256(
        com.gaterook.teams.protocol.Jcs.bytes(binding)));
  }

  public static Distribution offer(TeamShareEntity share) {
    return of(payload(share.offerJws()));
  }

  public static Distribution grant(TeamGrantEntity grant) {
    return of(payload(grant.approvalJws()).path("terms"));
  }

  /** Verifies a delegated host from the root administrator's copy approval, independently of the directory. */
  public static String authority(OrgState state, Distribution d, String proof, String org, String team,
      String account, String device, Instant expiresAt, Instant now) {
    if (state == null || state.deleted() || state.removed(device)) throw invalid();
    OrgState.Member host = state.members().get(account);
    if (host == null || !d.assigned(host.address(), "host") || !AssignedAuthorities.hostAddress(state, d, host.address())) throw invalid();
    if (d.parentGrant() == null) {
      if (!state.admin(account)) throw invalid();
      return host.address();
    }
    Statements.Statement a = Statements.verify(proof, Statements.Type.APPROVAL,
        id -> state.attested(id, now).filter(s -> state.admin(s.account())).map(OrgState.Attested::key).orElse(null));
    JsonNode p = a.payload();
    JsonNode recipient = p.path("recipient");
    if (!org.equals(a.org()) || !Objects.equals(team, a.team()) || !d.root().equals(p.path("share").asString(""))
        || !d.parentGrant().equals(p.path("grant").asString("")) || !"copy".equals(p.path("mode").asString(""))
        || !account.equals(recipient.path("account").asString("")) || !device.equals(recipient.path("device").asString(""))
        || !Addresses.same(host.address(), recipient.path("address").asString(""))
        || !d.withParent(null).equals(of(p.path("terms"))) || p.path("expiresAt").asLong(0) < expiresAt.getEpochSecond()
        || p.path("expiresAt").asLong(0) <= now.getEpochSecond()) throw invalid();
    String creator = state.members().get(state.attested(a.signer(), now).orElseThrow().account()).address();
    if (!d.roster(state, creator, now).containsKey(host.address())) throw invalid();
    return creator;
  }

  private static ProtocolException invalid() {
    return new ProtocolException("wrong-context", "The administrator did not authorize this computer to host this share");
  }
}
