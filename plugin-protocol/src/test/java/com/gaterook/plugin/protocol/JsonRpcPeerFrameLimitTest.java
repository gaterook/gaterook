package com.gaterook.plugin.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.plugin.protocol.host.WireSecret;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A frame over the limit on its way out (report 16 §4.2). The reader at the other end ends the conversation at such a
 * frame, and with it every call in flight, so the sender refuses it instead: an answer becomes an error for its
 * request, a request fails for its caller, a notification is dropped, and the conversation goes on.
 */
class JsonRpcPeerFrameLimitTest {

  private static final int LIMIT = 4_096;
  private static final String LARGE = "x".repeat(2 * LIMIT);

  private final MemoryPipe coreToHost = new MemoryPipe();
  private final MemoryPipe hostToCore = new MemoryPipe();
  private JsonRpcPeer core;
  private JsonRpcPeer host;

  @AfterEach
  void close() {
    if (core != null) {
      core.close();
    }
    if (host != null) {
      host.close();
    }
  }

  private void start(JsonRpcPeer.Handler coreHandler, JsonRpcPeer.Handler hostHandler) {
    core = new JsonRpcPeer(hostToCore.in(), coreToHost.out(), coreHandler,
        JsonRpcPeer.Options.defaults().name("core").maxFrameBytes(LIMIT)).start();
    host = new JsonRpcPeer(coreToHost.in(), hostToCore.out(), hostHandler,
        JsonRpcPeer.Options.defaults().name("host").hostIds(true).maxFrameBytes(LIMIT)).start();
  }

  private static ObjectNode obj(String key, String value) {
    ObjectNode o = GppJson.object();
    o.put(key, value);
    return o;
  }

