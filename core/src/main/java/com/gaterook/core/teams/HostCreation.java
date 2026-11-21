package com.gaterook.core.teams;

import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.HmacKeys;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.teams.internal.OrgLogs;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.TreeSet;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/** Trusted local facts the user is authorizing when a share can deliver its credentials to other hosts. */
@Component
public class HostCreation {
  record Preview(String text, ObjectNode facts) {}
  private final EndpointSnapshotService endpoints;
  private final ConnectionConfigs connections;
  private final SecretService secrets;
  private final OrgLogs logs;
  private final TeamAccounts accounts;
  private final Clock clock;
  private final Shares shares;
  private final HmacKeys keys;

  public HostCreation(EndpointSnapshotService endpoints, ConnectionConfigs connections, SecretService secrets,
      OrgLogs logs, TeamAccounts accounts, Clock clock, Shares shares, HmacKeys keys) {
    this.keys = keys;
    this.endpoints = endpoints;
    this.connections = connections;
    this.secrets = secrets;
    this.logs = logs;
    this.accounts = accounts;
    this.clock = clock;
    this.shares = shares;
  }

  Preview preview(String org, Shares.Create r) {
    if (r == null || !org.equals(r.org()) || !"remote".equals(r.mode()) || !"host".equals(r.approvals())
        || r.audience() == null || r.participants() == null || r.tools() == null || r.tools().isEmpty()) throw changed();
    var company = logs.trusted(org).orElseThrow(HostCreation::changed);
    var myself = accounts.current().orElseThrow(HostCreation::changed);
    if (!company.adminsApproveHosts() || !company.admin(myself.accountKey())) throw changed();
    var endpoint = endpoints.bySlug(r.endpoint()).flatMap(e -> endpoints.uncached(e.id())).orElseThrow(HostCreation::changed);
    if (endpoint.blocked() || endpoint.holdsShared() || "prod".equals(endpoint.env().id())) throw changed();
    var roster = new Distribution("sh_AAAAAAAAAAAAAAAAAAAAAA", r.audience(), r.participants(), r.access(),
        r.approvals(), null, 1);
    roster.resolve(company, myself.accountKey(), clock.instant());
    var hosts = new TreeSet<String>();
    for (var member : roster.participants()) if ("host".equals(member.role())) hosts.add(member.address());
    if (!r.hostExchange() && hosts.stream().allMatch(myself.email()::equals)) throw changed();
    var facts = TeamsJson.object().put("companyHead", company.head()).put("owner", myself.deviceId())
        .put("endpointId", endpoint.id()).put("endpointVersion", endpoint.version()).put("env", endpoint.env().id());
    facts.set("create", TeamsJson.MAPPER.valueToTree(r));
    var tools = facts.putArray("tools");
    var services = new TreeSet<String>();
    for (var selected : r.tools()) {
      var pair = endpoint.pairs().stream().filter(p -> p.on() && p.connectionName().equals(selected.connection())
          && p.tool().name().equals(selected.tool())).findFirst().orElseThrow(HostCreation::changed);
      tools.addObject().put("id", pair.rowId()).put("version", pair.rowVersion()).put("mode", pair.mode().name())
          .put("definition", pair.definitionHash());
      services.add(pair.connectionName());
    }
    var configs = facts.putArray("connections");
    for (String service : services) {
      var c = endpoint.connection(service).flatMap(w -> connections.byId(w.config().id()))
          .filter(ConnectionConfigs.Stored::verified).orElseThrow(HostCreation::changed);
      var entry = configs.addObject().put("id", c.id()).put("version", c.config().version());
      var fields = entry.putObject("credentials");
      c.secretIds().forEach((path, id) -> {
        var secret = secrets.get(id);
        fields.putObject(path).put("id", id).put("source", secret.source()).put("version", secret.version())
            .put("remoteVersion", secret.remoteVersion()).put("reference", secret.ref()).put("store", secret.store());
      });
    }
    // What goes with the copy and what stays here (docs/teams.md §8): the prompt names files and kinds, never values,
    // and the digest of the plan is among the facts, so a file that changed meanwhile asks again.
    var plan = shares.transferPlan(r.endpoint(), r.tools());
    if (plan.digest() != null) facts.put("transfers", plan.digest());
    String summary = "share " + TeamActions.label(endpoint.slug()) + " in " + TeamActions.label(company.name()) + " with hosts";
    String names = "The selected services are " + String.join(", ", services) + ". The current hosts are " + String.join(", ", hosts) + "."
        + transferWords(plan);
    String warning = " Current and future hosts appointed by company admins may receive the selected services’ credentials, "
        + "including resolved Vault KV values. A current host can deliver them while this computer is offline.";
    var privateFacts = TeamsJson.object().put("purpose", "gaterook.host-creation.v1");
    privateFacts.set("facts", facts);
    var confirmed = TeamsJson.object().put("snapshot", B64.encode(keys.mac(HmacKeys.Purpose.TEAM_SEAL, Jcs.bytes(privateFacts))));
    String text = summary + ". " + names + warning;
    if (text.length() > 590) {
      confirmed.put("detail", names);
      text = summary + ". " + services.size() + " services, " + hosts.size() + " current hosts." + warning;
    }
    return new Preview(text, confirmed);
  }

  Shares.Share create(Shares.Create r) {
    // The prompt named the plan whose digest its facts hold: the share takes that plan, and no other.
    return shares.create(r.endpoint(), r.org(), r.team(), r.title(), r.mode(), r.invitees(), r.tools(), r.access(),
        r.updates(), r.approvals(), r.expiresAt() == null ? null : Instant.parse(r.expiresAt()),
        r.audience(), r.participants(), r.hostExchange(), shares.transferPlan(r.endpoint(), r.tools()).digest());
  }

  /**
   * What goes sealed with the hosts' copy and what stays here, in the prompt's words: " It sends, encrypted: the SSH
   * key from ~/.ssh/id_ed25519 (db). Left out, as they can't go to another computer: gke (it uses …)."; empty when
   * everything goes as it is.
   */
  static String transferWords(Shares.TransferPlan plan) {
    List<String> sends = new java.util.ArrayList<>();
    List<String> left = new java.util.ArrayList<>();
    for (Shares.TransferItem item : plan.connections()) {
      if (item.skip() != null) left.add(item.connection() + " (" + item.skip() + ")");
      else sends.add(String.join(", ", item.sends()) + " (" + item.connection() + ")");
    }
    StringBuilder out = new StringBuilder();
    if (!sends.isEmpty()) out.append(" It sends, encrypted, for their GateRook to keep: ").append(String.join("; ", sends)).append('.');
    if (!left.isEmpty()) out.append(" Left out, as they can't go to another computer: ").append(String.join("; ", left)).append('.');
    return out.toString();
  }

  private static ProblemException changed() {
    return ProblemException.conflict("Share changed", "Review the source endpoint, company policy and host assignments before sharing credentials.");
  }
}
