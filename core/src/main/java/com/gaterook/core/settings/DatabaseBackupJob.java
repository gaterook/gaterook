package com.gaterook.core.settings;

import com.gaterook.core.platform.GatewayDatabase;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Clock;
import java.time.DayOfWeek;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.temporal.TemporalAdjusters;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationListener;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The weekly copy of the gateway database. Every Sunday at 03:00 local time, and once shortly after a start when the
 * newest copy is at least seven days old (or there is none), it writes
 * {@code backups/gateway-YYYY-MM-DD.db} with {@code VACUUM INTO}; "Back up now" writes
 * {@code gateway-YYYY-MM-DD-HHmm.db} there or to a file the person chose. After every copy the folder keeps the newest
 * seven {@code gateway-*.db} and the newest three copies made before migrations ({@code pre-migration-*.db}); the
 * clients' config backups in subfolders are never touched.
 *
 * <p>The copies hold secrets only encrypted and never the master key (kept apart, §9). One copy runs at a time; the
 * schedule lives on one parked virtual thread.
 */
public class DatabaseBackupJob implements ApplicationListener<ApplicationReadyEvent>, DisposableBean {

  private static final Logger log = LoggerFactory.getLogger(DatabaseBackupJob.class);

  /** Copies the folder keeps. */
  public static final int KEEP = 7;

  /** When the weekly copy runs, local time. */
  public static final LocalTime AT = LocalTime.of(3, 0);
  public static final DayOfWeek ON = DayOfWeek.SUNDAY;

  /** How old the newest copy may be at a start before a catch-up copy is made. */
  public static final Duration CATCH_UP_AFTER = Duration.ofDays(7);

  /** Copies this job writes and prunes: automatic ({@code gateway-2026-10-25.db}) and Back up now ({@code …-1430.db}). */
  static final Pattern COPY = Pattern.compile("gateway-\\d{4}-\\d{2}-\\d{2}(-\\d{4,6})?(-\\d+)?\\.db");

  /** Copies before migrations the folder keeps: each holds the whole database, so only the last few upgrades. */
  public static final int KEEP_PRE_MIGRATION = 3;

  /** The copies a start writes before it migrates ({@code pre-migration-108.db}, {@code …-108-1767225600000.db}). */
  static final Pattern PRE_MIGRATION = Pattern.compile("pre-migration-[0-9A-Za-z._]+(-\\d+)?\\.db");

  private static final DateTimeFormatter DAY = DateTimeFormatter.ofPattern("yyyy-MM-dd");
  private static final DateTimeFormatter MINUTE = DateTimeFormatter.ofPattern("yyyy-MM-dd-HHmm");

  /**
   * One copy.
   *
   * @param path where it is, {@code file} its name
   */
  public record Copy(String path, String file, Instant at, long sizeBytes) {}

  /**
   * Settings › Backup ({@code GET /api/backup}).
   *
   * @param daily whether automatic backups are enabled; the legacy API name is retained for compatibility
   * @param lastError why the last attempt failed, or {@code null} when it succeeded
   */
  public record Status(boolean daily, String at, Instant lastBackupAt, String lastFile, String folder, int keep,
      String lastError, Instant lastAttemptAt, Instant nextRunAt) {}

  private final GatewayDatabase database;
  private final Path folder;
  private final BooleanSupplier enabled;
  private final Supplier<Optional<JsonNode>> loadState;
  private final Consumer<ObjectNode> saveState;
  private final Clock clock;
  private final ZoneId zone;
  private final Duration catchUpDelay;
  private final ReentrantLock running = new ReentrantLock();
  private ScheduledExecutorService executor;
  private volatile Instant nextRunAt;

  /**
   * @param enabled      whether the weekly copy is on (Settings › Backup)
   * @param loadState    the last attempt as stored, {@code saveState} stores it
   * @param catchUpDelay how long after the start the catch-up copy waits, so that the start itself stays fast
   */
  public DatabaseBackupJob(GatewayDatabase database, Path folder, BooleanSupplier enabled,
      Supplier<Optional<JsonNode>> loadState, Consumer<ObjectNode> saveState, Clock clock, ZoneId zone,
      Duration catchUpDelay) {
    this.database = Objects.requireNonNull(database, "database");
    this.folder = Objects.requireNonNull(folder, "folder");
    this.enabled = Objects.requireNonNull(enabled, "enabled");
    this.loadState = Objects.requireNonNull(loadState, "loadState");
    this.saveState = Objects.requireNonNull(saveState, "saveState");
    this.clock = Objects.requireNonNull(clock, "clock");
    this.zone = Objects.requireNonNull(zone, "zone");
    this.catchUpDelay = Objects.requireNonNull(catchUpDelay, "catchUpDelay");
  }

