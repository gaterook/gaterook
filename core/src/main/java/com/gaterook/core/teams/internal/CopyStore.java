package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamCopyEntity;
import com.gaterook.core.teams.internal.persistence.TeamCopyRepository;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * The packages of copies this home received (docs/teams.md §8), each row under a row MAC and its package sealed with
 * the master key's {@code team-seal} key, bound to the row. A row that doesn't verify counts as absent, and a package
 * that doesn't open, or whose bytes aren't what the row's hash names, gives nothing: a copy changed outside GateRook
 * brings no connection.
 */
@Component
public class CopyStore {

  private static final Logger log = LoggerFactory.getLogger(CopyStore.class);
  static final String COPIES = "team_copy";

  private final TeamCopyRepository copies;
  private final RowMac rowMac;
  private final TeamSeal seal;
  private final TeamWrites writes;

  public CopyStore(TeamCopyRepository copies, RowMac rowMac, TeamSeal seal, TeamWrites writes) {
    this.copies = copies;
    this.rowMac = rowMac;
    this.seal = seal;
    this.writes = writes;
  }

  /** Stores package {@code bytes} of {@code version} for {@code grantId}, replacing what was there. */
  public TeamCopyEntity store(String grantId, long version, byte[] bytes, String statementJws, Instant at) {
    return writes.write(() -> {
      TeamCopyEntity row = copies.findById(grantId).filter(this::verified).orElseGet(() -> {
        // A row that doesn't verify is no copy of this home: it goes, and the package starts it anew.
        copies.findById(grantId).ifPresent(copies::delete);
        copies.flush();
        return new TeamCopyEntity(grantId);
      });
      if (row.statementJws() != null && version < row.shareVersion()) {
        throw new IllegalStateException("A package never replaces a later version");
      }
      row.received(version, B64.encode(Hashes.sha256(bytes)), bytes.length, seal.seal(place(grantId), bytes),
          statementJws, at);
      return save(row);
    });
  }

  public TeamCopyEntity save(TeamCopyEntity row) {
    return writes.write(() -> {
      TeamCopyEntity saved = copies.saveAndFlush(row);
      saved.mac(rowMac.sign(COPIES, saved.grantId(), saved.version(), fields(saved)));
      return copies.saveAndFlush(saved);
    });
  }

  public Optional<TeamCopyEntity> copy(String grantId) {
    return grantId == null ? Optional.empty() : copies.findById(grantId).filter(this::verified);
  }

  public List<TeamCopyEntity> all() {
    return copies.findAll().stream().filter(this::verified).toList();
  }

  /**
   * The package's bytes, when they open and are what the row's hash names.
   *
   * @throws TeamSeal.Unreadable when they don't
   */
  public byte[] open(TeamCopyEntity row) {
    byte[] bytes = seal.open(place(row.grantId()), row.body());
    if (bytes.length != row.size() || !row.hash().equals(B64.encode(Hashes.sha256(bytes)))) {
      throw new TeamSeal.Unreadable("The package of a copy isn't what its row names");
    }
    return bytes;
  }

  public void delete(String grantId) {
    writes.run(() -> {
      if (copies.existsById(grantId)) {
        copies.deleteById(grantId);
      }
    });
  }

  private static String place(String grantId) {
    return COPIES + "/" + grantId + "/body";
  }

  private boolean verified(TeamCopyEntity c) {
    boolean ok = rowMac.verify(COPIES, c.grantId(), c.version(), fields(c), c.mac());
    if (!ok) {
      log.warn("The copy of grant {} was changed outside GateRook; it brings nothing", c.grantId());
    }
    return ok;
  }

  /** The sealed body is covered by its own authentication tag; its plaintext through the hash and the size. */
  private ObjectNode fields(TeamCopyEntity c) {
    ObjectNode f = rowMac.fields();
    f.put("shareVersion", c.shareVersion());
    f.put("hash", c.hash());
    f.put("size", c.size());
    f.put("statementJws", c.statementJws());
    f.put("receivedAt", c.receivedAt().getEpochSecond());
    f.put("appliedVersion", c.appliedVersion());
    f.put("endpointId", c.endpointId());
    f.put("connections", c.connections());
    f.put("suspended", c.suspended());
    return f;
  }
}
