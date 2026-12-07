package com.gaterook.core.development;

import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/** Measured coding-agent spend. Tasks in different tracker scopes can have the same display key. */
@Component
public class TaskCosts {
  public record Report(List<Task> tasks, List<Model> models) {}
  public record Task(String connectionId, String issueKey, String summary, String runId, Totals totals,
      List<Model> models) {}
  public record Model(String agent, String model, Totals totals) {}

  /** Input includes tokens read from or written to cache. Null means no sample reported that field. */
  public record Totals(BigInteger inputTokens, BigInteger cachedInputTokens, BigInteger cacheWriteTokens,
      BigInteger outputTokens, BigDecimal reportedUsd, BigDecimal estimatedUsd, long unpricedSamples) {

    private Totals plus(Totals other) {
      return new Totals(sum(inputTokens, other.inputTokens), sum(cachedInputTokens, other.cachedInputTokens),
          sum(cacheWriteTokens, other.cacheWriteTokens), sum(outputTokens, other.outputTokens),
          sum(reportedUsd, other.reportedUsd), sum(estimatedUsd, other.estimatedUsd),
          unpricedSamples + other.unpricedSamples);
    }

    private BigDecimal price() { return sum(reportedUsd, estimatedUsd); }
    private BigInteger tokens() { return sum(inputTokens, outputTokens); }
  }

  private static BigDecimal sum(BigDecimal a, BigDecimal b) { return a == null ? b : b == null ? a : a.add(b); }
  private static BigInteger sum(BigInteger a, BigInteger b) { return a == null ? b : b == null ? a : a.add(b); }

  private static final Comparator<Totals> RANK = Comparator.comparing(Totals::price,
      Comparator.nullsLast(Comparator.reverseOrder())).thenComparing(Totals::tokens,
      Comparator.nullsLast(Comparator.reverseOrder()));
  private record Issue(String connection, String scope, String key) {}
  private record AgentModel(String agent, String model) {}

  private static final class TaskGroup {
    final Map<AgentModel, Totals> models = new LinkedHashMap<>();
    String runId;
    String summary;
    Totals total;
    void add(String id, String title, AgentModel model, Totals sample) {
      // The query walks measurements in order. The link opens the most recently measured run of this issue.
      runId = id;
      summary = title;
      total = total == null ? sample : total.plus(sample);
      models.merge(model, sample, Totals::plus);
    }
  }

  private final JdbcTemplate jdbc;
  private final Clock clock;
  private final Masker masker;

  public TaskCosts(DataSource db, Clock clock, Masker masker) {
    this.jdbc = new JdbcTemplate(db);
    this.clock = clock;
    this.masker = masker;
  }

  @Transactional(readOnly = true)
  public Report read(Instant from, Instant to) {
    Instant end = to == null ? clock.instant() : to;
    long endMs = ceilMillis(end);
    Instant start = from == null ? end.minus(Duration.ofDays(1)) : from;
    if (!start.isBefore(end) || Duration.between(start, end).compareTo(Duration.ofDays(93)) > 0) {
      throw ProblemException.unprocessable("Invalid range", "Choose a time range between zero and 93 days.", "/from");
    }

    Map<Issue, TaskGroup> tasks = new LinkedHashMap<>();
    jdbc.query("""
        SELECT r.connection_id, r.scope_key, r.issue_key, r.id, r.issue_summary, s.agent, s.model,
               s.input_tokens, s.cached_tokens, s.written_tokens, s.output_tokens, s.reported_usd, s.estimated_usd
          FROM development_usage_sample s JOIN development_run r ON r.id = s.run_id
         WHERE s.measured_at >= ? AND s.measured_at < ? ORDER BY s.measured_at, r.id, s.sample_id
        """, rs -> {
      Issue issue = new Issue(rs.getString(1), rs.getString(2), rs.getString(3));
      BigDecimal reported = rs.getBigDecimal(12);
      BigDecimal estimated = rs.getBigDecimal(13);
      var totals = new Totals(tokens(rs, 8), tokens(rs, 9), tokens(rs, 10), tokens(rs, 11), reported, estimated,
          reported == null && estimated == null ? 1 : 0);
      tasks.computeIfAbsent(issue, unused -> new TaskGroup()).add(rs.getString(4), rs.getString(5),
          new AgentModel(rs.getString(6), rs.getString(7)), totals);
    }, ceilMillis(start), endMs);
    List<Task> result = new ArrayList<>(tasks.size());
    Map<AgentModel, Totals> allModels = new LinkedHashMap<>();
    tasks.forEach((issue, group) -> {
      group.models.forEach((model, totals) -> allModels.merge(model, totals, Totals::plus));
      String summary = group.summary == null ? null : masker.text(group.summary, new Taint(), MaskPolicy.SECRETS_ONLY).text();
      result.add(new Task(issue.connection, issue.key, summary, group.runId, group.total, ranked(group.models)));
    });
    result.sort(Comparator.comparing(Task::totals, RANK).thenComparing(Task::issueKey).thenComparing(Task::runId));
    return new Report(List.copyOf(result), ranked(allModels));
  }

  private static List<Model> ranked(Map<AgentModel, Totals> totals) {
    return totals.entrySet().stream().map(m -> new Model(m.getKey().agent, m.getKey().model, m.getValue()))
        .sorted(Comparator.comparing(Model::totals, RANK).thenComparing(Model::agent)
            .thenComparing(Model::model, Comparator.nullsLast(Comparator.naturalOrder()))).toList();
  }

  private static BigInteger tokens(ResultSet rs, int column) throws SQLException {
    long count = rs.getLong(column);
    return rs.wasNull() ? null : BigInteger.valueOf(count);
  }

  private static long ceilMillis(Instant instant) {
    try {
      long ms = instant.toEpochMilli();
      return instant.getNano() % 1_000_000 == 0 ? ms : Math.addExact(ms, 1);
    } catch (ArithmeticException e) {
      throw ProblemException.unprocessable("Invalid range", "Choose a time in the supported range.", "/from");
    }
  }
}
