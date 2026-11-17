package com.gaterook.core.teams.internal;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;

/**
 * The HTTP client of team features: the Team Service, identity providers' token endpoints and key sets. Unlike the
 * core's guarded egress, it follows the system's proxy settings, as notification delivery does, so team features work
 * behind a company proxy; TLS is checked against the system's trust. It never follows a redirect.
 */
@Component
public class TeamHttp implements DisposableBean {

  private final ExecutorService executor = Executors.newThreadPerTaskExecutor(Thread.ofVirtual()
      .name("team-http-", 0).factory());
  private final HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
      .connectTimeout(Duration.ofSeconds(10)).executor(executor).build();

  public HttpClient client() {
    return client;
  }

  @Override
  public void destroy() {
    client.shutdownNow();
    executor.shutdownNow();
  }
}
