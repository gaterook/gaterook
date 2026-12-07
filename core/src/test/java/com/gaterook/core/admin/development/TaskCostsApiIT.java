package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.development.TaskUsageLedger;
import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.development.internal.session.RunItem.ModelUsage;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.testfixtures.TestCore;
import java.time.Instant;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;

class TaskCostsApiIT {
  private static final String PATH = "/api/development/task-costs";

  @Test
  void ranksScopedIssuesBySpendAndCountsOnlyIncrementsWithinTheRange() {
    try (TestCore core = TestCore.start("task-costs")) {
      AdminMvc api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
      assertThat(api.sendUnsigned(HttpMethod.GET, PATH, null).status()).isEqualTo(401);
      assertThat(api.get(PATH + "?from=2026-01-01T00:00:00Z&to=2026-05-01T00:00:00Z").status()).isEqualTo(422);
      assertThat(api.ok(PATH).path("tasks").isEmpty()).isTrue();

      String run = run(core, "tracker-a", "issue-1");
      String resumed = run(core, "tracker-a", "issue-1");
      String sameKey = run(core, "tracker-b", "issue-1");
      TaskUsageLedger meter = core.bean(TaskUsageLedger.class);
      var older = new ModelUsage("model-a", 100L, 50L, 10L, 18L, 1.0);
      var newer = new ModelUsage("model-a", 150L, 70L, 15L, 25L, 1.125);
      meter.record(run, 0, "claude-code", "main", "session", older, true, true);
      assertThat(api.ok(PATH).path("tasks").isEmpty()).as("first observation after upgrade is a baseline").isTrue();
      meter.record(run, 0, "claude-code", "main", "session", newer, true, true);
      meter.record(run, 0, "claude-code", "main", "session", newer, true, true);
      meter.record(run, 0, "claude-code", "main", "session", older, true, true);
      meter.record(run, 0, "claude-code", "stage/plan", "session", older, true, false);
      // A stage and main session using the same provider key are independent. A resumed run keeps its own model.
      var estimate = new ModelUsage("gpt-5.4", 1000L, 400L, null, 100L, null);
      meter.record(resumed, 0, "codex", "main", "turn", estimate, false, false);
      // A sparse replay of a completed request cannot erase its measured tokens, model or saved price.
      meter.record(resumed, 0, "codex", "main", "turn", new ModelUsage(null, null, null, null, 100L, null),
          false, false);
      meter.record(sameKey, 0, "codex", "main", "turn", new ModelUsage(null, 130L, null, null, 2L, null),
          false, false);
      meter.record(run, 1, "codex", "main", "bad", new ModelUsage("model-b", 10L, 12L, null, 3L, 99.0),
          false, false);

      meter.record(sameKey, 0, "claude-code", "main", "turn-a", new ModelUsage("model-a", 20L, 2L, 0L, 1L,
          0.0156), false, false);

      var report = api.ok(PATH);
      var models = report.path("models");
      assertThat(models.size()).isEqualTo(3);
      assertThat(models.get(0).path("model").asString()).isEqualTo("model-a");
      assertThat(models.get(0).at("/totals/inputTokens").asLong()).isEqualTo(170);
      assertThat(models.get(0).at("/totals/reportedUsd").decimalValue()).isEqualByComparingTo("1.1406");
      var tasks = report.path("tasks");
      assertThat(tasks.size()).isEqualTo(2);
      var first = tasks.get(0);
      assertThat(first.path("connectionId").asString()).isEqualTo("tracker-a");
      assertThat(first.path("models").size()).isEqualTo(2);
      var totals = first.path("totals");
      assertThat(totals.path("inputTokens").asLong()).isEqualTo(1150);
      assertThat(totals.path("cachedInputTokens").asLong()).isEqualTo(470);
      assertThat(totals.path("cacheWriteTokens").asLong()).isEqualTo(15);
      assertThat(totals.path("outputTokens").asLong()).isEqualTo(125);
      assertThat(totals.path("reportedUsd").decimalValue()).isEqualByComparingTo("1.125");
      assertThat(totals.path("estimatedUsd").decimalValue()).isEqualByComparingTo("0.0031");
      assertThat(totals.path("unpricedSamples").asLong()).isZero();
      var unknown = tasks.get(1).path("models").get(1);
      assertThat(unknown.path("model").isNull()).isTrue();
      assertThat(unknown.path("totals").path("reportedUsd").isNull()).isTrue();
      assertThat(unknown.path("totals").path("estimatedUsd").isNull()).isTrue();
      assertThat(unknown.path("totals").path("unpricedSamples").asLong()).isEqualTo(1);

      // Move the earlier paid observations outside the range; the in-range counter increment is still separate.
      core.jdbc().update("UPDATE development_usage_sample SET measured_at = ? WHERE reported_usd = '1'",
          Instant.parse("2025-01-01T00:00:00Z").toEpochMilli());
      var ranged = api.ok(PATH).path("tasks").get(0).path("totals");
      assertThat(ranged.path("reportedUsd").decimalValue()).isEqualByComparingTo("0.125");
      assertThat(ranged.path("inputTokens").asLong()).isEqualTo(1050);
    }
  }

  @Test
  void aGapInCacheReportingPreservesBaseCountersAndReestablishesTheCacheBaseline() {
    try (TestCore core = TestCore.start("task-cost-cache-gap")) {
      AdminMvc api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());
      TaskUsageLedger ledger = core.bean(TaskUsageLedger.class);
      String id = run(core, "tracker-a", "issue-2");
      var first = new ModelUsage("gpt-5.4", 100L, 80L, null, 10L, null);
      var gap = new ModelUsage("gpt-5.4", 200L, null, null, 20L, null);
      var restored = new ModelUsage("gpt-5.4", 300L, 210L, null, 30L, null);
      var last = new ModelUsage("gpt-5.4", 400L, 310L, null, 40L, null);
      for (var observation : java.util.List.of(first, gap, first, restored, gap, last, last)) {
        ledger.record(id, 0, "codex", "main", "thread", observation, true, false);
      }
      var totals = api.ok(PATH).at("/tasks/0/totals");
      assertThat(totals.path("inputTokens").asLong()).isEqualTo(400);
      assertThat(totals.path("outputTokens").asLong()).isEqualTo(40);
      assertThat(totals.path("cachedInputTokens").asLong()).isEqualTo(180);
      assertThat(totals.path("unpricedSamples").asLong()).isEqualTo(2);
    }
  }

  private static String run(TestCore core, String connection, String issue) {
    return core.bean(RunRows.class).insert(new DevelopmentRunEntity(connection, "jira", issue, null, "A task",
        "project", "/project", "codex", null, "edit", null, null, "work", "main", "[]", Instant.now())).getId();
  }
}
