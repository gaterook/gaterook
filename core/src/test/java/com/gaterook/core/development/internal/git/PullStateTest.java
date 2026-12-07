package com.gaterook.core.development.internal.git;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import java.util.Arrays;
import java.util.List;
import org.junit.jupiter.api.Test;

/** What CI says about a commit, from its check runs and its statuses, as Close follows a pull request. */
class PullStateTest {

  private static List<String> of(String... values) {
    return Arrays.asList(values);
  }

  @Test
  void oneFailureFailsItAndOneStillRunningKeepsItPending() {
    assertThat(PullState.ci(of("success", "failure"), of())).isEqualTo(PullState.FAILED);
    assertThat(PullState.ci(of("SUCCESS", "TIMED_OUT"), of())).isEqualTo(PullState.FAILED);
    assertThat(PullState.ci(of("action_required"), of())).isEqualTo(PullState.FAILED);
    assertThat(PullState.ci(of("startup_failure"), of())).isEqualTo(PullState.FAILED);
    assertThat(PullState.ci(of(), of("success", "error"))).isEqualTo(PullState.FAILED);
    assertThat(PullState.ci(of(), of("FAILURE"))).isEqualTo(PullState.FAILED);
    // A failure decides it even while another check still runs.
    assertThat(PullState.ci(of(null, "failure"), of())).isEqualTo(PullState.FAILED);

    // A check run that hasn't completed has no conclusion yet; a status may be pending or only expected.
    assertThat(PullState.ci(of("success", null), of())).isEqualTo(PullState.PENDING);
    assertThat(PullState.ci(of("success", ""), of())).isEqualTo(PullState.PENDING);
    assertThat(PullState.ci(of("stale"), of())).isEqualTo(PullState.PENDING);
    assertThat(PullState.ci(of(), of("pending"))).isEqualTo(PullState.PENDING);
    assertThat(PullState.ci(of(), of("EXPECTED"))).isEqualTo(PullState.PENDING);
  }

  @Test
  void itPassesWhenEveryCheckDidAndIsNoneWhenNothingReported() {
    assertThat(PullState.ci(of("success", "neutral", "skipped"), of("success"))).isEqualTo(PullState.PASSED);
    assertThat(PullState.ci(of("SUCCESS"), of())).isEqualTo(PullState.PASSED);
    assertThat(PullState.ci(of(), of("success"))).isEqualTo(PullState.PASSED);
    assertThat(PullState.ci(of(), of())).isEqualTo(PullState.NONE);
  }

  @Test
  void aCancelledCheckRunCountsAsNoneAsANewerRunReplacedIt() {
    // A concurrency group on the branch cancels the run on a merge when the next push comes: no failure.
    assertThat(PullState.ci(of("success", "cancelled"), of())).isEqualTo(PullState.PASSED);
    assertThat(PullState.ci(of("CANCELLED"), of())).isEqualTo(PullState.NONE);
    assertThat(PullState.ci(of("cancelled"), of("success"))).isEqualTo(PullState.PASSED);
    assertThat(PullState.ci(of("cancelled", null), of())).isEqualTo(PullState.PENDING);
    assertThat(PullState.ci(of("cancelled", "failure"), of())).isEqualTo(PullState.FAILED);
  }

  @Test
  void itKnowsWhetherThePullRequestIsMergedOrClosed() {
    PullState open = new PullState("https://github.com/acme/shop/pull/42", 42, PullState.OPEN, null, "main", "a1",
        null, PullState.PENDING);
    assertThat(open.merged()).isFalse();
    assertThat(open.closed()).isFalse();
    PullState merged = new PullState(open.url(), 42, PullState.MERGED, Instant.parse("2026-12-06T10:00:00Z"), "main",
        "a1", "m1", PullState.PASSED);
    assertThat(merged.merged()).isTrue();
    assertThat(merged.closed()).isFalse();
    PullState closed = new PullState(open.url(), 42, PullState.CLOSED, null, "main", "a1", null, PullState.NONE);
    assertThat(closed.closed()).isTrue();
  }
}
