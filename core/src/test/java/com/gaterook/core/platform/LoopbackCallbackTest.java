package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;

/**
 * The redirect URI on this computer: one GET with the code ends the sign-in and the listener; another path, method or
 * Host is refused without reaching the handler; the page leaks the address to nobody. Every answer is a
 * {@link BrowserPage} whose CSP allows its style by the hash of what was sent, and reads as done, attention or failed.
 */
class LoopbackCallbackTest {

  private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

  @Test
  void theBrowsersRedirectReachesTheHandlerOnceAndTheListenerCloses() throws Exception {
    List<Map<String, String>> calls = new CopyOnWriteArrayList<>();
    try (LoopbackCallback cb = LoopbackCallback.open("127.0.0.1", 0, "/callback", q -> {
      calls.add(q);
      return new LoopbackCallback.Page(200, "Signed in to linear-mcp", "<b>close</b> this tab", true);
    })) {
      assertThat(cb.redirectUri().toString()).matches("http://127\\.0\\.0\\.1:\\d+/callback");
      HttpResponse<String> r = get(cb.redirectUri() + "?code=c%2F1&state=s1&iss=https%3A%2F%2Fas");
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(BrowserPageAssertions.markup(r.body()))
          .contains("<h1 class=\"gw-text-h1\" id=\"title\">Signed in to linear-mcp</h1>")
          .contains("&lt;b&gt;close&lt;/b&gt;").contains("gw-icon-tile--success");
      assertThat(r.headers().firstValue("Referrer-Policy")).hasValue("no-referrer");
      assertThat(r.headers().firstValue("Cache-Control")).hasValue("no-store");
      String csp = r.headers().firstValue("Content-Security-Policy").orElseThrow();
      assertThat(csp).isEqualTo("default-src 'none'; style-src " + BrowserPage.STYLE_SOURCE + "; frame-ancestors "
          + "'none'; form-action 'none'; base-uri 'none'");
      // The hash in the CSP is the one of the style the browser got: the bytes on the wire, decoded as UTF-8.
      BrowserPageAssertions.assertPage(r.body(), csp);
      assertThat(calls).singleElement().satisfies(q -> {
        assertThat(q).containsEntry("code", "c/1").containsEntry("state", "s1").containsEntry("iss", "https://as");
      });
      waitClosed(cb);
      assertThat(cb.closed()).isTrue();
    }
  }

  @Test
  void otherPathsMethodsAndHostsDontReachTheHandler() throws Exception {
    List<Map<String, String>> calls = new CopyOnWriteArrayList<>();
    try (LoopbackCallback cb = LoopbackCallback.open("localhost", 0, "/oauth/callback", q -> {
      calls.add(q);
      return new LoopbackCallback.Page(400, "Not this sign-in", "no", false);
    })) {
      assertThat(cb.redirectUri().getHost()).isEqualTo("localhost");
      int port = cb.port();
      assertThat(get("http://127.0.0.1:" + port + "/favicon.ico").statusCode()).isEqualTo(404);
      assertThat(raw(port, "POST /oauth/callback?code=x HTTP/1.1\r\nHost: localhost:" + port + "\r\n"
          + "Content-Length: 0\r\n\r\n")).startsWith("HTTP/1.1 405");
      assertThat(raw(port, "GET /oauth/callback?code=x HTTP/1.1\r\nHost: evil.example:" + port + "\r\n\r\n"))
          .startsWith("HTTP/1.1 421");
      assertThat(calls).isEmpty();
      // A refusal that isn't final keeps listening: the right redirect can still come.
      HttpResponse<String> other = get("http://localhost:" + port + "/oauth/callback?state=wrong");
      assertThat(other.statusCode()).isEqualTo(400);
      assertThat(BrowserPageAssertions.markup(other.body())).contains("gw-icon-tile--warning")
          .contains(">Not this sign-in</h1>");
      BrowserPageAssertions.assertPage(other.body(), other.headers().firstValue("Content-Security-Policy")
          .orElseThrow());
      assertThat(calls).hasSize(1);
      assertThat(cb.closed()).isFalse();
    }
  }

