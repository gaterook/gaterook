package com.gaterook.core.development.internal.tracker;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.CreateMeta;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;

/** One core run reads a project's issue types and users once, and a forgotten connection is read again. */
class TicketFieldCacheTest {

  private final TicketFieldCache cache = new TicketFieldCache();

  @Test
  void aProjectIsReadOnceAndAnotherProjectIsItsOwnRead() {
    AtomicInteger loads = new AtomicInteger();
    CreateMeta pay = meta("PAY");
    CreateMeta ord = meta("ORD");
    assertThat(cache.get("tc_1", "PAY", once(loads, pay))).isSameAs(pay);
    assertThat(cache.get("tc_1", "PAY", once(loads, pay))).isSameAs(pay);
    assertThat(cache.get("tc_1", "ORD", once(loads, ord))).isSameAs(ord);
    assertThat(cache.get("tc_2", "PAY", once(loads, pay))).isSameAs(pay);
    assertThat(loads).hasValue(3);
  }

  @Test
  void aFailureIsNotKept() {
    AtomicInteger loads = new AtomicInteger();
    assertThatThrownBy(() -> cache.get("tc_1", "PAY", () -> {
      loads.incrementAndGet();
      throw new IllegalStateException("down");
    })).isInstanceOf(IllegalStateException.class).hasMessage("down");
    CreateMeta pay = meta("PAY");
    assertThat(cache.get("tc_1", "PAY", once(loads, pay))).isSameAs(pay);
    assertThat(loads).hasValue(2);
  }

  @Test
  void callersOfOneProjectShareTheReadAndTheFailure() throws Exception {
    CountDownLatch started = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    AtomicInteger loads = new AtomicInteger();
    Supplier<CreateMeta> slow = () -> {
      loads.incrementAndGet();
      started.countDown();
      await(release);
      throw new IllegalStateException("down");
    };
    ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor();
    try {
      Future<CreateMeta> first = pool.submit(() -> cache.get("tc_1", "PAY", slow));
      assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
      Future<CreateMeta> second = pool.submit(() -> cache.get("tc_1", "PAY", slow));
      release.countDown();
      assertThatThrownBy(() -> first.get(5, TimeUnit.SECONDS)).cause().isInstanceOf(IllegalStateException.class)
          .hasMessage("down");
      assertThatThrownBy(() -> second.get(5, TimeUnit.SECONDS)).cause().isInstanceOf(IllegalStateException.class)
          .hasMessage("down");
      assertThat(loads).hasValue(1);
      CreateMeta pay = meta("PAY");
      assertThat(cache.get("tc_1", "PAY", once(loads, pay))).isSameAs(pay);
      assertThat(loads).hasValue(2);
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void aReadThatFinishesAfterTheConnectionIsForgottenIsNotServedLater() throws Exception {
    CountDownLatch started = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    AtomicInteger loads = new AtomicInteger();
    CreateMeta stale = meta("PAY");
    CreateMeta fresh = meta("PAY");
    ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor();
    try {
      Future<CreateMeta> first = pool.submit(() -> cache.get("tc_1", "PAY", () -> {
        loads.incrementAndGet();
        started.countDown();
        await(release);
        return stale;
      }));
      assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
      cache.forget("tc_1");
      release.countDown();
      assertThat(first.get(5, TimeUnit.SECONDS)).isSameAs(stale);
      assertThat(cache.get("tc_1", "PAY", once(loads, fresh))).isSameAs(fresh);
      assertThat(cache.get("tc_1", "PAY", once(loads, fresh))).isSameAs(fresh);
      assertThat(loads).hasValue(2);
    } finally {
      pool.shutdownNow();
    }
  }

  private static CreateMeta meta(String scope) {
    return new CreateMeta(scope, List.of(new CreateMeta.IssueType("10001", "Task", List.of())),
        List.of(new CreateMeta.Option("ada", "Ada")), List.of());
  }

  private static Supplier<CreateMeta> once(AtomicInteger loads, CreateMeta meta) {
    return () -> {
      loads.incrementAndGet();
      return meta;
    };
  }

  private static void await(CountDownLatch latch) {
    try {
      assertThat(latch.await(5, TimeUnit.SECONDS)).isTrue();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }
}
