package com.gaterook.core.connectors.plugins;

import com.gaterook.core.platform.CoreBuild;
import com.gaterook.core.platform.RowMac;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The host's AOT cache on the person's machine (report 16 §3.3): after the first install the manager runs
 * {@code java -XX:AOTCacheOutput=… Main --train} in the background, which loads a built-in dummy plugin and makes a few
 * hundred calls, then renames the result into {@code ~/.gaterook/cache/}. The cache's key is the host version, the
 * JRE's runtime version and the SHA-256 of {@code plugin-host.jar}; a host started with a cache whose key still
 * matches is ready about twice as fast, and a cache that doesn't fit is simply not used.
 *
 * <p>A cache is code as much as the JRE and the plugin's JAR are, which are checked before every start: the JVM takes
 * the classes in it as loaded and verified, and checks only that the file fits its own build and class path, not who
 * wrote it. On Linux the host's first stage even reads it before the sandbox applies. So the name alone isn't trusted:
 * beside each cache the manager keeps a seal, the {@link RowMac} of the file's name and the SHA-256 of what its own
 * training run wrote, and before every start the file is hashed again. A cache whose seal doesn't hold (changed or
 * put there by anything else, built by a version that kept no seal, sealed under another master key) is deleted and
 * built again; while the core is locked nothing can be vouched for, and hosts start without a cache.
 */
public final class AotCacheManager {

  private static final Logger log = LoggerFactory.getLogger(AotCacheManager.class);
  /** What the seals are signed as: no table of the database, so no row's MAC is a cache's. */
  private static final String SEALED_AS = "aot-cache";

  /** What a cache's seal says. */
  enum Seal {
    /** The file is what this core's training wrote. */
    HOLDS,
    /** It isn't, or nothing says so. */
    BROKEN,
    /** The core is locked: there is no key to tell with. */
    UNKNOWN
  }

  private final HostRuntimeLocator runtime;
  private final PluginPaths paths;
  private final RowMac rowMac;
  private final AtomicBoolean training = new AtomicBoolean();
  private final boolean enabled;

  /** @param rowMac signs and checks the seals; without one no cache is used */
  public AotCacheManager(HostRuntimeLocator runtime, PluginPaths paths, RowMac rowMac, boolean enabled) {
    this.runtime = runtime;
    this.paths = paths;
    this.rowMac = rowMac;
    this.enabled = enabled && rowMac != null;
  }

  /**
   * The cache file for this host and JRE, if it exists, its key matches and its seal holds. One whose seal is broken
   * is deleted here and built again in the background.
   */
  public Optional<Path> cacheFor(String jreRelease, Path hostJar) {
    if (!enabled) {
      return Optional.empty();
    }
    Path cache = cachePath(jreRelease, hostJar);
    if (cache == null || !Files.isRegularFile(cache, LinkOption.NOFOLLOW_LINKS)) {
      return Optional.empty();
    }
    return switch (check(cache)) {
      case HOLDS -> Optional.of(cache);
      case UNKNOWN -> Optional.empty();
      case BROKEN -> {
        drop(cache);
        trainInBackground();
        yield Optional.empty();
      }
    };
  }

  /** Builds the cache in the background once, unless one already fits. Never fails a caller: a miss just means slower. */
  public void trainInBackground() {
    if (!enabled || !runtime.available()) {
      return;
    }
    Path hostJar = runtime.hostJar().orElse(null);
    if (hostJar == null) {
      return;
    }
    String jre = runtime.jreRelease();
    Path cache = cachePath(jre, hostJar);
    if (cache == null) {
      return;
    }
    if (!training.compareAndSet(false, true)) {
      return;
    }
    Thread.ofVirtual().name("plugin-host-aot-train").start(() -> {
      try {
        // Hashing the file that is there takes a moment: here, not on the thread that starts the core.
        if (Files.exists(cache, LinkOption.NOFOLLOW_LINKS)) {
          if (check(cache) != Seal.BROKEN) {
            return;
          }
          drop(cache);
        }
        if (locked()) {
          // What a training run writes couldn't be sealed: a later start, or the next install, builds it.
          return;
        }
        train(hostJar, cache);
      } catch (RuntimeException e) {
        log.info("The plugin host AOT cache couldn't be built: {}", e.toString());
      } finally {
        training.set(false);
      }
    });
  }

