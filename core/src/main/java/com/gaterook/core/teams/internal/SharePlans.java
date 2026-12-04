package com.gaterook.core.teams.internal;

import com.gaterook.core.connections.CopyPortability;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.platform.HmacKeys;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.TeamsJson;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What a share that moves connections to another computer takes with them (docs/teams.md §8): for each selected
 * connection what goes sealed ({@link CopyPortability.Send}) or why it stays here. The person sharing confirms it, by
 * its digest, in the Share dialog or in the desktop's prompt; the share then keeps what was confirmed, and its
 * packages read nothing else. A connection that stays here is left out of the share for good.
 *
 * <p>The digest is keyed: it stands for the plan on this computer only, and says nothing about the files it names.
 */
@Component
public class SharePlans {

  /** The selected connections as a copy takes them, in the endpoint's order, and the digest the person confirms. */
  public record Plan(String endpointId, List<CopyPortability.Assessment> connections, String digest) {
    /** Nothing goes sealed and nothing stays here: the share is the same as before this was asked. */
    public boolean quiet() {
      return connections.stream().allMatch(c -> c.shareable() && c.sends().isEmpty());
    }

    /** The connections left out of the share, by id. */
    public Set<String> skipped() {
      Set<String> out = new LinkedHashSet<>();
      connections.stream().filter(c -> !c.shareable()).forEach(c -> out.add(c.connectionId()));
      return out;
    }

    /** The connections left out of the share, by name. */
    public Set<String> skippedNames() {
      Set<String> out = new LinkedHashSet<>();
      connections.stream().filter(c -> !c.shareable()).forEach(c -> out.add(c.name()));
      return out;
    }
  }

  /** One send a share confirmed. */
  public record Item(String kind, String pointer, String from) {}

  /**
   * What a share confirmed: the sends by connection id, the connections it left out with the reason, the names of
   * both, and the sends in the words the person confirmed them in.
   */
  public record Confirmed(Map<String, List<Item>> sends, Map<String, String> skipped, Map<String, String> names,
      List<String> words) {
    /** Whether a package may take {@code a} now: it can go, and sends nothing but what was confirmed for it. */
    public boolean allows(CopyPortability.Assessment a) {
      if (!a.shareable() || skipped.containsKey(a.connectionId())) {
        return false;
      }
      List<Item> confirmed = sends.getOrDefault(a.connectionId(), List.of());
      return a.sends().stream().allMatch(s -> confirmed.contains(new Item(s.kind(), s.pointer(), s.from())));
    }

    /** Whether {@code send} of connection {@code connectionId} was confirmed. */
    public boolean confirms(String connectionId, CopyPortability.Send send) {
      return sends.getOrDefault(connectionId, List.of()).contains(new Item(send.kind(), send.pointer(), send.from()));
    }
  }

  private final CopyPortability portability;
  private final HmacKeys keys;

  public SharePlans(CopyPortability portability, HmacKeys keys) {
    this.portability = portability;
    this.keys = keys;
  }

  /** The plan of {@code endpoint}'s connections named {@code connections}, read now. */
  public Plan plan(EndpointSnapshot endpoint, Collection<String> connections) {
    List<CopyPortability.Assessment> out = new ArrayList<>();
    for (EndpointSnapshot.Wired w : endpoint.connections()) {
      if (connections.contains(w.config().name())) {
        out.add(portability.assess(w.config().id()));
      }
    }
    ObjectNode facts = TeamsJson.object().put("purpose", "gaterook.copy-transfers.v1").put("endpoint", endpoint.id());
    var list = facts.putArray("connections");
    for (CopyPortability.Assessment a : out) {
      ObjectNode c = list.addObject().put("id", a.connectionId()).put("type", a.type()).put("version", a.version());
      if (a.skip() != null) {
        c.put("skip", a.skip());
      }
      var sends = c.putArray("sends");
      a.sends().forEach(s -> sends.addObject().put("kind", s.kind()).put("pointer", s.pointer()).put("from", s.from())
          .put("words", s.words()));
    }
    String digest = B64.encode(keys.mac(HmacKeys.Purpose.TEAM_SEAL, Jcs.bytes(facts)));
    return new Plan(endpoint.id(), List.copyOf(out), digest);
  }

  /** What a share keeps of {@code plan}: the sends and the connections left out, never a value. */
  public static String record(Plan plan) {
    ObjectNode out = TeamsJson.object().put("v", 1);
    ObjectNode sends = out.putObject("sends");
    ObjectNode skipped = out.putObject("skipped");
    ObjectNode names = out.putObject("names");
    for (CopyPortability.Assessment a : plan.connections()) {
      names.put(a.connectionId(), a.name());
      if (!a.shareable()) {
        skipped.put(a.connectionId(), a.skip());
      } else if (!a.sends().isEmpty()) {
        var list = sends.putArray(a.connectionId());
        a.sends().forEach(s -> list.addObject().put("kind", s.kind()).put("pointer", s.pointer()).put("from", s.from())
            .put("words", s.words()));
      }
    }
    return TeamsJson.MAPPER.writeValueAsString(out);
  }

  /** What {@code share} confirmed; empty for a share made before this was asked. */
  public static Optional<Confirmed> confirmed(TeamShareEntity share) {
    if (share.transfers() == null) {
      return Optional.empty();
    }
    JsonNode root = TeamsJson.MAPPER.readTree(share.transfers());
    Map<String, List<Item>> sends = new LinkedHashMap<>();
    List<String> words = new ArrayList<>();
    root.path("sends").properties().forEach(e -> {
      List<Item> items = new ArrayList<>();
      e.getValue().forEach(i -> {
        items.add(new Item(i.path("kind").asString(""), i.path("pointer").asString(""), i.path("from").asString("")));
        words.add(i.path("words").asString("") + " (" + root.path("names").path(e.getKey()).asString(e.getKey()) + ")");
      });
      sends.put(e.getKey(), List.copyOf(items));
    });
    Map<String, String> skipped = new LinkedHashMap<>();
    root.path("skipped").properties().forEach(e -> skipped.put(e.getKey(), e.getValue().asString("")));
    Map<String, String> names = new LinkedHashMap<>();
    root.path("names").properties().forEach(e -> names.put(e.getKey(), e.getValue().asString("")));
    return Optional.of(new Confirmed(java.util.Collections.unmodifiableMap(sends),
        java.util.Collections.unmodifiableMap(skipped), java.util.Collections.unmodifiableMap(names),
        List.copyOf(words)));
  }
}
