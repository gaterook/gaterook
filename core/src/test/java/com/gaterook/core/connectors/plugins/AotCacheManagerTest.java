package com.gaterook.core.connectors.plugins;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import com.gaterook.core.connectors.plugins.AotCacheManager.Seal;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.HmacKeys;
import com.gaterook.core.platform.RowMac;
import com.gaterook.plugin.protocol.GppJson;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

/**
 * The host's AOT cache is code the JVM takes as it is (ARCHITECTURE.md §7.5), so a host gets one only while the file
 * is, byte for byte, what the core's own training wrote: the seal beside it says so, under the master key's MAC.
 */
class AotCacheManagerTest {

  @TempDir
  Path tmp;

  private GatewayPaths gatewayPaths;
  private PluginPaths paths;
  private Path hostJar;
  private HostRuntimeLocator runtime;
  private AotCacheManager manager;
  /** The master key the core has; {@code null} while it is locked. */
  private final AtomicReference<String> masterKey = new AtomicReference<>("first");

  private final HmacKeys keys = (purpose, data) -> {
    String key = masterKey.get();
    if (key == null) {
      throw new IllegalStateException("GateRook is locked");
    }
    try {
      Mac mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec((key + "/" + purpose.info()).getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
      return mac.doFinal(data);
    } catch (java.security.GeneralSecurityException e) {
      throw new AssertionError(e);
    }
  };

  @BeforeEach
  void setUp() throws Exception {
    gatewayPaths = GatewayPaths.open(tmp.resolve("home"));
    paths = new PluginPaths(gatewayPaths);
    hostJar = Files.writeString(tmp.resolve("plugin-host.jar"), "jar");
    // A core with no JRE to train with: these tests start no process.
    runtime = new HostRuntimeLocator(null, hostJar.toString(), null, true);
    manager = new AotCacheManager(runtime, paths, new RowMac(keys, GppJson.MAPPER), true);
  }

  @AfterEach
  void close() {
    gatewayPaths.close();
  }

  private Path cache() {
    return manager.cachePath(runtime.jreRelease(), hostJar);
  }

  /** What a training run leaves: {@code content} beside the cache's place, then put there as the manager does. */
  private Path built(byte[] content) throws Exception {
    Path cache = cache();
    Path built = Files.write(cache.resolveSibling(cache.getFileName() + ".tmp-1"), content);
    assertThat(manager.install(built, cache)).isTrue();
    assertThat(built).doesNotExist();
    return cache;
  }

  private static byte[] content() {
    byte[] content = new byte[64 * 1024];
    Arrays.fill(content, (byte) 7);
    return content;
  }

  @Test
  void aCacheIsUsedWhileItIsWhatTheTrainingWroteAndDeletedOnceItIsNot() throws Exception {
    Path cache = built(content());
    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).contains(cache);
    assertThat(manager.check(cache)).isEqualTo(Seal.HOLDS);
    assertThat(AotCacheManager.sealOf(cache)).content().matches("[0-9a-f]{64}");
    assertThat(cache.getParent()).isEqualTo(paths.cache());

    // Anything else writes to it: one byte, with its size and its time as they were.
    FileTime written = Files.getLastModifiedTime(cache);
    byte[] changed = content();
    changed[1000] ^= 1;
    Files.write(cache, changed);
    Files.setLastModifiedTime(cache, written);

    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).as("a host gets no cache").isEmpty();
    assertThat(cache).as("and the file is gone, to be built again").doesNotExist();
    assertThat(AotCacheManager.sealOf(cache)).doesNotExist();
  }

  @Test
  void aCacheThatNothingVouchesForIsNotUsed() throws Exception {
    // A file at the cache's name, as an older version left it or as anything else put it there: no seal.
    Path cache = Files.write(cache(), content());
    assertThat(manager.check(cache)).isEqualTo(Seal.BROKEN);
    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).isEmpty();
    assertThat(cache).doesNotExist();

    // The seal of another cache, or of other content, vouches for nothing here.
    Path sealed = built(content());
    byte[] other = content();
    other[0] = 1;
    Files.write(sealed, other);
    assertThat(manager.check(sealed)).isEqualTo(Seal.BROKEN);
    Files.write(sealed, content());
    assertThat(manager.check(sealed)).as("the bytes it was sealed with").isEqualTo(Seal.HOLDS);
    Path elsewhere = sealed.resolveSibling("plugin-host-another.aot");
    Files.copy(sealed, elsewhere);
    Files.copy(AotCacheManager.sealOf(sealed), AotCacheManager.sealOf(elsewhere));
    assertThat(manager.check(elsewhere)).as("a seal names its file").isEqualTo(Seal.BROKEN);
    for (String seal : new String[] {"", "00", "z".repeat(64), "0".repeat(64)}) {
      Files.writeString(AotCacheManager.sealOf(sealed), seal);
      assertThat(manager.check(sealed)).as(seal).isEqualTo(Seal.BROKEN);
    }
  }

  @Test
  @DisabledOnOs(OS.WINDOWS)
  void aLinkWhereTheCacheWouldBeIsNotACache() throws Exception {
    Path target = Files.write(tmp.resolve("elsewhere.aot"), content());
    Files.createSymbolicLink(cache(), target);
    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).isEmpty();
    assertThat(target).exists();
  }

  @Test
  void aSealMadeUnderAnotherMasterKeyDoesNotHold() throws Exception {
    Path cache = built(content());
    masterKey.set("second");
    assertThat(manager.check(cache)).isEqualTo(Seal.BROKEN);
    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).isEmpty();
    assertThat(cache).doesNotExist();
  }

  @Test
  void whileTheCoreIsLockedNoCacheIsUsedAndNoneIsLost() throws Exception {
    Path cache = built(content());
    masterKey.set(null);
    // Nothing can be told without the key: the host starts without the cache, and the file stays for later.
    assertThat(manager.check(cache)).isEqualTo(Seal.UNKNOWN);
    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).isEmpty();
    assertThat(cache).exists();
    assertThat(AotCacheManager.sealOf(cache)).exists();
    // Nor is a new one kept: it couldn't be vouched for.
    Path other = cache.resolveSibling("plugin-host-other.aot");
    Path built = Files.write(other.resolveSibling("other.tmp-1"), content());
    assertThat(manager.install(built, other)).isFalse();
    assertThat(built).doesNotExist();
    assertThat(other).doesNotExist();
    assertThat(AotCacheManager.sealOf(other)).doesNotExist();

    masterKey.set("first");
    assertThat(manager.cacheFor(runtime.jreRelease(), hostJar)).contains(cache);
  }

  @Test
  void withoutAKeyToSealWithOrSwitchedOffThereIsNoCache() throws Exception {
    Path cache = built(content());
    assertThat(new AotCacheManager(runtime, paths, null, true).cacheFor(runtime.jreRelease(), hostJar)).isEmpty();
    assertThat(new AotCacheManager(runtime, paths, new RowMac(keys, GppJson.MAPPER), false)
        .cacheFor(runtime.jreRelease(), hostJar)).isEmpty();
    assertThat(cache).exists();
  }

  /**
   * With the real host and this JVM's JRE: the training run's cache is sealed and used; once the file is changed, the
   * next start gets none, and the cache is built again. Needs {@code plugin-host.jar} ({@code mvn package}).
   */
  @Test
  void aTrainedCacheIsSealedAndBuiltAgainAfterItWasChanged() throws Exception {
    Path jar = Path.of("..", "plugin-host", "target", "plugin-host.jar");
    assumeTrue(Files.isRegularFile(jar), "plugin-host.jar isn't built");
    Path realJar = Files.copy(jar, paths.cache().resolve("plugin-host.jar"));
    HostRuntimeLocator real = new HostRuntimeLocator(null, realJar.toString());
    AotCacheManager trained = new AotCacheManager(real, paths, new RowMac(keys, GppJson.MAPPER), true);
    Path cache = trained.cachePath(real.jreRelease(), realJar);

    trained.trainInBackground();
    await(() -> Files.exists(cache) && trained.check(cache) == Seal.HOLDS);
    assertThat(trained.cacheFor(real.jreRelease(), realJar)).contains(cache);
    long started = System.nanoTime();
    assertThat(trained.check(cache)).isEqualTo(Seal.HOLDS);
    long checkMillis = (System.nanoTime() - started) / 1_000_000;
    assertThat(checkMillis).as("checking " + Files.size(cache) + " bytes before a start").isLessThan(2_000);

    byte[] seal = Files.readAllBytes(AotCacheManager.sealOf(cache));
    try (var file = new java.io.RandomAccessFile(cache.toFile(), "rw")) {
      file.seek(file.length() / 2);
      int at = file.read();
      file.seek(file.length() / 2);
      file.write(at ^ 1);
    }
    assertThat(trained.cacheFor(real.jreRelease(), realJar)).as("the changed cache").isEmpty();
    // Dropped, and trained again in the background: a new file with a seal of its own.
    await(() -> Files.exists(cache) && trained.check(cache) == Seal.HOLDS);
    assertThat(trained.cacheFor(real.jreRelease(), realJar)).contains(cache);
    assertThat(Files.readAllBytes(AotCacheManager.sealOf(cache))).hasSize(seal.length);
  }

  private static void await(java.util.function.BooleanSupplier done) throws InterruptedException {
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(150);
    while (!done.getAsBoolean()) {
      assertThat(System.nanoTime()).as("still waiting after 150 s").isLessThan(deadline);
      Thread.sleep(100);
    }
  }
}
