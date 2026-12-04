package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.math.BigInteger;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

/**
 * The edges of the protocol's checks (docs/teams.md §4, §10, §11): numbers at the end of their range, objects with
 * more than one spelling, key shares that can't be keys, and a session's behaviour after something went wrong.
 * Every refusal is a {@link ProtocolException}: nothing a peer sends makes a verifier throw anything else.
 */
class HardeningTest {

  private static final SecureRandom RANDOM = new SecureRandom();
  private static final Instant NOW = Instant.ofEpochSecond(1_795_000_000L);
  private static final String ORG = "og_0123456789abcdef";
  private static final String FP_A = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String FP_B = "sha-256 " + "BB:".repeat(31) + "BB";
  private static final String SESSION = "ps_0123456789abcdef";
  private static final String GRANT = "gr_0123456789abcdef";

  private final DeviceKey alice = DeviceKey.generate(RANDOM);
  private final DeviceKey bob = DeviceKey.generate(RANDOM);
  private final Gsp.PeerKeys pins = (id, cert) -> id.equals(alice.id()) ? alice.publicKey()
      : id.equals(bob.id()) ? bob.publicKey() : null;

  private Gsp.Params bobSide() {
    return new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.REMOTE, alice.id(), pins, FP_B, FP_A, RANDOM);
  }

  private Gsp.Params aliceSide() {
    return new Gsp.Params(alice, null, SESSION, GRANT, Gsp.Purpose.REMOTE, bob.id(), pins, FP_A, FP_B, RANDOM);
  }

  /** Bob initiates, Alice responds; both have confirmed their keys. */
  private GspSession[] open() {
    GspInitiator i = new GspInitiator(bobSide());
    GspResponder r = new GspResponder(aliceSide());
    r.onFinish(i.onReply(r.onHello(i.hello())));
    GspSession[] s = {i.session(), r.session()};
    s[1].open(s[0].ready());
    s[0].open(s[1].ready());
    return s;
  }

  /** The other signature the same (r, s) stands for: s replaced by the order minus s. */
  private static byte[] twin(byte[] signature, BigInteger order) {
    byte[] out = signature.clone();
    byte[] flipped = order.subtract(new BigInteger(1, signature, 32, 32)).toByteArray();
    int n = Math.min(32, flipped.length);
    Arrays.fill(out, 32, 64, (byte) 0);
    System.arraycopy(flipped, flipped.length - n, out, 64 - n, n);
    return out;
  }

  /** Canonical bytes for a flat test object whose integers may lie outside the safe range. */
  private static byte[] flat(ObjectNode node) {
    List<String> names = new ArrayList<>();
    node.propertyNames().forEach(names::add);
    names.sort(String::compareTo);
    StringBuilder out = new StringBuilder("{");
    for (String name : names) {
      if (out.length() > 1) {
        out.append(',');
      }
      out.append('"').append(name).append("\":").append(node.get(name).toString());
    }
    return out.append('}').toString().getBytes(StandardCharsets.UTF_8);
  }

  @Test
  void integersStayInsideTheSafeRangeAtBothEnds() {
    for (long bad : new long[] {Long.MIN_VALUE, Long.MAX_VALUE, Jcs.MAX_SAFE_INTEGER + 1, -Jcs.MAX_SAFE_INTEGER - 1}) {
      ObjectNode o = TeamsJson.object().put("n", bad);
      assertThatThrownBy(() -> TeamsJson.integer(o, "n", "The value")).as(Long.toString(bad))
          .isInstanceOf(ProtocolException.class);
      assertThatThrownBy(() -> Jcs.bytes(o)).as(Long.toString(bad)).isInstanceOf(ProtocolException.class);
    }
    for (long ok : new long[] {Jcs.MAX_SAFE_INTEGER, -Jcs.MAX_SAFE_INTEGER, 0}) {
      ObjectNode o = TeamsJson.object().put("n", ok);
      assertThat(TeamsJson.integer(o, "n", "The value")).isEqualTo(ok);
      assertThat(new String(Jcs.bytes(o), StandardCharsets.UTF_8)).isEqualTo("{\"n\":" + ok + "}");
    }
  }

  @Test
  void aTimeBeforeTheEpochIsNoIssueTime() {
    for (long iat : new long[] {0, -1, Long.MIN_VALUE}) {
      ObjectNode cic = Cic.create(Cic.Purpose.ENROLL, alice.publicKey(), "ch_0123456789abcdef", NOW, RANDOM);
      cic.put("iat", iat);
      assertThatThrownBy(() -> Cic.parse(cic)).as(Long.toString(iat)).isInstanceOf(ProtocolException.class);

      ObjectNode header = TeamsJson.object().put("typ", Dpop.TYP).put("alg", "ES256");
      header.set("jwk", alice.publicJwk());
      ObjectNode claims = TeamsJson.object().put("jti", "0123456789abcdef").put("htm", "GET")
          .put("htu", "https://teams.gaterook.example/v1/me").put("iat", iat);
      String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(flat(claims));
      String proof = input + "." + B64.encode(alice.sign(input.getBytes(StandardCharsets.US_ASCII)));
      assertThatThrownBy(() -> Dpop.verify(proof, "GET", URI.create("https://teams.gaterook.example/v1/me"), null,
          null, NOW)).as(Long.toString(iat)).isInstanceOf(ProtocolException.class);
    }
  }

  @Test
  void aRequestUrlWithoutAHostIsRefusedNotThrownOn() {
    assertThatThrownBy(() -> Dpop.htu(URI.create("https://teams_service/v1/me"))).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> Dpop.htu(URI.create("/v1/me"))).isInstanceOf(ProtocolException.class);
  }

  @Test
  void jsonHasOneEncoding() {
    byte[] plain = "{\"a\":\"A\"}".getBytes(StandardCharsets.UTF_8);
    assertThat(TeamsJson.parseObject(plain, 64, "The value").get("a").stringValue()).isEqualTo("A");
    byte[] bom = new byte[plain.length + 3];
    bom[0] = (byte) 0xEF;
    bom[1] = (byte) 0xBB;
    bom[2] = (byte) 0xBF;
    System.arraycopy(plain, 0, bom, 3, plain.length);
    byte[] overlong = {'{', '"', 'a', '"', ':', '"', (byte) 0xC1, (byte) 0x81, '"', '}'};
    byte[] loneSurrogate = {'{', '"', 'a', '"', ':', '"', (byte) 0xED, (byte) 0xA0, (byte) 0x80, '"', '}'};
    List<byte[]> refused = List.of(bom, "{\"a\":\"A\"}".getBytes(StandardCharsets.UTF_16),
        "{\"a\":\"A\"}".getBytes(StandardCharsets.UTF_16LE), overlong, loneSurrogate);
    for (byte[] bad : refused) {
      assertThatThrownBy(() -> TeamsJson.parseObject(bad, 64, "The value")).isInstanceOf(ProtocolException.class);
    }
    // What this library writes itself has one spelling: no spaces, members in order.
    assertThat(TeamsJson.parseCanonical("{\"a\":1,\"b\":2}".getBytes(StandardCharsets.UTF_8), 64, "The value")
        .size()).isEqualTo(2);
    for (String bad : List.of("{\"b\":2,\"a\":1}", "{\"a\":1, \"b\":2}", " {\"a\":1,\"b\":2}",
        "{\"a\":1,\"b\":2}\n", "{\"a\":1,\"b\":2.0}")) {
      assertThatThrownBy(() -> TeamsJson.parseCanonical(bad.getBytes(StandardCharsets.UTF_8), 64, "The value"))
          .as(bad).isInstanceOf(ProtocolException.class);
    }
  }

  @Test
  void aSignedHeaderInAnotherSpellingIsRefused() {
    ObjectNode body = TeamsJson.object().put("share", "sh_0123456789abcdef");
    Statements.Statement s = Statements.sign(alice, Statements.Type.OFFER, ORG, null, body, NOW, RANDOM);
    String payload = s.jws().split("\\.")[1];
    // The same header, signed by the same device, but spelled with a space and in another order.
    String header = B64.encode(("{\"typ\":\"" + Statements.Type.OFFER.typ() + "\", \"kid\":\"" + alice.id()
        + "\",\"alg\":\"ES256\"}").getBytes(StandardCharsets.UTF_8));
    String input = header + "." + payload;
    String respelled = input + "." + B64.encode(alice.sign(input.getBytes(StandardCharsets.US_ASCII)));
    assertThatThrownBy(() -> Statements.verify(respelled, Statements.Type.OFFER, id -> alice.publicKey()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("malformed");
    assertThat(Statements.verify(s.jws(), Statements.Type.OFFER, id -> alice.publicKey()).id()).isEqualTo(s.id());
  }

  @Test
  void aSignatureHasOneSpelling() {
    BigInteger order = alice.publicKey().getParams().getOrder();
    BigInteger half = order.shiftRight(1);
    byte[] data = "gaterook".getBytes(StandardCharsets.US_ASCII);
    for (int i = 0; i < 64; i++) {
      byte[] signature = alice.sign(data);
      assertThat(new BigInteger(1, signature, 32, 32)).as("s is in the lower half").isLessThanOrEqualTo(half);
      assertThat(EcKeys.verify(alice.publicKey(), data, signature)).isTrue();
      assertThat(EcKeys.verify(alice.publicKey(), data, twin(signature, order))).as("the high-s twin").isFalse();
    }
    Statements.Statement s = Statements.sign(alice, Statements.Type.OFFER, ORG, null, TeamsJson.object(), NOW,
        RANDOM);
    String[] parts = s.jws().split("\\.");
    byte[] other = twin(B64.decodeExact(parts[2], 64, "The signature"), order);
    String respelled = parts[0] + "." + parts[1] + "." + B64.encode(other);
    assertThatThrownBy(() -> Statements.verify(respelled, Statements.Type.OFFER, id -> alice.publicKey()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("bad-signature");
  }

  @Test
  void aStatementFromAnotherPartyCarriesOnlyWhatIsExpectedAndIsNotFromTheFuture() {
    ObjectNode body = TeamsJson.object().put("share", "sh_0123456789abcdef").put("address", "bob@acme.example");
    Statements.Statement s = Statements.sign(bob, Statements.Type.ACCESS_REQUEST, ORG, null, body, NOW, RANDOM);
    Set<String> members = Set.of("share", "address");
    assertThat(Statements.verify(s.jws(), Statements.Type.ACCESS_REQUEST, id -> bob.publicKey(), members, NOW)
        .payload().get("address").stringValue()).isEqualTo("bob@acme.example");
    assertThat(Statements.verify(s.jws(), Statements.Type.ACCESS_REQUEST, id -> bob.publicKey(), members,
        NOW.minus(Duration.ofMinutes(4))).id()).as("within the clocks' difference").isEqualTo(s.id());

    assertThatThrownBy(() -> Statements.verify(s.jws(), Statements.Type.ACCESS_REQUEST, id -> bob.publicKey(),
        Set.of("share"), NOW)).isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("malformed");
    assertThatThrownBy(() -> Statements.verify(s.jws(), Statements.Type.ACCESS_REQUEST, id -> bob.publicKey(),
        members, NOW.minus(Duration.ofMinutes(6)))).isInstanceOf(ProtocolException.class).extracting("code")
        .isEqualTo("stale");
    // A resolver that answers with another device's key is refused before the signature is looked at.
    assertThatThrownBy(() -> Statements.verify(s.jws(), Statements.Type.ACCESS_REQUEST, id -> alice.publicKey()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("unknown-device");
  }

  @Test
  void addressesThatNameTwoDomainsOrHideSpacesAreRefused() {
    for (String bad : List.of("bob@straße.example", "bob@σοφός.example",
        "bob smith@acme.example", "bob\u0085@acme.example", "bob @acme.example", "bob\u0000@acme.example")) {
      assertThatThrownBy(() -> Addresses.normalize(bad)).as(bad).isInstanceOf(ProtocolException.class);
    }
    assertThat(Addresses.normalize("ana@bücher.example")).isEqualTo("ana@xn--bcher-kva.example");
  }

  @Test
  void aKeyShareThatCantBeAKeyIsRefusedAsMalformed() {
    try (XWing.KeyPair pair = XWing.generate(RANDOM)) {
      byte[] lowOrder = pair.publicKey();
      Arrays.fill(lowOrder, lowOrder.length - 32, lowOrder.length, (byte) 0);
      assertThatThrownBy(() -> XWing.encapsulate(lowOrder, RANDOM)).isInstanceOf(ProtocolException.class);
      XWing.Encapsulation enc = XWing.encapsulate(pair.publicKey(), RANDOM);
      byte[] tail = enc.ciphertext();
      Arrays.fill(tail, tail.length - 32, tail.length, (byte) 0);
      assertThatThrownBy(() -> pair.decapsulate(tail)).isInstanceOf(ProtocolException.class);
    }
    // The same share in a hello, before anyone is authenticated.
    GspInitiator i = new GspInitiator(bobSide());
    ObjectNode hello = TeamsJson.parseCanonical(i.hello(), Gsp.MAX_HANDSHAKE_BYTES, "The hello");
    byte[] ek = B64.decodeExact(hello.get("ek").stringValue(), XWing.PUBLIC_KEY_BYTES, "ek");
    Arrays.fill(ek, ek.length - 32, ek.length, (byte) 0);
    hello.put("ek", B64.encode(ek));
    GspResponder r = new GspResponder(aliceSide());
    assertThatThrownBy(() -> r.onHello(Jcs.bytes(hello))).isInstanceOf(ProtocolException.class);
    i.close();
    r.close();
  }

  @Test
  void aHandshakeMessageInAnotherSpellingIsRefused() {
    GspInitiator i = new GspInitiator(bobSide());
    byte[] hello = i.hello();
    byte[] spaced = (" " + new String(hello, StandardCharsets.UTF_8)).getBytes(StandardCharsets.UTF_8);
    assertThatThrownBy(() -> new GspResponder(aliceSide()).onHello(spaced)).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> new GspResponder(aliceSide()).onHello(new String(hello, StandardCharsets.UTF_8)
        .getBytes(StandardCharsets.UTF_16))).isInstanceOf(ProtocolException.class);
    GspResponder r = new GspResponder(aliceSide());
    r.onFinish(i.onReply(r.onHello(hello)));
    assertThat(r.session()).isNotNull();
  }

  @Test
  void aSessionThatSawABadFrameOpensNothingAfterwards() {
    GspSession[] s = open();
    byte[] genuine = s[0].seal(GspSession.DATA, new byte[] {1});
    byte[] changed = genuine.clone();
    changed[changed.length - 1] ^= 1;
    assertThatThrownBy(() -> s[1].open(changed)).isInstanceOf(ProtocolException.class);
    assertThat(s[1].closed()).isTrue();
    assertThatThrownBy(() -> s[1].open(genuine)).as("the genuine frame after a changed one")
        .isInstanceOf(IllegalStateException.class);
    assertThatThrownBy(() -> s[1].seal(GspSession.DATA, new byte[] {2})).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void anAssemblerThatSawAnOversizedMessageTakesNothingMore() {
    GspSession.Assembler a = new GspSession.Assembler(8);
    assertThat(a.accept(new GspSession.Frame(GspSession.DATA, new byte[8]))).hasSize(8);
    assertThat(a.accept(new GspSession.Frame(GspSession.PART, new byte[6]))).isNull();
    assertThatThrownBy(() -> a.accept(new GspSession.Frame(GspSession.PART, new byte[6])))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("too-large");
    assertThatThrownBy(() -> a.accept(new GspSession.Frame(GspSession.DATA, new byte[1])))
        .as("the oversized message's last frame is not a message").isInstanceOf(ProtocolException.class);
  }

  @Test
  void aRekeyIsDueAfterAnHourAndOnlyOneWaitsAtATime() {
    GspSession[] s = open();
    GspSession bobS = s[0];
    GspSession aliceS = s[1];
    long now = System.nanoTime();
    long later = now + Duration.ofMinutes(61).toNanos();
    assertThat(bobS.needsRekey(now)).isFalse();
    assertThat(bobS.needsRekey(later)).as("60 minutes under one set of keys").isTrue();
    assertThat(aliceS.needsRekey(later)).as("only the initiator rekeys").isFalse();

    byte[] rekey = bobS.startRekey(RANDOM);
    assertThat(bobS.rekeyPending()).isTrue();
    assertThat(bobS.needsRekey(later)).as("one rekey at a time").isFalse();
    assertThatThrownBy(() -> bobS.startRekey(RANDOM)).isInstanceOf(IllegalStateException.class);

    // What Alice sent before she saw the rekey still opens under the old keys, in order.
    byte[] inFlight = aliceS.seal(GspSession.DATA, new byte[] {7});
    assertThat(bobS.open(inFlight).payload()).containsExactly(7);
    GspSession.Frame f = aliceS.open(rekey);
    byte[] ack = aliceS.acceptRekey(f.payload(), RANDOM);
    GspSession.Frame a = bobS.open(ack);
    bobS.finishRekey(a.payload());
    assertThat(bobS.rekeyPending()).isFalse();
    assertThat(aliceS.open(bobS.seal(GspSession.DATA, new byte[] {8})).payload()).containsExactly(8);
    assertThat(bobS.open(aliceS.seal(GspSession.DATA, new byte[] {9})).payload()).containsExactly(9);
    assertThatThrownBy(() -> bobS.finishRekey(a.payload())).as("an acknowledgement is used once")
        .isInstanceOf(IllegalStateException.class);
  }

  @Test
  void aRekeyBeforeTheSessionIsConfirmedIsRefused() {
    GspInitiator i = new GspInitiator(bobSide());
    GspResponder r = new GspResponder(aliceSide());
    r.onFinish(i.onReply(r.onHello(i.hello())));
    try (XWing.KeyPair pair = XWing.generate(RANDOM)) {
      assertThatThrownBy(() -> r.session().acceptRekey(pair.publicKey(), RANDOM))
          .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("state");
    }
  }

  @Test
  void anAbandonedHandshakeForgetsItsKeys() {
    GspInitiator i = new GspInitiator(bobSide());
    GspResponder r = new GspResponder(aliceSide());
    byte[] reply = r.onHello(i.hello());
    r.close();
    assertThatThrownBy(r::session).isInstanceOf(IllegalStateException.class);
    i.close();
    assertThatThrownBy(() -> i.onReply(reply)).isInstanceOf(RuntimeException.class);
  }
}
