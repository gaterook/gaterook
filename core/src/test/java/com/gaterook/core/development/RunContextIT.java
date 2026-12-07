package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.persistence.DevelopmentRunEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemEntity;
import com.gaterook.core.development.internal.persistence.DevelopmentRunItemRepository;
import com.gaterook.core.development.internal.run.RunRows;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.testfixtures.TestCore;
import java.nio.file.Path;
import java.time.Instant;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;

/** Checkpoint eligibility, identity and restoration using the real signed SQLite records. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class RunContextIT {
  private TestCore core;

  @BeforeAll
  void open() {
    core = TestCore.start("run-context");
  }

  @AfterAll
  void close() {
    core.close();
  }

  private RunRows rows() {
    return core.bean(RunRows.class);
  }

  private RunService runs() {
    return core.bean(RunService.class);
  }

  private String newRun() {
    var row = new DevelopmentRunEntity("tc_test", "jira", "ABC-12", null, "Fix the refunds", "ABC",
        core.home().resolve("project").toString(), "codex", "account-one", "edit", "test-model", null,
        "task-branch", "main", "[]", Instant.now());
    row.setState("idle");
    return rows().insert(row).getId();
  }

  private void add(String id, long seq, String kind, String text, Long generation) {
    String payload = TestCore.JSON.createObjectNode().put("text", text).toString();
    var item = new DevelopmentRunItemEntity(id, "item-" + seq, seq, kind, payload, true, Instant.now());
    if (generation != null) rows().signContextItem(item, generation);
    core.bean(DevelopmentRunItemRepository.class).saveAndFlush(item);
  }

  private void threshold(String id, long firstSeq, long generation) {
    // Each of these characters costs one estimated token. Every individual item fits the persisted item limit.
    for (int i = 0; i < 3; i++) add(id, firstSeq + i, "text", "界".repeat(100_000), generation);
  }

  @Test
  void compactsAtTheExactThresholdAndRestoresSavedMemoryWithTheNewerTail() {
    String id = newRun();
    String legacyRequest = "Keep the original import format.";
    add(id, 1, "user", legacyRequest, null);
    add(id, 2, "text", "界".repeat(100_000), 0L);
    add(id, 3, "text", "界".repeat(100_000), 0L);
    add(id, 4, "text", "界".repeat(99_999), 0L);
    assertThat(runs().contextWork(id)).isNull();
    add(id, 5, "text", "界", 0L);
    var first = runs().contextWork(id);
    assertThat(first).isNotNull();
    assertThat(first.throughPosition()).isEqualTo(5);
    assertThat(first.accountId()).isEqualTo("account-one");
    assertThat(first.chunks()).allMatch(c -> c.length() <= ConversationSummaryInput.CHUNK_CHARS);
    assertThat(String.join("", first.chunks())).doesNotContain(legacyRequest);
    assertThat(runs().saveContext(first, "Rounding fixed in the adapter.")).isTrue();
    assertThat(runs().saveContext(first, "A competing outdated summary.")).isFalse();
    assertThat(runs().contextWork(id)).isNull();

    Path home = core.home();
    core.close();
    core = TestCore.reopen(home);
    long tail = rows().maxSeq(id) + 1;
    add(id, tail, "user", "Also cover refunds in euros.", 0L);
    assertThat(runs().switchContext(id).text()).contains("Rounding fixed in the adapter.", legacyRequest,
        "Also cover refunds in euros.")
        .doesNotContain("界", "competing outdated summary");
    assertThat(runs().contextWork(id)).isNull();
    threshold(id, tail + 1, 0);
    assertThat(rows().get(id).getState()).isEqualTo("ready");
    assertThat(runs().contextWork(id)).isNull();
    rows().restart(id, "[]", null, null, null);
    rows().update(id, r -> r.setState("idle"));
    var next = runs().contextWork(id);
    assertThat(next).isNotNull();
    assertThat(next.afterPosition()).isEqualTo(first.throughPosition());
    assertThat(next.memory()).isEqualTo("Rounding fixed in the adapter.");
    assertThat(String.join("", next.chunks())).contains("Also cover refunds in euros.");
    assertThat(runs().saveContext(next, "Both currencies are covered.")).isTrue();
    assertThat(runs().contextWork(id)).isNull();
    assertThat(runs().switchContext(id).text()).contains("Both currencies are covered.")
        .doesNotContain("Rounding fixed in the adapter.");
  }

  @Test
  void aStopInvalidatesPendingWorkAndAnUnsupportedAgentKeepsItsDialogueLocal() {
    String id = newRun();
    threshold(id, 1, 0);
    var pending = runs().contextWork(id);
    assertThat(pending).isNotNull();
    rows().update(id, r -> r.setState("stopped"));
    assertThat(runs().contextWork(id)).isNull();
    assertThat(runs().contextWorkCurrent(pending)).isFalse();
    assertThat(runs().saveContext(pending, "Result returned after the stop")).isFalse();

    rows().restart(id, "[]", "cursor", "another-account", null);
    threshold(id, rows().maxSeq(id) + 1, 1);
    assertThat(runs().contextWork(id)).isNull();
  }

  @Test
  void aNewAgentReceivesOnlyTheReviewedSeedAndItsOwnSignedDialogue() {
    String id = newRun();
    add(id, 1, "user", "Private request for the previous account", 0L);
    threshold(id, 2, 0);
    var stale = runs().contextWork(id);
    assertThat(stale).isNotNull();
    rows().restart(id, "[]", "claude-code", "account-two", "Reviewed task outline");
    assertThat(runs().saveContext(stale, "Old account summary")).isFalse();
    add(id, 6, "user", "An unsigned injected message", null);
    add(id, 7, "thinking", "Private reasoning", 1L);
    add(id, 8, "user", "Current account requirement", 1L);
    threshold(id, 9, 1);
    var work = runs().contextWork(id);
    assertThat(work).isNotNull();
    assertThat(work.agent()).isEqualTo("claude-code");
    assertThat(work.generation()).isEqualTo(1);
    assertThat(work.accountId()).isEqualTo("account-two");
    assertThat(work.memory()).isEqualTo("Reviewed task outline");
    assertThat(String.join("", work.chunks())).contains("Current account requirement")
        .doesNotContain("Private request", "unsigned injected", "Private reasoning");
    assertThat(runs().switchContext(id).text()).contains("Reviewed task outline")
        .doesNotContain("Private request for the previous account");
    rows().update(id, r -> r.setModel("another-model"));
    assertThat(runs().saveContext(work, "Outdated model summary")).isFalse();
  }

  @Test
  void extraReviewTargetsRequireTheCurrentTurnsSignedSuggestions() {
    String id = newRun();
    String payload = """
        {"text":"Refunds are ready for a preview.","reviewActions":[
          {"kind":"test","label":"Run tests","prompt":"Run the refund suite.","target":"ignored"},
          {"kind":"demo","label":"Prepare preview PR","prompt":"Review the preview pull request.","target":"demo"},
          {"kind":"handoff","label":"Review PR","prompt":"Review the changes for release.","target":"stable"}]}
        """;
    var items = core.bean(DevelopmentRunItemRepository.class);
    var item = new DevelopmentRunItemEntity(id, "answer", 1, "text", payload, true, Instant.now());
    items.saveAndFlush(item);
    assertThat(rows().reviewTargets(id)).isEmpty();
    rows().signContextItem(item, 0);
    items.saveAndFlush(item);
    assertThat(rows().reviewTargets(id)).containsExactlyInAnyOrder("demo", "stable");
    core.jdbc().update("update development_run_item set payload = ? where run_id = ? and item_id = ?",
        payload.replace("stable", "other"), id, "answer");
    assertThatThrownBy(() -> rows().reviewTargets(id)).isInstanceOf(ProblemException.class);
    items.saveAndFlush(item);
    rows().signContextItem(item, 1);
    items.saveAndFlush(item);
    assertThatThrownBy(() -> rows().reviewTargets(id)).isInstanceOf(ProblemException.class);
    rows().signContextItem(item, 0);
    items.saveAndFlush(item);
    add(id, 2, "user", "Check a later refund.", 0L);
    assertThat(rows().reviewTargets(id)).isEmpty();
  }

  @Test
  void onlyVerifiedStartFormSkillIdsSurviveCompactionForTheReviewedSwitch() {
    String id = newRun();
    var repository = core.bean(DevelopmentRunItemRepository.class);
    String payload = """
        {"text":"Start the task","selectedSkills":["/ecc:python-testing"]}
        """;
    var first = new DevelopmentRunItemEntity(id, "user-first", 1, "user", payload, true, Instant.now());
    repository.saveAndFlush(first);
    assertThat(runs().switchContext(id).text()).doesNotContain("/ecc:python-testing");
    rows().signContextItem(first, 0);
    repository.saveAndFlush(first);
    threshold(id, 2, 0);
    assertThat(runs().saveContext(runs().contextWork(id), "Checked refunds.")).isTrue();
    assertThat(runs().switchContext(id).text()).contains("/ecc:python-testing", "Checked refunds.");
    core.jdbc().update("update development_run_item set payload = ? where run_id = ? and seq = 1",
        payload.replace("python-testing", "angular-developer"), id);
    assertThatThrownBy(() -> runs().switchContext(id)).isInstanceOf(ProblemException.class);
    rows().restart(id, "[]", "cursor", "another-account", null);
    assertThat(runs().switchContext(id).text()).doesNotContain("/ecc:", "Checked refunds.");
  }

  @Test
  void rejectsTamperedDialogueAndTamperedSavedMemory() {
    String source = newRun();
    threshold(source, 1, 0);
    core.jdbc().update("update development_run_item set payload = ? where run_id = ? and seq = 1",
        "{\"text\":\"Injected dialogue\"}", source);
    // Keep the size prefilter above threshold even after the altered row became small.
    add(source, 4, "text", "界".repeat(100_000), 0L);
    assertThatThrownBy(() -> runs().contextWork(source)).isInstanceOf(ProblemException.class);

    String saved = newRun();
    threshold(saved, 1, 0);
    assertThat(runs().saveContext(runs().contextWork(saved), "Reviewed memory")).isTrue();
    core.jdbc().update("update development_run_memory set summary = ? where run_id = ?", "Injected memory", saved);
    assertThatThrownBy(() -> runs().switchContext(saved)).isInstanceOf(ProblemException.class);
  }
}
