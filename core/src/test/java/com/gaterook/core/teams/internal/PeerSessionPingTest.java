package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.GspSession;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

class PeerSessionPingTest {
  private static final Duration WAIT = Duration.ofSeconds(5);
  private static final String HOST_DTLS = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String RECIPIENT_DTLS = "sha-256 " + "BB:".repeat(31) + "BB";
  private final Wire hostWire = new Wire();
  private final Wire recipientWire = new Wire();
  private final ExecutorService workers = Executors.newVirtualThreadPerTaskExecutor();
  private PeerSession host;
  private PeerSession recipient;

  @BeforeEach
  void open() throws Exception {
    SecureRandom random = new SecureRandom();
    DeviceKey a = DeviceKey.generate(random);
    DeviceKey b = DeviceKey.generate(random);
    host = PeerSession.respond(new Gsp.Params(a, null, "ps_0123456789abcdef", "gr_0123456789abcdef",
        Gsp.Purpose.REMOTE, b.id(), (id, cert) -> b.publicKey(), HOST_DTLS, RECIPIENT_DTLS, random), hostWire,
        (grant, message) -> { throw new AssertionError("A heartbeat reached the request handler"); });
    recipient = PeerSession.initiate(new Gsp.Params(b, null, "ps_0123456789abcdef", "gr_0123456789abcdef",
        Gsp.Purpose.REMOTE, a.id(), (id, cert) -> a.publicKey(), RECIPIENT_DTLS, HOST_DTLS, random), recipientWire);
    hostWire.receive.accept(recipientWire.next());
    recipientWire.receive.accept(hostWire.next());
    hostWire.receive.accept(recipientWire.next());
    hostWire.receive.accept(recipientWire.frame(GspSession.READY));
    recipientWire.receive.accept(hostWire.frame(GspSession.READY));
  }

  @AfterEach
  void close() {
    if (recipient != null) recipient.close();
    if (host != null) host.close();
    workers.shutdownNow();
  }

  @Test
  void bothDevicesCanProbeAtOnceWithTheExistingEmptyControlFrames() throws Exception {
    var a = workers.submit(() -> host.ping(WAIT));
    var b = workers.submit(() -> recipient.ping(WAIT));
    byte[] fromHost = hostWire.frame(GspSession.PING);
    byte[] fromRecipient = recipientWire.frame(GspSession.PING);
    assertThat(fromHost).hasSize(GspSession.HEADER_BYTES + GspSession.TAG_BYTES);
    recipientWire.receive.accept(fromHost);
    hostWire.receive.accept(fromRecipient);
    recipientWire.receive.accept(hostWire.frame(GspSession.PONG));
    assertThat(a.isDone()).isFalse();
    hostWire.receive.accept(recipientWire.frame(GspSession.PONG));
    assertThat(a.get(5, TimeUnit.SECONDS)).isTrue();
    assertThat(b.get(5, TimeUnit.SECONDS)).isTrue();
  }

  @Test
  void aTimedOutPongIsDrainedBeforeTheNextProbe() throws Exception {
    assertThat(recipient.ping(Duration.ofMillis(30))).isFalse();
    hostWire.receive.accept(recipientWire.frame(GspSession.PING));
    assertThat(recipient.ping(Duration.ofMillis(30))).isFalse();
    assertThat(recipientWire.sent).isEmpty();
    recipientWire.receive.accept(hostWire.frame(GspSession.PONG));
    var next = workers.submit(() -> recipient.ping(WAIT));
    hostWire.receive.accept(recipientWire.frame(GspSession.PING));
    assertThat(next.isDone()).isFalse();
    byte[] damaged = hostWire.frame(GspSession.PONG);
    damaged[damaged.length - 1] ^= 1;
    recipientWire.receive.accept(damaged);
    assertThat(next.get(5, TimeUnit.SECONDS)).isFalse();
    assertThat(recipient.closed()).isTrue();
  }

  @Test
  void interruptionRetiresTheProbeAndClosingReleasesAWaitingProbe() throws Exception {
    FutureTask<Boolean> first = new FutureTask<>(() -> {
      boolean acknowledged = recipient.ping(WAIT);
      assertThat(Thread.currentThread().isInterrupted()).isTrue();
      return acknowledged;
    });
    Thread caller = Thread.ofVirtual().start(first);
    hostWire.receive.accept(recipientWire.frame(GspSession.PING));
    caller.interrupt();
    assertThat(first.get(5, TimeUnit.SECONDS)).isFalse();
    assertThat(recipient.ping(Duration.ofMillis(30))).isFalse();
    recipientWire.receive.accept(hostWire.frame(GspSession.PONG));
    var next = workers.submit(() -> recipient.ping(WAIT));
    recipientWire.frame(GspSession.PING);
    recipient.close();
    assertThat(next.get(5, TimeUnit.SECONDS)).isFalse();
  }

  @Test
  void aRekeyDefersRepliesAndDoesNotSendAnExpiredProbeUnderTheNewKeys() throws Exception {
    var keys = (GspSession) ReflectionTestUtils.getField(recipient, "session");
    ReflectionTestUtils.setField(keys, "keysSinceNanos", System.nanoTime() - GspSession.REKEY_AFTER.toNanos());
    var first = workers.submit(() -> host.ping(WAIT));
    recipientWire.receive.accept(hostWire.frame(GspSession.PING));
    hostWire.receive.accept(recipientWire.frame(GspSession.PONG));
    assertThat(first.get(5, TimeUnit.SECONDS)).isTrue();
    byte[] rekey = recipientWire.frame(GspSession.REKEY);

    var second = workers.submit(() -> host.ping(WAIT));
    recipientWire.receive.accept(hostWire.frame(GspSession.PING));
    assertThat(recipient.ping(Duration.ofMillis(30))).isFalse();
    assertThat(recipientWire.sent).isEmpty();
    hostWire.receive.accept(rekey);
    recipientWire.receive.accept(hostWire.frame(GspSession.REKEY_ACK));
    hostWire.receive.accept(recipientWire.frame(GspSession.PONG));
    assertThat(second.get(5, TimeUnit.SECONDS)).isTrue();
    assertThat(recipientWire.sent).isEmpty();
  }

  /** The test delivers each queued frame explicitly, preserving order while controlling loss and latency. */
  private static final class Wire implements PeerLink {
    private final BlockingQueue<byte[]> sent = new LinkedBlockingQueue<>();
    private Consumer<byte[]> receive;

    byte[] next() throws InterruptedException {
      byte[] frame = sent.poll(5, TimeUnit.SECONDS);
      assertThat(frame).as("an outgoing frame").isNotNull();
      return frame;
    }

    byte[] frame(int type) throws InterruptedException {
      byte[] frame = next();
      assertThat((int) frame[0]).isEqualTo(type);
      return frame;
    }

    @Override public void send(byte[] bytes) { sent.add(bytes); }
    @Override public void onReceive(Consumer<byte[]> receiver) { receive = receiver; }
    @Override public void onClose(Consumer<String> closed) {}
    @Override public void close(String reason) {}
  }
}
