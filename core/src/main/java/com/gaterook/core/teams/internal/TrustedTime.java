package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.HmacKeys;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Statements;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * The time a copy's lease is measured against (docs/teams.md §9). Its reference is the later of the system clock and
 * a floor that counts on by a monotonic count: the latest trusted time this home wrote down (a file beside the
 * database, under the master key's MAC, which restoring the database doesn't take back), or the system time when this
 * core started. A time a source's device signed and this home verified raises it, but never more than the clock
 * difference statements are allowed ahead of the reference itself, so no source can push it forward by sending
 * statement after statement. Turning the clock back, or restarting with it turned back, extends no lease.
 */
@Component
public class TrustedTime {

  private static final Logger log = LoggerFactory.getLogger(TrustedTime.class);
  private static final byte[] LABEL = "gaterook.team-time.v1".getBytes(StandardCharsets.US_ASCII);
  static final String FILE = "team-time";

  private final Clock clock;
  private final Path file;
  private final HmacKeys keys;
  /** The floor that counts on from when it was set, and the count it was set at. */
  private Instant floor;
  private long floorNanos;
  /** The highest signed time taken, bounded by the reference when it was taken. */
  private Instant observed = Instant.EPOCH;
  private boolean loaded;

  public TrustedTime(Clock clock, GatewayPaths paths, HmacKeys keys) {
    this.clock = clock;
    this.file = paths == null ? null : paths.home().resolve(FILE);
    this.keys = keys;
    this.floor = clock.instant();
    this.floorNanos = System.nanoTime();
  }

  /** The reference: what signed times are checked against, and what nothing a peer sends can move. */
  public synchronized Instant reference() {
    load();
    Instant counted = floor.plus(Duration.ofNanos(System.nanoTime() - floorNanos));
    Instant system = clock.instant();
    return system.isAfter(counted) ? system : counted;
  }

  /** Now, as a lease is measured: the reference, or the latest signed time taken when that is later. */
  public synchronized Instant now() {
    Instant reference = reference();
    return observed.isAfter(reference) ? observed : reference;
  }

  /**
   * A time a source's device signed and this home verified: now is never before it again. It counts at most the
   * allowed clock difference ahead of the reference.
   */
  public synchronized void observe(Instant signed) {
    if (signed == null) {
      return;
    }
    Instant limit = reference().plus(Statements.CLOCK_SKEW);
    Instant taken = signed.isAfter(limit) ? limit : signed;
    if (taken.isAfter(observed)) {
      observed = taken;
    }
  }

  /** Writes now down, so a restart with the clock turned back starts from it. */
  public void persist() {
    Instant now = now();
    if (file == null) {
      return;
    }
    try {
      String seconds = Long.toString(now.getEpochSecond());
      String line = seconds + " " + B64.encode(mac(seconds)) + "\n";
      Path tmp = file.resolveSibling(FILE + ".tmp");
      Files.writeString(tmp, line, StandardCharsets.US_ASCII);
      GatewayPaths.ownerOnlyFile(tmp);
      Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    } catch (IOException | RuntimeException e) {
      log.debug("Trusted time wasn't written down: {}", e.toString());
    }
  }

  /** The floor from the file written last, once the master key is there; a file that doesn't verify counts as none. */
  private void load() {
    if (loaded || file == null) {
      return;
    }
    try {
      if (Files.exists(file)) {
        String[] parts = Files.readString(file, StandardCharsets.US_ASCII).strip().split(" ");
        if (parts.length == 2 && parts[0].matches("[0-9]{1,12}")
            && MessageDigest.isEqual(mac(parts[0]), B64.decode(parts[1], 64, "The trusted time"))) {
          Instant written = Instant.ofEpochSecond(Long.parseLong(parts[0]));
          Instant counted = floor.plus(Duration.ofNanos(System.nanoTime() - floorNanos));
          if (written.isAfter(counted)) {
            floor = written;
            floorNanos = System.nanoTime();
          }
        } else {
          log.warn("The trusted time written down was changed outside GateRook; it counts for nothing");
        }
      }
      loaded = true;
    } catch (IOException e) {
      loaded = true;
    } catch (RuntimeException e) {
      // The master key isn't there yet: the system clock and the count since start hold until it is.
    }
  }

  private byte[] mac(String seconds) {
    return keys.mac(HmacKeys.Purpose.TEAM_SEAL, concat(LABEL, seconds.getBytes(StandardCharsets.US_ASCII)));
  }

  private static byte[] concat(byte[] a, byte[] b) {
    byte[] out = new byte[a.length + b.length];
    System.arraycopy(a, 0, out, 0, a.length);
    System.arraycopy(b, 0, out, a.length, b.length);
    return out;
  }
}
