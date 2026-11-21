package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamGrantRepository;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareRepository;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The shares this home offers and the grants it holds (docs/teams.md §6–§9), every row under a row MAC: a row that
 * doesn't verify counts as absent, so a grant edited outside GateRook lets nobody in and a share edited outside
 * GateRook offers nothing.
 */
@Component
public class ShareStore {

  private static final Logger log = LoggerFactory.getLogger(ShareStore.class);
  static final String SHARES = "team_share";
  static final String GRANTS = "team_grant";

  /**
   * One pair the host decided about: a connection, one of its tools, and the most a teammate's call of it may run
   * in. {@code OFF}: the host left it out; a pair that isn't listed at all appeared on the endpoint later.
   */
  public record Pair(String connectionId, String tool, Mode ceiling) {}

  /**
   * The tool name of a decision about a whole connection: {@code *} with {@link Mode#OFF} leaves the connection out
   * of the share for good, its tools of today and of tomorrow (a copy can't take it, docs/teams.md §8).
   */
  public static final String WHOLE = "*";

  /** The connections {@code pairs} leave out for good ({@link #WHOLE}), by id. */
  public static java.util.Set<String> leftOut(List<Pair> pairs) {
    java.util.Set<String> out = new java.util.HashSet<>();
    for (Pair p : pairs) {
      if (WHOLE.equals(p.tool()) && p.ceiling() == Mode.OFF) {
        out.add(p.connectionId());
      }
    }
    return out;
  }

  private final TeamShareRepository shares;
  private final TeamGrantRepository grants;
  private final RowMac rowMac;
  private final TeamWrites writes;
  private final TeamDevices devices;
  private final Clock clock;
  /** The device that signed each share's offer: an offer never changes, so its signer is read once. */
  private final Map<String, String> offeredBy = new ConcurrentHashMap<>();

  public ShareStore(TeamShareRepository shares, TeamGrantRepository grants, RowMac rowMac, TeamWrites writes,
      TeamDevices devices, Clock clock) {
    this.shares = shares;
    this.grants = grants;
    this.rowMac = rowMac;
    this.writes = writes;
    this.devices = devices;
    this.clock = clock;
  }

  // ── Shares ─────────────────────────────────────────────────────────────────────────────────────────────────

  public TeamShareEntity save(TeamShareEntity row) {
    return writes.write(() -> {
      TeamShareEntity saved = shares.saveAndFlush(row);
      saved.mac(rowMac.sign(SHARES, saved.id(), saved.version(), fields(saved)));
      return shares.saveAndFlush(saved);
    });
  }

  public Optional<TeamShareEntity> share(String id) {
    return id == null ? Optional.empty() : shares.findById(id).filter(this::verified);
  }

  public List<TeamShareEntity> shares() {
    return shares.findAll().stream().filter(this::verified).toList();
  }

  public List<TeamShareEntity> sharesOfEndpoint(String endpointId) {
    return shares.findByEndpointId(endpointId).stream().filter(this::verified).toList();
  }

  // ── Grants ─────────────────────────────────────────────────────────────────────────────────────────────────

  public TeamGrantEntity save(TeamGrantEntity row) {
    return writes.write(() -> {
      TeamGrantEntity saved = grants.saveAndFlush(row);
      saved.mac(rowMac.sign(GRANTS, saved.id(), saved.version(), fields(saved)));
      return grants.saveAndFlush(saved);
    });
  }

  /** Deletes a grant row: a received share that ended and that its person dismissed. */
  public void delete(TeamGrantEntity row) {
    writes.run(() -> {
      if (grants.existsById(row.id())) {
        grants.deleteById(row.id());
      }
    });
  }

  public Optional<TeamGrantEntity> grant(String id) {
    return id == null ? Optional.empty() : grants.findById(id).filter(this::verified);
  }

  public List<TeamGrantEntity> grantsOf(String shareId) {
    return grants.findByShareId(shareId).stream().filter(this::verified).toList();
  }

  public List<TeamGrantEntity> grants(String role) {
    return grants.findByRole(role).stream().filter(this::verified).toList();
  }

  /**
   * Whether a grant lets its counterpart act now: live, not expired, and its share (on the source's side) active,
   * not expired, and offered by the device key this home has now. A share of another account that signed in here
   * before serves nobody, whether or not it was ended yet.
   */
  public boolean usable(TeamGrantEntity g) {
    Instant now = clock.instant();
    if (!"live".equals(g.state()) || !now.isBefore(g.expiresAt())) {
      return false;
    }
    if ("source".equals(g.role())) {
      String device = devices.stored().map(d -> d.key().id()).orElse(null);
      return device != null && share(g.shareId()).filter(s -> "active".equals(s.state())
          && now.isBefore(s.expiresAt()) && device.equals(offeredBy(s))
          && java.util.Objects.equals(ShareAssignments.offer(s), ShareAssignments.grant(g))).isPresent();
    }
    return true;
  }

  public <T> T write(java.util.function.Supplier<T> change) {
    return writes.write(change);
  }

  void discardRefusedOffer(String shareId) {
    if (grantsOf(shareId).isEmpty()) {
      shares.deleteById(shareId);
      offeredBy.remove(shareId);
    }
  }

  /** The id of the device whose key signed the share's offer, or {@code null} when the offer can't be read. */
  public String offeredBy(TeamShareEntity s) {
    String known = offeredBy.get(s.id());
    if (known != null) {
      return known;
    }
    try {
      String signer = com.gaterook.teams.protocol.Jws.parse(s.offerJws(), 16 * 1024).kid();
      offeredBy.put(s.id(), signer);
      return signer;
    } catch (RuntimeException e) {
      return null;
    }
  }

