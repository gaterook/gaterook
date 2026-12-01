package com.gaterook.core.mcp.internal;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.JsonNodeFactory;

/** A client's cancel stops its own call, never a call of another agent that shares its token and request id. */
class InFlightTest {

  private final InFlight inFlight = new InFlight();
  private final InFlight.Key key = InFlight.Key.of("pr_shared", null, JsonNodeFactory.instance.numberNode(5));

  @Test
  void aCancelStopsTheOneCallOfItsKey() {
    AtomicInteger stopped = new AtomicInteger();
    inFlight.started(key, stopped::incrementAndGet);

    assertThat(inFlight.cancel(key)).isTrue();
    assertThat(stopped).hasValue(1);
    assertThat(inFlight.cancel(key)).as("told once").isFalse();
  }

  @Test
  void twoCallsUnderOneKeyAreNotCancelledAndOneEndingLeavesTheOther() {
    AtomicInteger first = new AtomicInteger();
    AtomicInteger second = new AtomicInteger();
    Runnable cancelFirst = first::incrementAndGet;
    Runnable cancelSecond = second::incrementAndGet;
    inFlight.started(key, cancelFirst);
    inFlight.started(key, cancelSecond);

    assertThat(inFlight.cancel(key)).as("whose call it means can't be told").isFalse();
    assertThat(first).hasValue(0);
    assertThat(second).hasValue(0);

    inFlight.done(key, cancelFirst);
    assertThat(inFlight.cancel(key)).isTrue();
    assertThat(second).hasValue(1);
    assertThat(first).hasValue(0);
  }

  @Test
  void aCallThatNeverStartedRemovesNothing() {
    AtomicInteger stopped = new AtomicInteger();
    inFlight.started(key, stopped::incrementAndGet);

    inFlight.done(key, null);
    inFlight.done(key, () -> { });

    assertThat(inFlight.cancel(key)).isTrue();
    assertThat(stopped).hasValue(1);
  }
}
