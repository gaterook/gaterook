package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.git.Changes;
import com.google.common.base.Ticker;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;

class RunDiffSnapshotsTest {

  @Test
  void snapshotsAreBoundToTheRunAndExpireOrMakeRoomForOtherReviews() {
    var nanos = new AtomicLong();
    var cache = new RunDiffSnapshots(new Ticker() {
      @Override public long read() { return nanos.get(); }
    }, 2200);
    var repo = new RunRepository("repo", "shop", "worktree", "feature", "main", "base");
    var files = List.of(new Changes.File("notes", null, "added", 1, 0, false));
    var entry = List.of(new RunDiffSnapshots.Repository(repo, "base", "tree", files));
    cache.put("run-a", "tree", entry);
    assertThat(cache.get("run-a", "tree")).isEqualTo(entry);
    assertThat(cache.get("run-b", "tree")).isNull();
    cache.put("run-b", "tree", entry);
    assertThat(cache.get("run-a", "tree")).isNull();
    assertThat(cache.get("run-b", "tree")).isEqualTo(entry);
    nanos.addAndGet(Duration.ofMinutes(11).toNanos());
    assertThat(cache.get("run-b", "tree")).isNull();
  }
}
