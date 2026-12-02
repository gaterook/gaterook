package com.gaterook.core.teams.internal;

import java.util.function.Supplier;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * One write transaction for a row and its MAC. A row's MAC covers its version, which is only settled by the flush
 * that writes the row, so the MAC is written by a second statement: both belong to one transaction, or a reader
 * between them (or a crash after the first) would find a row that doesn't verify. A caller that already holds a
 * transaction is joined.
 */
@Component
public class TeamWrites {

  private final TransactionTemplate tx;

  public TeamWrites(PlatformTransactionManager transactions) {
    this.tx = new TransactionTemplate(transactions);
  }

  public <T> T write(Supplier<T> action) {
    return tx.execute(status -> action.get());
  }

  public void run(Runnable action) {
    tx.executeWithoutResult(status -> action.run());
  }
}
