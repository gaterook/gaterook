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
import com.gaterook.teams.protocol.Addresses;
import com.gaterook.teams.protocol.Distribution;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.TreeSet;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/** Trusted local facts the user is authorizing when they make a share an administrator manages. */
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

  /**
   * Every share an administrator manages is made here (docs/teams.md §6): its people are let in without another
   * prompt, and another host gets its copy. What production and the company's policy don't allow,
   * {@link Shares#create} still refuses when it runs.
   */
  Preview preview(String org, Shares.Create r) {
    if (r == null || !org.equals(r.org()) || !"remote".equals(r.mode())
        || r.audience() == null || r.participants() == null || r.tools() == null || r.tools().isEmpty()) throw changed();
    var company = logs.trusted(org).orElseThrow(HostCreation::changed);
    var myself = accounts.current().orElseThrow(HostCreation::changed);
    if (!company.admin(myself.accountKey())) throw changed();
    var endpoint = endpoints.bySlug(r.endpoint()).flatMap(e -> endpoints.uncached(e.id())).orElseThrow(HostCreation::changed);
    if (endpoint.blocked() || endpoint.holdsShared()) throw changed();
    var hosts = new TreeSet<String>();
    try {
      var roster = new Distribution("sh_AAAAAAAAAAAAAAAAAAAAAA", r.audience(), r.participants(), r.access(),
          r.approvals(), null, 1);
      roster.resolve(company, myself.accountKey(), clock.instant());
      for (var member : roster.participants()) if ("host".equals(member.role())) hosts.add(member.address());
    } catch (ProtocolException e) {
      throw ProblemException.unprocessable("Review share participants", e.getMessage(), "/participants");
    }
    // Credentials leave this computer only for another host: one of the roster, or one appointed later.
    String creator = company.members().get(myself.accountKey()).address();
    boolean others = hosts.stream().anyMatch(h -> !Addresses.same(h, creator));
    boolean sealed = r.hostExchange() || others;
    Instant until;
    try {
      until = r.expiresAt() == null ? null : Instant.parse(r.expiresAt());
    } catch (DateTimeParseException e) {
      throw ProblemException.unprocessable("Expiry", "The expiry isn't a time.", "/expiresAt");
    }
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
    var plan = sealed ? shares.transferPlan(r.endpoint(), r.tools()) : null;
    if (plan != null && plan.digest() != null) facts.put("transfers", plan.digest());
    // Whom it lets in by itself and on what terms, in the words of share-audience and approve-request: the ceilings
    // count what may run without approval, whatever mode the endpoint holds a tool in now.
    var who = r.audience();
    List<String> scope = switch (who.kind()) {
      case "organization" -> List.of(company.name());
      case "teams" -> who.teams().stream().map(id -> company.teams().get(id).name()).toList();
      default -> who.addresses();
    };
    String in = "organization".equals(who.kind()) ? "" : " in " + TeamActions.quoted(company.name());
    long days = until == null ? ("prod".equals(endpoint.env().id()) ? Shares.MAX_PROD_SHARE : Shares.MAX_SHARE).toDays()
        : Math.max(1, Duration.between(clock.instant(), until).plusSeconds(86_399).toDays());
    String terms = ": " + TeamActions.terms(endpoint.slug(), endpoint.env().id(), r.tools().size(),
        (int) r.tools().stream().filter(t -> "BYPASS".equals(t.ceiling())).count(), r.approvals(), r.access(), r.updates())
        + ("host".equals(r.approvals()) ? "; calls that need approval wait for " + (others ? "their host" : "you") : "")
        + "; for " + days + (days == 1 ? " day" : " days");
    String names = "The selected services are " + String.join(", ", services) + ". The current hosts are " + String.join(", ", hosts) + "."
        + (sealed ? transferWords(plan) : "");
    String warning = " Its hosts, now and later, may receive these credentials, Vault KV values included, even while "
        + "this computer is offline.";
    var privateFacts = TeamsJson.object().put("purpose", "gaterook.host-creation.v1");
    privateFacts.set("facts", facts);
    var confirmed = TeamsJson.object().put("snapshot", B64.encode(keys.mac(HmacKeys.Purpose.TEAM_SEAL, Jcs.bytes(privateFacts))));
    String text = "share with " + TeamActions.audience(who.kind(), scope) + in + terms + (sealed ? ". " + names + warning : "");
    if (text.length() > 590) {
      // The lists go to main's own dialog, shown first; the prompt counts them.
      confirmed.put("detail", "Whom it lets in: " + TeamActions.audience(who.kind(), scope) + ". " + names);
      String counted = switch (who.kind()) {
        case "teams" -> "current and future members of " + scope.size() + (scope.size() == 1 ? " team" : " teams");
        case "people" -> scope.size() + (scope.size() == 1 ? " person" : " people");
        default -> TeamActions.audience(who.kind(), scope);
      };
      text = "share with " + counted + in + terms + (sealed ? ". " + services.size() + " services, " + hosts.size()
          + " current hosts." + warning : "");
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