  // ── Schedule ────────────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public synchronized void onApplicationEvent(ApplicationReadyEvent event) {
    if (executor != null) {
      return;
    }
    ScheduledThreadPoolExecutor scheduler = new ScheduledThreadPoolExecutor(1,
        Thread.ofVirtual().name("database-backup").factory());
    // The next Sunday at 03:00 may be days away: a stop must not wait for it.
    scheduler.setExecuteExistingDelayedTasksAfterShutdownPolicy(false);
    executor = scheduler;
    executor.schedule(this::catchUpQuietly, catchUpDelay.toMillis(), TimeUnit.MILLISECONDS);
    scheduleNext();
  }

  /** The next Sunday at 03:00 local time strictly after {@code now}. */
  Instant nextRun(Instant now) {
    ZonedDateTime local = now.atZone(zone);
    LocalDate sunday = local.toLocalDate().with(TemporalAdjusters.nextOrSame(ON));
    ZonedDateTime candidate = sunday.atTime(AT).atZone(zone);
    if (!candidate.toInstant().isAfter(now)) {
      candidate = sunday.plusWeeks(1).atTime(AT).atZone(zone);
    }
    return candidate.toInstant();
  }

  private synchronized void scheduleNext() {
    if (executor == null || executor.isShutdown()) {
      return;
    }
    Instant next = nextRun(clock.instant());
    nextRunAt = next;
    // Planned again after each run rather than at a fixed rate: daylight saving time moves 03:00.
    executor.schedule(() -> {
      try {
        weeklyQuietly();
      } finally {
        scheduleNext();
      }
    }, Math.max(0, Duration.between(clock.instant(), next).toMillis()), TimeUnit.MILLISECONDS);
  }

  private void catchUpQuietly() {
    try {
      // A start may just have written a copy before migrating: kept to the newest few even with the weekly copy off.
      removeBeyond(copies(PRE_MIGRATION), KEEP_PRE_MIGRATION, new ArrayList<>());
      catchUp();
    } catch (RuntimeException e) {
      log.warn("Catch-up backup of the database failed: {}", e.getMessage());
    }
  }

  private void weeklyQuietly() {
    try {
      if (enabled.getAsBoolean()) {
        automaticCopy();
      }
    } catch (RuntimeException e) {
      log.warn("Weekly backup of the database failed: {}", e.getMessage());
    }
  }

  // ── Copies ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The copy a start owes when the computer was off: made when the weekly copy is on and the newest copy is
   * at least {@link #CATCH_UP_AFTER} old (or there is none).
   */
  public Optional<Copy> catchUp() {
    if (!enabled.getAsBoolean()) {
      return Optional.empty();
    }
    Optional<Instant> newest = copies().stream().findFirst().map(DatabaseBackupJob::modified);
    if (newest.isPresent() && newest.get().isAfter(clock.instant().minus(CATCH_UP_AFTER))) {
      return Optional.empty();
    }
    return automaticCopy();
  }

  /** The scheduled or catch-up copy, unless one was made today already. */
  Optional<Copy> automaticCopy() {
    Path target = folder.resolve("gateway-" + DAY.format(LocalDate.ofInstant(clock.instant(), zone)) + ".db");
    if (Files.exists(target)) {
      return Optional.empty();
    }
    return Optional.of(write(target, true));
  }

  /**
   * "Back up now": into the backup folder, or over the file the person chose in a save dialog ({@code null}: the
   * folder). A copy in the folder counts towards the seven kept.
   */
  public Copy now(Path chosen) {
    if (chosen != null) {
      return write(chosen, false);
    }
    String base = "gateway-" + MINUTE.format(clock.instant().atZone(zone));
    Path target = folder.resolve(base + ".db");
    for (int i = 2; Files.exists(target); i++) {
      target = folder.resolve(base + "-" + i + ".db");
    }
    return write(target, true);
  }

  private Copy write(Path target, boolean inFolder) {
    running.lock();
    Instant started = clock.instant();
    try {
      if (inFolder) {
        Files.createDirectories(folder);
        database.backupInto(target);
      } else {
        database.backupOver(target);
      }
      Copy copy = new Copy(target.toAbsolutePath().toString(), target.getFileName().toString(), started,
          Files.size(target));
      record(started, copy, null);
      log.info("Database backed up to {} ({} bytes)", copy.path(), copy.sizeBytes());
      if (inFolder) {
        prune();
      }
      return copy;
    } catch (IOException e) {
      record(started, null, e.getMessage());
      throw new UncheckedIOException("Can't back up the database to " + target + ": " + e.getMessage(), e);
    } finally {
      running.unlock();
    }
  }

  /**
   * Keeps the newest {@link #KEEP} copies of this job and the newest {@link #KEEP_PRE_MIGRATION} copies made before
   * migrations; nothing else in the folder is touched.
   */
  public List<Path> prune() {
    List<Path> removed = new ArrayList<>();
    removeBeyond(copies(COPY), KEEP, removed);
    removeBeyond(copies(PRE_MIGRATION), KEEP_PRE_MIGRATION, removed);
    return removed;
  }

  private static void removeBeyond(List<Path> copies, int keep, List<Path> removed) {
    for (Path old : copies.subList(Math.min(keep, copies.size()), copies.size())) {
      try {
        Files.deleteIfExists(old);
        removed.add(old);
      } catch (IOException e) {
        log.warn("Can't remove the old database copy {}: {}", old, e.getMessage());
      }
    }
  }

  /** This job's copies in the folder, newest first (by time written, then name). */
  List<Path> copies() {
    return copies(COPY);
  }

  private List<Path> copies(Pattern names) {
    if (!Files.isDirectory(folder)) {
      return List.of();
    }
    List<Path> out = new ArrayList<>();
    try (DirectoryStream<Path> entries = Files.newDirectoryStream(folder)) {
      for (Path p : entries) {
        if (Files.isRegularFile(p, java.nio.file.LinkOption.NOFOLLOW_LINKS)
            && names.matcher(p.getFileName().toString()).matches()) {
          out.add(p);
        }
      }
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
    out.sort(Comparator.comparing(DatabaseBackupJob::modified).reversed()
        .thenComparing(Comparator.comparing((Path p) -> p.getFileName().toString()).reversed()));
    return out;
  }

  private static Instant modified(Path p) {
    try {
      FileTime t = Files.getLastModifiedTime(p);
      return t.toInstant();
    } catch (IOException e) {
      return Instant.EPOCH;
    }
  }

  // ── State ───────────────────────────────────────────────────────────────────────────────────────────────────

  public Status status() {
    JsonNode state = loadState.get().orElse(JsonNodeFactory.instance.objectNode());
    Instant lastAt = instant(state.path("lastBackupAt"));
    String lastFile = state.path("lastFile").isString() ? state.get("lastFile").asString() : null;
    if (lastAt == null) {
      // A copy from before this state existed (or made by an older core): the folder knows.
      Optional<Path> newest = copies().stream().findFirst();
      lastAt = newest.map(DatabaseBackupJob::modified).orElse(null);
      lastFile = newest.map(p -> p.getFileName().toString()).orElse(null);
    }
    return new Status(enabled.getAsBoolean(), AT.toString(), lastAt, lastFile, folder.toAbsolutePath().toString(), KEEP,
        state.path("lastError").isString() ? state.get("lastError").asString() : null,
        instant(state.path("lastAttemptAt")), nextRunAt);
  }

  private void record(Instant attemptAt, Copy copy, String error) {
    JsonNode previous = loadState.get().orElse(JsonNodeFactory.instance.objectNode());
    ObjectNode state = JsonNodeFactory.instance.objectNode();
    state.put("lastAttemptAt", attemptAt.toString());
    if (copy != null) {
      state.put("lastBackupAt", copy.at().toString());
      state.put("lastFile", copy.file());
    } else {
      state.set("lastBackupAt", previous.path("lastBackupAt").isString() ? previous.get("lastBackupAt") : null);
      state.set("lastFile", previous.path("lastFile").isString() ? previous.get("lastFile") : null);
      state.put("lastError", error == null ? "The copy failed." : error);
    }
    try {
      saveState.accept(state);
    } catch (RuntimeException e) {
      // The copy itself is what matters; the folder still tells when the last one was made.
      log.warn("Can't record the database backup: {}", e.getMessage());
    }
  }

  private static Instant instant(JsonNode node) {
    if (node == null || !node.isString()) {
      return null;
    }
    try {
      return Instant.parse(node.asString());
    } catch (RuntimeException e) {
      return null;
    }
  }

  @Override
  public synchronized void destroy() throws InterruptedException {
    if (executor == null) {
      return;
    }
    // A copy in progress finishes (it is a read transaction plus a file); the next one is cancelled.
    executor.shutdown();
    if (!executor.awaitTermination(30, TimeUnit.SECONDS)) {
      executor.shutdownNow();
    }
    executor = null;
  }
}
