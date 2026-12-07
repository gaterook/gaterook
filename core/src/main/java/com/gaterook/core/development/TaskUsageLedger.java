package com.gaterook.core.development;

import com.gaterook.core.development.internal.session.AgentModelCatalog;
import com.gaterook.core.development.internal.session.RunItem.ModelUsage;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.Taint;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.util.UUID;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/** Records protocol telemetry in the scope of the locally bound run. Nothing in an agent frame selects the run. */
@Component
public class TaskUsageLedger {
  private final JdbcTemplate jdbc;
  private final Masker masker;
  private final Clock clock;

  public TaskUsageLedger(DataSource data, Masker masker, Clock clock) {
    this.jdbc = new JdbcTemplate(data);
    this.masker = masker;
    this.clock = clock;
  }

  @Transactional
  public void record(String runId, long generation, String agent, String source, String id, ModelUsage usage,
      boolean cumulative, boolean resumed) {
    if (id == null || id.isBlank() || id.length() > 2048 || usage == null) return;
    String key = CanonicalJson.sha256Hex((generation + "/" + source + "/" + id).getBytes(StandardCharsets.UTF_8));
    String model = AgentModelCatalog.validModel(usage.model())
        && !masker.text(usage.model(), new Taint(), MaskPolicy.SECRETS_ONLY).outcome().masked()
        ? usage.model() : null;
    Double cost = usage.costUsd();
    if (cost != null && (!Double.isFinite(cost) || cost < 0)) return;
    Counts counts = new Counts(usage.inputTokens(), usage.cachedInputTokens(), usage.cacheWriteTokens(),
        usage.outputTokens(), cost == null ? null : BigDecimal.valueOf(cost));
    if (!counts.valid() || counts.empty()) return;
    if (cumulative) {
      counts = increment(runId, key, counts, resumed);
      if (counts == null) return;
      key = UUID.randomUUID().toString();
    }
    BigDecimal estimate = counts.usd == null ? TaskTokenPricing.estimateUsd(agent, model, counts.input,
        counts.cached, counts.written, counts.output) : null;
    jdbc.update("""
        INSERT INTO development_usage_sample (run_id, sample_id, agent, model, input_tokens, cached_tokens,
            written_tokens, output_tokens, reported_usd, estimated_usd, measured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, sample_id) DO UPDATE SET model = excluded.model, input_tokens = excluded.input_tokens,
            cached_tokens = excluded.cached_tokens, written_tokens = excluded.written_tokens,
            output_tokens = excluded.output_tokens, reported_usd = excluded.reported_usd, estimated_usd = excluded.estimated_usd
        WHERE model IS NOT excluded.model OR input_tokens IS NOT excluded.input_tokens
            OR cached_tokens IS NOT excluded.cached_tokens OR written_tokens IS NOT excluded.written_tokens
            OR output_tokens IS NOT excluded.output_tokens OR reported_usd IS NOT excluded.reported_usd
        """, runId, key, agent, model, counts.input, counts.cached, counts.written, counts.output,
        decimal(counts.usd), decimal(estimate), clock.millis());
  }

  /** The sample and checkpoint commit together on the SQLite writer connection. */
  private Counts increment(String runId, String key, Counts now, boolean resumed) {
    boolean first = jdbc.update("""
        INSERT INTO development_usage_counter(run_id, counter_id) VALUES (?, ?)
        ON CONFLICT(run_id, counter_id) DO NOTHING
        """, runId, key) == 1;
    Counts previous = jdbc.queryForObject("""
        SELECT input_tokens, cached_tokens, written_tokens, output_tokens, reported_usd
        FROM development_usage_counter WHERE run_id = ? AND counter_id = ?
        """, (rs, n) -> Counts.read(rs), runId, key);
    Counts delta = first ? now : now.minus(previous);
    if (!delta.valid()) return null; // An out-of-order frame cannot move a checkpoint backwards.
    jdbc.update("""
        UPDATE development_usage_counter SET input_tokens = coalesce(?, input_tokens),
            cached_tokens = coalesce(?, cached_tokens), written_tokens = coalesce(?, written_tokens),
            output_tokens = coalesce(?, output_tokens), reported_usd = coalesce(?, reported_usd)
        WHERE run_id = ? AND counter_id = ?
        """, now.input, now.cached, now.written, now.output, decimal(now.usd), runId, key);
    if ((first && resumed) || (!first && delta.zero())) return null;
    return delta;
  }

  private static String decimal(BigDecimal amount) {
    return amount == null ? null : amount.stripTrailingZeros().toPlainString();
  }

  private record Counts(Long input, Long cached, Long written, Long output, BigDecimal usd) {
    static Counts read(ResultSet rs) throws SQLException {
      return new Counts(readCount(rs, 1), readCount(rs, 2), readCount(rs, 3), readCount(rs, 4), rs.getBigDecimal(5));
    }

    private static Long readCount(ResultSet rs, int column) throws SQLException {
      long value = rs.getLong(column);
      return rs.wasNull() ? null : value;
    }

    boolean valid() {
      return (input == null || input >= 0) && (cached == null || cached >= 0) && (written == null || written >= 0)
          && (output == null || output >= 0) && (usd == null || usd.signum() >= 0)
          && (input == null || input - (cached == null ? 0 : cached) >= (written == null ? 0 : written));
    }

    boolean empty() {
      return input == null && cached == null && written == null && output == null && usd == null;
    }

    boolean zero() {
      return (input == null || input == 0) && (cached == null || cached == 0) && (written == null || written == 0)
          && (output == null || output == 0) && (usd == null || usd.signum() == 0);
    }

    Counts minus(Counts previous) {
      return new Counts(difference(input, previous.input), difference(cached, previous.cached),
          difference(written, previous.written), difference(output, previous.output),
          usd == null || previous.usd == null ? null : usd.subtract(previous.usd));
    }

    private static Long difference(Long now, Long before) {
      if (now == null || before == null) return null;
      return now - before;
    }
  }
}
