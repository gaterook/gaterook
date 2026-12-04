package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamCatalogEntity;
import com.gaterook.core.teams.internal.persistence.TeamCatalogRepository;
import com.gaterook.core.teams.internal.persistence.TeamRequestEntity;
import com.gaterook.core.teams.internal.persistence.TeamRequestRepository;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import java.util.List;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * What this home asked for and received as a recipient (docs/teams.md §6, §7): its requests for shares, and the
 * remote catalog of each grant. Every row is under a row MAC, and a row that doesn't verify counts as absent: a request
 * written outside GateRook makes no approval count, and a catalog edited outside GateRook brings no tool.
 */
@Component
public class ReceivedStore {

  private static final Logger log = LoggerFactory.getLogger(ReceivedStore.class);
  static final String REQUESTS = "team_request";
  static final String CATALOGS = "team_catalog";

  private final TeamRequestRepository requests;
  private final TeamCatalogRepository catalogs;
  private final RowMac rowMac;
  private final TeamWrites writes;

  public ReceivedStore(TeamRequestRepository requests, TeamCatalogRepository catalogs, RowMac rowMac,
      TeamWrites writes) {
    this.requests = requests;
    this.catalogs = catalogs;
    this.rowMac = rowMac;
    this.writes = writes;
  }

  // ── Requests ───────────────────────────────────────────────────────────────────────────────────────────────

  public TeamRequestEntity save(TeamRequestEntity row) {
    return writes.write(() -> {
      TeamRequestEntity saved = requests.saveAndFlush(row);
      saved.mac(rowMac.sign(REQUESTS, saved.id(), saved.version(), fields(saved)));
      return requests.saveAndFlush(saved);
    });
  }

  public Optional<TeamRequestEntity> request(String id) {
    return id == null ? Optional.empty() : requests.findById(id).filter(this::verified);
  }

  public List<TeamRequestEntity> requests() {
    return requests.findAll().stream().filter(this::verified).toList();
  }

  public List<TeamRequestEntity> requestsOf(String shareId) {
    return requests.findByShareId(shareId).stream().filter(this::verified).toList();
  }

  public void delete(TeamRequestEntity row) {
    writes.run(() -> requests.deleteById(row.id()));
  }

  // ── Catalogs ───────────────────────────────────────────────────────────────────────────────────────────────

  public TeamCatalogEntity save(TeamCatalogEntity row) {
    return writes.write(() -> {
      TeamCatalogEntity saved = catalogs.saveAndFlush(row);
      saved.mac(rowMac.sign(CATALOGS, saved.grantId(), saved.version(), fields(saved)));
      return catalogs.saveAndFlush(saved);
    });
  }

  /** The stored catalog of a grant, when its row verifies and its body is still what the row's hash names. */
  public Optional<TeamCatalogEntity> catalog(String grantId) {
    return grantId == null ? Optional.empty() : catalogs.findById(grantId).filter(this::verified);
  }

  public void deleteCatalog(String grantId) {
    writes.run(() -> {
      if (catalogs.existsById(grantId)) {
        catalogs.deleteById(grantId);
      }
    });
  }

  // ── MACs ───────────────────────────────────────────────────────────────────────────────────────────────────

  private boolean verified(TeamRequestEntity r) {
    boolean ok = rowMac.verify(REQUESTS, r.id(), r.version(), fields(r), r.mac());
    if (!ok) {
      log.warn("Request {} was changed outside GateRook; no approval counts for it", r.id());
    }
    return ok;
  }

  private boolean verified(TeamCatalogEntity c) {
    boolean ok = rowMac.verify(CATALOGS, c.grantId(), c.version(), fields(c), c.mac())
        && c.hash().equals(B64.encode(Hashes.sha256(c.body())));
    if (!ok) {
      log.warn("The catalog of grant {} was changed outside GateRook; it brings no tool", c.grantId());
    }
    return ok;
  }

  private ObjectNode fields(TeamRequestEntity r) {
    ObjectNode f = rowMac.fields();
    f.put("invitationId", r.invitationId());
    f.put("shareId", r.shareId());
    f.put("orgId", r.orgId());
    f.put("teamId", r.teamId());
    f.put("mode", r.mode());
    f.put("env", r.env());
    f.put("title", r.title());
    f.put("address", r.address());
    f.put("hostAccount", r.hostAccount());
    f.put("hostDevice", r.hostDevice());
    f.put("hostName", r.hostName());
    f.put("hostEmail", r.hostEmail());
    f.put("external", r.external());
    f.put("deviceId", r.deviceId());
    f.put("offerHash", r.offerHash());
    if (r.distributionHash() != null) f.put("distributionHash", r.distributionHash());
    f.put("requestJws", r.requestJws());
    if (r.identityIssuedAt() != null) f.put("identityIssuedAt", r.identityIssuedAt().getEpochSecond());
    f.put("state", r.state());
    f.put("grantId", r.grantId());
    f.put("createdAt", r.createdAt().getEpochSecond());
    f.put("decidedAt", r.decidedAt() == null ? null : r.decidedAt().getEpochSecond());
    return f;
  }

  /** The body is covered through its hash, which {@link #verified(TeamCatalogEntity)} computes again. */
  private ObjectNode fields(TeamCatalogEntity c) {
    ObjectNode f = rowMac.fields();
    f.put("shareVersion", c.shareVersion());
    f.put("hash", c.hash());
    f.put("statementJws", c.statementJws());
    f.put("statementIat", c.statementIat().getEpochSecond());
    f.put("fetchedAt", c.fetchedAt().getEpochSecond());
    return f;
  }
}
