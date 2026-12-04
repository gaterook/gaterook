package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

class GrantChangesTest {

  @Test
  void aMarkHoldsOnlyWhileNoChangeIsAtWork() throws Exception {
    GrantChanges changes = new GrantChanges();
    long quiet = changes.mark();
    assertThat(quiet).isNotNegative();
    assertThat(changes.mark()).as("nothing happened in between").isEqualTo(quiet);

    CountDownLatch inside = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    Thread writer = Thread.ofVirtual().start(() -> changes.narrowing(() -> {
      inside.countDown();
      try {
        release.await(10, TimeUnit.SECONDS);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      return null;
    }));
    assertThat(inside.await(10, TimeUnit.SECONDS)).isTrue();
    assertThat(changes.mark()).as("a change is at work").isEqualTo(-1);
    assertThat(changes.writingHere()).as("another thread's change").isFalse();
    release.countDown();
    writer.join(10_000);

    long after = changes.mark();
    assertThat(after).as("quiet again, and not the moment before the change").isNotNegative().isNotEqualTo(quiet);
  }

  @Test
  void theThreadThatChangesReadsItsOwnWork() {
    GrantChanges changes = new GrantChanges();
    changes.narrowing(() -> {
      assertThat(changes.writingHere()).isTrue();
      return changes.narrowing(() -> changes.writingHere());
    });
    assertThat(changes.writingHere()).isFalse();
    assertThat(changes.mark()).isNotNegative();
  }

  @Test
  void aChangeThatFailsStillEnds() {
    GrantChanges changes = new GrantChanges();
    try {
      changes.narrowing(() -> {
        throw new IllegalStateException("the write failed");
      });
    } catch (IllegalStateException expected) {
      // The write's own failure.
    }
    assertThat(changes.mark()).as("no change is left at work").isNotNegative();
    assertThat(changes.writingHere()).isFalse();
  }
}
