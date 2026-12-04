package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * The formats of an organization's log: the test vectors of the organization id, the company code and the recovery
 * key, computed independently (hashlib, HMAC and plain P-256 arithmetic in Python), and the strict reading of
 * operations, entries and checkpoints.
 */
class OrgFormatsTest {

  private static final SecureRandom RANDOM = new SecureRandom();

  // --- Test vectors ----------------------------------------------------------------------------------------------

  @Test
  void anOrganizationIdIsDerivedFromItsGenesisPayload() {
    byte[] payload = "{\"kind\":\"group\",\"op\":\"org.create\"}".getBytes(StandardCharsets.UTF_8);
    assertThat(OrgIds.orgId(payload)).isEqualTo("og5uoqhljfyqiyt5sjysjallr").hasSize(25);
    assertThat(OrgIds.isOrgId("og5uoqhljfyqiyt5sjysjallr")).isTrue();
    assertThat(OrgIds.isOrgId("og_5uoqhljfyqiyt5sjysjall")).as("the ids of before the log").isFalse();
    assertThat(OrgIds.isOrgId("og5uoqhljfyqiyt5sjysjall1")).as("1 is no base32 digit").isFalse();
  }

  @Test
  void theCompanyCodeIsTakenFromTheGenesisEntrysHash() {
    String hash = B64.encode(Hashes.sha256("gaterook genesis".getBytes(StandardCharsets.US_ASCII)));
    assertThat(hash).isEqualTo("hlWiafp0-qbN6JOGTnxDf6Vd6R8VsaUTWhEO8hldPIE");
    assertThat(OrgIds.companyCode(hash)).isEqualTo("50750 14280 89027 83828 25284");
  }

  @Test
  void aRecoveryCodeStandsForAKeyFixedByTestVectors() {
    byte[] counting = HexFormat.of().parseHex("000102030405060708090a0b0c0d0e0f");
    String code = OrgRecovery.normalize(Base32.encode(counting));
    assertThat(code).isEqualTo("AAAQE AYEAU DAOCA JBIFQ YDIOB 4");
    assertThat(OrgRecovery.scalar(counting).toString(16))
        .isEqualTo("ad34d411fc79ffba090b3b5fe432618936ebffa2ad93f5b055144bec76c1764e");
    ECPublicKey key = OrgRecovery.publicKey(code);
    assertThat(EcKeys.jwk(key).get("x").stringValue()).isEqualTo("6GN8JjEDxHOVvvepqeCDMu2PO37ukv4D1f0dwHlZfUE");
    assertThat(EcKeys.jwk(key).get("y").stringValue()).isEqualTo("844tGdWJ4iSsJR3kNU9Z8F8p12dFE3aOccPDQYp8r9U");
    assertThat(OrgRecovery.signer(code).id())
        .isEqualTo("recovery:vNAnqzLS5D1YjayfwaE2fdup-bPJl5zouJUYZL34u2Y");

    byte[] ones = HexFormat.of().parseHex("ffffffffffffffffffffffffffffffff");
    String other = OrgRecovery.normalize(Base32.encode(ones));
    assertThat(other).isEqualTo("77777 77777 77777 77777 77777 4");
    assertThat(OrgRecovery.signer(other).id())
        .isEqualTo("recovery:jwrtREyY6Ui6YWwnPfolpgFnus-WZQf6aimvWk-tXLo");
  }

  @Test
  void aRecoveryCodeIsReadHoweverItWasTypedButOnlyInItsOneSpelling() {
    String code = OrgRecovery.newCode(RANDOM);
    assertThat(code).matches("([A-Z2-7]{8} ){4}[A-Z2-7]{8}");
    String typed = code.toLowerCase().replace(' ', '-');
    assertThat(OrgRecovery.normalize(typed)).isEqualTo(code);
    assertThat(OrgRecovery.signer(typed).id()).isEqualTo(OrgRecovery.signer(code).id());
    assertThat(OrgRecovery.signer(code).id()).startsWith("recovery:").hasSize(52);

    // The last character carries three bits: one whose two low bits are set isn't a code's.
    String chars = code.replace(" ", "");
    String tampered = chars.substring(0, 25) + "B";
    assertThat(OrgRecovery.isCode(tampered)).isFalse();
    assertThat(OrgRecovery.isCode(chars.substring(0, 25))).isFalse();
    assertThat(OrgRecovery.isCode(chars + "A")).isFalse();
    assertThat(OrgRecovery.isCode(chars.substring(0, 25) + "1")).isFalse();
  }

