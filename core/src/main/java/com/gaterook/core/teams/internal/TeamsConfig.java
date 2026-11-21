package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.BuildFlags;
import com.gaterook.core.platform.CoreBuild;
import com.gaterook.teams.protocol.EmailIdentity;
import com.gaterook.teams.protocol.IdentityProvider;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Where team features sign in and which Team Service they talk to. A release pins GateRook's client ids at Google and
 * Microsoft; an identity provider without a client id is not offered. A fixed test provider exists only when
 * {@code gateway.teams.test.enabled} is set, for development and tests against a local fake.
 */
@Component
public class TeamsConfig {

  /**
   * GateRook's multitenant public client at Microsoft Entra (any work or school tenant, redirect
   * {@code http://localhost/callback}, scopes openid, profile, email and offline_access, optional ID token claims
   * {@code acct}, {@code email} and {@code xms_edov}). A client id is no secret.
   */
  public static final String ENTRA_CLIENT_ID = "adbb2b68-b37c-4d40-9f9f-6e76ff5e6021";

  /**
   * GateRook's desktop OAuth client at Google (External, in production; scopes openid, email and profile). Google
   * requires its client secret at the token endpoint even for desktop apps and calls it not confidential there; a
   * build gets it as {@code gateway.teams.google.client-secret}, and without it Google is not offered.
   */
  public static final String GOOGLE_CLIENT_ID =
      "1095451952221-q0qf2s56cr2eh2gk297153fg5tbu65is.apps.googleusercontent.com";

  /**
   * The thumbprints of the Team Service's email-identity keys this build trusts (docs/teams.md §3). Empty until the
   * service at https://teams.gaterook.com signs email identities with a key: a release pins that key's thumbprint
   * before it offers sign-in by emailed code, and pins the next one a release before the service changes keys.
   */
  public static final String EMAIL_KEYS = "";

  /** The audience of every email identity the Team Service signs for GateRook. */
  public static final String EMAIL_AUDIENCE = "gaterook";

  /** Exact ICE hosts the Team Service may offer in addition to its own hostname. */
  public static final String ICE_HOSTS = "turn.gaterook.com,stun.cloudflare.com,turn.cloudflare.com";

  /** How the browser signs in at one identity provider. */
  public record Endpoints(String provider, URI authorize, URI token, String scopes, String loopbackHost,
      Map<String, String> extra, String clientId, String clientSecret) {}

  private final URI serviceUrl;
  private final String googleClientId;
  private final String googleClientSecret;
  private final String entraClientId;
  private final boolean testEnabled;
  private final String testIssuer;
  private final String testClientId;
  private final String testKeySet;
  private final String testAuthorize;
  private final String testToken;
  private final List<String> iceHosts;
  private final Duration revalidateAhead;
  private final Duration testLease;
  private final Set<String> emailKeys;
  /** The pinned email-identity keys as this home read them ({@link EmailKeyPins}), once that component started. */
  private volatile EmailIdentity.Keys emailKeySource;

  /** How long before the Team Service's revalidation deadline a core asks the identity provider again. */
  public static final Duration REVALIDATE_AHEAD = Duration.ofHours(18);