  private static void await(CountDownLatch latch) {
    try {
      latch.await();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  @Test
  void anAnswerOverTheLimitBecomesAnErrorAndTheOtherCallsGoOn() throws Exception {
    CountDownLatch release = new CountDownLatch(1);
    start((m, p, c) -> null, (m, p, c) -> switch (m) {
      case "slow" -> {
        await(release);
        yield obj("text", "done");
      }
      case "big" -> obj("text", LARGE);
      default -> obj("text", "ok");
    });
    JsonRpcPeer.Call<JsonNode> slow = core.request("slow", null);

    assertThatThrownBy(() -> core.request("big", null).get(Duration.ofSeconds(5)))
        .isInstanceOfSatisfying(RpcException.class, e -> {
          assertThat(e.code()).isEqualTo(Gpp.INTERNAL_ERROR);
          assertThat(e.getMessage()).contains("The answer to big").contains(LIMIT + " bytes");
        });

    // The call that was in flight still gets its answer, and the conversation takes new ones.
    release.countDown();
    assertThat(slow.get(Duration.ofSeconds(5)).path("text").asString()).isEqualTo("done");
    assertThat(core.request("small", null).get(Duration.ofSeconds(5)).path("text").asString()).isEqualTo("ok");
    assertThat(core.closed()).isNotDone();
  }

  @Test
  void aSecretOverTheLimitIsAnErrorTooAndTheSendersCopyIsStillZeroed() {
    char[] value = LARGE.toCharArray();
    start((m, p, c) -> SecretWire.text(value, "v1", null), (m, p, c) -> null);

    JsonRpcPeer.Call<WireSecret> call = host.request(Gpp.SECRETS_GET, obj("field", "/keystore"),
        SecretWire.secretDecoder());

    assertThatThrownBy(() -> call.get(Duration.ofSeconds(5)))
        .isInstanceOfSatisfying(RpcException.class, e -> assertThat(e.code()).isEqualTo(Gpp.INTERNAL_ERROR));
    assertThat(new String(value)).isEqualTo("\0".repeat(value.length));
  }

  @Test
  void aRequestOverTheLimitFailsForItsCallerAndIsNotSent() throws Exception {
    start((m, p, c) -> null, (m, p, c) -> obj("echo", p.path("v").asString()));

    JsonRpcPeer.Call<JsonNode> call = core.request("x", obj("v", LARGE));

    assertThatThrownBy(() -> call.get(Duration.ofSeconds(2)))
        .isInstanceOfSatisfying(RpcException.class, e -> {
          assertThat(e.code()).isEqualTo(Gpp.INVALID_PARAMS);
          assertThat(e.getMessage()).contains("The request x").contains(LIMIT + " bytes").contains("wasn't sent");
        });
    assertThat(core.pending()).isZero();
    // The other side never saw it: its reader goes on.
    assertThat(core.request("x", obj("v", "1")).get(Duration.ofSeconds(5)).path("echo").asString()).isEqualTo("1");
    assertThat(host.closed()).isNotDone();
  }

  @Test
  void aNotificationOverTheLimitIsDroppedAndTheConversationGoesOn() throws Exception {
    List<String> seen = new CopyOnWriteArrayList<>();
    start((m, p, c) -> null, new JsonRpcPeer.Handler() {
      @Override
      public Object handle(String method, JsonNode params, JsonRpcPeer.Incoming call) {
        return obj("text", "ok");
      }

      @Override
      public void notification(String method, JsonNode params) {
        seen.add(params.path("n").asString());
      }
    });

    core.notify("host/log", obj("n", LARGE));
    core.notify("host/log", obj("n", "after"));

    assertThat(core.request("x", null).get(Duration.ofSeconds(5)).path("text").asString()).isEqualTo("ok");
    assertThat(seen).containsExactly("after");
  }

  @Test
  void anErrorOverTheLimitKeepsItsCodeAndTheStartOfItsMessage() {
    start((m, p, c) -> null, (m, p, c) -> {
      if (m.equals("refused")) {
        throw new RpcException(Gpp.CONNECTOR_ERROR, LARGE, obj("kind", "DENIED"));
      }
      throw new IllegalStateException(LARGE);
    });

    assertThatThrownBy(() -> core.request("refused", null).get(Duration.ofSeconds(5)))
        .isInstanceOfSatisfying(RpcException.class, e -> {
          assertThat(e.code()).isEqualTo(Gpp.CONNECTOR_ERROR);
          assertThat(e.getMessage()).startsWith("xxxxxxxx").hasSizeLessThan(LIMIT);
          assertThat(e.data().path("kind").asString()).isEqualTo("DENIED");
        });
    // The data of an exception repeats its message: what fits is the code and the start of the message.
    assertThatThrownBy(() -> core.request("broken", null).get(Duration.ofSeconds(5)))
        .isInstanceOfSatisfying(RpcException.class, e -> {
          assertThat(e.code()).isEqualTo(Gpp.INTERNAL_ERROR);
          assertThat(e.getMessage()).startsWith(IllegalStateException.class.getName() + ": xxxxxxxx")
              .hasSizeLessThan(LIMIT);
          assertThat(e.data()).isNull();
        });
    assertThat(core.closed()).isNotDone();
  }

  /** What a peer with {@code limit} writes for one notification with {@code params}. */
  private static byte[] written(int limit, JsonNode params) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    JsonRpcPeer peer = new JsonRpcPeer(new ByteArrayInputStream(new byte[0]), out, (m, p, c) -> null,
        JsonRpcPeer.Options.defaults().maxFrameBytes(limit));
    peer.notify("host/log", params);
    return out.toByteArray();
  }

  @Test
  void aFrameOfExactlyTheLimitIsSentAndOneByteMoreIsNot() {
    JsonNode params = obj("text", "x".repeat(500));
    byte[] whole = written(Gpp.MAX_FRAME_BYTES, params);
    // The limit counts the frame without its newline, as the reader counts it.
    int frame = whole.length - 1;
    assertThat(frame).isGreaterThan(500);

    assertThat(written(frame, params)).isEqualTo(whole);
    assertThat(written(frame - 1, params).length).as("bytes written of a frame one byte over the limit").isZero();
  }
}
