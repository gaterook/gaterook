package com.gaterook.teams.protocol;

import java.net.URI;
import java.time.Instant;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The rules for one identity provider's ID tokens (docs/teams.md §3). A release pins GateRook's client id at Google and
 * at Microsoft; only a test or development build adds a {@link Fixed} provider, for a local fake.
 */
public sealed interface IdentityProvider permits IdentityProvider.Google, IdentityProvider.Entra,
    IdentityProvider.Fixed {

  /** {@code google}, {@code entra}, or the fixed provider's id. */
  String id();

  /** Whether this provider issued a token with {@code iss}. */
  boolean issues(String iss, ObjectNode claims);

  /** Where this provider publishes the keys for {@code iss}. */
  URI keySet(String iss, ObjectNode claims);

  /** Applies the provider's audience and identity rules to verified claims. */
  VerifiedIdentity identity(ObjectNode claims);

  /** Google accounts; teams need Workspace accounts ({@code hd}). */
  record Google(String clientId) implements IdentityProvider {

    private static final URI KEYS = URI.create("https://www.googleapis.com/oauth2/v3/certs");

    @Override
    public String id() {
      return "google";
    }

    @Override
    public boolean issues(String iss, ObjectNode claims) {
      return "https://accounts.google.com".equals(iss) || "accounts.google.com".equals(iss);
    }

    @Override
    public URI keySet(String iss, ObjectNode claims) {
      return KEYS;
    }

    @Override
    public VerifiedIdentity identity(ObjectNode claims) {
      Claims.audience(claims, clientId, true);
      String sub = TeamsJson.text(claims, "sub", 255, "The ID token");
      String email = Claims.email(claims, "email");
      boolean verified = Claims.isTrue(claims.get("email_verified"));
      String hd = Claims.domain(TeamsJson.optionalText(claims, "hd", 253, "The ID token"));
      return new VerifiedIdentity(id(), "google:" + sub, hd, email, verified, null,
          TeamsJson.optionalText(claims, "name", 200, "The ID token"), false, Claims.issuedAt(claims));
    }
  }

  /** Microsoft Entra work and school accounts; the consumer tenant is refused, and B2B guests are marked. */
  record Entra(String clientId) implements IdentityProvider {

    /** The tenant of personal Microsoft accounts. */
    public static final String CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

    private static final Pattern ISSUER = Pattern.compile(
        "https://login\\.microsoftonline\\.com/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/v2\\.0");
    private static final Pattern GUID = Pattern.compile(
        "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");

    @Override
    public String id() {
      return "entra";
    }

    @Override
    public boolean issues(String iss, ObjectNode claims) {
      Matcher m = ISSUER.matcher(iss);
      return m.matches() && m.group(1).equals(claims.path("tid").asString(""));
    }

    @Override
    public URI keySet(String iss, ObjectNode claims) {
      return URI.create("https://login.microsoftonline.com/" + claims.path("tid").asString("")
          + "/discovery/v2.0/keys");
    }

    @Override
    public VerifiedIdentity identity(ObjectNode claims) {
      Claims.audience(claims, clientId, false);
      String tid = TeamsJson.text(claims, "tid", 36, "The ID token");
      String oid = TeamsJson.text(claims, "oid", 36, "The ID token").toLowerCase(Locale.ROOT);
      if (!GUID.matcher(tid).matches() || !GUID.matcher(oid).matches()) {
        throw new ProtocolException("malformed", "The ID token's tenant or object id is not a GUID");
      }
      if (CONSUMER_TENANT.equals(tid)) {
        throw new ProtocolException("not-allowed", "Personal Microsoft accounts can't use team features");
      }
      String iss = TeamsJson.text(claims, "iss", 200, "The ID token");
      String idp = TeamsJson.optionalText(claims, "idp", 200, "The ID token");
      JsonNode acct = claims.get("acct");
      boolean guest = (idp != null && !idp.equals(iss)) || (acct != null && acct.isIntegralNumber()
          && acct.longValue() == 1);
      String email = Claims.email(claims, "email");
      String upn = Claims.email(claims, "preferred_username");
      // GateRook's registration asks for xms_edov: the email counts as verified only when its domain's owner was
      // verified. Without the claim (another registration), an email present at all is taken as verified, which
      // removeUnverifiedEmailClaim guarantees for a multitenant application.
      JsonNode edov = claims.get("xms_edov");
      boolean verified = email != null && (edov == null || Claims.isTrue(edov));
      return new VerifiedIdentity(id(), "entra:" + tid + ":" + oid, tid, email, verified, upn,
          TeamsJson.optionalText(claims, "name", 200, "The ID token"), guest, Claims.issuedAt(claims));
    }
  }

  /**
   * A provider at one fixed issuer, for tests and development builds only: a local fake with its own key set. Its
   * organization is the {@code hd} claim.
   */
  record Fixed(String id, String issuer, String clientId, URI keys) implements IdentityProvider {

    @Override
    public boolean issues(String iss, ObjectNode claims) {
      return issuer.equals(iss);
    }

    @Override
    public URI keySet(String iss, ObjectNode claims) {
      return keys;
    }

    @Override
    public VerifiedIdentity identity(ObjectNode claims) {
      Claims.audience(claims, clientId, true);
      String sub = TeamsJson.text(claims, "sub", 255, "The ID token");
      return new VerifiedIdentity(id, id + ":" + sub,
          Claims.domain(TeamsJson.optionalText(claims, "hd", 253, "The ID token")), Claims.email(claims, "email"),
          Claims.isTrue(claims.get("email_verified")), null,
          TeamsJson.optionalText(claims, "name", 200, "The ID token"), false, Claims.issuedAt(claims));
    }
  }

  /** Shared claim rules. */
  final class Claims {

    private Claims() {}

    static void audience(ObjectNode claims, String clientId, boolean checkAzp) {
      JsonNode aud = claims.get("aud");
      boolean ok;
      if (aud != null && aud.isString()) {
        ok = clientId.equals(aud.stringValue());
      } else if (aud != null && aud.isArray()) {
        ok = false;
        for (JsonNode a : aud) {
          ok |= a.isString() && clientId.equals(a.stringValue());
        }
        ok &= checkAzp && clientId.equals(claims.path("azp").asString(""));
      } else {
        ok = false;
      }
      if (ok && checkAzp && claims.has("azp") && !clientId.equals(claims.path("azp").asString(""))) {
        ok = false;
      }
      if (!ok) {
        throw new ProtocolException("wrong-audience", "The ID token was not issued to GateRook");
      }
    }

    static boolean isTrue(JsonNode value) {
      return value != null && ((value.isBoolean() && value.booleanValue())
          || (value.isString() && "true".equals(value.stringValue())));
    }

    static String email(ObjectNode claims, String name) {
      String value = TeamsJson.optionalText(claims, name, 320, "The ID token");
      if (value == null) {
        return null;
      }
      try {
        return Addresses.normalize(value);
      } catch (ProtocolException e) {
        return null;
      }
    }

    static String domain(String value) {
      return value == null ? null : value.toLowerCase(Locale.ROOT);
    }

    static Instant issuedAt(ObjectNode claims) {
      long iat = TeamsJson.integer(claims, "iat", "The ID token");
      if (iat <= 0) {
        throw new ProtocolException("malformed", "The ID token has no issue time");
      }
      return Instant.ofEpochSecond(iat);
    }
  }
}
