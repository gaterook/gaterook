package com.gaterook.core.development;

import com.gaterook.core.development.RunService.MergeMessage;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.ProblemException;
import java.util.concurrent.TimeUnit;

/** The latest snapshot for one approval. A revision is a cursor, so a slow reader cannot miss completion. */
final class MergeInbox {
  private final String id = Ids.next("mq_");
  private long generation;
  private MergeMessage last;

  MergeInbox(long generation) {
    this.generation = generation;
  }

  synchronized void verify(String requestId, long currentGeneration) {
    if (generation != currentGeneration || requestId != null && !id.equals(requestId)) {
      throw ProblemException.conflict("Merge unavailable", "Check this task's current merge request.");
    }
  }

  synchronized void transfer(long previous) {
    verify(null, previous);
    generation++;
  }

  synchronized MergeMessage send(String state, String message, String sha) {
    last = new MergeMessage(id, last == null ? 1 : last.revision() + 1, state, message, sha);
    notifyAll();
    return last;
  }

  synchronized MergeMessage read(long after, boolean wait) {
    if (last == null || after < 0 || after > last.revision()) {
      throw ProblemException.conflict("Merge unavailable", "Read the current merge status first.");
    }
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
    // An agent that polls its own assignment must see what it needs to do, even at the latest cursor.
    while (wait && last.revision() == after && (last.state().equals("queued") || last.state().equals("checking"))) {
      long left = deadline - System.nanoTime();
      if (left <= 0) return new MergeMessage(id, after, "timedOut",
          last.message() + " Wait again with the same revision.", null);
      try {
        TimeUnit.NANOSECONDS.timedWait(this, left);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw ProblemException.conflict("Wait interrupted", "Read the merge status again.");
      }
    }
    return last;
  }
}
