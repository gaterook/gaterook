package com.gaterook.core.teams.internal;

import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Lets the grant gate see every change that takes access away as a whole (docs/teams.md §7, §9). The gate reads
 * several rows; a revocation, a pause or a closed window that commits between two of those reads could otherwise be
 * missed by that one evaluation. A writer announces such a change before it writes and when it is committed, and the
 * gate takes an answer only when no writer was at work from its first read to its last.
 */
@Component
public class GrantChanges {

  private final AtomicInteger writing = new AtomicInteger();
  private final AtomicLong changes = new AtomicLong();
  /** How many changes this thread is in the middle of: it reads its own work without waiting for itself. */
  private final ThreadLocal<int[]> here = ThreadLocal.withInitial(() -> new int[1]);

  /**
   * Runs a change that takes access away: revoking, pausing, closing access, a stricter setting. Inside a caller's
   * transaction the change counts as at work until that transaction ends, since it is visible only then.
   */
  public <T> T narrowing(Supplier<T> write) {
    writing.incrementAndGet();
    here.get()[0]++;
    boolean deferred = false;
    try {
      T out = write.get();
      if (TransactionSynchronizationManager.isActualTransactionActive()
          && TransactionSynchronizationManager.isSynchronizationActive()) {
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
          @Override
          public void afterCompletion(int status) {
            done();
          }
        });
        deferred = true;
      }
      return out;
    } finally {
      if (!deferred) {
        done();
      }
    }
  }

  private void done() {
    here.get()[0]--;
    changes.incrementAndGet();
    writing.decrementAndGet();
  }

  /** Whether the calling thread is in the middle of a change of its own. */
  boolean writingHere() {
    return here.get()[0] > 0;
  }

  /**
   * A mark of this moment, or {@code -1} while a change is at work. Two equal marks, neither {@code -1}, mean that no
   * change was at work at any time between them.
   */
  long mark() {
    long before = changes.get();
    if (writing.get() != 0) {
      return -1;
    }
    // A writer that started and finished between the two reads above moved the count: this mark is then no moment
    // without a writer, and the caller compares against the count read first.
    return changes.get() == before ? before : -1;
  }
}
