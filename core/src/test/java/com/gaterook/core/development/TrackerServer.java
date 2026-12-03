package com.gaterook.core.development;

import java.io.IOException;
import java.net.InetAddress;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Function;
import mockwebserver3.Dispatcher;
import mockwebserver3.MockResponse;
import mockwebserver3.MockWebServer;
import mockwebserver3.RecordedRequest;

/**
 * A tracker on loopback for the providers' tests: routes by method and path prefix, every request recorded, anything
 * unrouted a 404 with a JSON message. Closing it frees the port.
 */
public final class TrackerServer implements AutoCloseable {

  private record Route(String method, String prefix, Function<RecordedRequest, MockResponse> answer) {}

  private final MockWebServer server = new MockWebServer();
  private final List<Route> routes = new CopyOnWriteArrayList<>();
  private final List<RecordedRequest> requests = new CopyOnWriteArrayList<>();

  public TrackerServer() {
    server.setDispatcher(new Dispatcher() {
      @Override
      public MockResponse dispatch(RecordedRequest request) {
        requests.add(request);
        String path = request.getUrl().encodedPath();
        // The longest matching prefix wins, so a route for one issue can sit beside the one for all of them.
        return routes.stream()
            .filter(r -> r.method().equals(request.getMethod()) && path.startsWith(r.prefix()))
            .max(java.util.Comparator.comparingInt(r -> r.prefix().length()))
            .map(r -> r.answer().apply(request))
            .orElseGet(() -> json(404, "{\"message\":\"Not Found\"}"));
      }
    });
    try {
      server.start(InetAddress.getByName("127.0.0.1"), 0);
    } catch (IOException e) {
      throw new java.io.UncheckedIOException(e);
    }
  }

  /** {@code http://127.0.0.1:<port>} */
  public String address() {
    String url = server.url("/").toString();
    return url.substring(0, url.length() - 1);
  }

  public int port() {
    return server.getPort();
  }

  public TrackerServer on(String method, String pathPrefix, Function<RecordedRequest, MockResponse> answer) {
    routes.add(new Route(method, pathPrefix, answer));
    return this;
  }

  public TrackerServer json(String method, String pathPrefix, int status, String body) {
    return on(method, pathPrefix, r -> json(status, body));
  }

  public List<RecordedRequest> requests() {
    return List.copyOf(requests);
  }

  public List<RecordedRequest> to(String method, String pathPrefix) {
    return requests.stream().filter(r -> r.getMethod().equals(method)
        && r.getUrl().encodedPath().startsWith(pathPrefix)).toList();
  }

  public static MockResponse json(int status, String body) {
    return new MockResponse.Builder().code(status).addHeader("Content-Type", "application/json").body(body).build();
  }

  public static MockResponse empty(int status) {
    return new MockResponse.Builder().code(status).build();
  }

  @Override
  public void close() {
    server.close();
  }
}
