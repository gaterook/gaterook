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
 * at Microsoft, and the thumbprints of the Team Service's email-identity keys ({@link Email}); only a test or
 * development build adds a {@link Fixed} provider, for a local fake.
 */
public sealed interface IdentityProvider permits IdentityProvider.Google, IdentityProvider.Entra,
    IdentityProvider.Fixed, IdentityProvider.Email {

  /** {@code google}, {@code entra}, or the fixed provider's id. */
  String id();

  /** Whether this provider issued a token with {@code iss}. */
  boolean issues(String iss, ObjectNode claims);

  /** Where this provider publishes the keys for {@code iss}; {@code null} for a provider whose keys a build pins. */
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
      String hd = Claims.domain(claims, "hd");
      // Google vouches for the address only inside a Workspace domain or at gmail.com; elsewhere email_verified says
      // the mailbox answered once, when the account was made.
      boolean verified = Claims.isTrue(claims.get("email_verified")) && email != null
          && (hd != null || email.endsWith("@gmail.com"));
      return new VerifiedIdentity(id(), "google:" + sub, hd, email, verified, null, Claims.name(claims), false,
          Claims.issuedAt(claims));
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
      JsonNode idp = claims.get("idp");
      JsonNode acct = claims.get("acct");
      // A guest: another issuer signed the person in (idp), or the tenant lists the account as a guest (acct 1).
      // Anything unexpected in either claim counts as a guest, the stricter reading.
      boolean guest = (idp != null && !idp.isNull() && !(idp.isString() && idp.stringValue().equals(iss)))
          || (acct != null && !acct.isNull() && !(acct.isIntegralNumber() && acct.canConvertToLong()
              && acct.longValue() == 0) && !(acct.isString() && "0".equals(acct.stringValue())));
      String email = Claims.email(claims, "email");
      String upn = Claims.email(claims, "preferred_username");
      // GateRook's registration asks for xms_edov: the email counts as verified only when its domain's owner was
      // verified. Without the claim (another registration), an email present at all is taken as verified, which
      // removeUnverifiedEmailClaim guarantees for a multitenant application.
      JsonNode edov = claims.get("xms_edov");
      boolean verified = email != null && (edov == null || Claims.isTrue(edov));
      return new VerifiedIdentity(id(), "entra:" + tid + ":" + oid, tid, email, verified, upn, Claims.name(claims),
          guest, Claims.issuedAt(claims));
    }
  }

  /**
   * Addresses an emailed code vouches for (docs/teams.md §3): the Team Service mails a code to an address at a public
   * mail domain no other sign-in vouches for, and when the code comes back from the computer that asked for it, signs
   * an email identity ({@link EmailIdentity}) with its email-identity key. Its keys are the verifier's pins, never a
   * key set: {@link #keySet} names none, and {@link #verifySignature} takes the key from {@code keys}. Such a person
   * has no organization and is external everywhere; the account key is derived from the address.
   *
   * @param issuer   the issuer the Team Service signs as
   * @param audience the audience it signs for
   * @param keys     the email-identity keys this verifier pins
   */
  record Email(String issuer, String audience, EmailIdentity.Keys keys) implements IdentityProvider {

    @Override
    public String id() {
      return EmailIdentity.PROVIDER;
    }

    @Override
    public boolean issues(String iss, ObjectNode claims) {
      return issuer.equals(iss);
    }

    /** None: an email identity's key is pinned, never fetched. */
    @Override
    public URI keySet(String iss, ObjectNode claims) {
      return null;
    }

    /** Verifies an email identity's signature with a pinned key ({@link EmailIdentity}). */
    public void verifySignature(IdTokens.Parsed token) {
      EmailIdentity.verifySignature(token, keys);
    }

    @Override
    public VerifiedIdentity identity(ObjectNode claims) {
      return EmailIdentity.identity(claims, issuer, audience);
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
      return new VerifiedIdentity(id, id + ":" + sub, Claims.domain(claims, "hd"), Claims.email(claims, "email"),
          Claims.isTrue(claims.get("email_verified")), null, Claims.name(claims), false, Claims.issuedAt(claims));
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

    /** A claim that should be an address: {@code null} when it is absent or isn't one. */
    static String email(ObjectNode claims, String name) {
      JsonNode value = claims.get(name);
      if (value == null || !value.isString()) {
        return null;
      }
      try {
        return Addresses.normalize(value.stringValue());
      } catch (ProtocolException e) {
        return null;
      }
    }

    /**
     * The organization's domain claim, lowercased: {@code null} when absent or empty; a value that isn't a host name
     * refuses the token, since it would decide who counts as internal.
     */
    static String domain(ObjectNode claims, String name) {
      JsonNode value = claims.get(name);
      if (value == null || value.isNull() || (value.isString() && value.stringValue().isEmpty())) {
        return null;
      }
      String domain = value.isString() ? value.stringValue().toLowerCase(Locale.ROOT) : "";
      if (domain.length() > 253 || !domain.matches("[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+")) {
        throw new ProtocolException("malformed", "The ID token's organization is not a domain name");
      }
      return domain;
    }

    /** The display name, for showing only: at most 200 characters, {@code null} when absent or empty. */
    static String name(ObjectNode claims) {
      JsonNode value = claims.get("name");
      if (value == null || !value.isString()) {
        return null;
      }
      String name = value.stringValue().strip();
      if (name.isEmpty()) {
        return null;
      }
      return name.codePointCount(0, name.length()) > 200 ? name.substring(0, name.offsetByCodePoints(0, 200)) : name;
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
