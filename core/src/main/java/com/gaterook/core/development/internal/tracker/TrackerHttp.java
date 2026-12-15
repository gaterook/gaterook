package com.gaterook.core.development.internal.tracker;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connectors.support.egress.AddressPolicy;
import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.connectors.support.egress.EgressSpec;
import com.gaterook.core.development.Trackers;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.platform.BuildFlags;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Masker;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The one way the trackers' providers reach the network: {@link EgressClients} with a policy per connection
 * (public addresses; the private ranges of a network only when the person said the tracker lives in one; never
 * loopback, never GateRook's own ports), no redirects of its own, a cap on every answer and the status codes turned
 * into the person's words. Tests reach a loopback server only when {@code gateway.development.allow-loopback} is on
 * in a development core ({@code gateway.dev=true}); a release ignores the property.
 */
@Component
public class TrackerHttp {

  /** What a call may read: a page of issues, one issue with its description, a project's fields. */
  public static final long MAX_ANSWER = 4L * 1024 * 1024;

  private static final Duration CONNECT = Duration.ofSeconds(5);
  private static final Duration CALL = Duration.ofSeconds(20);
  private static final String[] PRIVATE_RANGES = {"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
      "fc00::/7"};
  private static final int MAX_TEXT = 240;
  /** An address in text: its scheme, an optional user, its host and path, an optional query and fragment. */
  private static final Pattern ADDRESS_SECRETS = Pattern.compile(
      "(?i)\\b([a-z][a-z0-9+.-]*://)(?:[^\\s/@?#]*@)?([^\\s?#]*)(?:\\?[^\\s#]*)?(?:#\\S*)?");

  /** One request: the path and query are the provider's, the host is the connection's. */
  public record Request(String method, URI uri, Map<String, String> headers, byte[] body, long maxResponseBytes) {
    public Request(String method, URI uri, Map<String, String> headers, byte[] body) {
      this(method, uri, headers, body, MAX_ANSWER);
    }

    public Request {
      headers = headers == null ? Map.of() : Map.copyOf(headers);
      if (maxResponseBytes < 1 || maxResponseBytes > Trackers.MAX_IMAGE_BYTES) {
        throw new IllegalArgumentException("Invalid tracker response size limit.");
      }
    }
  }

  /** What came back, after the redirects this class may follow. */
  public record Reply(int status, Map<String, List<String>> headers, byte[] body, URI uri) {

    public Optional<String> header(String name) {
      return headers.entrySet().stream().filter(e -> e.getKey().equalsIgnoreCase(name))
          .flatMap(e -> e.getValue().stream()).findFirst();
    }
  }

  private final EgressClients egress;
  private final JsonMapper json;
  private final boolean loopback;
  private final Map<String, EgressSpec> specs = new ConcurrentHashMap<>();
  private final TrackerAvatars avatars = new TrackerAvatars(this);
  /** The connections whose token the tracker refused at its last use, until a request with one is accepted. */
  private final Set<String> refused = ConcurrentHashMap.newKeySet();
  private final Consumer<String> refusedChanged;

  @Autowired
  public TrackerHttp(EgressClients egress, JsonMapper json, Bootstrap bootstrap,
      @Value("${gateway.development.allow-loopback:false}") boolean allowLoopback, EventBus events) {
    // The pages read the connections again, which then say whether the token is refused: ids only, never a value.
    this(egress, json, bootstrap, allowLoopback, id -> events.publish("development.trackers",
        json.createObjectNode().put("changed", true).put("connectionId", id)));
  }

  /** Without the pages: a refused token is noted, and nobody is told. */
  public TrackerHttp(EgressClients egress, JsonMapper json, Bootstrap bootstrap, boolean allowLoopback) {
    this(egress, json, bootstrap, allowLoopback, id -> { });
  }

  private TrackerHttp(EgressClients egress, JsonMapper json, Bootstrap bootstrap, boolean allowLoopback,
      Consumer<String> refusedChanged) {
    this.egress = egress;
    this.json = json;
    this.loopback = allowLoopback && bootstrap.dev() && !BuildFlags.RELEASE;
    this.refusedChanged = refusedChanged;
  }

  /** The tracker refused the token of connection {@code connectionId} the last time it was used. */
  public boolean tokenRefused(String connectionId) {
    return refused.contains(connectionId);
  }

  /** Connection {@code connectionId} has another credential now, or none: what was refused is forgotten. */
  public void credentialChanged(String connectionId) {
    refused.remove(connectionId);
  }

  /** Whether {@code http} to a loopback address is allowed (development cores only). */
  public boolean loopbackAllowed() {
    return loopback;
  }

  /** Drops the sockets of a connection that changed or went away. */
  public void evict(String connectionId) {
    avatars.evict(connectionId);
    for (String key : List.of(connectionId + ":public", connectionId + ":private")) {
      specs.remove(key);
      egress.evict(key);
    }
  }

  public TrackerAvatars avatars() {
    return avatars;
  }

  /** A previously validated tracker image. No credentials, cookies, redirects or upstream error bodies. */
  Trackers.Avatar readAvatar(Link link, URI source) {
    boolean privateSite = link.allowPrivate() && sameOrigin(URI.create(link.baseUrl()), source);
    var request = new ExecContext.EgressRequest("GET", source, Map.of("Accept",
        List.of("image/png,image/jpeg,image/webp,image/gif")), null, Duration.ofSeconds(5));
    try {
      var reply = egress.send(spec(link, privateSite), request, 64 * 1024);
      if (reply.status() != 200 || reply.truncated() || reply.body() == null || reply.headers() == null) {
        return null;
      }
      String mime = reply.headers().entrySet().stream().filter(h -> h.getKey().equalsIgnoreCase("Content-Type"))
          .flatMap(h -> h.getValue().stream()).findFirst().orElse("").split(";", 2)[0].strip()
          .toLowerCase(java.util.Locale.ROOT);
      return Trackers.matches(mime, reply.body()) ? new Trackers.Avatar(mime, reply.body()) : null;
    } catch (ConnectorException e) {
      return null;
    }
  }

  /**
   * Sends {@code request} for {@code link}. A 3xx is never followed except {@code followMoved}: a 301 or 307 of a GET
   * to the same scheme, host and port, once. A 302 or 303 means the tracker sent the client to a sign-in page: the
   * token was refused.
   */
  public Reply send(Link link, Request request, boolean followMoved) {
    Reply reply = once(link, request);
    int status = reply.status();
    if (status < 300 || status >= 400) {
      return reply;
    }
    if (status == 302 || status == 303) {
      throw new TrackerException(Kind.REJECTED, "The ticket system sent the request to its sign-in page: it did not accept "
          + "the token. Check the token and the address.");
    }
    Optional<URI> target = reply.header("Location").flatMap(l -> resolve(request.uri(), l));
    boolean same = target.filter(t -> sameOrigin(request.uri(), t)).isPresent();
    if (followMoved && (status == 301 || status == 307) && "GET".equals(request.method()) && same) {
      return redirected(once(link, new Request("GET", target.get(), request.headers(), null, request.maxResponseBytes())));
    }
    // The new address without what could be a secret: no user, no query, no fragment.
    throw new TrackerException(Kind.MOVED, "The ticket system's address has moved"
        + target.filter(t -> t.getHost() != null).map(t -> " to " + t.getScheme() + "://" + t.getHost()
            + (t.getPort() == -1 ? "" : ":" + t.getPort()) + (t.getRawPath() == null ? "" : t.getRawPath()))
            .map(Masker.standard()::log).orElse("")
        + ". Connect it again with its new address.");
  }

  /**
   * Sends {@code request} with the link's token in the {@code Authorization} header that {@code authorization} makes
   * of it, as {@link #send} does. When the tracker refuses the token of a sign-in (401), the sign-in gets its next
   * token ({@link Credential#renew}) and the request goes once more with that one: a 401 means the tracker did nothing
   * with the request.
   */
  public Reply signed(Link link, Request request, Function<char[], String> authorization, boolean followMoved) {
    Reply reply;
    char[] refused;
    try (Credential.Held held = link.credential().open()) {
      reply = send(link, authorized(request, authorization.apply(held.chars())), followMoved);
      if (missingJiraBoardScope(reply)) {
        // A refresh cannot expand the grant. Other Jira requests can still use this token.
        return reply;
      }
      if (reply.status() != 401 || !link.oauth()) {
        return accepted(link, reply);
      }
      refused = held.chars().clone();
    }
    try {
      if (!link.credential().renew(refused)) {
        return accepted(link, reply);
      }
    } finally {
      Arrays.fill(refused, '\0');
    }
    try (Credential.Held held = link.credential().open()) {
      return accepted(link, send(link, authorized(request, authorization.apply(held.chars())), followMoved));
    }
  }

  /**
   * The reply of a signed request, once the tracker took its token. Jira that doesn't take a token answers as to
   * someone who isn't signed in, often with a success (an empty list, "issue does not exist") and
   * {@code X-Seraph-LoginReason: AUTHENTICATED_FAILED}: that is a refused token, said as one. A connection's stored
   * token the tracker refused (that, or a 401) marks the connection until a request with it succeeds; a typed token
   * being tried marks nothing. A request that set out before the token was replaced may mark it once more: the next
   * success clears it.
   */
  private Reply accepted(Link link, Reply reply) {
    String login = reply.header("X-Seraph-LoginReason").orElse("");
    boolean failed = login.contains("AUTHENTICATED_FAILED");
    boolean captcha = login.contains("AUTHENTICATION_DENIED");
    boolean token = !link.oauth();
    boolean stored = token && link.credential().stored();
    if (failed || captcha || reply.status() == 401) {
      if (stored && refused.add(link.connectionId())) {
        refusedChanged.accept(link.connectionId());
      }
      if (captcha) {
        throw new TrackerException(Kind.REJECTED, "Jira asks for a CAPTCHA after sign-ins that failed, so it doesn't "
            + "take the token now. Sign in to Jira in your browser once, then try again.");
      }
      if (failed) {
        throw new TrackerException(Kind.REJECTED, "Jira didn't accept the token, so it answered as to someone who isn't "
            + "signed in. The token may have expired or been revoked. "
            + (token && "cloud".equals(link.deployment())
                ? "In Ticket systems, sign in with Atlassian instead, which renews itself, or replace the token."
                : token ? "Replace the token in Ticket systems." : "Sign in again in Ticket systems."));
      }
    } else if (reply.status() >= 200 && reply.status() < 300 && stored && refused.remove(link.connectionId())) {
      refusedChanged.accept(link.connectionId());
    }
    return reply;
  }

  /** Sends {@code request} once and hands back what came, a redirect too, for a caller that reads every status. */
  public Reply raw(Link link, Request request) {
    return once(link, request);
  }

  private static Request authorized(Request request, String authorization) {
    Map<String, String> headers = new LinkedHashMap<>(request.headers());
    headers.put("Authorization", authorization);
    return new Request(request.method(), request.uri(), headers, request.body(), request.maxResponseBytes());
  }

  /**
   * An error page that echoes the token must not carry it into a message. A sign-in's token is the bearer token the
   * request carried: opening its credential again could renew it.
   */
  private static byte[] withoutToken(Link link, Request request, byte[] body) {
    if (body == null || body.length == 0) {
      return body;
    }
    if (link.oauth()) {
      String sent = request.headers().getOrDefault("Authorization", "");
      return sent.startsWith("Bearer ") ? scrub(body, sent.substring("Bearer ".length())) : body;
    }
    try (Credential.Held held = link.credential().open()) {
      return scrub(body, new String(held.chars()));
    }
  }

  private static byte[] scrub(byte[] body, String token) {
    if (token.length() < 8) {
      return body;
    }
    return new String(body, StandardCharsets.UTF_8).replace(token, "[token]").getBytes(StandardCharsets.UTF_8);
  }

  private static Reply redirected(Reply second) {
    if (second.status() >= 300 && second.status() < 400) {
      throw new TrackerException(Kind.MOVED, "The ticket system's address keeps moving. Connect it again with its current "
          + "address.");
    }
    return second;
  }

  private Reply once(Link link, Request request) {
    Map<String, List<String>> headers = new LinkedHashMap<>();
    request.headers().forEach((k, v) -> headers.put(k, List.of(v)));
    ExecContext.EgressRequest wire = new ExecContext.EgressRequest(request.method(), request.uri(), headers,
        request.body(), CALL);
    try {
      ExecContext.EgressResponse r = egress.send(spec(link, link.allowPrivate()), wire, request.maxResponseBytes());
      if (r.truncated()) {
        throw new TrackerException(Kind.INVALID, "The ticket system's answer exceeds the size limit for this request.");
      }
      byte[] body = r.status() >= 300 ? withoutToken(link, request, r.body()) : r.body();
      return new Reply(r.status(), r.headers() == null ? Map.of() : r.headers(), body, request.uri());
    } catch (ConnectorException e) {
      throw switch (e.kind()) {
        case DENIED -> new TrackerException(Kind.BLOCKED, clean(e.getMessage()));
        case OUTCOME_UNKNOWN -> new TrackerException(Kind.UNCERTAIN, "The ticket system didn't answer after the request "
            + "was sent: it may have been applied. Look in the ticket system before trying again.");
        case TIMEOUT -> new TrackerException(Kind.UNAVAILABLE, "The ticket system did not answer in time.");
        case BAD_INPUT -> new TrackerException(Kind.INVALID, clean(e.getMessage()));
        default -> new TrackerException(Kind.UNAVAILABLE, "GateRook couldn't reach " + request.uri().getHost()
            + ". Check the address and the network.");
      };
    }
  }

  private EgressSpec spec(Link link, boolean allowPrivate) {
    String key = link.connectionId() + (allowPrivate ? ":private" : ":public");
    return specs.computeIfAbsent(key, k -> {
      AddressPolicy.Builder policy = AddressPolicy.builder().corePorts(egress.settings().corePorts().get());
      if (loopback) {
        policy.allowPrivate("127.0.0.0/8", "::1/128");
      } else {
        policy.neverLoopback();
      }
      if (allowPrivate) {
        policy.allowPrivate(PRIVATE_RANGES);
      }
      return EgressSpec.of(k, policy.build()).withTimeouts(CONNECT, CALL);
    });
  }

  private static Optional<URI> resolve(URI base, String location) {
    try {
      URI target = base.resolve(location.strip());
      return target.getHost() == null ? Optional.empty() : Optional.of(target);
    } catch (IllegalArgumentException e) {
      return Optional.empty();
    }
  }

  /** The same scheme, host and port: the only place a redirect may lead. */
  public static boolean sameOrigin(URI a, URI b) {
    return a.getScheme() != null && a.getScheme().equalsIgnoreCase(b.getScheme()) && a.getHost() != null
        && a.getHost().equalsIgnoreCase(b.getHost()) && port(a) == port(b);
  }

  private static int port(URI uri) {
    return uri.getPort() > 0 ? uri.getPort() : "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
  }

  /** Reads a JSON answer. */
  public JsonNode tree(Reply reply) {
    try {
      return json.readTree(reply.body());
    } catch (JacksonException | IllegalArgumentException e) {
      throw new TrackerException(Kind.INVALID, "The ticket system's answer isn't JSON. Check that the address is the "
          + "ticket system's own.");
    }
  }

  private boolean missingJiraBoardScope(Reply reply) {
    return reply.status() == 401 && reply.uri().getPath().contains("/rest/agile/1.0/board")
        && reply.header("X-Seraph-LoginReason").isEmpty()
        && "Unauthorized; scope does not match".equalsIgnoreCase(errorText(reply));
  }

  /**
   * Turns a status outside 2xx into the exception the person acts on; {@code what} is what was being done ("read the
   * issue"). The tracker's own error text is masked and cut.
   */
  public TrackerException failure(Reply reply, String what) {
    int status = reply.status();
    if (missingJiraBoardScope(reply)) {
      return new TrackerException(Kind.REJECTED, "Jira needs permission to read boards and sprints. "
          + "In Ticket systems, choose Sign in again. If you use an API token, replace it with one that has access.");
    }
    String detail = errorText(reply);
    String tail = detail.isEmpty() ? "" : " (" + detail + ")";
    if (status == 401) {
      return new TrackerException(Kind.REJECTED, "The ticket system did not accept the token" + tail
          + ". Check it, or create a new one.");
    }
    if (status == 403 || status == 429) {
      boolean limited = status == 429 || reply.header("Retry-After").isPresent()
          || "0".equals(reply.header("X-RateLimit-Remaining").orElse(""));
      return limited
          ? new TrackerException(Kind.LIMITED, "The ticket system's rate limit is reached" + tail + ". Try again in a "
              + "minute.")
          : new TrackerException(Kind.REJECTED, "The ticket system refused to " + what + tail + ". The token may lack the "
              + "permission.");
    }
    if (status == 404 || status == 410) {
      return new TrackerException(Kind.NOT_FOUND, "The ticket system has nothing to " + what + " here" + tail
          + ". It may not exist, or the token can't see it.");
    }
    if (status >= 500) {
      return new TrackerException(Kind.UNAVAILABLE, "The ticket system failed to " + what + " (HTTP " + status + ")" + tail
          + ".");
    }
    return new TrackerException(Kind.INVALID, "The ticket system refused to " + what + " (HTTP " + status + ")" + tail + ".");
  }

  /** A reply that must be a success, else the {@link #failure}. */
  public Reply require(Reply reply, String what) {
    if (reply.status() < 200 || reply.status() >= 300) {
      throw failure(reply, what);
    }
    return reply;
  }

  private String errorText(Reply reply) {
    try {
      JsonNode n = json.readTree(reply.body());
      String text = n.path("message").asString("");
      if (text.isEmpty() && n.path("errorMessages").isArray() && !n.path("errorMessages").isEmpty()) {
        text = n.path("errorMessages").get(0).asString("");
      }
      if (text.isEmpty() && n.path("errors").isObject() && !n.path("errors").isEmpty()) {
        text = n.path("errors").properties().iterator().next().getValue().asString("");
      }
      return clean(text);
    } catch (JacksonException | IllegalArgumentException e) {
      return "";
    }
  }

  /**
   * Text a tracker or a library wrote, as one short masked line. An address in it keeps no user, query or fragment:
   * a sign-in's code and state, and many tokens, travel there.
   */
  static String clean(String text) {
    if (text == null) {
      return "";
    }
    String line = ADDRESS_SECRETS.matcher(text.replaceAll("[\\p{Cntrl}]+", " ").strip()).replaceAll("$1$2");
    if (line.length() > MAX_TEXT) {
      line = line.substring(0, MAX_TEXT) + "…";
    }
    return Masker.standard().log(line);
  }
}
