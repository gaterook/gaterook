package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.IdTokens;
import com.gaterook.teams.protocol.ProtocolException;
import java.net.URI;
import java.net.http.HttpRequest;
import java.security.interfaces.RSAPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * The identity providers' published signing keys, fetched by this core itself (never from the Team Service), cached as
 * their HTTP headers allow (one hour by default, a day at most), and fetched again for an unknown {@code kid} at most
 * every five minutes. Only the key sets of the providers this build pins are fetched.
 */
@Component
public class KeySets implements IdTokens.KeySource {

  private static final Logger log = LoggerFactory.getLogger(KeySets.class);
  private static final Duration DEFAULT_AGE = Duration.ofHours(1);
  private static final Duration MAX_AGE = Duration.ofDays(1);
  private static final Duration MISS_INTERVAL = Duration.ofMinutes(5);
  private static final Pattern MAX_AGE_HEADER = Pattern.compile("max-age=(\\d{1,9})");
  private static final int MAX_BYTES = 64 * 1024;

  /** After a fetch that failed, the same address isn't asked again for this long. */
  private static final Duration FAILED_INTERVAL = Duration.ofMinutes(5);
  /** Keys kept past their age because a refresh failed are used for at most this long. */
  private static final Duration STALE_LIMIT = Duration.ofDays(2);
  /**
   * Key sets remembered. Google has one and each Entra tenant its own, named by a token nobody verified yet, so the
   * number is bounded: the least recently used one goes first.
   */
  private static final int MAX_SETS = 64;

  private record Entry(Map<String, RSAPublicKey> keys, Instant fetchedAt, Duration age) {}

  private final TeamsConfig config;
  private final TeamHttp http;
  private final Clock clock;
  private final Map<URI, Entry> cache = java.util.Collections.synchronizedMap(lru());
  private final Map<URI, Instant> lastMiss = java.util.Collections.synchronizedMap(lru());
  private final Map<URI, Instant> lastFailure = java.util.Collections.synchronizedMap(lru());

  private static <V> java.util.LinkedHashMap<URI, V> lru() {
    return new java.util.LinkedHashMap<>(16, 0.75f, true) {
      @Override
      protected boolean removeEldestEntry(Map.Entry<URI, V> eldest) {
        return size() > MAX_SETS;
      }
    };
  }

  public KeySets(TeamsConfig config, TeamHttp http, Clock clock) {
    this.config = config;
    this.http = http;
    this.clock = clock;
  }

  @Override
  public RSAPublicKey key(URI keySet, String kid) {
    if (!config.allowedKeySet(keySet)) {
      return null;
    }
    Instant now = clock.instant();
    Entry entry = cache.get(keySet);
    if (entry == null || now.isAfter(entry.fetchedAt().plus(entry.age()))) {
      Instant failed = lastFailure.get(keySet);
      if (failed == null || now.isAfter(failed.plus(FAILED_INTERVAL))) {
        entry = fetch(keySet, now);
      }
      // Keys a failed refresh left in place are used a while longer, then not at all.
      if (entry != null && now.isAfter(entry.fetchedAt().plus(entry.age()).plus(STALE_LIMIT))) {
        cache.remove(keySet);
        entry = null;
      }
    } else if (!entry.keys().containsKey(kid)) {
      Instant miss = lastMiss.get(keySet);
      if (miss == null || now.isAfter(miss.plus(MISS_INTERVAL))) {
        lastMiss.put(keySet, now);
        entry = fetch(keySet, now);
      }
    }
    return entry == null ? null : entry.keys().get(kid);
  }

  private Entry fetch(URI keySet, Instant now) {
    try {
      TeamHttp.Answer r = http.send(HttpRequest.newBuilder(keySet).timeout(Duration.ofSeconds(10))
          .header("Accept", "application/json").GET().build(), MAX_BYTES);
      if (r.status() != 200 || r.tooLarge()) {
        log.warn("The identity provider's key set at {} answered {}", keySet.getHost(), r.status());
        lastFailure.put(keySet, now);
        return cache.get(keySet);
      }
      Duration age = DEFAULT_AGE;
      Matcher m = MAX_AGE_HEADER.matcher(r.headers().firstValue("Cache-Control").orElse(""));
      if (m.find()) {
        age = Duration.ofSeconds(Math.min(Long.parseLong(m.group(1)), MAX_AGE.toSeconds()));
      }
      Entry entry = new Entry(IdTokens.parseKeySet(r.body()), now, age);
      cache.put(keySet, entry);
      lastFailure.remove(keySet);
      return entry;
    } catch (ProtocolException | java.io.IOException e) {
      log.warn("The identity provider's key set at {} couldn't be read: {}", keySet.getHost(), e.getMessage());
      lastFailure.put(keySet, now);
      return cache.get(keySet);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return cache.get(keySet);
    }
  }
}
