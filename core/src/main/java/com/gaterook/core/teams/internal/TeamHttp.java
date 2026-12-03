package com.gaterook.core.teams.internal;

import java.io.IOException;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;

/**
 * The HTTP client of team features: the Team Service, identity providers' token endpoints and key sets. Unlike the
 * core's guarded egress, it follows the system's proxy settings, as notification delivery does, so team features work
 * behind a company proxy; TLS is checked against the system's trust. It never follows a redirect, it reads no more of
 * an answer than its caller allows, and it gives a whole exchange, headers and body, a fixed time: none of these
 * servers is trusted with this core's memory or with a thread that waits for it.
 */
@Component
public class TeamHttp implements DisposableBean {

  /** How long a whole exchange may take, whatever the request's own timeout for the headers says. */
  static final Duration DEADLINE = Duration.ofSeconds(30);

  /** An answer read up to a limit; {@code tooLarge} when the server sent more, and {@code body} is then empty. */
  public record Answer(int status, HttpHeaders headers, byte[] body, boolean tooLarge) {}

  private final ExecutorService executor = Executors.newThreadPerTaskExecutor(Thread.ofVirtual()
      .name("team-http-", 0).factory());
  private final HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
      .connectTimeout(Duration.ofSeconds(10)).executor(executor).build();

  /** Sends {@code request} and reads at most {@code maxBytes} of the answer, within {@link #DEADLINE}. */
  public Answer send(HttpRequest request, int maxBytes) throws IOException, InterruptedException {
    return send(request, maxBytes, DEADLINE);
  }

  Answer send(HttpRequest request, int maxBytes, Duration deadline) throws IOException, InterruptedException {
    // One byte more than allowed is asked for: an answer that fills it was too large.
    CompletableFuture<HttpResponse<byte[]>> exchange = client.sendAsync(request,
        HttpResponse.BodyHandlers.limiting(HttpResponse.BodyHandlers.ofByteArray(), (long) maxBytes));
    try {
      HttpResponse<byte[]> r = exchange.get(deadline.toMillis(), TimeUnit.MILLISECONDS);
      return new Answer(r.statusCode(), r.headers(), r.body(), false);
    } catch (TimeoutException e) {
      exchange.cancel(true);
      throw new HttpTimeoutException("The server didn't answer in time");
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      if (tooLarge(cause)) {
        return new Answer(413, HttpHeaders.of(java.util.Map.of(), (a, b) -> true), new byte[0], true);
      }
      if (cause instanceof IOException io) {
        throw io;
      }
      throw new IOException(cause == null ? "The request failed" : cause.getMessage(), cause);
    } catch (InterruptedException e) {
      exchange.cancel(true);
      throw e;
    }
  }

  /**
   * Opens a WebSocket to {@code uri} with {@code headers}, within ten seconds. The same client as every other team
   * request: the system's proxy settings and trust, no redirects.
   *
   * @throws java.net.http.WebSocketHandshakeException (as the cause) when the server refuses the upgrade
   */
  public java.util.concurrent.CompletableFuture<java.net.http.WebSocket> webSocket(java.net.URI uri,
      java.util.Map<String, String> headers, java.net.http.WebSocket.Listener listener) {
    java.net.http.WebSocket.Builder b = client.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(10));
    headers.forEach(b::header);
    return b.buildAsync(uri, listener);
  }

  /** The limiting handler fails the body with an IOException once the capacity is passed. */
  private static boolean tooLarge(Throwable cause) {
    for (Throwable t = cause; t != null; t = t.getCause()) {
      if (t instanceof IOException && t.getMessage() != null && t.getMessage().contains("body exceeds capacity")) {
        return true;
      }
    }
    return false;
  }

  @Override
  public void destroy() {
    client.shutdownNow();
    executor.shutdownNow();
  }
}
