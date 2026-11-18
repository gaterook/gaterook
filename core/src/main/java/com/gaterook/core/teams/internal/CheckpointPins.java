package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.EcKeys;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.net.URI;
import java.net.http.HttpRequest;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * The Team Service's checkpoint keys this build trusts (docs/teams.md §11). A checkpoint is the service's signed
 * statement of an organization's head; this home takes one only when a pinned key signed it. The build pins the
 * keys by their RFC 7638 thumbprints ({@code gateway.teams.checkpoint-keys}, comma-separated); the keys themselves
 * are read from the service's listing and kept only when their thumbprint is pinned, so the listing can add nothing.
 * A new key is pinned in a release before the service starts to sign with it.
 */
@Component
public class CheckpointPins {

  private static final Logger log = LoggerFactory.getLogger(CheckpointPins.class);

  /**
   * The thumbprints of the checkpoint keys of the service this build is made for: the key the Team Service at
   * https://teams.gaterook.com signs with since 2026-11-18.
   */
  public static final String PINNED = "rJyaEHAgR62D2Zq7XAXOh-LseoXko6xIzNZ06AfNlOw";

  static final String LISTING = "/.well-known/gaterook-teams-keys";
  private static final int MAX_BYTES = 64 * 1024;
  private static final Duration RETRY = Duration.ofMinutes(1);

  private final TeamsConfig config;
  private final TeamHttp http;
  private final Clock clock;
  private final Set<String> pinned;
  private volatile Map<String, ECPublicKey> keys = Map.of();
  private volatile Instant readAt = Instant.EPOCH;

  public CheckpointPins(TeamsConfig config, TeamHttp http, Clock clock,
      @Value("${gateway.teams.checkpoint-keys:" + PINNED + "}") String pinned) {
    this.config = config;
    this.http = http;
    this.clock = clock;
    Set<String> ids = new LinkedHashSet<>();
    for (String id : pinned.split(",")) {
      if (!id.isBlank()) {
        ids.add(id.strip());
      }
    }
    this.pinned = Set.copyOf(ids);
  }

  /** Whether this build pins any checkpoint key: without one, no organization's log can be verified. */
  public boolean any() {
    return !pinned.isEmpty();
  }

  /**
   * The pinned keys this home has, by key id. When {@code kid} is pinned and missing, the listing is read again, at
   * most once a minute.
   */
  public Map<String, ECPublicKey> keysFor(String kid) {
    Map<String, ECPublicKey> known = keys;
    if (kid != null && pinned.contains(kid) && !known.containsKey(kid)
        && clock.instant().isAfter(readAt.plus(RETRY))) {
      known = read();
    }
    return known;
  }

  private synchronized Map<String, ECPublicKey> read() {
    readAt = clock.instant();
    URI listing = URI.create(config.serviceUrl() + LISTING);
    try {
      TeamHttp.Answer r = http.send(HttpRequest.newBuilder(listing).timeout(Duration.ofSeconds(10))
          .header("Accept", "application/json").GET().build(), MAX_BYTES);
      if (r.status() != 200 || r.tooLarge()) {
        log.warn("The Team Service's checkpoint keys answered {}", r.status());
        return keys;
      }
      Map<String, ECPublicKey> found = new LinkedHashMap<>();
      // A key counts by its own thumbprint, whatever id the listing gives it.
      for (ECPublicKey key : OrgCheckpoint.parseKeySet(TeamsJson.parseObject(r.body(), MAX_BYTES,
          "The checkpoint keys")).values()) {
        String id = EcKeys.thumbprint(key);
        if (pinned.contains(id)) {
          found.put(id, key);
        }
      }
      keys = Map.copyOf(found);
    } catch (ProtocolException | java.io.IOException e) {
      log.warn("The Team Service's checkpoint keys couldn't be read: {}", e.getMessage());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    return keys;
  }
}
