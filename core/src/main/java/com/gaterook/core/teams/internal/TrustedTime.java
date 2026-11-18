package com.gaterook.core.teams.internal;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import org.springframework.stereotype.Component;

/**
 * The time a copy's lease is measured against (docs/teams.md §9): the later of the system clock and a floor that
 * counts on by a monotonic count from the latest time it was set: when this core started, or the latest time a source's
 * device signed for this home and that verified here. Turning the clock back extends no lease: a signed time stays
 * behind, and a running core counts on.
 */
@Component
public class TrustedTime {

  private final Clock clock;
  private Instant floor;
  private long floorNanos;

  public TrustedTime(Clock clock) {
    this.clock = clock;
    this.floor = clock.instant();
    this.floorNanos = System.nanoTime();
  }

  /** Now, as a lease is measured. */
  public synchronized Instant now() {
    Instant counted = floor.plus(Duration.ofNanos(System.nanoTime() - floorNanos));
    Instant system = clock.instant();
    return system.isAfter(counted) ? system : counted;
  }

  /** A time a source's device signed and this home verified: now is never before it again. */
  public synchronized void observe(Instant signed) {
    if (signed != null && signed.isAfter(now())) {
      floor = signed;
      floorNanos = System.nanoTime();
    }
  }
}
