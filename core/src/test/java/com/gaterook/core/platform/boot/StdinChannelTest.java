package com.gaterook.core.platform.boot;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Arrays;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

class StdinChannelTest {

  private static final Duration RETRY = Duration.ofMillis(10);

  @Test
  void theFirstLineIsTheBootstrapAndEofIsReportedAfterIt() throws Exception {
    CountDownLatch eof = new CountDownLatch(1);
    PipedOutputStream electron = new PipedOutputStream();
    StdinChannel stdin = StdinChannel.open(new PipedInputStream(electron), eof::countDown);

    electron.write("{\"v\":1}\r\nignored later input\n".getBytes(StandardCharsets.UTF_8));
    electron.flush();
    assertThat(new String(stdin.awaitLine(Duration.ofSeconds(5)), StandardCharsets.UTF_8)).isEqualTo("{\"v\":1}");
    assertThat(eof.await(200, TimeUnit.MILLISECONDS)).as("still running while stdin is open").isFalse();

    electron.close();
    assertThat(eof.await(5, TimeUnit.SECONDS)).as("EOF ends the core").isTrue();
  }

  @Test
  void aReadErrorIsNotEofWhileTheParentRuns() throws Exception {
    CountDownLatch gone = new CountDownLatch(1);
    BrokenStdin electron = new BrokenStdin("{\"v\":1}\n");
    StdinChannel stdin = StdinChannel.open(electron, gone::countDown);

    assertThat(new String(stdin.awaitLine(Duration.ofSeconds(5)), StandardCharsets.UTF_8)).isEqualTo("{\"v\":1}");
    assertThat(gone.await(300, TimeUnit.MILLISECONDS)).as("still running: this test's parent process runs").isFalse();

    electron.end();
    assertThat(gone.await(5, TimeUnit.SECONDS)).as("EOF after the errors still ends the core").isTrue();
  }

  @Test
  void afterAReadErrorTheCoreEndsWithItsParent() throws Exception {
    CountDownLatch gone = new CountDownLatch(1);
    CompletableFuture<Void> parentExit = new CompletableFuture<>();
    StdinChannel stdin = StdinChannel.open(new BrokenStdin("{\"v\":1}\n"),
        Optional.of(new StdinChannel.Parent(4242, parentExit)), RETRY, gone::countDown);

    stdin.awaitLine(Duration.ofSeconds(5));
    assertThat(gone.await(300, TimeUnit.MILLISECONDS)).as("reads keep failing while the parent runs").isFalse();

    parentExit.complete(null);
    assertThat(gone.await(5, TimeUnit.SECONDS)).as("the parent ended").isTrue();
  }

  @Test
  void aReadErrorWithNoParentToWatchEndsTheCore() throws Exception {
    CountDownLatch gone = new CountDownLatch(1);
    StdinChannel stdin = StdinChannel.open(new BrokenStdin("{\"v\":1}\n"), Optional.empty(), RETRY, gone::countDown);

    stdin.awaitLine(Duration.ofSeconds(5));
    assertThat(gone.await(5, TimeUnit.SECONDS)).isTrue();
  }

  @Test
  void theParentIsTheProcessThatStartedThisOne() {
    Optional<StdinChannel.Parent> parent = StdinChannel.Parent.current();

    assertThat(parent.map(StdinChannel.Parent::pid)).isEqualTo(ProcessHandle.current().parent().map(ProcessHandle::pid));
    assertThat(parent.orElseThrow().exit()).as("it runs while this test does").isNotDone();
  }

  @Test
  void noLineInTimeIsBootstrapTimeout() throws Exception {
    PipedOutputStream electron = new PipedOutputStream();
    StdinChannel stdin = StdinChannel.open(new PipedInputStream(electron), () -> {});

    assertThatThrownBy(() -> stdin.awaitLine(Duration.ofMillis(200)))
        .isInstanceOfSatisfying(GatewayStartupException.class,
            e -> assertThat(e.reason()).isEqualTo(StartupReason.BOOTSTRAP_TIMEOUT));
    electron.close();
  }

  @Test
  void eofBeforeTheLineIsInvalid() {
    CountDownLatch eof = new CountDownLatch(1);
    StdinChannel stdin = StdinChannel.open(new ByteArrayInputStream("{\"v\":1".getBytes(StandardCharsets.UTF_8)),
        eof::countDown);

    assertThatThrownBy(() -> stdin.awaitLine(Duration.ofSeconds(5)))
        .isInstanceOfSatisfying(GatewayStartupException.class,
            e -> assertThat(e.reason()).isEqualTo(StartupReason.BOOTSTRAP_INVALID));
    assertThat(eof.getCount()).isZero();
  }

  @Test
  void anEndlessLineIsRefused() {
    byte[] huge = new byte[StdinChannel.MAX_LINE_BYTES + 10];
    Arrays.fill(huge, (byte) 'a');
    StdinChannel stdin = StdinChannel.open(new ByteArrayInputStream(huge), () -> {});

    assertThatThrownBy(() -> stdin.awaitLine(Duration.ofSeconds(5)))
        .isInstanceOfSatisfying(GatewayStartupException.class,
            e -> assertThat(e.reason()).isEqualTo(StartupReason.BOOTSTRAP_INVALID));
  }

  /**
   * stdin whose reads fail after the bootstrap line until it ends, as a socket left in non-blocking mode by another
   * process answers ({@code EAGAIN}).
   */
  private static final class BrokenStdin extends InputStream {

    private final byte[] line;
    private int next;
    private volatile boolean ended;

    BrokenStdin(String line) {
      this.line = line.getBytes(StandardCharsets.UTF_8);
    }

    void end() {
      ended = true;
    }

    @Override
    public int read() throws IOException {
      if (next < line.length) {
        return line[next++] & 0xff;
      }
      if (ended) {
        return -1;
      }
      throw new IOException("Resource temporarily unavailable");
    }

    @Override
    public int read(byte[] b, int off, int len) throws IOException {
      int c = read();
      if (c < 0) {
        return -1;
      }
      b[off] = (byte) c;
      return 1;
    }
  }
}
