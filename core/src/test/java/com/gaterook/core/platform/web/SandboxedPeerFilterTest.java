package com.gaterook.core.platform.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.platform.NativeOs;
import com.gaterook.testfixtures.WindowsKernel;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;

/** Which loopback peers the core refuses on Windows; the native lookups replaced, and checked on Windows. */
class SandboxedPeerFilterTest {

  /** The pid of the core in these tests. */
  private static final long CORE = 1L;

  /** A parent of every process: each test's processes hang on it unless the test says otherwise. */
  private static final long SHELL = 2L;

  /**
   * @param descendants the processes the core started directly; every other process hangs on {@link #SHELL}, a
   *                    medium process that is not the core
   */
  private static SandboxedPeerFilter filter(Map<Integer, Long> pidByClientPort, Map<Long, Integer> levels,
      long... descendants) {
    Map<Long, Long> parents = new java.util.HashMap<>();
    levels.keySet().forEach(pid -> parents.put(pid, SHELL));
    java.util.Arrays.stream(descendants).forEach(pid -> parents.put(pid, CORE));
    return tree(pidByClientPort, levels, parents);
  }

  /** @param parents each process's living parent; a process without an entry has none */
  private static SandboxedPeerFilter tree(Map<Integer, Long> pidByClientPort, Map<Long, Integer> levels,
      Map<Long, Long> parents) {
    Map<Long, Integer> all = new java.util.HashMap<>(levels);
    all.putIfAbsent(CORE, 0x2000);
    all.putIfAbsent(SHELL, 0x2000);
    return new SandboxedPeerFilter(true, new SandboxedPeerFilter.Peers() {
      @Override
      public long pid(Inet4Address client, int serverPort, int clientPort) {
        return pidByClientPort.getOrDefault(clientPort, -1L);
      }

      @Override
      public int level(long pid) {
        return all.getOrDefault(pid, -1);
      }

      @Override
      public java.util.OptionalLong parent(long pid) {
        Long parent = parents.get(pid);
        return parent == null ? java.util.OptionalLong.empty() : java.util.OptionalLong.of(parent);
      }
    }, CORE);
  }

  @Test
  void aLowIntegrityDescendantOfTheCoreIsRefused() {
    SandboxedPeerFilter f = filter(Map.of(50001, 11L), Map.of(11L, 0x1000), 11L);
    assertThat(f.refused("127.0.0.1", 7465, 50001)).isTrue();
  }

  @Test
  void anAppContainerDescendantIsRefusedToo() {
    assertThat(filter(Map.of(50001, 11L), Map.of(11L, 0), 11L).refused("127.0.0.1", 7466, 50001)).isTrue();
  }

  @Test
  void aSandboxedProcessIsRefusedThroughItsSandboxedParents() {
    // The server (13) under its launcher (12) under the bridge that lowered itself (11), which the core started.
    SandboxedPeerFilter f = tree(Map.of(50001, 13L), Map.of(13L, 0x1000, 12L, 0x1000, 11L, 0x1000),
        Map.of(13L, 12L, 12L, 11L, 11L, CORE));
    assertThat(f.refused("127.0.0.1", 7465, 50001)).isTrue();
  }

  /**
   * Windows knows a process's parent only while that parent lives. A sandboxed process whose parent ended can't be
   * traced to the core any more; it is still one a sandbox started, and is refused.
   */
  @Test
  void aSandboxedProcessWhoseParentEndedIsRefused() {
    // Its parent is gone.
    assertThat(tree(Map.of(50001, 13L), Map.of(13L, 0x1000), Map.of()).refused("127.0.0.1", 7465, 50001)).isTrue();
    // Its own parent lives, sandboxed too, and that one's parent is gone.
    assertThat(tree(Map.of(50001, 13L), Map.of(13L, 0x1000, 12L, 0), Map.of(13L, 12L))
        .refused("127.0.0.1", 7466, 50001)).isTrue();
  }

  @Test
  void anotherProgramsSandboxedProcessPassesWhileItsMediumParentLives() {
    // A browser's network process (13) under the browser (20, medium), whose own parent ended long ago.
    assertThat(tree(Map.of(50001, 13L), Map.of(13L, 0, 20L, 0x2000), Map.of(13L, 20L))
        .refused("127.0.0.1", 7465, 50001)).isFalse();
    // The same under a parent whose level can't be read (a system service).
    assertThat(tree(Map.of(50001, 13L), Map.of(13L, 0x1000), Map.of(13L, 30L))
        .refused("127.0.0.1", 7465, 50001)).isFalse();
    // A sandboxed child of a medium process that the core started (a tunnel agent's helper) is the core's.
    assertThat(tree(Map.of(50001, 13L), Map.of(13L, 0x1000, 20L, 0x2000), Map.of(13L, 20L, 20L, CORE))
        .refused("127.0.0.1", 7465, 50001)).isTrue();
  }

