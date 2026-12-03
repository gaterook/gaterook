package com.gaterook.core.development.internal.tracker;

import com.gaterook.connectors.support.SealedCursors;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.platform.SealedHandles;
import java.time.Duration;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Cursors of a list of issues, sealed like the connectors' ({@link SealedCursors}: AES-GCM under a key of the core,
 * bound to the connection and to the request without its page, ending after an hour). The renderer can carry one back
 * but can't read, forge or move one to another connection or search, so it never chooses the next URL a provider
 * asks for. {@code SealedCursors} itself wants a call context; the core's {@link SealedHandles} under the same
 * format and hash is what this class uses.
 */
@Component
public class TrackerCursors {

  private static final String PREFIX = "dv1.";
  private static final Duration TTL = Duration.ofHours(1);
  /** The longest cursor read back: a sealed next-page URL is a few hundred bytes. */
  private static final int MAX_LENGTH = 8_192;

  private final SealedHandles handles;

  public TrackerCursors(SealedHandles handles) {
    this.handles = handles;
  }

  /** @param kind {@code jira-search}, {@code github-issues}: the sealed handle's purpose is {@code development.kind} */
  public String seal(String kind, String connectionId, String request, JsonNode position) {
    ObjectNode n = JsonNodeFactory.instance.objectNode();
    n.put("c", connectionId);
    n.put("h", hash(request));
    n.set("p", position);
    return PREFIX + handles.seal(purpose(kind), n, TTL);
  }

  /** Where the page of {@code cursor} starts, if it is ours, fresh, of this connection and of this request. */
  public JsonNode open(String kind, String connectionId, String request, String cursor) {
    if (cursor.length() > MAX_LENGTH || !cursor.startsWith(PREFIX)) {
      throw invalid();
    }
    JsonNode n = handles.open(purpose(kind), cursor.substring(PREFIX.length())).orElseThrow(TrackerCursors::invalid);
    if (!connectionId.equals(n.path("c").asString(null)) || !hash(request).equals(n.path("h").asString(null))) {
      throw invalid();
    }
    return n.path("p");
  }

  private static String purpose(String kind) {
    return "development." + kind;
  }

  private static String hash(String request) {
    ArrayNode a = JsonNodeFactory.instance.arrayNode();
    a.add(request);
    return SealedCursors.hash(a);
  }

  private static TrackerException invalid() {
    return new TrackerException(Kind.INVALID, "That page link is not valid any more. Start the list again.");
  }
}
