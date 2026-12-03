package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.platform.EventBus;
import java.time.Clock;
import java.time.Duration;
import java.util.Optional;
import java.util.OptionalLong;
import org.junit.jupiter.api.Test;

/** At most one {@code development.run} per run in 250 ms, the last change always sent, and no text. */
class RunEventsTest {

  @Test
  void changesInAGapAreSentOnceWithTheLatestStateAndOtherRunsAreNotHeldBack() throws Exception {
    EventBus bus = new EventBus(Clock.systemUTC());
    try (RunEvents events = new RunEvents(bus); EventBus.Subscription s = bus.subscribe(OptionalLong.empty())) {
      long start = System.nanoTime();
      events.changed("dr_1", "working", null, 1);
      events.changed("dr_1", "working", "permission", 2);
      events.changed("dr_1", "working", "permission", 3);
      events.changed("dr_2", "idle", null, 9);

      EventBus.GatewayEvent first = s.next(Duration.ofSeconds(1)).orElseThrow();
      EventBus.GatewayEvent other = s.next(Duration.ofSeconds(1)).orElseThrow();
      EventBus.GatewayEvent last = s.next(Duration.ofSeconds(2)).orElseThrow();
      long gap = System.nanoTime() - start;

      assertThat(first.type()).isEqualTo(RunEvents.TYPE);
      assertThat(first.data().propertyNames()).containsExactlyInAnyOrder("runId", "state", "waiting", "seq");
      assertThat(first.data().get("seq").asLong()).isEqualTo(1);
      assertThat(other.data().get("runId").asString()).isEqualTo("dr_2");
      assertThat(last.data().get("runId").asString()).isEqualTo("dr_1");
      assertThat(last.data().get("seq").asLong()).isEqualTo(3);
      assertThat(last.data().get("waiting").asString()).isEqualTo("permission");
      assertThat(Duration.ofNanos(gap)).isGreaterThanOrEqualTo(RunEvents.GAP.minusMillis(10));
      Optional<EventBus.GatewayEvent> more = s.next(Duration.ofMillis(400));
      assertThat(more).isEmpty();

      // A forgotten run still gets its last change out.
      events.changed("dr_1", "stopped", null, 4);
      events.forget("dr_1");
      assertThat(s.next(Duration.ofSeconds(1)).orElseThrow().data().get("state").asString()).isEqualTo("stopped");
    }
  }
}