  public TeamsConfig(@Value("${gateway.teams.url:https://teams.gaterook.com}") String serviceUrl,
      @Value("${gateway.teams.google.client-id:" + GOOGLE_CLIENT_ID + "}") String googleClientId,
      @Value("${gateway.teams.google.client-secret:}") String googleClientSecret,
      @Value("${gateway.teams.entra.client-id:" + ENTRA_CLIENT_ID + "}") String entraClientId,
      @Value("${gateway.teams.test.enabled:false}") boolean testEnabled,
      @Value("${gateway.teams.test.issuer:}") String testIssuer,
      @Value("${gateway.teams.test.client-id:}") String testClientId,
      @Value("${gateway.teams.test.key-set:}") String testKeySet,
      @Value("${gateway.teams.test.authorize:}") String testAuthorize,
      @Value("${gateway.teams.test.token:}") String testToken,
      @Value("${gateway.teams.test.revalidate-ahead:}") String testRevalidateAhead,
      @Value("${gateway.teams.test.lease:}") String testLease,
      @Value("${gateway.teams.ice-hosts:" + ICE_HOSTS + "}") String iceHosts,
      @Value("${gateway.teams.email-keys:" + EMAIL_KEYS + "}") String emailKeys) {
    this.serviceUrl = URI.create(serviceUrl.endsWith("/") ? serviceUrl.substring(0, serviceUrl.length() - 1)
        : serviceUrl);
    if (!secure(this.serviceUrl)) {
      throw new IllegalArgumentException("gateway.teams.url must be an https address (http only on this computer): "
          + this.serviceUrl);
    }
    this.googleClientId = googleClientId.strip();
    this.googleClientSecret = googleClientSecret.isBlank() ? CoreBuild.value("teams.google.client-secret")
        : googleClientSecret.strip();
    this.entraClientId = entraClientId.strip();
    // A release can't be talked into a test identity provider (BuildFlags).
    this.testEnabled = testEnabled && !BuildFlags.RELEASE;
    this.testIssuer = testIssuer.strip();
    this.testClientId = testClientId.strip();
    this.testKeySet = testKeySet.strip();
    this.testAuthorize = testAuthorize.strip();
    this.testToken = testToken.strip();
    // Times a development build may shorten to see revalidation and leases in minutes; a release keeps its own.
    Duration ahead = this.testEnabled ? duration("gateway.teams.test.revalidate-ahead", testRevalidateAhead) : null;
    this.revalidateAhead = ahead == null ? REVALIDATE_AHEAD : ahead;
    this.testLease = this.testEnabled ? duration("gateway.teams.test.lease", testLease) : null;
    List<String> hosts = new ArrayList<>();
    for (String h : iceHosts.split(",")) {
      if (!h.isBlank()) {
        hosts.add(h.strip().toLowerCase(java.util.Locale.ROOT));
      }
    }
    this.iceHosts = List.copyOf(hosts);
    Set<String> pins = new LinkedHashSet<>();
    for (String id : emailKeys.split(",")) {
      if (!id.isBlank()) {
        pins.add(id.strip());
      }
    }
    this.emailKeys = Set.copyOf(pins);
  }

  /** The thumbprints of the email-identity keys this build pins; empty when it offers no sign-in by code. */
  public Set<String> emailKeys() {
    return emailKeys;
  }

  /** Whether this build signs in by emailed code: only when it pins an email-identity key. */
  public boolean emailOffered() {
    return !emailKeys.isEmpty();
  }

  /** The issuer of the Team Service's email identities: the service's own address and {@code /email}. */
  public String emailIssuer() {
    return serviceUrl + "/email";
  }

  /** Where the pinned email-identity keys are read from, by {@link EmailKeyPins} when it starts. */
  void emailKeySource(EmailIdentity.Keys keys) {
    this.emailKeySource = keys;
  }

  /**
   * Whether a STUN or TURN server on {@code host} may be given to the transport: the Team Service's own host, or one
   * the build names in {@code gateway.teams.ice-hosts} (a host, or {@code .example.com} for every host under it;
   * {@link #ICE_HOSTS} by default). The Team Service issues the servers of a rendezvous; it doesn't choose which hosts
   * this computer sends its requests for them to.
   */
  public boolean iceHost(String host) {
    if (host == null || host.isEmpty()) {
      return false;
    }
    String h = host.toLowerCase(java.util.Locale.ROOT);
    for (String allowed : iceHosts) {
      if (allowed.startsWith(".") ? h.endsWith(allowed) : h.equals(allowed)) {
        return true;
      }
    }
    return h.equals(serviceUrl.getHost().toLowerCase(java.util.Locale.ROOT));
  }

  /**
   * Whether the fixed test identity provider is on (never in a release). Development and tests run with it, on homes
   * whose master key the operating system doesn't protect: they take copies all the same.
   */
  public boolean testProvider() {
    return testEnabled;
  }

  public URI serviceUrl() {
    return serviceUrl;
  }

  /** A positive ISO-8601 duration ({@code PT2M}), or {@code null} for an empty setting. */
  private static Duration duration(String name, String text) {
    if (text == null || text.isBlank()) {
      return null;
    }
    try {
      Duration d = Duration.parse(text.strip());
      if (d.isNegative() || d.isZero()) {
        throw new IllegalArgumentException(name + " must be longer than zero");
      }
      return d;
    } catch (java.time.format.DateTimeParseException e) {
      throw new IllegalArgumentException(name + " must be a duration like PT2M: " + text.strip(), e);
    }
  }

