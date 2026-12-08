package com.gaterook.core.development;

import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.json.JsonMapper;

/** A single CAS-updated signed history per run, including rejected, revoked and interrupted attempts. */
@Component
final class VerificationLedger {
  private static final String TABLE = "development_verification";
  private final JdbcTemplate jdbc;
  private final RowMac mac;
  private final JsonMapper json;
  private final TransactionTemplate tx;

  VerificationLedger(DataSource data, RowMac mac, JsonMapper json, PlatformTransactionManager manager) {
    this.jdbc = new JdbcTemplate(data);
    this.mac = mac;
    this.json = json;
    this.tx = new TransactionTemplate(manager);
  }

  private record History(long revision, List<VerificationEvidence.Check> checks) {}

  List<VerificationEvidence.Check> read(String id) {
    return history(id).checks();
  }

  private History history(String id) {
    var result = jdbc.query("SELECT revision,attempts,mac FROM development_verification WHERE run_id=?", (rs, i) -> {
      long revision = rs.getLong(1);
      String body = rs.getString(2);
      if (!mac.verify(TABLE, id, revision, mac.fields().put("attempts", body), rs.getBytes(3))) {
        throw RunRows.changedOutside();
      }
      return new History(revision, List.of(json.readValue(body, VerificationEvidence.Check[].class)));
    }, id);
    return result.isEmpty() ? new History(0, List.of()) : result.getFirst();
  }

  void update(String id, Consumer<List<VerificationEvidence.Check>> change) {
    tx.executeWithoutResult(txStatus -> {
      var old = history(id);
      var next = new ArrayList<>(old.checks());
      change.accept(next);
      if (next.size() > 512) {
        throw ProblemException.conflict("Verification history", "This run has reached its 512-attempt limit.");
      }
      long revision = old.revision() + 1;
      String body = json.writeValueAsString(next);
      byte[] tag = mac.sign(TABLE, id, revision, mac.fields().put("attempts", body));
      int updated = old.revision() == 0
          ? jdbc.update("INSERT INTO development_verification(run_id,revision,attempts,mac) VALUES(?,?,?,?)"
              + " ON CONFLICT(run_id) DO NOTHING", id, revision, body, tag)
          : jdbc.update("UPDATE development_verification SET revision=?,attempts=?,mac=? WHERE run_id=? AND revision=?",
              revision, body, tag, id, old.revision());
      if (updated != 1) throw ProblemException.conflict("Verification changed", "Refresh the check before retrying.");
    });
  }
}
