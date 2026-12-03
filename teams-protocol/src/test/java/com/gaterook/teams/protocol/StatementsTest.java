package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Instant;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

class StatementsTest {

  private static final SecureRandom RANDOM = new SecureRandom();
  private static final String ORG = "og_acme_0001";
  private static final String TEAM = "tm_acme_0001";

  private final DeviceKey alice = DeviceKey.generate(RANDOM);
  private final DeviceKey mallory = DeviceKey.generate(RANDOM);
  private final Function<String, ECPublicKey> pins = id -> id.equals(alice.id()) ? alice.publicKey() : null;

  @Test
  void aDeviceKeyRoundTripsThroughItsEncodingsAndJwk() {
    DeviceKey restored = DeviceKey.restore(alice.privateEncoded(), alice.publicEncoded());
    assertThat(restored.id()).isEqualTo(alice.id());
    assertThat(EcKeys.thumbprint(EcKeys.fromJwk(alice.publicJwk()))).isEqualTo(alice.id());
    assertThat(alice.id()).hasSize(43);
    assertThatThrownBy(() -> DeviceKey.restore(alice.privateEncoded(), mallory.publicEncoded()))
        .isInstanceOf(ProtocolException.class);
  }

  @Test
  void aJwkMustBeAPointOnP256WithNothingElse() {
    ObjectNode extra = alice.publicJwk();
    extra.put("x5u", "https://example.invalid/key");
    assertThatThrownBy(() -> EcKeys.fromJwk(extra)).isInstanceOf(ProtocolException.class);
    ObjectNode offCurve = alice.publicJwk();
    offCurve.put("y", offCurve.get("x").stringValue());
    assertThatThrownBy(() -> EcKeys.fromJwk(offCurve)).isInstanceOf(ProtocolException.class);
    ObjectNode otherCurve = alice.publicJwk();
    otherCurve.put("crv", "P-384");
    assertThatThrownBy(() -> EcKeys.fromJwk(otherCurve)).isInstanceOf(ProtocolException.class);
  }

