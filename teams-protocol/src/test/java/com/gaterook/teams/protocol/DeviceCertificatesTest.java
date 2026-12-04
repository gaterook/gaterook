package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.net.URI;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

class DeviceCertificatesTest {

  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Instant NOW = Instant.ofEpochSecond(1_795_000_000L);
  private static final Clock CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);
  private static final String GOOGLE_CLIENT = "1234-desktop.apps.googleusercontent.com";
  private static final String ENTRA_CLIENT = "6f1e2d3c-4b5a-4968-8776-5544332211aa";
  private static final String TENANT = "11111111-2222-4333-8444-555555555555";
  private static final String OTHER_TENANT = "99999999-2222-4333-8444-555555555555";

  private final FakeIdp google = new FakeIdp("g-key-1", URI.create("https://www.googleapis.com/oauth2/v3/certs"));
  private final FakeIdp entra = new FakeIdp("e-key-1",
      URI.create("https://login.microsoftonline.com/" + TENANT + "/discovery/v2.0/keys"));
  private final List<IdentityProvider> providers = List.of(new IdentityProvider.Google(GOOGLE_CLIENT),
      new IdentityProvider.Entra(ENTRA_CLIENT));
  private final DeviceKey device = DeviceKey.generate(RANDOM);
  private static final DeviceCertificates.Expectation ACCEPT = new DeviceCertificates.Expectation(
      Cic.Purpose.ACCEPT, "rq_0123456789abcdef", Duration.ofDays(7));

  private ObjectNode googleClaims(ObjectNode cic) {
    ObjectNode c = TeamsJson.object();
    c.put("iss", "https://accounts.google.com");
    c.put("aud", GOOGLE_CLIENT);
    c.put("azp", GOOGLE_CLIENT);
    c.put("sub", "110169484474386276334");
    c.put("email", "Bob@Acme.example");
    c.put("email_verified", true);
    c.put("hd", "acme.example");
    c.put("name", "Bob Smith");
    c.put("iat", NOW.getEpochSecond() - 60);
    c.put("exp", NOW.getEpochSecond() - 60 + 3600);
    c.put("nonce", Cic.nonce(cic));
    return c;
  }

  private ObjectNode entraClaims(ObjectNode cic, String tid) {
    ObjectNode c = TeamsJson.object();
    c.put("iss", "https://login.microsoftonline.com/" + tid + "/v2.0");
    c.put("aud", ENTRA_CLIENT);
    c.put("tid", tid);
    c.put("oid", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    c.put("preferred_username", "bob@acme.example");
    c.put("email", "bob@acme.example");
    c.put("iat", NOW.getEpochSecond() - 60);
    c.put("nonce", Cic.nonce(cic));
    return c;
  }

  private ObjectNode cic(Cic.Purpose purpose, String ctx) {
    return Cic.create(purpose, device.publicKey(), ctx, NOW.minusSeconds(60), RANDOM);
  }

  private IdTokens.KeySource both() {
    IdTokens.KeySource g = google.source();
    IdTokens.KeySource e = entra.source();
    return (uri, kid) -> {
      var key = g.key(uri, kid);
      return key != null ? key : e.key(uri, kid);
    };
  }

  @Test
  void aGoogleWorkspaceCertificateBindsTheDeviceToThePerson() {
    ObjectNode cic = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");
    DeviceCertificates.Certificate cert = DeviceCertificates.create(device, google.token(googleClaims(cic)), cic);
    DeviceCertificates.Certificate travelled = DeviceCertificates.Certificate.fromJson(cert.toJson());

    DeviceCertificates.Verified v = DeviceCertificates.verify(travelled, providers, both(),
        new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT, "rq_0123456789abcdef", Duration.ofDays(7)), CLOCK);

    assertThat(v.deviceId()).isEqualTo(device.id());
    assertThat(v.identity().accountKey()).isEqualTo("google:110169484474386276334");
    assertThat(v.identity().organization()).isEqualTo("acme.example");
    assertThat(v.identity().email()).isEqualTo("bob@acme.example");
    assertThat(v.identity().relationTo("BOB@acme.example", "acme.example")).isEqualTo(VerifiedIdentity.Relation.INTERNAL);
    assertThat(v.identity().relationTo("bob@acme.example", "other.example")).isEqualTo(VerifiedIdentity.Relation.EXTERNAL);
    assertThat(v.identity().relationTo("robert@acme.example", "acme.example")).isEqualTo(VerifiedIdentity.Relation.NO_MATCH);
    assertThat(v.hash()).isEqualTo(cert.hash());
  }

  @Test
  void anIdTokenForAnotherDeviceKeyIsRefused() {
    ObjectNode cic = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");
    ObjectNode otherCic = Cic.create(Cic.Purpose.ACCEPT, DeviceKey.generate(RANDOM).publicKey(),
        "rq_0123456789abcdef", NOW, RANDOM);
    String tokenForOther = google.token(googleClaims(otherCic));
    DeviceCertificates.Certificate cert = DeviceCertificates.create(device, tokenForOther, cic);
    assertThatThrownBy(() -> DeviceCertificates.verify(cert, providers, both(),
        ACCEPT, CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("bad-nonce");
  }

  @Test
  void aCertificateWithAnotherDevicesSignatureIsRefused() {
    ObjectNode cic = cic(Cic.Purpose.ENROLL, "ch_0123456789abcdef");
    DeviceCertificates.Certificate genuine = DeviceCertificates.create(device, google.token(googleClaims(cic)), cic);
    DeviceKey other = DeviceKey.generate(RANDOM);
    DeviceCertificates.Certificate forged = new DeviceCertificates.Certificate(genuine.idToken(), genuine.cic(),
        other.sign(DeviceCertificates.signingInput(genuine.idToken(), genuine.cic())));
    assertThatThrownBy(() -> DeviceCertificates.verify(forged, providers, both(),
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("bad-signature");
  }

  @Test
  void issuerAudienceKeyAndPurposeAreChecked() {
    ObjectNode cic = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");

    ObjectNode wrongAud = googleClaims(cic);
    wrongAud.put("aud", "someone-else.apps.googleusercontent.com");
    wrongAud.put("azp", "someone-else.apps.googleusercontent.com");
    expect(DeviceCertificates.create(device, google.token(wrongAud), cic), Cic.Purpose.ACCEPT, "wrong-audience");

    ObjectNode wrongIss = googleClaims(cic);
    wrongIss.put("iss", "https://accounts.google.example");
    expect(DeviceCertificates.create(device, google.token(wrongIss), cic), Cic.Purpose.ACCEPT, "wrong-issuer");

    FakeIdp impostor = new FakeIdp("g-key-1", URI.create("https://www.googleapis.com/oauth2/v3/certs"));
    expect(DeviceCertificates.create(device, impostor.token(googleClaims(cic)), cic), Cic.Purpose.ACCEPT,
        "bad-signature");

    expect(DeviceCertificates.create(device, google.token(googleClaims(cic), "rotated-away"), cic),
        Cic.Purpose.ACCEPT, "unknown-key");

    expect(DeviceCertificates.create(device, google.token(googleClaims(cic)), cic), Cic.Purpose.RECONFIRM,
        "wrong-type");
  }

  @Test
  void freshnessRulesHold() {
    ObjectNode stale = Cic.create(Cic.Purpose.ACCEPT, device.publicKey(), "rq_0123456789abcdef",
        NOW.minus(Duration.ofHours(2)), RANDOM);
    expect(DeviceCertificates.create(device, google.token(googleClaims(stale)), stale), Cic.Purpose.ACCEPT,
        "stale");

    ObjectNode cic = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");
    ObjectNode future = googleClaims(cic);
    future.put("iat", NOW.plus(Duration.ofHours(1)).getEpochSecond());
    expect(DeviceCertificates.create(device, google.token(future), cic), Cic.Purpose.ACCEPT, "stale");

    ObjectNode old = googleClaims(cic);
    old.put("iat", NOW.minus(Duration.ofDays(8)).getEpochSecond());
    ObjectNode oldCic = Cic.create(Cic.Purpose.ACCEPT, device.publicKey(), "rq_0123456789abcdef",
        NOW.minus(Duration.ofDays(8)), RANDOM);
    old.put("nonce", Cic.nonce(oldCic));
    DeviceCertificates.Certificate oldCert = DeviceCertificates.create(device, google.token(old), oldCic);
    assertThatThrownBy(() -> DeviceCertificates.verify(oldCert, providers, both(),
        ACCEPT, CLOCK)).isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("stale");

    assertThatThrownBy(() -> DeviceCertificates.verify(
        DeviceCertificates.create(device, google.token(googleClaims(cic)), cic), providers, both(),
        new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT, "rq_another_request", Duration.ofDays(7)), CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-context");

    // A certificate made to accept a request is only ever checked against that request and an age.
    assertThatThrownBy(() -> DeviceCertificates.Expectation.of(Cic.Purpose.ACCEPT))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new DeviceCertificates.Expectation(Cic.Purpose.RECONFIRM, "ch_0123456789abcdef", null))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT, null, Duration.ofDays(7)))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void aCounterpartChecksAnotherDevicesReconfirmationByItsAge() {
    // The context is the Team Service's challenge, which only the reconfirming device saw: its age is what counts.
    ObjectNode cic = cic(Cic.Purpose.RECONFIRM, "ch_0123456789abcdef");
    DeviceCertificates.Certificate fresh = DeviceCertificates.create(device, google.token(googleClaims(cic)), cic);
    assertThat(DeviceCertificates.verify(fresh, providers, both(),
        DeviceCertificates.Expectation.reconfirmed(Duration.ofDays(30)), CLOCK).purpose())
        .isEqualTo(Cic.Purpose.RECONFIRM);

    ObjectNode oldCic = Cic.create(Cic.Purpose.RECONFIRM, device.publicKey(), "ch_0123456789abcdef",
        NOW.minus(Duration.ofDays(31)), RANDOM);
    ObjectNode old = googleClaims(oldCic);
    old.put("iat", NOW.minus(Duration.ofDays(31)).getEpochSecond());
    DeviceCertificates.Certificate stale = DeviceCertificates.create(device, google.token(old), oldCic);
    assertThatThrownBy(() -> DeviceCertificates.verify(stale, providers, both(),
        DeviceCertificates.Expectation.reconfirmed(Duration.ofDays(30)), CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("stale");

    // An acceptance is never read that way: it names the request it accepts.
    ObjectNode accept = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");
    assertThatThrownBy(() -> DeviceCertificates.verify(DeviceCertificates.create(device,
        google.token(googleClaims(accept)), accept), providers, both(),
        DeviceCertificates.Expectation.reconfirmed(Duration.ofDays(30)), CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-type");
    assertThatThrownBy(() -> new DeviceCertificates.Expectation(Cic.Purpose.ACCEPT, null, Duration.ofDays(30)))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void entraMembersMatchInsideTheirTenantAndGuestsDont() {
    ObjectNode cic = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");
    DeviceCertificates.Verified member = DeviceCertificates.verify(
        DeviceCertificates.create(device, entra.token(entraClaims(cic, TENANT)), cic), providers, both(),
        ACCEPT, CLOCK);
    assertThat(member.identity().accountKey()).isEqualTo("entra:" + TENANT + ":aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    assertThat(member.identity().guest()).isFalse();
    assertThat(member.identity().relationTo("bob@acme.example", TENANT)).isEqualTo(VerifiedIdentity.Relation.INTERNAL);
    assertThat(member.identity().relationTo("bob@acme.example", OTHER_TENANT)).isEqualTo(VerifiedIdentity.Relation.EXTERNAL);

    ObjectNode guestClaims = entraClaims(cic, TENANT);
    guestClaims.put("idp", "https://sts.windows.net/" + OTHER_TENANT + "/");
    DeviceCertificates.Verified guest = DeviceCertificates.verify(
        DeviceCertificates.create(device, entra.token(guestClaims), cic), providers, both(),
        ACCEPT, CLOCK);
    assertThat(guest.identity().guest()).isTrue();
    assertThat(guest.identity().relationTo("bob@acme.example", TENANT)).as("a guest is never internal")
        .isEqualTo(VerifiedIdentity.Relation.EXTERNAL);

    ObjectNode unverifiedDomain = entraClaims(cic, TENANT);
    unverifiedDomain.put("xms_edov", false);
    unverifiedDomain.remove("preferred_username");
    DeviceCertificates.Verified edov = DeviceCertificates.verify(
        DeviceCertificates.create(device, entra.token(unverifiedDomain), cic), providers, both(),
        ACCEPT, CLOCK);
    assertThat(edov.identity().emailVerified()).as("an email whose domain owner isn't verified").isFalse();
    assertThat(edov.identity().relationTo("bob@acme.example", TENANT)).isEqualTo(VerifiedIdentity.Relation.NO_MATCH);

    ObjectNode accountStatusGuest = entraClaims(cic, TENANT);
    accountStatusGuest.put("acct", 1);
    assertThat(DeviceCertificates.verify(DeviceCertificates.create(device, entra.token(accountStatusGuest), cic),
        providers, both(), ACCEPT, CLOCK).identity().guest()).isTrue();
    ObjectNode accountStatusText = entraClaims(cic, TENANT);
    accountStatusText.put("acct", "1");
    assertThat(DeviceCertificates.verify(DeviceCertificates.create(device, entra.token(accountStatusText), cic),
        providers, both(), ACCEPT, CLOCK).identity().guest()).as("an account status spelled as text").isTrue();
    ObjectNode accountStatusMember = entraClaims(cic, TENANT);
    accountStatusMember.put("acct", 0);
    assertThat(DeviceCertificates.verify(DeviceCertificates.create(device, entra.token(accountStatusMember), cic),
        providers, both(), ACCEPT, CLOCK).identity().guest()).isFalse();

    // A member's user name is theirs in the tenant. A guest's user name is whatever the inviting tenant, or the
    // provider it federates with, calls them: it vouches for no address.
    ObjectNode memberByName = entraClaims(cic, TENANT);
    memberByName.remove("email");
    VerifiedIdentity named = DeviceCertificates.verify(DeviceCertificates.create(device, entra.token(memberByName),
        cic), providers, both(), ACCEPT, CLOCK).identity();
    assertThat(named.relationTo("bob@acme.example", TENANT)).isEqualTo(VerifiedIdentity.Relation.INTERNAL);
    ObjectNode guestByName = entraClaims(cic, TENANT);
    guestByName.remove("email");
    guestByName.put("idp", "https://federation.example/saml");
    guestByName.put("preferred_username", "victim@victimcorp.example");
    VerifiedIdentity guestNamed = DeviceCertificates.verify(DeviceCertificates.create(device,
        entra.token(guestByName), cic), providers, both(), ACCEPT, CLOCK).identity();
    assertThat(guestNamed.guest()).isTrue();
    assertThat(guestNamed.relationTo("victim@victimcorp.example", OTHER_TENANT))
        .as("a guest's user name vouches for nothing").isEqualTo(VerifiedIdentity.Relation.NO_MATCH);
    assertThat(guestNamed.ownOrganization()).as("a guest doesn't belong to the tenant").isNull();
    assertThat(named.ownOrganization()).isEqualTo(TENANT);
  }

  @Test
  void entraIssuerMustNameTheTokensTenantAndConsumerAccountsAreRefused() {
    ObjectNode cic = cic(Cic.Purpose.ACCEPT, "rq_0123456789abcdef");
    ObjectNode mismatched = entraClaims(cic, TENANT);
    mismatched.put("iss", "https://login.microsoftonline.com/" + OTHER_TENANT + "/v2.0");
    expect(DeviceCertificates.create(device, entra.token(mismatched), cic), Cic.Purpose.ACCEPT, "wrong-issuer");

    FakeIdp consumerKeys = new FakeIdp("e-key-1", URI.create("https://login.microsoftonline.com/"
        + IdentityProvider.Entra.CONSUMER_TENANT + "/discovery/v2.0/keys"));
    DeviceCertificates.Certificate consumer = DeviceCertificates.create(device,
        consumerKeys.token(entraClaims(cic, IdentityProvider.Entra.CONSUMER_TENANT)), cic);
    assertThatThrownBy(() -> DeviceCertificates.verify(consumer, providers, consumerKeys.source(),
        ACCEPT, CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("not-allowed");
  }

  @Test
  void aGoogleAccountWithoutWorkspaceHasNoOrganization() {
    ObjectNode cic = cic(Cic.Purpose.ENROLL, "ch_0123456789abcdef");
    ObjectNode consumer = googleClaims(cic);
    consumer.remove("hd");
    consumer.put("email", "bob@gmail.com");
    DeviceCertificates.Verified v = DeviceCertificates.verify(
        DeviceCertificates.create(device, google.token(consumer), cic), providers, both(),
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK);
    assertThat(v.identity().organization()).isNull();
    assertThat(v.identity().relationTo("bob@gmail.com", null)).isEqualTo(VerifiedIdentity.Relation.EXTERNAL);
    assertThat(v.identity().relationTo("bob@gmail.com", "acme.example")).isEqualTo(VerifiedIdentity.Relation.EXTERNAL);

    // Outside Workspace and gmail.com, Google only says the mailbox answered once, when the account was made.
    ObjectNode elsewhere = googleClaims(cic);
    elsewhere.remove("hd");
    elsewhere.put("email", "bob@corp.example");
    VerifiedIdentity once = DeviceCertificates.verify(DeviceCertificates.create(device, google.token(elsewhere), cic),
        providers, both(), DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK).identity();
    assertThat(once.emailVerified()).isFalse();
    assertThat(once.relationTo("bob@corp.example", null)).isEqualTo(VerifiedIdentity.Relation.NO_MATCH);

    // What only labels a person never refuses their token: an empty or very long name, an empty domain.
    ObjectNode odd = googleClaims(cic);
    odd.put("name", "");
    odd.put("hd", "");
    VerifiedIdentity unnamed = DeviceCertificates.verify(DeviceCertificates.create(device, google.token(odd), cic),
        providers, both(), DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK).identity();
    assertThat(unnamed.name()).isNull();
    assertThat(unnamed.organization()).isNull();
    ObjectNode longName = googleClaims(cic);
    longName.put("name", "B".repeat(500));
    assertThat(DeviceCertificates.verify(DeviceCertificates.create(device, google.token(longName), cic), providers,
        both(), DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK).identity().name()).hasSize(200);
    ObjectNode notADomain = googleClaims(cic);
    notADomain.put("hd", "acme example");
    DeviceCertificates.Certificate bad = DeviceCertificates.create(device, google.token(notADomain), cic);
    assertThatThrownBy(() -> DeviceCertificates.verify(bad, providers, both(),
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK)).isInstanceOf(ProtocolException.class);

    ObjectNode unverified = googleClaims(cic);
    unverified.put("email_verified", false);
    DeviceCertificates.Verified u = DeviceCertificates.verify(
        DeviceCertificates.create(device, google.token(unverified), cic), providers, both(),
        DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL), CLOCK);
    assertThat(u.identity().relationTo("bob@acme.example", "acme.example")).isEqualTo(VerifiedIdentity.Relation.NO_MATCH);
  }

  private void expect(DeviceCertificates.Certificate cert, Cic.Purpose purpose, String code) {
    DeviceCertificates.Expectation expected = purpose == Cic.Purpose.ENROLL
        ? DeviceCertificates.Expectation.of(purpose)
        : new DeviceCertificates.Expectation(purpose, "rq_0123456789abcdef", Duration.ofDays(7));
    assertThatThrownBy(() -> DeviceCertificates.verify(cert, providers, both(), expected, CLOCK))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo(code);
  }
}