  @Test
  void mediumPeersOtherProgramsAndUnknownPeersPass() {
    // The app or a tunnel agent: medium, even when it descends from the core.
    assertThat(filter(Map.of(50001, 12L), Map.of(12L, 0x2000), 12L).refused("127.0.0.1", 7465, 50001)).isFalse();
    // A browser's sandboxed network process: low, but not the core's.
    assertThat(filter(Map.of(50001, 13L), Map.of(13L, 0x1000)).refused("127.0.0.1", 7465, 50001)).isFalse();
    // Not in the table, or its level unreadable.
    assertThat(filter(Map.of(), Map.of(), 14L).refused("127.0.0.1", 7465, 50001)).isFalse();
    assertThat(filter(Map.of(50001, 14L), Map.of(), 14L).refused("127.0.0.1", 7465, 50001)).isFalse();
    // Not a loopback peer at all.
    assertThat(filter(Map.of(50001, 11L), Map.of(11L, 0x1000), 11L).refused("10.0.0.5", 7465, 50001)).isFalse();
  }

  /**
   * A process can bind any address of 127.0.0.0/8 and connect to the core from it, and an address may be written as
   * IPv4-mapped IPv6: each is a loopback peer, looked up by the address it really came from, and refused the same way.
   */
  @Test
  void aSandboxedDescendantIsRefusedFromAnyLoopbackAddress() {
    java.util.List<String> asked = new java.util.ArrayList<>();
    SandboxedPeerFilter f = new SandboxedPeerFilter(true, new SandboxedPeerFilter.Peers() {
      @Override
      public long pid(Inet4Address client, int serverPort, int clientPort) {
        asked.add(client.getHostAddress());
        return 11L;
      }

      @Override
      public int level(long pid) {
        return pid == CORE ? 0x2000 : 0x1000;
      }

      @Override
      public java.util.OptionalLong parent(long pid) {
        return pid == 11L ? java.util.OptionalLong.of(CORE) : java.util.OptionalLong.empty();
      }
    }, CORE);
    for (String address : java.util.List.of("127.0.0.2", "127.255.255.254", "::ffff:127.0.0.9",
        "0:0:0:0:0:ffff:7f00:1")) {
      assertThat(f.refused(address, 7465, 50001)).as(address).isTrue();
    }
    assertThat(asked).containsExactly("127.0.0.2", "127.255.255.254", "127.0.0.9", "127.0.0.1");
    // Not loopback, or no address literal: not judged here, and nothing is looked up for it.
    asked.clear();
    for (String address : java.util.List.of("10.0.0.5", "128.0.0.1", "localhost", "", "::2")) {
      assertThat(f.refused(address, 7465, 50001)).as(address).isFalse();
    }
    assertThat(asked).isEmpty();
  }

  @Test
  void theCoresParentsAreWalkedOnlyForALowPeer() {
    AtomicInteger walks = new AtomicInteger();
    SandboxedPeerFilter f = new SandboxedPeerFilter(true, new SandboxedPeerFilter.Peers() {
      @Override
      public long pid(Inet4Address client, int serverPort, int clientPort) {
        return 12L;
      }

      @Override
      public int level(long pid) {
        return 0x2000;
      }

      @Override
      public java.util.OptionalLong parent(long pid) {
        walks.incrementAndGet();
        return java.util.OptionalLong.of(CORE);
      }
    }, CORE);
    assertThat(f.refused("127.0.0.1", 7465, 50001)).isFalse();
    assertThat(walks).hasValue(0);
  }

  @Test
  @EnabledOnOs(OS.WINDOWS)
  void onWindowsAConnectionFromThisProcessIsFoundAtMediumIntegrity() throws Exception {
    WindowsKernel.require("loopback ownership and medium token integrity (Wine exposes IPv4-mapped IPv6 sockets and high integrity)");
    try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        Socket client = new Socket(InetAddress.getByName("127.0.0.1"), server.getLocalPort());
        Socket accepted = server.accept()) {
      long self = ProcessHandle.current().pid();
      assertThat(NativeOs.loopbackPeer((Inet4Address) client.getLocalAddress(), server.getLocalPort(),
          client.getLocalPort())).isEqualTo(self);
      assertThat(NativeOs.integrityLevel(self)).isEqualTo(0x2000);
      assertThat(new SandboxedPeerFilter().refused("127.0.0.1", server.getLocalPort(), client.getLocalPort()))
          .isFalse();
    }
  }
}
