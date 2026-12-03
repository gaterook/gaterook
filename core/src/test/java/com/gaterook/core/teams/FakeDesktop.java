package com.gaterook.core.teams;

import com.gaterook.core.platform.LaunchSecret;
import com.gaterook.core.platform.TestGateway;
import com.gaterook.core.platform.TestHttp;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.testfixtures.TestCore;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.boot.web.server.context.WebServerApplicationContext;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The desktop app's peer transport, played by a test (docs/teams.md §10): it reads a core's command stream and posts
 * reports over the same internal routes Electron's main process uses, and stands in for the transport renderer's
 * WebRTC part with an in-memory "air" between two fake desktops. Like the real one it never has a key: what it
 * carries is recorded, so a test can see that it was ciphertext.
 */
final class FakeDesktop implements AutoCloseable {

  /** What is in the air between fake desktops: for each rendezvous, the side that offered and the one that answered. */
  static final class Air {
    private final Map<String, FakeDesktop[]> sides = new ConcurrentHashMap<>();
    /** Every frame that crossed, as the transport saw it. */
    final List<byte[]> frames = new CopyOnWriteArrayList<>();
    final Map<String, List<byte[]>> framesBySession = new ConcurrentHashMap<>();

    FakeDesktop other(String session, FakeDesktop me) {
      FakeDesktop[] pair = sides.get(session);
      if (pair == null) {
        return null;
      }
      return pair[0] == me ? pair[1] : pair[0];
    }
  }

  private static final AtomicInteger RUNS = new AtomicInteger();

  private final TestHttp http;
  private final Air air;
  private final String fingerprint;
  private final String instance = String.format("fake-transport-%04d", RUNS.incrementAndGet());
  private final ExecutorService reports = Executors.newSingleThreadExecutor(Thread.ofVirtual().factory());
  private final Thread reader;
  /** The ICE servers each rendezvous was opened with, as the core handed them over. */
  final Map<String, JsonNode> iceServers = new ConcurrentHashMap<>();
  final Map<String, Boolean> relayOnly = new ConcurrentHashMap<>();
  private volatile InputStream stream;
  private volatile boolean closed;
  /** While set, the fake drops frames instead of carrying them: a link that broke. */
  volatile boolean broken;
  /** Silently drops frames from this side of one old path, while replacement paths still work. */
  volatile String brokenSession;
  /** What the fake says about the path of the channels it opens: through the relay, or not. */
  volatile boolean relayed;

  FakeDesktop(TestCore core, Air air, char fingerprintByte) {
    int port = ((WebServerApplicationContext) core.context()).getWebServer().getPort();
    this.http = new TestHttp(port, TestGateway.launchSecret());
    this.air = air;
    String pair = "" + fingerprintByte + fingerprintByte;
    this.fingerprint = "sha-256 " + (pair + ":").repeat(31) + pair;
    this.reader = Thread.ofVirtual().name("fake-desktop-" + instance).start(this::read);
  }

  /** Waits until the core knows this transport reads its stream. */
  FakeDesktop attached(TestCore core) {
    TestCore.await(() -> core.bean(PeerTransport.class).attached(), "the fake desktop to attach");
    return this;
  }

  private void read() {
    String target = "/internal/peer/transport?instance=" + instance;
    try {
      HttpResponse<InputStream> response = http.client().send(http.request(target)
          .timeout(java.time.Duration.ofHours(1)).header(LaunchSecret.HEADER, http.sign("GET", target)).GET().build(),
          HttpResponse.BodyHandlers.ofInputStream());
      stream = response.body();
      BufferedReader lines = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
      String line;
      while (!closed && (line = lines.readLine()) != null) {
        if (line.startsWith("data: ")) {
          command(TeamsJson.MAPPER.readTree(line.substring(6)));
        }
      }
    } catch (Exception e) {
      // The stream ended with the test.
    }
  }

  private void command(JsonNode c) {
    String session = c.path("session").asString("");
    switch (c.path("t").asString("")) {
      case "open" -> {
        relayOnly.put(session, c.path("relayOnly").asBoolean());
        iceServers.put(session, c.path("iceServers"));
        boolean initiator = "initiator".equals(c.path("role").asString(""));
        air.sides.compute(session, (k, pair) -> {
          FakeDesktop[] p = pair == null ? new FakeDesktop[2] : pair;
          p[initiator ? 0 : 1] = this;
          return p;
        });
        if (initiator) {
          report(TeamsJson.object().put("t", "signal").put("session", session).set("payload",
              TeamsJson.object().put("kind", "offer").put("sdp", "v=0 a=fingerprint:" + fingerprint)));
        }
      }
      case "signal" -> {
        JsonNode payload = c.path("payload");
        String theirs = payload.path("sdp").asString("").replace("v=0 a=fingerprint:", "");
        if ("offer".equals(payload.path("kind").asString(""))) {
          report(TeamsJson.object().put("t", "signal").put("session", session).set("payload",
              TeamsJson.object().put("kind", "answer").put("sdp", "v=0 a=fingerprint:" + fingerprint)));
        }
        report(TeamsJson.object().put("t", "open").put("session", session).put("localDtls", fingerprint)
            .put("remoteDtls", theirs).put("relayed", relayed).put("path", relayed ? "relay" : "direct"));
      }
      case "frame" -> {
        byte[] data = Base64.getDecoder().decode(c.path("data").asString(""));
        air.frames.add(data);
        air.framesBySession.computeIfAbsent(session, id -> new CopyOnWriteArrayList<>()).add(data);
        FakeDesktop other = air.other(session, this);
        if (other != null && !broken && !session.equals(brokenSession)) {
          other.report(TeamsJson.object().put("t", "frame").put("session", session)
              .put("data", Base64.getEncoder().encodeToString(data)));
        }
      }
      case "close" -> {
        FakeDesktop other = air.other(session, this);
        air.sides.remove(session);
        if (other != null) {
          other.report(TeamsJson.object().put("t", "closed").put("session", session)
              .put("reason", "The other side closed the connection"));
        }
      }
      default -> { }
    }
  }

  /** Chromium reports the currently selected pair again when ICE migrates an established channel. */
  void switchPath(String session, boolean relay) {
    var other = air.other(session, this);
    report(TeamsJson.object().put("t", "open").put("session", session).put("localDtls", fingerprint)
        .put("remoteDtls", other.fingerprint).put("relayed", relay).put("path", relay ? "relay" : "direct"));
  }

  /** Both transports report that the network path went down. */
  void disconnect(String session) {
    FakeDesktop other = air.other(session, this);
    air.sides.remove(session);
    ObjectNode closed = TeamsJson.object().put("t", "closed").put("session", session).put("reason", "Network lost");
    report(closed);
    if (other != null) other.report(closed);
  }

  void resume() {
    report(TeamsJson.object().put("t", "resumed"));
  }

  /** Reports one message to this desktop's core, after the ones reported before it. */
  private void report(ObjectNode message) {
    if (closed) {
      return;
    }
    reports.execute(() -> {
      ObjectNode body = TeamsJson.object().put("instance", instance);
      body.putArray("messages").add(message);
      http.signed("POST", "/internal/peer/transport", body.toString());
    });
  }

  @Override
  public void close() {
    closed = true;
    reports.shutdownNow();
    InputStream s = stream;
    if (s != null) {
      try {
        s.close();
      } catch (Exception e) {
        // Closing anyway.
      }
    }
    reader.interrupt();
  }
}
