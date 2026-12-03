package com.gaterook.core.development.internal.tracker;

import com.gaterook.connector.api.SecretResolver;
import com.gaterook.connector.api.SecretUnavailableException;
import com.gaterook.core.development.internal.persistence.TrackerConnectionRepository;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.SecretFingerprints;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.ScopedSecretResolver;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.core.secrets.SecretVersionChanged;
import java.nio.CharBuffer;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The tokens of the tracker connections signed in in the browser: one encrypted secret per connection (owner kind
 * {@code tracker}, field {@value #FIELD}), read once into memory and renewed there. Atlassian's access token lasts an
 * hour: a few minutes before it ends, GateRook's sign-in service renews it, one renewal at a time per connection
 * (whoever comes second uses the first one's tokens), and the rotating refresh token that comes back is stored with
 * it. GitHub's tokens don't expire and are never renewed.
 *
 * <p>When the provider refuses the refresh token, or refuses a token that can't be renewed, the connection needs a new
 * sign-in: that is stored in place of the tokens, the connection is kept, and its calls say "Sign in again". When the
 * sign-in service can't be reached, the current token serves while it lasts and the renewal is tried again later,
 * waiting longer each time; once the token has run out, its calls say that the service couldn't be reached.
 */
final class SignInTokens {

  static final String FIELD = "sign-in";
  /** How long before its end an access token is renewed. */
  static final Duration RENEW_BEFORE = Duration.ofMinutes(5);

  private static final Logger log = LoggerFactory.getLogger(SignInTokens.class);
  private static final Duration FIRST_WAIT = Duration.ofSeconds(30);
  private static final Duration LONGEST_WAIT = Duration.ofMinutes(10);
  /** The access and refresh tokens of the last four renewals stay known to the masker. */
  private static final int KEEP_TOKENS = 8;
  private static final Pattern ACCESS = Pattern.compile("[\\x21-\\x7e]{1,16384}");
  private static final Pattern REFRESH = Pattern.compile("[\\x21-\\x7e]{1,8192}");

  /** One connection's tokens, or none once it needs a new sign-in. Never shown, never logged. */
  record Bundle(String accessToken, String refreshToken, Instant expiresAt, boolean needsSignIn) {

    static Bundle of(SignInBroker.Issued issued, Instant now, String keptRefresh) {
      return new Bundle(issued.accessToken(), issued.refreshToken() != null ? issued.refreshToken() : keptRefresh,
          issued.expiresIn() == null ? null : now.plusSeconds(issued.expiresIn()), false);
    }

    static Bundle needing() {
      return new Bundle(null, null, null, true);
    }

    /** Whether the access token ends within {@code margin}; one without an end never does. */
    boolean endsWithin(Duration margin, Instant now) {
      return expiresAt != null && !now.plus(margin).isBefore(expiresAt);
    }

    @Override
    public String toString() {
      return "Bundle[‹secret›]";
    }
  }

  private final OAuthApps apps;
  private final SignInBroker broker;
  private final SecretService secrets;
  private final TrackerConnectionRepository connections;
  private final EventBus events;
  private final Clock clock;
  private final JsonMapper json;
  private final TransactionTemplate writeTx;
  private final Map<String, Holder> holders = new ConcurrentHashMap<>();

  SignInTokens(OAuthApps apps, SignInBroker broker, SecretService secrets, TrackerConnectionRepository connections,
      EventBus events, Clock clock, JsonMapper json, PlatformTransactionManager transactions) {
    this.apps = apps;
    this.broker = broker;
    this.secrets = secrets;
    this.connections = connections;
    this.events = events;
    this.clock = clock;
    this.json = json;
    this.writeTx = new TransactionTemplate(transactions);
  }

  /** The tokens a new sign-in brought. */
  Bundle bundle(SignInBroker.Issued issued) {
    return Bundle.of(issued, clock.instant(), null);
  }

  /** The access token of connection {@code id} for one request, renewed first when it is about to end. */
  Credential credential(String id, String name, String kind) {
    OAuthApps.App app = apps.app(kind);
    return new Credential() {
      @Override
      public Held open() {
        char[] chars = usable(holder(id), app, name).accessToken().toCharArray();
        return new Held() {
          @Override
          public char[] chars() {
            return chars;
          }

          @Override
          public void close() {
            Arrays.fill(chars, '\0');
          }

          @Override
          public String toString() {
            return "‹secret›";
          }
        };
      }

      @Override
      public boolean renew(char[] refused) {
        return renewAfter(holder(id), app, name, refused);
      }
    };
  }

  /** Whether connection {@code id} has to be signed in again; {@code false} when its tokens can't be read right now. */
  boolean needsSignIn(String id) {
    try {
      Bundle b = holder(id).load();
      return b == null || b.needsSignIn();
    } catch (RuntimeException e) {
      return false;
    }
  }

  /**
   * Makes {@code next} the tokens of connection {@code id} once {@code commit} stored them ({@link #store}, in its
   * transaction, with its Setup change), while no renewal of the connection runs.
   */
  void replace(String id, Bundle next, Runnable commit) {
    Holder h = holder(id);
    h.lock.lock();
    try {
      commit.run();
      h.bundle = next;
      h.loaded = true;
      h.failures = 0;
      h.retryAt = null;
    } catch (RuntimeException e) {
      if (!h.loaded) {
        holders.remove(id, h);
      }
      throw e;
    } finally {
      h.lock.unlock();
    }
    learn(id, next);
  }

  /** Stores {@code bundle} as connection {@code id}'s sign-in; joins the caller's transaction. */
  void store(String id, String name, Bundle bundle) {
    secrets.storeIssued(TrackerConnections.owner(id), FIELD, "tracker/" + name + "/" + FIELD, write(bundle));
  }

  /**
   * Stores what a renewal brought, or that a new sign-in is needed, while the connection exists: a renewal that ends
   * after a disconnect stores nothing, so no token outlives its connection.
   */
  private void storeRenewed(String id, String name, Bundle bundle) {
    writeTx.executeWithoutResult(s -> {
      if (connections.existsById(id)) {
        store(id, name, bundle);
      }
    });
  }

  /** Forgets a disconnected connection's tokens; the secret went with it. */
  void forget(String id) {
    holders.remove(id);
  }

  /** A sign-in replaced by hand (Secrets › Replace) is read again. */
  @TransactionalEventListener
  public void onSecretVersionChanged(SecretVersionChanged event) {
    if (event.owner().kind() == SecretOwner.Kind.TRACKER && FIELD.equals(event.field())) {
      holders.remove(event.owner().id());
    }
  }

  // ── Renewal ─────────────────────────────────────────────────────────────────────────────────────────────────

  private Bundle usable(Holder h, OAuthApps.App app, String name) {
    Bundle b = h.load();
    if (b == null || b.needsSignIn()) {
      throw signInAgain(app, name);
    }
    if (!b.endsWithin(RENEW_BEFORE, clock.instant())) {
      return b;
    }
    if (!app.renews() || b.refreshToken() == null) {
      if (!b.endsWithin(Duration.ZERO, clock.instant())) {
        return b;
      }
      throw markNeedsSignIn(h, app, name);
    }
    try {
      return renew(h, b, app, name);
    } catch (TrackerException e) {
      // The service couldn't renew it now: the current token serves while it lasts.
      if (e.kind() == Kind.UNAVAILABLE && !b.endsWithin(Duration.ZERO, clock.instant())) {
        return b;
      }
      throw e;
    }
  }

  /** A 401 for {@code refused}: the token another call renewed meanwhile, or a renewal now. */
  private boolean renewAfter(Holder h, OAuthApps.App app, String name, char[] refused) {
    h.lock.lock();
    try {
      Bundle current = h.load();
      if (current == null || current.needsSignIn()) {
        throw signInAgain(app, name);
      }
      if (!current.accessToken().contentEquals(CharBuffer.wrap(refused))) {
        return true;
      }
      if (!app.renews() || current.refreshToken() == null) {
        throw markNeedsSignIn(h, app, name);
      }
      renew(h, current, app, name);
      return true;
    } finally {
      h.lock.unlock();
    }
  }

  /** One renewal at a time per connection; a renewal that failed for want of the service waits before the next. */
  private Bundle renew(Holder h, Bundle seen, OAuthApps.App app, String name) {
    h.lock.lock();
    try {
      Bundle current = h.bundle;
      if (current == null || current.needsSignIn()) {
        throw signInAgain(app, name);
      }
      if (current != seen && !current.endsWithin(RENEW_BEFORE, clock.instant())) {
        return current;
      }
      if (h.retryAt != null && clock.instant().isBefore(h.retryAt)) {
        throw unreachable(app);
      }
      SignInBroker.Issued issued;
      try {
        issued = broker.refresh(app, current.refreshToken());
      } catch (SignInBroker.Failure f) {
        if (f.kind() == SignInBroker.Failure.Kind.GRANT) {
          throw markNeedsSignIn(h, app, name);
        }
        h.failures++;
        h.retryAt = clock.instant().plus(f.retryAfter() != null ? f.retryAfter() : wait(h.failures));
        throw switch (f.kind()) {
          case UNAVAILABLE -> unreachable(app);
          case BUSY -> new TrackerException(Kind.UNAVAILABLE, busy(apps, app));
          default -> new TrackerException(Kind.UNAVAILABLE, "GateRook couldn't renew the sign-in of " + name + ". Try "
              + "again later, or connect with " + app.tokenWord() + ".");
        };
      }
      Bundle next = Bundle.of(issued, clock.instant(), current.refreshToken());
      learn(h.id, next);
      h.bundle = next;
      h.failures = 0;
      h.retryAt = null;
      try {
        storeRenewed(h.id, name, next);
      } catch (RuntimeException e) {
        // The new tokens work from memory; after a restart the refresh token stored before may be refused.
        log.warn("The renewed sign-in of ticket system connection {} wasn't stored: {}", h.id, e.getClass().getSimpleName());
      }
      return next;
    } finally {
      h.lock.unlock();
    }
  }

  /** Stores that connection {@code h} needs a new sign-in, tells the pages, and says so. */
  private TrackerException markNeedsSignIn(Holder h, OAuthApps.App app, String name) {
    h.lock.lock();
    try {
      h.bundle = Bundle.needing();
      h.loaded = true;
      try {
        storeRenewed(h.id, name, h.bundle);
      } catch (RuntimeException e) {
        log.warn("That ticket system connection {} needs a new sign-in wasn't stored: {}", h.id,
            e.getClass().getSimpleName());
      }
    } finally {
      h.lock.unlock();
    }
    events.publish("development.trackers", json.createObjectNode().put("changed", true).put("connectionId", h.id));
    return signInAgain(app, name);
  }

  private static TrackerException signInAgain(OAuthApps.App app, String name) {
    return new TrackerException(Kind.REJECTED, app.name() + " no longer accepts GateRook's sign-in for " + name
        + ". Sign in again.");
  }

  /** What the person reads when the sign-in service, or the provider behind it, can't take a call now. */
  static String busy(OAuthApps apps, OAuthApps.App app) {
    return apps.serviceHost() + " is busy. Try again in a minute, or connect with " + app.tokenWord() + ".";
  }

  private TrackerException unreachable(OAuthApps.App app) {
    return new TrackerException(Kind.UNAVAILABLE, "Couldn't reach GateRook's sign-in service at "
        + apps.serviceHost() + ". Try again in a moment, or connect with " + app.tokenWord() + ".");
  }

  private static Duration wait(int failures) {
    Duration next = FIRST_WAIT.multipliedBy(1L << Math.min(failures - 1, 10));
    return next.compareTo(LONGEST_WAIT) > 0 ? LONGEST_WAIT : next;
  }

  // ── Storage ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** One connection's tokens in memory, and the lock its renewals take one at a time. */
  private final class Holder {
    final String id;
    final ReentrantLock lock = new ReentrantLock();
    volatile Bundle bundle;
    volatile boolean loaded;
    /** Renewals in a row that failed for want of the service, and when the next may be tried; under the lock. */
    int failures;
    Instant retryAt;

    Holder(String id) {
      this.id = id;
    }

    /** The stored tokens, read once; {@code null} when there are none. A read that fails is tried again next time. */
    Bundle load() {
      if (loaded) {
        return bundle;
      }
      lock.lock();
      try {
        if (!loaded) {
          bundle = read(id);
          loaded = true;
        }
        return bundle;
      } finally {
        lock.unlock();
      }
    }
  }

  private Holder holder(String id) {
    return holders.computeIfAbsent(id, Holder::new);
  }

  private Bundle read(String id) {
    try (ScopedSecretResolver resolver = secrets.resolver(TrackerConnections.owner(id), Set.of(FIELD), new Taint())) {
      if (!resolver.isSet(FIELD)) {
        return null;
      }
      try (SecretResolver.Secret secret = resolver.secret(FIELD)) {
        Bundle b = parse(secret.chars());
        learn(id, b);
        return b;
      }
    } catch (SecretUnavailableException e) {
      throw new TrackerException(Kind.REJECTED, "The sign-in of this connection can't be read: "
          + TrackerHttp.clean(e.getMessage()) + " Sign in again.");
    }
  }

  /** A stored sign-in; anything else in its place (a value typed in Secrets) asks for a new sign-in. */
  private Bundle parse(char[] chars) {
    try {
      JsonNode n = json.readTree(new String(chars));
      if (n.path("needsSignIn").asBoolean(false)) {
        return Bundle.needing();
      }
      String access = n.path("access").asString("");
      JsonNode refresh = n.path("refresh");
      JsonNode expires = n.path("expiresAt");
      boolean ok = ACCESS.matcher(access).matches()
          && (refresh.isNull() || refresh.isMissingNode() || REFRESH.matcher(refresh.asString("")).matches())
          && (expires.isNull() || expires.isMissingNode() || expires.isIntegralNumber());
      if (!ok) {
        return Bundle.needing();
      }
      return new Bundle(access, refresh.isString() ? refresh.asString() : null,
          expires.isIntegralNumber() ? Instant.ofEpochSecond(expires.asLong()) : null, false);
    } catch (JacksonException | IllegalArgumentException | java.time.DateTimeException e) {
      return Bundle.needing();
    }
  }

  private char[] write(Bundle b) {
    ObjectNode n = json.createObjectNode();
    if (b.needsSignIn()) {
      n.put("needsSignIn", true);
    } else {
      n.put("access", b.accessToken());
      if (b.refreshToken() != null) {
        n.put("refresh", b.refreshToken());
      }
      if (b.expiresAt() != null) {
        n.put("expiresAt", b.expiresAt().getEpochSecond());
      }
    }
    return json.writeValueAsString(n).toCharArray();
  }

  /** The tokens of a sign-in are masked wherever they show up; a connection's renewals replace each other. */
  private static void learn(String id, Bundle b) {
    if (b == null || b.needsSignIn()) {
      return;
    }
    List<String> tokens = new ArrayList<>();
    tokens.add(b.accessToken());
    if (b.refreshToken() != null) {
      tokens.add(b.refreshToken());
    }
    SecretFingerprints.process().learnReplacing("tracker-sign-in:" + id, KEEP_TOKENS, tokens.toArray(String[]::new));
  }
}
