package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.math.BigInteger;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.KeyPair;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * Email identities in device certificates (docs/teams.md §3, §4): what the Team Service signs, what every verifier
 * takes, and everything it refuses.
 */
class EmailIdentityTest {

  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Instant NOW = Instant.ofEpochSecond(1_795_000_000L);
  private static final Clock CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);
  private static final String ISSUER = "https://teams.gaterook.com/email";
  private static final String AUDIENCE = "gaterook";
  private static final String GOOGLE_CLIENT = "1234-desktop.apps.googleusercontent.com";
  private static final String ALICE = "alice@outlook.com";

  private final OrgSigner issuerKey = signer(EcKeys.generate(RANDOM));
  private final OrgSigner otherKey = signer(EcKeys.generate(RANDOM));
  private final IdentityProvider.Email email = new IdentityProvider.Email(ISSUER, AUDIENCE, pins(issuerKey));
  private final FakeIdp google = new FakeIdp("g-key-1", URI.create("https://www.googleapis.com/oauth2/v3/certs"));
  private final List<IdentityProvider> providers = List.of(new IdentityProvider.Google(GOOGLE_CLIENT), email);
  private final DeviceKey device = DeviceKey.generate(RANDOM);

  private static OrgSigner signer(KeyPair pair) {
    ECPublicKey publicKey = (ECPublicKey) pair.getPublic();
    String id = EcKeys.thumbprint(publicKey);
    return new OrgSigner() {
      @Override
      public String id() {
        return id;
      }

      @Override
      public ECPublicKey publicKey() {
        return publicKey;
      }

      @Override
      public byte[] sign(byte[] data) {
        return EcKeys.sign(pair.getPrivate(), data);
      }
    };
  }

  private static EmailIdentity.Keys pins(OrgSigner... keys) {
    return kid -> {
      for (OrgSigner k : keys) {
        if (k.id().equals(kid)) {
          return k.publicKey();
        }
      }
      return null;
    };
  }

  private ObjectNode cic() {
    return Cic.create(Cic.Purpose.ENROLL, device.publicKey(), "challenge-0123456789", NOW.minusSeconds(30), RANDOM);
  }

  private String token(ObjectNode cic, String address) {
    return EmailIdentity.sign(issuerKey, ISSUER, AUDIENCE, address, Cic.nonce(cic), NOW.minusSeconds(20));
  }

  private DeviceCertificates.Verified verify(DeviceCertificates.Certificate cert) {
    return DeviceCertificates.verify(cert, providers, google.source(),
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK);
  }

  /** A token whose header and claims are as given, signed by {@code key}. */
  private static String raw(OrgSigner key, ObjectNode header, ObjectNode claims) {
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(Jcs.bytes(claims));
    return input + "." + B64.encode(key.sign(input.getBytes(StandardCharsets.US_ASCII)));
  }

  private ObjectNode header(OrgSigner key) {
    ObjectNode h = TeamsJson.object();
    h.put("alg", "ES256");
    h.put("kid", key.id());
    h.put("typ", EmailIdentity.TYP);
    return h;
  }

  private ObjectNode claims(ObjectNode cic, String address) {
    ObjectNode c = TeamsJson.object();
    c.put("iss", ISSUER);
    c.put("aud", AUDIENCE);
    c.put("sub", EmailIdentity.subject(address));
    c.put("email", address);
    c.put("email_verified", true);
    c.put("nonce", Cic.nonce(cic));
    c.put("iat", NOW.getEpochSecond() - 20);
    c.put("exp", NOW.getEpochSecond() + 580);
    return c;
  }

  private DeviceCertificates.Certificate certificate(ObjectNode cic, String token) {
    return DeviceCertificates.create(device, token, cic);
  }

  @Test
  void aCodeTheServiceSignedBindsTheDeviceToTheAddressAsAnExternalPerson() {
    ObjectNode cic = cic();
    DeviceCertificates.Verified v = verify(certificate(cic, token(cic, ALICE)));
    VerifiedIdentity identity = v.identity();
    assertThat(identity.provider()).isEqualTo("email");
    assertThat(identity.accountKey()).isEqualTo(EmailIdentity.accountKey(ALICE)).startsWith("email:").hasSize(49);
    assertThat(identity.email()).isEqualTo(ALICE);
    assertThat(identity.emailVerified()).isTrue();
    assertThat(identity.organization()).isNull();
    assertThat(identity.ownOrganization()).isNull();
    assertThat(identity.guest()).isFalse();
    assertThat(identity.vouchesFor("Alice@Outlook.com")).isTrue();
    assertThat(identity.vouchesFor("bob@outlook.com")).isFalse();
    assertThat(identity.relationTo(ALICE, "acme.example")).isEqualTo(VerifiedIdentity.Relation.EXTERNAL);
    assertThat(identity.relationTo(ALICE, null)).isEqualTo(VerifiedIdentity.Relation.EXTERNAL);
    assertThat(v.deviceId()).isEqualTo(device.id());
  }

  @Test
  void oneAddressIsOneAccountThatEveryVerifierRecomputes() {
    assertThat(EmailIdentity.accountKey(ALICE)).isEqualTo(EmailIdentity.accountKey(ALICE))
        .isNotEqualTo(EmailIdentity.accountKey("alice@hotmail.com"));
    assertThat(EmailIdentity.subject(ALICE)).hasSize(43).matches("[A-Za-z0-9_-]{43}");
    // The organization log takes it as an account key of the email provider.
    ObjectNode account = OrgOperation.account("email", EmailIdentity.accountKey(ALICE));
    assertThat(OrgOperation.account(account).key()).isEqualTo(EmailIdentity.accountKey(ALICE));
    assertThatThrownBy(() -> EmailIdentity.subject("Alice@Outlook.com")).isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void onlyPublicDomainsThatNoOtherSignInVouchesForGetACode() {
    assertThat(EmailIdentity.offeredFor(ALICE)).isTrue();
    assertThat(EmailIdentity.offeredFor("bob@icloud.com")).isTrue();
    assertThat(EmailIdentity.offeredFor("bob@googlemail.com")).isTrue();
    assertThat(EmailIdentity.offeredFor("bob@gmail.com")).isFalse();
    assertThat(EmailIdentity.offeredFor("bob@acme.example")).isFalse();
    assertThat(EmailIdentity.offeredFor("Bob@Outlook.com")).isFalse();
    assertThat(MailDomains.emailCodeDomains()).contains("outlook.com", "yahoo.com", "icloud.com")
        .doesNotContain("gmail.com").isSorted();
    assertThat(MailDomains.emailCodeDomains()).hasSize(MailDomains.publicDomains().size()
        - MailDomains.signInVouchedDomains().size());
    assertThatThrownBy(() -> EmailIdentity.sign(issuerKey, ISSUER, AUDIENCE, "bob@gmail.com", "n", NOW))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> EmailIdentity.sign(issuerKey, ISSUER, AUDIENCE, "bob@acme.example", "n", NOW))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void aDomainTheListDoesntNameIsRefusedEvenWithAGoodSignature() {
    ObjectNode cic = cic();
    for (String address : List.of("bob@gmail.com", "ceo@acme.example", "x@mail.outlook.com")) {
      String token = raw(issuerKey, header(issuerKey), claims(cic, address));
      assertThatThrownBy(() -> verify(certificate(cic, token)))
          .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("not-allowed"));
    }
  }

  @Test
  void aKeyThisBuildDoesntPinSignsNothing() {
    ObjectNode cic = cic();
    String token = EmailIdentity.sign(otherKey, ISSUER, AUDIENCE, ALICE, Cic.nonce(cic), NOW.minusSeconds(20));
    assertThatThrownBy(() -> verify(certificate(cic, token)))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("unknown-key"));
    // A pin under another id than the key's thumbprint doesn't count either.
    IdentityProvider.Email misPinned = new IdentityProvider.Email(ISSUER, AUDIENCE,
        kid -> kid.equals(otherKey.id()) ? issuerKey.publicKey() : null);
    String claimed = raw(issuerKey, header(otherKey), claims(cic, ALICE));
    assertThatThrownBy(() -> DeviceCertificates.verify(certificate(cic, claimed), List.of(misPinned),
        google.source(), DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("unknown-key"));
  }

  @Test
  void aSignatureOfAnotherKeyOrOverOtherBytesDoesntVerify() {
    ObjectNode cic = cic();
    String byOther = raw(otherKey, header(issuerKey), claims(cic, ALICE));
    assertThatThrownBy(() -> verify(certificate(cic, byOther)))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("bad-signature"));
    String good = token(cic, ALICE);
    String[] parts = good.split("\\.");
    ObjectNode changed = claims(cic, "alice@hotmail.com");
    String swapped = parts[0] + "." + B64.encode(Jcs.bytes(changed)) + "." + parts[2];
    assertThatThrownBy(() -> verify(certificate(cic, swapped)))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("bad-signature"));
  }

  @Test
  void theHighSSpellingOfAValidSignatureIsRefused() throws Exception {
    ObjectNode cic = cic();
    String good = token(cic, ALICE);
    String[] parts = good.split("\\.");
    byte[] sig = B64.decode(parts[2], 64, "sig");
    AlgorithmParameters params = AlgorithmParameters.getInstance("EC");
    params.init(new ECGenParameterSpec("secp256r1"));
    BigInteger order = params.getParameterSpec(ECParameterSpec.class).getOrder();
    BigInteger s = new BigInteger(1, java.util.Arrays.copyOfRange(sig, 32, 64));
    byte[] flipped = sig.clone();
    System.arraycopy(fixed32(order.subtract(s)), 0, flipped, 32, 32);
    String malleated = parts[0] + "." + parts[1] + "." + B64.encode(flipped);
    assertThatThrownBy(() -> verify(certificate(cic, malleated)))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("bad-signature"));
  }

  private static byte[] fixed32(BigInteger value) {
    byte[] raw = value.toByteArray();
    byte[] out = new byte[32];
    int n = Math.min(raw.length, 32);
    System.arraycopy(raw, raw.length - n, out, 32 - n, n);
    return out;
  }

  @Test
  void theHeaderIsExactlyAlgKidAndTyp() {
    ObjectNode cic = cic();
    ObjectNode extra = header(issuerKey);
    extra.put("jku", "https://evil.example/keys");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, extra, claims(cic, ALICE)))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
    ObjectNode otherType = header(issuerKey);
    otherType.put("typ", "JWT");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, otherType, claims(cic, ALICE)))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("wrong-type"));
  }

  @Test
  void theClaimsAreExactlyTheListedOnesInCanonicalForm() {
    ObjectNode cic = cic();
    ObjectNode extra = claims(cic, ALICE);
    extra.put("hd", "outlook.com");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), extra))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
    // The same members in another spelling (not canonical JSON) are refused: a signed token has one.
    ObjectNode c = claims(cic, ALICE);
    String header = B64.encode(Jcs.bytes(header(issuerKey)));
    String spaced = TeamsJson.MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(c);
    String input = header + "." + B64.encode(spaced.getBytes(StandardCharsets.UTF_8));
    String token = input + "." + B64.encode(issuerKey.sign(input.getBytes(StandardCharsets.US_ASCII)));
    assertThatThrownBy(() -> verify(certificate(cic, token)))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
  }

  @Test
  void theIssuerAudienceAddressAndSubjectMustBeTheExpectedOnes() {
    ObjectNode cic = cic();
    ObjectNode audience = claims(cic, ALICE);
    audience.put("aud", "someone-else");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), audience))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("wrong-audience"));
    ObjectNode audiences = claims(cic, ALICE);
    audiences.putArray("aud").add(AUDIENCE);
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), audiences))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("wrong-audience"));
    ObjectNode subject = claims(cic, ALICE);
    subject.put("sub", EmailIdentity.subject("bob@outlook.com"));
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), subject))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
    ObjectNode upper = claims(cic, ALICE);
    upper.put("email", "Alice@outlook.com");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), upper))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
    ObjectNode unverified = claims(cic, ALICE);
    unverified.put("email_verified", "true");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), unverified))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
    ObjectNode backwards = claims(cic, ALICE);
    backwards.put("exp", backwards.get("iat").longValue());
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), backwards))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("malformed"));
    // Another issuer is another provider: none of this build's.
    ObjectNode issuer = claims(cic, ALICE);
    issuer.put("iss", "https://teams.example/email");
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), issuer))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("wrong-issuer"));
  }

  @Test
  void theTokenCommitsToThisDeviceAndIsNoOlderThanTheCertificateAllows() {
    ObjectNode cic = cic();
    ObjectNode another = cic();
    // A token for one device's claims doesn't certify another set of claims.
    assertThatThrownBy(() -> verify(certificate(another, token(cic, ALICE))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("bad-nonce"));
    // Issued in the verifier's future.
    ObjectNode future = claims(cic, ALICE);
    future.put("iat", NOW.plus(Duration.ofMinutes(30)).getEpochSecond());
    future.put("exp", NOW.plus(Duration.ofMinutes(40)).getEpochSecond());
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), future))))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("stale"));
  }

  @Test
  void anEmailIdentityIsOnlyAnEmailIdentity() {
    ObjectNode cic = cic();
    // Signed by Google's key in Google's algorithm but naming the email issuer: the email provider wants ES256.
    String rs256 = google.token(claims(cic, ALICE));
    assertThatThrownBy(() -> verify(certificate(cic, rs256)))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("unsupported"));
  }

  @Test
  void anEs256TokenNamingGoogleIsRefusedBeforeAnyKeySetIsAsked() {
    ObjectNode cic = cic();
    ObjectNode c = TeamsJson.object();
    c.put("iss", "https://accounts.google.com");
    c.put("aud", GOOGLE_CLIENT);
    c.put("sub", "110169484474386276334");
    c.put("email", "bob@gmail.com");
    c.put("email_verified", true);
    c.put("iat", NOW.getEpochSecond() - 20);
    c.put("nonce", Cic.nonce(cic));
    String token = raw(issuerKey, header(issuerKey), c);
    AtomicInteger asked = new AtomicInteger();
    IdTokens.KeySource counting = (uri, kid) -> {
      asked.incrementAndGet();
      return null;
    };
    assertThatThrownBy(() -> DeviceCertificates.verify(certificate(cic, token), providers, counting,
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("unsupported"));
    assertThat(asked).hasValue(0);
  }

  @Test
  void aBuildWithoutTheEmailProviderRefusesTheIssuer() {
    ObjectNode cic = cic();
    assertThatThrownBy(() -> DeviceCertificates.verify(certificate(cic, token(cic, ALICE)),
        List.of(new IdentityProvider.Google(GOOGLE_CLIENT)), google.source(),
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK))
        .isInstanceOfSatisfying(ProtocolException.class, e -> assertThat(e.code()).isEqualTo("wrong-issuer"));
  }

  @Test
  void aGoogleCertificateStillVerifiesBesideTheEmailProvider() {
    ObjectNode cic = cic();
    ObjectNode c = TeamsJson.object();
    c.put("iss", "https://accounts.google.com");
    c.put("aud", GOOGLE_CLIENT);
    c.put("azp", GOOGLE_CLIENT);
    c.put("sub", "110169484474386276334");
    c.put("email", "bob@gmail.com");
    c.put("email_verified", true);
    c.put("iat", NOW.getEpochSecond() - 20);
    c.put("nonce", Cic.nonce(cic));
    DeviceCertificates.Verified v = verify(certificate(cic, google.token(c)));
    assertThat(v.identity().provider()).isEqualTo("google");
    assertThat(v.identity().vouchesFor("bob@gmail.com")).isTrue();
  }

  @Test
  void tokensTooLargeOrNamingAnotherNonceLengthAreRefused() {
    ObjectNode cic = cic();
    assertThatThrownBy(() -> EmailIdentity.sign(issuerKey, ISSUER, AUDIENCE, ALICE, "x".repeat(65), NOW))
        .isInstanceOf(IllegalArgumentException.class);
    ObjectNode big = claims(cic, ALICE);
    big.put("nonce", "n".repeat(2000));
    assertThatThrownBy(() -> verify(certificate(cic, raw(issuerKey, header(issuerKey), big))))
        .isInstanceOf(ProtocolException.class);
  }
}