  @Test
  void aPageReadsAsWhatTheRecordSays() {
    // Without a tone: a success is done; a refusal that keeps listening asks for attention; one that ends it failed.
    assertThat(new LoopbackCallback.Page(200, "Confirmed", "t", true).tone()).isEqualTo(LoopbackCallback.Tone.DONE);
    assertThat(new LoopbackCallback.Page(400, "Not this sign-in", "t", false).tone())
        .isEqualTo(LoopbackCallback.Tone.ATTENTION);
    assertThat(new LoopbackCallback.Page(404, "Not found", "t", false).tone())
        .isEqualTo(LoopbackCallback.Tone.ATTENTION);
    assertThat(new LoopbackCallback.Page(400, "Sign-in failed", "t", true).tone())
        .isEqualTo(LoopbackCallback.Tone.FAILED);
    assertThat(new LoopbackCallback.Page(500, "Sign-in failed", "t", true).tone())
        .isEqualTo(LoopbackCallback.Tone.FAILED);
    // A sign-in that ended meanwhile names its tone: nothing failed.
    LoopbackCallback.Page over = new LoopbackCallback.Page(400, "Sign-in over", "This sign-in has ended already.",
        true, LoopbackCallback.Tone.ATTENTION);
    assertThat(BrowserPageAssertions.markup(LoopbackCallback.html(over))).contains("gw-icon-tile--warning")
        .doesNotContain("gw-icon-tile--danger").contains("<title>Sign-in over · GateRook</title>");
    assertThat(BrowserPageAssertions.markup(LoopbackCallback.html(new LoopbackCallback.Page(400, "Sign-in failed",
        "No.", true)))).contains("gw-icon-tile--danger").doesNotContain("gw-icon-tile--warning");
    for (LoopbackCallback.Tone tone : LoopbackCallback.Tone.values()) {
      BrowserPageAssertions.assertPage(LoopbackCallback.html(new LoopbackCallback.Page(400, "Title", "Text", true,
          tone)), LoopbackCallback.CSP);
    }
  }

  @Test
  void theListenersOwnRefusalsAreKitPagesToo() throws Exception {
    try (LoopbackCallback cb = LoopbackCallback.open("127.0.0.1", 0, "/callback", q -> null)) {
      int port = cb.port();
      for (String answer : List.of(
          raw(port, "GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\n\r\n"),
          raw(port, "POST /callback HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Length: 0\r\n\r\n"),
          raw(port, "GET /callback HTTP/1.1\r\nHost: rebound.example:" + port + "\r\n\r\n"),
          raw(port, "GARBAGE\r\n\r\n"))) {
        String head = answer.substring(0, answer.indexOf("\r\n\r\n"));
        String csp = head.lines().filter(l -> l.startsWith("Content-Security-Policy: ")).findFirst().orElseThrow()
            .substring("Content-Security-Policy: ".length());
        // raw() reads ISO-8859-1; the page is UTF-8.
        String body = new String(answer.substring(head.length() + 4).getBytes(StandardCharsets.ISO_8859_1),
            StandardCharsets.UTF_8);
        assertThat(BrowserPageAssertions.markup(body)).as(head).contains("gw-icon-tile--warning");
        BrowserPageAssertions.assertPage(body, csp);
      }
    }
  }

  @Test
  void aTakenPortIsReported() throws Exception {
    try (LoopbackCallback first = LoopbackCallback.open("127.0.0.1", 0, "/callback", q -> null)) {
      try {
        LoopbackCallback.open("127.0.0.1", first.port(), "/callback", q -> null).close();
        org.junit.jupiter.api.Assertions.fail("The port was free");
      } catch (IOException expected) {
        // In use.
      }
    }
  }

  private static HttpResponse<String> get(String url) throws Exception {
    return HTTP.send(HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(5)).GET().build(),
        HttpResponse.BodyHandlers.ofString());
  }

  private static String raw(int port, String request) throws IOException {
    try (Socket s = new Socket("127.0.0.1", port)) {
      s.setSoTimeout(5000);
      OutputStream out = s.getOutputStream();
      out.write(request.getBytes(StandardCharsets.ISO_8859_1));
      out.flush();
      InputStream in = s.getInputStream();
      return new String(in.readAllBytes(), StandardCharsets.ISO_8859_1);
    }
  }

  private static void waitClosed(LoopbackCallback cb) throws InterruptedException {
    for (int i = 0; i < 50 && !cb.closed(); i++) {
      Thread.sleep(20);
    }
  }
}