  @Test
  void aRecoveryKeySignsAsItsSignerAndItsSignatureVerifies() {
    OrgSigner recovery = OrgRecovery.signer(OrgRecovery.newCode(RANDOM));
    byte[] data = "data".getBytes(StandardCharsets.US_ASCII);
    assertThat(EcKeys.verify(recovery.publicKey(), data, recovery.sign(data))).isTrue();
    assertThat(OrgRecovery.isSignerId(recovery.id())).isTrue();
    assertThat(OrgRecovery.isSignerId(recovery.id().substring(9))).isFalse();
  }

  // --- Operations --------------------------------------------------------------------------------------------

  @Test
  void anOperationIsReadStrictly() {
    OrgWorld w = new OrgWorld();
    OrgWorld.Person alex = w.person("alex", "acme.com");
    String jws = w.genesis(alex, "company", null).getFirst();
    OrgOperation.Signed s = OrgOperation.parse(jws);
    assertThat(s.signer()).isEqualTo(alex.device().id());
    assertThat(s.op().op()).isEqualTo(OrgOperation.Op.ORG_CREATE);
    assertThat(s.op().org()).isNull();
    assertThat(s.verifies(alex.device().publicKey())).isTrue();

    String[] parts = jws.split("\\.");
    ObjectNode payload = TeamsJson.parseObject(B64.decode(parts[1], 16384, "p"), 16384, "p");
    payload.put("extra", 1);
    assertThatThrownBy(() -> OrgOperation.parsePayload(Jcs.bytes(payload)))
        .isInstanceOf(ProtocolException.class).hasMessageContaining("unexpected member");
    ObjectNode clean = TeamsJson.parseObject(B64.decode(parts[1], 16384, "p"), 16384, "p");
    byte[] spaced = ("{ " + Jcs.text(clean).substring(1)).getBytes(StandardCharsets.UTF_8);
    assertThatThrownBy(() -> OrgOperation.parsePayload(spaced)).hasMessageContaining("canonical");
    ObjectNode longLived = clean.deepCopy();
    longLived.put("exp", longLived.get("iat").longValue() + Duration.ofDays(2).toSeconds());
    assertThatThrownBy(() -> OrgOperation.parsePayload(Jcs.bytes(longLived))).hasMessageContaining("validity");
    ObjectNode withOrg = clean.deepCopy();
    withOrg.put("org", "og5uoqhljfyqiyt5sjysjallr");
    assertThatThrownBy(() -> OrgOperation.parsePayload(Jcs.bytes(withOrg))).hasMessageContaining("genesis");

    String statement = Jws.sign(alex.device(), "gaterook-offer+jws", Jcs.bytes(clean));
    assertThatThrownBy(() -> OrgOperation.parse(statement)).hasMessageContaining("Not an operation");
    String otherKid = Jws.sign("someone-else", alex.device()::sign, OrgOperation.TYP, Jcs.bytes(clean));
    assertThatThrownBy(() -> OrgOperation.parse(otherKid)).hasMessageContaining("signer");
  }