  /**
   * The shares this home offered with another device key than {@code deviceId} (another account signed in, or the
   * key was removed): nobody can be served under them any more. Returns them for their grants to be ended.
   */
  public List<TeamShareEntity> foreignShares(String deviceId) {
    List<TeamShareEntity> out = new ArrayList<>();
    for (TeamShareEntity s : shares()) {
      if ("revoked".equals(s.state())) {
        continue;
      }
      if (!deviceId.equals(offeredBy(s))) {
        out.add(s);
      }
    }
    return out;
  }

  // ── Pairs ──────────────────────────────────────────────────────────────────────────────────────────────────

  public static String pairs(List<Pair> pairs) {
    ArrayNode list = TeamsJson.MAPPER.createArrayNode();
    pairs.forEach(p -> list.addObject().put("connection", p.connectionId()).put("tool", p.tool())
        .put("ceiling", p.ceiling().name()));
    return list.toString();
  }

  public static List<Pair> pairs(String json) {
    List<Pair> out = new ArrayList<>();
    JsonNode list = TeamsJson.MAPPER.readTree(json);
    for (JsonNode p : list) {
      out.add(new Pair(p.get("connection").asString(), p.get("tool").asString(),
          Mode.valueOf(p.get("ceiling").asString())));
    }
    return out;
  }

  // ── MACs ───────────────────────────────────────────────────────────────────────────────────────────────────

  private boolean verified(TeamShareEntity s) {
    boolean ok = rowMac.verify(SHARES, s.id(), s.version(), fields(s), s.mac());
    if (!ok) {
      log.warn("Share {} was changed outside GateRook; it offers nothing", s.id());
    }
    return ok;
  }

  private boolean verified(TeamGrantEntity g) {
    boolean ok = rowMac.verify(GRANTS, g.id(), g.version(), fields(g), g.mac());
    if (!ok) {
      log.warn("Grant {} was changed outside GateRook; it lets nobody in", g.id());
    }
    return ok;
  }

  private ObjectNode fields(TeamShareEntity s) {
    ObjectNode f = rowMac.fields();
    f.put("orgId", s.orgId());
    f.put("teamId", s.teamId());
    f.put("endpointId", s.endpointId());
    f.put("mode", s.mode());
    f.put("env", s.env());
    f.put("title", s.title());
    f.put("access", s.access());
    f.put("updates", s.updates());
    // Signed only when it isn't the default, so shares signed before the column existed still verify; a row edited
    // to 'recipient' doesn't.
    if (!"host".equals(s.approvals())) {
      f.put("approvals", s.approvals());
    }
    f.put("pairs", s.pairs());
    f.put("offerJws", s.offerJws());
    if (s.lastPromotions() != null) f.put("lastPromotions", s.lastPromotions());
    // Signed only once set, so shares signed before the column existed still verify.
    if (s.transfers() != null) f.put("transfers", s.transfers());
    f.put("shareVersion", s.shareVersion());
    f.put("catalogHash", s.catalogHash());
    f.put("state", s.state());
    f.put("expiresAt", s.expiresAt().getEpochSecond());
    f.put("createdAt", s.createdAt().getEpochSecond());
    return f;
  }

  private ObjectNode fields(TeamGrantEntity g) {
    ObjectNode f = rowMac.fields();
    f.put("shareId", g.shareId());
    f.put("role", g.role());
    f.put("mode", g.mode());
    f.put("orgId", g.orgId());
    f.put("env", g.env());
    f.put("title", g.title());
    f.put("counterpartAccount", g.counterpartAccount());
    f.put("counterpartDevice", g.counterpartDevice());
    f.put("counterpartName", g.counterpartName());
    f.put("counterpartEmail", g.counterpartEmail());
    f.put("external", g.external());
    f.put("requestId", g.requestId());
    f.put("approvalJws", g.approvalJws());
    f.put("catalogHash", g.catalogHash());
    f.put("shareVersion", g.shareVersion());
    f.put("state", g.state());
    f.put("windowOpen", g.windowOpen());
    f.put("windowUntil", g.windowUntil() == null ? null : g.windowUntil().getEpochSecond());
    f.put("expiresAt", g.expiresAt().getEpochSecond());
    f.put("leaseUntil", g.leaseUntil() == null ? null : g.leaseUntil().getEpochSecond());
    f.put("leaseSeq", g.leaseSeq());
    f.put("connectionId", g.connectionId());
    if (g.receivedEndpointId() != null) {
      f.put("receivedEndpointId", g.receivedEndpointId());
    }
    f.put("createdAt", g.createdAt().getEpochSecond());
    f.put("revokedAt", g.revokedAt() == null ? null : g.revokedAt().getEpochSecond());
    // Signed only when set, so grants signed before the column existed still verify.
    if (g.endReason() != null) {
      f.put("endReason", g.endReason());
    }
    if (g.leaseIat() != null) {
      f.put("leaseIat", g.leaseIat().getEpochSecond());
    }
    if (g.deliveredVersion() != null) {
      f.put("deliveredVersion", g.deliveredVersion());
    }
    if (g.archiveDeliveredVersion() != null) f.put("archiveDeliveredVersion", g.archiveDeliveredVersion());
    return f;
  }
}
