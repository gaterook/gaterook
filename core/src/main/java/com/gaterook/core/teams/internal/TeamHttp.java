package com.gaterook.core.teams.internal;

import java.io.IOException;
import java.io.InputStream;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;

/**
 * The HTTP client of team features: the Team Service, identity providers' token endpoints and key sets. Unlike the
 * core's guarded egress, it follows the system's proxy settings, as notification delivery does, so team features work
 * behind a company proxy; TLS is checked against the system's trust. It never follows a redirect, and it reads no
 * more of an answer than its caller allows: none of these servers is trusted with this core's memory.
 */
@Component
public class TeamHttp implements DisposableBean {

  /** An answer read up to a limit; {@code tooLarge} when the server sent more, and {@code body} is then empty. */
  public record Answer(int status, HttpHeaders headers, byte[] body, boolean tooLarge) {}

  private final ExecutorService executor = Executors.newThreadPerTaskExecutor(Thread.ofVirtual()
      .name("team-http-", 0).factory());
  private final HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
      .connectTimeout(Duration.ofSeconds(10)).executor(executor).build();

  /** Sends {@code request} and reads at most {@code maxBytes} of the answer. */
  public Answer send(HttpRequest request, int maxBytes) throws IOException, InterruptedException {
    HttpResponse<InputStream> r = client.send(request, HttpResponse.BodyHandlers.ofInputStream());
    try (InputStream in = r.body()) {
      byte[] body = in.readNBytes(maxBytes + 1);
      if (body.length > maxBytes) {
        return new Answer(r.statusCode(), r.headers(), new byte[0], true);
      }
      return new Answer(r.statusCode(), r.headers(), body, false);
    }
  }

  @Override
  public void destroy() {
    client.shutdownNow();
    executor.shutdownNow();
  }
}
