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
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * The Team Service's email-identity keys this build trusts (docs/teams.md §3): the keys of the emailed-code sign-in,
 * which every computer checks an email identity against. The build pins them by their RFC 7638 thumbprints
 * ({@code gateway.teams.email-keys}); the keys themselves are read from the service's listing
 * ({@code /.well-known/gaterook-email-keys}, the same JWK set format as its checkpoint keys) and kept only when their
 * thumbprint is pinned, so the listing can add nothing. A key a build doesn't pin vouches for nobody here.
 */
@Component
public class EmailKeyPins {

  private static final Logger log = LoggerFactory.getLogger(EmailKeyPins.class);

  static final String LISTING = "/.well-known/gaterook-email-keys";
  private static final int MAX_BYTES = 64 * 1024;
  private static final Duration RETRY = Duration.ofMinutes(1);

  private final TeamsConfig config;
  private final TeamHttp http;
  private final Clock clock;
  private volatile Map<String, ECPublicKey> keys = Map.of();
  private volatile Instant readAt = Instant.EPOCH;

  public EmailKeyPins(TeamsConfig config, TeamHttp http, Clock clock) {
    this.config = config;
    this.http = http;
    this.clock = clock;
    config.emailKeySource(this::key);
  }

  /**
   * The pinned key {@code kid}, or {@code null} when this build pins none by that id or the service doesn't list it.
   * A pinned key this home doesn't have yet is read from the listing, at most once a minute.
   */
  public ECPublicKey key(String kid) {
    if (kid == null || !config.emailKeys().contains(kid)) {
      return null;
    }
    Map<String, ECPublicKey> known = keys;
    if (!known.containsKey(kid) && clock.instant().isAfter(readAt.plus(RETRY))) {
      known = read();
    }
    return known.get(kid);
  }

  private synchronized Map<String, ECPublicKey> read() {
    if (!clock.instant().isAfter(readAt.plus(RETRY))) {
      return keys;
    }
    readAt = clock.instant();
    URI listing = URI.create(config.serviceUrl() + LISTING);
    try {
      TeamHttp.Answer r = http.send(HttpRequest.newBuilder(listing).timeout(Duration.ofSeconds(10))
          .header("Accept", "application/json").GET().build(), MAX_BYTES);
      if (r.status() != 200 || r.tooLarge()) {
        log.warn("The Team Service's email-identity keys answered {}", r.status());
        return keys;
      }
      Map<String, ECPublicKey> found = new LinkedHashMap<>();
      // A key counts by its own thumbprint, whatever the listing calls it.
      for (ECPublicKey key : OrgCheckpoint.parseKeySet(TeamsJson.parseObject(r.body(), MAX_BYTES,
          "The email-identity keys")).values()) {
        String id = EcKeys.thumbprint(key);
        if (config.emailKeys().contains(id)) {
          found.put(id, key);
        }
      }
      keys = Map.copyOf(found);
    } catch (ProtocolException | java.io.IOException e) {
      log.warn("The Team Service's email-identity keys couldn't be read: {}", e.getMessage());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    return keys;
  }
}