  /**
   * How long before the Team Service's revalidation deadline this core asks the identity provider again:
   * {@link #REVALIDATE_AHEAD}, or what a development build's {@code gateway.teams.test.revalidate-ahead} says.
   */
  public Duration revalidateAhead() {
    return revalidateAhead;
  }

  /**
   * The length of a copy's lease in a development build whose {@code gateway.teams.test.lease} names one (shorter than
   * a day, to see a lease renewed or lapse); empty in a release and by default, where a lease lasts whole days.
   */
  public Optional<Duration> testLease() {
    return Optional.ofNullable(testLease);
  }

  /** {@code https}, or plain {@code http} to this computer (a development Team Service). */
  static boolean secure(URI uri) {
    String host = uri.getHost();
    if (host == null || uri.getUserInfo() != null) {
      return false;
    }
    if ("https".equals(uri.getScheme())) {
      return true;
    }
    return "http".equals(uri.getScheme())
        && (host.equals("127.0.0.1") || host.equals("localhost") || host.equals("[::1]"));
  }

  /** The providers whose ID tokens this build accepts, its own and its peers'. */
  public List<IdentityProvider> providers() {
    List<IdentityProvider> out = new ArrayList<>();
    if (!googleClientId.isEmpty()) {
      out.add(new IdentityProvider.Google(googleClientId));
    }
    if (!entraClientId.isEmpty()) {
      out.add(new IdentityProvider.Entra(entraClientId));
    }
    EmailIdentity.Keys keys = emailKeySource;
    if (emailOffered() && keys != null) {
      out.add(new IdentityProvider.Email(emailIssuer(), EMAIL_AUDIENCE, keys));
    }
    if (testEnabled && !testIssuer.isEmpty()) {
      out.add(new IdentityProvider.Fixed("test", testIssuer, testClientId, URI.create(testKeySet)));
    }
    return out;
  }

  /** The key set addresses this build may fetch: a provider's own, never one a peer or the Team Service names. */
  public boolean allowedKeySet(URI uri) {
    String s = uri.toString();
    if (!googleClientId.isEmpty() && s.equals("https://www.googleapis.com/oauth2/v3/certs")) {
      return true;
    }
    if (!entraClientId.isEmpty() && s.matches(
        "https://login\\.microsoftonline\\.com/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
            + "/discovery/v2\\.0/keys")) {
      return true;
    }
    return testEnabled && !testKeySet.isEmpty() && s.equals(testKeySet);
  }

  /** How to sign in with {@code provider}, when this build offers it. */
  public Optional<Endpoints> endpoints(String provider) {
    return switch (provider) {
      case "google" -> googleClientId.isEmpty() || googleClientSecret.isEmpty() ? Optional.empty()
          : Optional.of(new Endpoints("google",
          URI.create("https://accounts.google.com/o/oauth2/v2/auth"), URI.create("https://oauth2.googleapis.com/token"),
          "openid email profile", "127.0.0.1", Map.of("access_type", "offline"), googleClientId, googleClientSecret));
      case "entra" -> entraClientId.isEmpty() ? Optional.empty() : Optional.of(new Endpoints("entra",
          URI.create("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize"),
          URI.create("https://login.microsoftonline.com/organizations/oauth2/v2.0/token"),
          "openid profile email offline_access", "localhost", Map.of(), entraClientId, ""));
      case "test" -> testEnabled && !testAuthorize.isEmpty() ? Optional.of(new Endpoints("test",
          URI.create(testAuthorize), URI.create(testToken), "openid email profile", "127.0.0.1", Map.of(),
          testClientId, "")) : Optional.empty();
      default -> Optional.empty();
    };
  }

  /**
   * The providers a person can sign in with in this build: Google and Microsoft in the browser, an emailed code when
   * the build pins an email-identity key, and a development build's test provider.
   */
  public List<String> offered() {
    List<String> out = new ArrayList<>(List.of("google", "entra").stream().filter(p -> endpoints(p).isPresent())
        .toList());
    if (emailOffered()) {
      out.add(EmailIdentity.PROVIDER);
    }
    if (endpoints("test").isPresent()) {
      out.add("test");
    }
    return out;
  }
}