  @Test
  void anOperationsFieldsHaveTheirForms() {
    OrgWorld w = new OrgWorld();
    OrgWorld.Person alex = w.person("alex", "acme.com");
    w.append(w.genesis(alex, "company", null));
    Instant now = w.now;

    ObjectNode notNormalized = w.invite("Priya@Acme.com", false, null, Duration.ofDays(1));
    assertThatThrownBy(() -> w.op(OrgOperation.Op.MEMBER_INVITE, notNormalized, alex.signer()))
        .hasMessageContaining("normalized");
    ObjectNode tooLong = w.invite("priya@acme.com", false, null, Duration.ofDays(31));
    assertThatThrownBy(() -> w.op(OrgOperation.Op.MEMBER_INVITE, tooLong, alex.signer()))
        .hasMessageContaining("end");
    ObjectNode noInvite = w.fields().put("invite", "not-an-operation-id");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.MEMBER_UNINVITE, noInvite, alex.signer()))
        .hasMessageContaining("operation id");
    ObjectNode twoWays = w.add(alex, "invite", "AAAAAAAAAAAAAAAAAAAAAA", false);
    twoWays.put("request", "jr_0123456789ab");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.MEMBER_ADD, twoWays, alex.signer()))
        .hasMessageContaining("one invitation, request or offer");
    ObjectNode unordered = w.designate(alex, null, 0, Duration.ofDays(30), "serve", "relay");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.HOST_DESIGNATE, unordered, alex.signer()))
        .hasMessageContaining("roles");
    // A device an operation attests is its id and its key, the id being the key's thumbprint; nothing less.
    ObjectNode idOnly = w.designate(alex, null, 0, Duration.ofDays(30), "serve");
    idOnly.put("device", alex.device().id());
    assertThatThrownBy(() -> w.op(OrgOperation.Op.HOST_DESIGNATE, idOnly, alex.signer()))
        .hasMessageContaining("device");
    ObjectNode otherKey = w.designate(alex, null, 0, Duration.ofDays(30), "serve");
    ((ObjectNode) otherKey.get("device")).set("jwk", EcKeys.jwk(alex.devices().get(1).publicKey()));
    assertThatThrownBy(() -> w.op(OrgOperation.Op.HOST_DESIGNATE, otherKey, alex.signer()))
        .hasMessageContaining("thumbprint");
    ObjectNode noCertificate = w.designate(alex, null, 0, Duration.ofDays(30), "serve");
    noCertificate.remove("certificate");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.HOST_DESIGNATE, noCertificate, alex.signer()))
        .isInstanceOf(ProtocolException.class);
    ObjectNode noDevice = w.add(alex, "request", "jr_0123456789ab", false);
    noDevice.remove("device");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.MEMBER_ADD, noDevice, alex.signer()))
        .hasMessageContaining("device");
    ObjectNode badAccount = w.fields();
    badAccount.set("account", OrgOperation.account("google", "entra:tenant:object"));
    assertThatThrownBy(() -> w.op(OrgOperation.Op.HOST_END, badAccount, alex.signer()))
        .hasMessageContaining("account key");
    ObjectNode badName = w.team("tm_team_platform", "Platform‮");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.TEAM_CREATE, badName, alex.signer()))
        .hasMessageContaining("name");
    ObjectNode entraDomain = w.fields();
    entraDomain.put("provider", "entra");
    entraDomain.put("domain", "acme.com");
    assertThatThrownBy(() -> w.op(OrgOperation.Op.SOURCE_ADD, entraDomain, alex.signer()))
        .isInstanceOf(ProtocolException.class);
    assertThat(now).isEqualTo(w.now);
  }

  // --- Entries -----------------------------------------------------------------------------------------------

  @Test
  void anEntryHasOneSpellingAndItsHashNamesIt() {
    OrgEntry genesis = new OrgEntry(0, null, Instant.parse("2026-11-18T14:02:00Z"), List.of("a.b.c"));
    assertThat(Jcs.text(genesis.toJson())).isEqualTo("{\"at\":\"2026-11-18T14:02:00Z\",\"op\":[\"a.b.c\"],\"seq\":0}");
    assertThat(OrgEntry.fromJson(genesis.toJson())).isEqualTo(genesis);
    OrgEntry next = OrgEntry.next(genesis, Instant.parse("2026-11-18T14:03:00.250Z"), List.of("d.e.f"));
    assertThat(next.seq()).isEqualTo(1);
    assertThat(next.prev()).isEqualTo(genesis.hash());
    assertThat(next.at()).isEqualTo(Instant.parse("2026-11-18T14:03:00Z"));

    ObjectNode prevInGenesis = genesis.toJson();
    prevInGenesis.put("prev", next.hash());
    assertThatThrownBy(() -> OrgEntry.fromJson(prevInGenesis)).isInstanceOf(ProtocolException.class);
    ObjectNode fraction = genesis.toJson();
    fraction.put("at", "2026-11-18T14:02:00.000Z");
    assertThatThrownBy(() -> OrgEntry.fromJson(fraction)).isInstanceOf(ProtocolException.class);
    ObjectNode offset = genesis.toJson();
    offset.put("at", "2026-11-18T15:02:00+01:00");
    assertThatThrownBy(() -> OrgEntry.fromJson(offset)).isInstanceOf(ProtocolException.class);
    ObjectNode noDate = genesis.toJson();
    noDate.put("at", "2026-02-30T14:02:00Z");
    assertThatThrownBy(() -> OrgEntry.fromJson(noDate)).isInstanceOf(ProtocolException.class);
    ObjectNode empty = genesis.toJson();
    empty.putArray("op");
    assertThatThrownBy(() -> OrgEntry.fromJson(empty)).isInstanceOf(ProtocolException.class);
  }

  // --- Checkpoints -------------------------------------------------------------------------------------------

  @Test
  void aCheckpointVerifiesOnlyWithAPinnedKeyAndTwoForOnePositionProveAFork() {
    DeviceKey service = DeviceKey.generate(RANDOM);
    DeviceKey other = DeviceKey.generate(RANDOM);
    Map<String, ECPublicKey> pins = OrgCheckpoint.parseKeySet(OrgCheckpoint.keySet(List.of(service.publicKey())));
    assertThat(pins).containsOnlyKeys(service.id());

    String org = "og5uoqhljfyqiyt5sjysjallr";
    String hashA = B64.encode(Hashes.sha256("a".getBytes(StandardCharsets.US_ASCII)));
    String hashB = B64.encode(Hashes.sha256("b".getBytes(StandardCharsets.US_ASCII)));
    Instant at = Instant.parse("2026-11-18T14:02:00Z");
    OrgCheckpoint.Checkpoint a = OrgCheckpoint.verify(
        OrgCheckpoint.sign(OrgSigner.of(service), org, 7, hashA, at), pins);
    assertThat(a.seq()).isEqualTo(7);
    assertThat(a.hash()).isEqualTo(hashA);
    assertThat(a.at()).isEqualTo(at);
    OrgCheckpoint.Checkpoint b = OrgCheckpoint.verify(
        OrgCheckpoint.sign(OrgSigner.of(service), org, 7, hashB, at.plusSeconds(60)), pins);
    assertThat(OrgCheckpoint.fork(a, b)).isTrue();
    OrgCheckpoint.Checkpoint later = OrgCheckpoint.verify(
        OrgCheckpoint.sign(OrgSigner.of(service), org, 8, hashB, at.plusSeconds(60)), pins);
    assertThat(OrgCheckpoint.fork(a, later)).isFalse();

    String unpinned = OrgCheckpoint.sign(OrgSigner.of(other), org, 7, hashA, at);
    assertThatThrownBy(() -> OrgCheckpoint.verify(unpinned, pins)).hasMessageContaining("pin");
    String lying = Jws.sign(service.id(), other::sign, OrgCheckpoint.TYP,
        Jcs.bytes(TeamsJson.parseObject(B64.decode(unpinned.split("\\.")[1], 1024, "p"), 1024, "p")));
    assertThatThrownBy(() -> OrgCheckpoint.verify(lying, pins)).isInstanceOf(ProtocolException.class);
    String operation = Jws.sign(service, OrgOperation.TYP, "{}".getBytes(StandardCharsets.US_ASCII));
    assertThatThrownBy(() -> OrgCheckpoint.verify(operation, pins)).hasMessageContaining("Not a checkpoint");

    ObjectNode wrongKid = OrgCheckpoint.keySet(List.of(service.publicKey()));
    ((ObjectNode) wrongKid.get("keys").get(0)).put("kid", other.id());
    assertThatThrownBy(() -> OrgCheckpoint.parseKeySet(wrongKid)).isInstanceOf(ProtocolException.class);
  }
}