  private void train(Path hostJar, Path cache) {
    Path javaExe = runtime.verifiedJavaExecutable().orElse(null);
    if (javaExe == null) {
      return;
    }
    Path tmp = cache.resolveSibling(cache.getFileName() + ".tmp-" + ProcessHandle.current().pid());
    long started = System.nanoTime();
    ProcessBuilder pb = new ProcessBuilder(javaExe.toString(), "-XX:AOTCacheOutput=" + tmp,
        "-Xlog:disable", "-Xlog:all=warning:stderr", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1",
        "-cp", hostJar.toString(), "com.gaterook.pluginhost.Main", "--train");
    pb.environment().clear();
    pb.environment().put("LANG", "C.UTF-8");
    pb.redirectOutput(ProcessBuilder.Redirect.DISCARD);
    pb.redirectError(ProcessBuilder.Redirect.DISCARD);
    try {
      Process p = pb.start();
      if (!p.waitFor(120, java.util.concurrent.TimeUnit.SECONDS)) {
        p.destroyForcibly();
        log.info("The plugin host AOT training run didn't finish in time");
        return;
      }
      if (p.exitValue() != 0 || !Files.isRegularFile(tmp, LinkOption.NOFOLLOW_LINKS)) {
        Files.deleteIfExists(tmp);
        return;
      }
      if (!install(tmp, cache)) {
        log.info("The plugin host AOT cache isn't kept: GateRook is locked and can't vouch for it yet");
        return;
      }
      log.info("Built the plugin host AOT cache in {} ms: {}", (System.nanoTime() - started) / 1_000_000,
          cache.getFileName());
    } catch (IOException e) {
      log.info("The plugin host AOT training run failed: {}", e.getMessage());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  /**
   * Puts what a training run wrote at {@code built} in place as {@code cache}, sealed: the seal first, so the cache
   * is never there without one. {@code false}, and {@code built} deleted, while the core is locked.
   */
  boolean install(Path built, Path cache) throws IOException {
    byte[] seal;
    try {
      seal = seal(cache, sha256(built, LinkOption.NOFOLLOW_LINKS));
    } catch (IllegalStateException locked) {
      Files.deleteIfExists(built);
      return false;
    }
    Path sealTmp = built.resolveSibling(built.getFileName() + ".seal");
    Files.writeString(sealTmp, HexFormat.of().formatHex(seal), StandardCharsets.US_ASCII);
    Files.move(sealTmp, sealOf(cache), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    Files.move(built, cache, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    return true;
  }

  /** Whether {@code cache} is, byte for byte, what {@link #install} put there under the key the core has now. */
  Seal check(Path cache) {
    Path sealFile = sealOf(cache);
    try {
      if (!Files.isRegularFile(sealFile, LinkOption.NOFOLLOW_LINKS) || Files.size(sealFile) != 64) {
        return Seal.BROKEN;
      }
      byte[] kept = HexFormat.of().parseHex(Files.readString(sealFile, StandardCharsets.US_ASCII));
      String content = sha256(cache, LinkOption.NOFOLLOW_LINKS);
      return MessageDigest.isEqual(seal(cache, content), kept) ? Seal.HOLDS : Seal.BROKEN;
    } catch (IllegalStateException locked) {
      return Seal.UNKNOWN;
    } catch (IOException | IllegalArgumentException e) {
      return Seal.BROKEN;
    }
  }

  /**
   * The MAC that vouches for a cache of that name with that content.
   *
   * @throws IllegalStateException while the core is locked
   */
  private byte[] seal(Path cache, String sha256) {
    return rowMac.sign(SEALED_AS, cache.getFileName().toString(), 0, rowMac.fields().put("sha256", sha256));
  }

  /** Whether the core has no master key now, so nothing can be sealed. */
  private boolean locked() {
    try {
      rowMac.sign(SEALED_AS, "", 0, rowMac.fields());
      return false;
    } catch (IllegalStateException e) {
      return true;
    }
  }

  private void drop(Path cache) {
    // A cache without any seal is what a version before the seals left: expected once, after an update.
    boolean sealed = Files.exists(sealOf(cache), LinkOption.NOFOLLOW_LINKS);
    try {
      Files.deleteIfExists(cache);
      Files.deleteIfExists(sealOf(cache));
      if (sealed) {
        log.warn("The plugin host AOT cache {} isn't what GateRook built (it was changed, or sealed under another "
            + "master key): removed, to be built again", cache.getFileName());
      } else {
        log.info("The plugin host AOT cache {} has no seal: removed, to be built again", cache.getFileName());
      }
    } catch (IOException e) {
      log.warn("The plugin host AOT cache {} isn't what GateRook built and couldn't be removed: {}",
          cache.getFileName(), e.getMessage());
    }
  }

  /** {@code <cache>.seal}, beside the cache. */
  static Path sealOf(Path cache) {
    return cache.resolveSibling(cache.getFileName() + ".seal");
  }

  Path cachePath(String jreRelease, Path hostJar) {
    String sha = sha256OrNull(hostJar);
    if (sha == null) {
      return null;
    }
    String jre = jreRelease == null ? "unknown" : jreRelease.replaceAll("[^A-Za-z0-9._+-]", "_");
    return paths.cache().resolve("plugin-host-" + CoreBuild.VERSION + "-jre" + jre + "-" + sha.substring(0, 8)
        + ".aot");
  }

  private static String sha256OrNull(Path file) {
    try {
      return sha256(file);
    } catch (IOException e) {
      return null;
    }
  }

  /** The SHA-256 of {@code file}; with {@code NOFOLLOW_LINKS}, of the file itself and never of where a link leads. */
  private static String sha256(Path file, LinkOption... links) throws IOException {
    try {
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      try (InputStream in = new DigestInputStream(Files.newInputStream(file, links), digest)) {
        in.transferTo(java.io.OutputStream.nullOutputStream());
      }
      return HexFormat.of().formatHex(digest.digest());
    } catch (NoSuchAlgorithmException e) {
      throw new IOException(e);
    }
  }
}