  @Test
  void aStatementVerifiesOnlyAsItsOwnTypeFromItsOwnSigner() {
    ObjectNode body = TeamsJson.object();
    body.put("grant", "gr_0123456789ab");
    body.put("until", 1795700000L);
    Statements.Statement s = Statements.sign(alice, Statements.Type.LEASE, ORG, TEAM, body,
        Instant.ofEpochSecond(1795000000L), RANDOM);

    Statements.Statement v = Statements.verify(s.jws(), Statements.Type.LEASE, pins);
    assertThat(v.signer()).isEqualTo(alice.id());
    assertThat(v.payload().get("grant").stringValue()).isEqualTo("gr_0123456789ab");
    assertThat(v.org()).isEqualTo(ORG);
    assertThat(v.team()).isEqualTo(TEAM);
    assertThat(v.issuedAt()).isEqualTo(Instant.ofEpochSecond(1795000000L));

    assertThatThrownBy(() -> Statements.verify(s.jws(), Statements.Type.REVOCATION, pins))
        .isInstanceOf(ProtocolException.class).hasMessageContaining("type");
    assertThatThrownBy(() -> Statements.verify(s.jws(), Statements.Type.LEASE, id -> mallory.publicKey()))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> Statements.verify(s.jws(), Statements.Type.LEASE, id -> null))
        .isInstanceOf(ProtocolException.class);
  }

  @Test
  void aChangedPayloadHeaderOrSignatureIsRefused() {
    Statements.Statement s = Statements.sign(alice, Statements.Type.REVOCATION, ORG, null, TeamsJson.object(),
        Instant.now(), RANDOM);
    assertThat(s.team()).as("a statement about the whole organization").isNull();
    String[] parts = s.jws().split("\\.");

    ObjectNode payload = TeamsJson.parseObject(B64.decode(parts[1], 4096, "p"), 4096, "p");
    payload.put("org", "og_other_0001");
    String changedPayload = parts[0] + "." + B64.encode(Jcs.bytes(payload)) + "." + parts[2];
    assertThatThrownBy(() -> Statements.verify(changedPayload, Statements.Type.REVOCATION, pins))
        .isInstanceOf(ProtocolException.class);

    ObjectNode none = TeamsJson.object();
    none.put("alg", "none");
    none.put("kid", alice.id());
    none.put("typ", "gaterook-revocation+jws");
    String algNone = B64.encode(Jcs.bytes(none)) + "." + parts[1] + "." + parts[2];
    assertThatThrownBy(() -> Statements.verify(algNone, Statements.Type.REVOCATION, pins))
        .isInstanceOf(ProtocolException.class);

    ObjectNode withJwk = TeamsJson.object();
    withJwk.put("alg", "ES256");
    withJwk.put("kid", alice.id());
    withJwk.put("typ", "gaterook-revocation+jws");
    withJwk.set("jwk", mallory.publicJwk());
    String embedded = B64.encode(Jcs.bytes(withJwk)) + "." + parts[1] + "." + parts[2];
    assertThatThrownBy(() -> Statements.verify(embedded, Statements.Type.REVOCATION, pins))
        .isInstanceOf(ProtocolException.class);

    byte[] sig = B64.decode(parts[2], 64, "s");
    sig[10] ^= 1;
    String badSig = parts[0] + "." + parts[1] + "." + B64.encode(sig);
    assertThatThrownBy(() -> Statements.verify(badSig, Statements.Type.REVOCATION, pins))
        .isInstanceOf(ProtocolException.class);
  }

  @Test
  void aPayloadOutsideCanonicalFormIsRefusedEvenWhenSigned() {
    String payload = "{\"type\":\"receipt\",\"v\":1,\"id\":\"AAAAAAAAAAAAAAAAAAAAAA\",\"iat\":1795000000,"
        + "\"org\":\"og_acme_0001\"}";
    String jws = Jws.sign(alice, Statements.Type.RECEIPT.typ(), payload.getBytes(StandardCharsets.UTF_8));
    assertThatThrownBy(() -> Statements.verify(jws, Statements.Type.RECEIPT, pins))
        .isInstanceOf(ProtocolException.class).hasMessageContaining("canonical");
  }

  @Test
  void theBodyCantSetTheReservedMembers() {
    ObjectNode body = TeamsJson.object();
    body.put("team", "tm_other_0001");
    assertThatThrownBy(() -> Statements.sign(alice, Statements.Type.OFFER, ORG, null, body, Instant.now(), RANDOM))
        .isInstanceOf(IllegalArgumentException.class);
    ObjectNode org = TeamsJson.object();
    org.put("org", "og_other_0001");
    assertThatThrownBy(() -> Statements.sign(alice, Statements.Type.OFFER, ORG, TEAM, org, Instant.now(), RANDOM))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void securityCodesAreSymmetricAndDistinct() {
    String code = SecurityCode.of(alice.id(), mallory.id());
    assertThat(code).matches("\\d{5}( \\d{5}){9}");
    assertThat(SecurityCode.of(mallory.id(), alice.id())).isEqualTo(code);
    assertThat(SecurityCode.of(alice.id(), DeviceKey.generate(RANDOM).id())).isNotEqualTo(code);
    // Each device has its own half, so matching a code means matching one device's fingerprint exactly.
    String low = alice.id().compareTo(mallory.id()) <= 0 ? alice.id() : mallory.id();
    String high = low.equals(alice.id()) ? mallory.id() : alice.id();
    assertThat(code).isEqualTo(SecurityCode.fingerprint(low) + " " + SecurityCode.fingerprint(high));
    assertThat(SecurityCode.fingerprint(alice.id())).matches("\\d{5}( \\d{5}){4}")
        .isNotEqualTo(SecurityCode.fingerprint(mallory.id()));
  }
}
