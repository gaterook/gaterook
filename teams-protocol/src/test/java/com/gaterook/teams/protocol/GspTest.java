package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

class GspTest {

  private static final SecureRandom RANDOM = new SecureRandom();
  private static final String FP_A = "sha-256 " + "AA:".repeat(31) + "AA";
  private static final String FP_B = "sha-256 " + "BB:".repeat(31) + "BB";
  private static final String SESSION = "ps_0123456789abcdef";
  private static final String GRANT = "gr_0123456789abcdef";

  private final DeviceKey bob = DeviceKey.generate(RANDOM);
  private final DeviceKey alice = DeviceKey.generate(RANDOM);
  private final DeviceKey mallory = DeviceKey.generate(RANDOM);

  private final Gsp.PeerKeys pins = (id, cert) -> {
    if (id.equals(alice.id())) {
      return alice.publicKey();
    }
    if (id.equals(bob.id())) {
      return bob.publicKey();
    }
    if (id.equals(mallory.id())) {
      return mallory.publicKey();
    }
    throw new ProtocolException("unknown-device", "not pinned");
  };

  /** Bob (recipient, initiator of Mode R calls) talks to Alice (host, responder). */
  private Gsp.Params bobSide(String expectedPeer) {
    return new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.REMOTE, expectedPeer, pins, FP_B, FP_A, RANDOM);
  }

  private Gsp.Params aliceSide(String expectedPeer) {
    return new Gsp.Params(alice, null, SESSION, GRANT, Gsp.Purpose.REMOTE, expectedPeer, pins, FP_A, FP_B, RANDOM);
  }

  private GspSession[] handshake() {
    GspInitiator i = new GspInitiator(bobSide(alice.id()));
    GspResponder r = new GspResponder(aliceSide(bob.id()));
    byte[] reply = r.onHello(i.hello());
    r.onFinish(i.onReply(reply));
    return new GspSession[] {i.session(), r.session()};
  }

  @Test
  void aRelayedSessionBindsTheRelayInsteadOfTheLegsCertificates() {
    String relay = "relay_device_0001";
    GspInitiator i = new GspInitiator(new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.REMOTE, alice.id(), pins,
        null, null, RANDOM, relay));
    GspResponder r = new GspResponder(new Gsp.Params(alice, null, SESSION, GRANT, Gsp.Purpose.REMOTE, bob.id(), pins,
        null, null, RANDOM, relay));
    r.onFinish(i.onReply(r.onHello(i.hello())));
    GspSession bobSession = i.session();
    GspSession aliceSession = r.session();
    assertThat(aliceSession.open(bobSession.ready()).type()).isEqualTo(GspSession.READY);
    byte[] frame = bobSession.seal(GspSession.DATA, "through the relay".getBytes(java.nio.charset.StandardCharsets.UTF_8));
    assertThat(new String(frame, java.nio.charset.StandardCharsets.ISO_8859_1)).doesNotContain("through the relay");
    assertThat(new String(aliceSession.open(frame).payload(), java.nio.charset.StandardCharsets.UTF_8))
        .isEqualTo("through the relay");

    GspInitiator other = new GspInitiator(new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.REMOTE, alice.id(),
        pins, null, null, RANDOM, "relay_device_0002"));
    assertThatThrownBy(() -> new GspResponder(new Gsp.Params(alice, null, SESSION, GRANT, Gsp.Purpose.REMOTE,
        bob.id(), pins, null, null, RANDOM, relay)).onHello(other.hello()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("dtls-mismatch");
    GspInitiator direct = new GspInitiator(bobSide(alice.id()));
    assertThatThrownBy(() -> new GspResponder(new Gsp.Params(alice, null, SESSION, GRANT, Gsp.Purpose.REMOTE,
        bob.id(), pins, null, null, RANDOM, relay)).onHello(direct.hello()))
        .as("a direct hello where a relay was arranged").isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.REMOTE, alice.id(), pins, null,
        null, RANDOM, alice.id())).as("the relay is a third device").isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void bothSidesAgreeOnKeysAndExchangeFramesInOrder() {
    GspSession[] s = handshake();
    GspSession bobSession = s[0];
    GspSession aliceSession = s[1];

    assertThat(aliceSession.open(bobSession.ready()).type()).isEqualTo(GspSession.READY);
    assertThat(bobSession.open(aliceSession.ready()).type()).isEqualTo(GspSession.READY);

    byte[] call = "{\"type\":\"tools.call\",\"id\":1}".getBytes(StandardCharsets.UTF_8);
    GspSession.Frame got = aliceSession.open(bobSession.seal(GspSession.DATA, call));
    assertThat(got.type()).isEqualTo(GspSession.DATA);
    assertThat(got.payload()).isEqualTo(call);

    byte[] big = new byte[3 * GspSession.MAX_PLAINTEXT + 17];
    RANDOM.nextBytes(big);
    List<byte[]> frames = aliceSession.sealMessage(big);
    assertThat(frames).hasSize(4);
    GspSession.Assembler assembler = new GspSession.Assembler(1 << 20);
    byte[] whole = null;
    for (byte[] f : frames) {
      whole = assembler.accept(bobSession.open(f));
    }
    assertThat(whole).isEqualTo(big);
  }

  private static final String ORG = "og" + "a".repeat(23);

  private static String hashOf(String text) {
    return B64.encode(Hashes.sha256(text.getBytes(StandardCharsets.UTF_8)));
  }

  @Test
  void bothSidesShowTheirHeadOfTheOrganizationUnderTheHandshakesSignatures() {
    Gsp.Head bobHead = new Gsp.Head(ORG, 7, hashOf("seven"), "aGVhZGVy.cGF5bG9hZA.c2lnbmF0dXJl");
    Gsp.Head aliceHead = new Gsp.Head(ORG, 9, hashOf("nine"));
    GspInitiator i = new GspInitiator(bobSide(alice.id()).withHead(bobHead));
    GspResponder r = new GspResponder(aliceSide(bob.id()).withHead(aliceHead));
    byte[] reply = r.onHello(i.hello());
    assertThatThrownBy(r::peerHead).as("a hello proves nothing before its finish").isInstanceOf(
        IllegalStateException.class);
    r.onFinish(i.onReply(reply));
    assertThat(i.peerHead()).isEqualTo(aliceHead);
    assertThat(r.peerHead()).isEqualTo(bobHead);
    assertThat(aliceHead.checkpoint()).isNull();
    // The sessions work as any other.
    assertThat(r.session().open(i.session().ready()).type()).isEqualTo(GspSession.READY);

    // A side that shows no head is heard, and hears the other's.
    GspInitiator silent = new GspInitiator(bobSide(alice.id()));
    GspResponder shows = new GspResponder(aliceSide(bob.id()).withHead(aliceHead));
    shows.onFinish(silent.onReply(shows.onHello(silent.hello())));
    assertThat(silent.peerHead()).isEqualTo(aliceHead);
    assertThat(shows.peerHead()).isNull();
  }

  @Test
  void aHeadChangedOnTheWayOrOfAnotherOrganizationEndsTheHandshake() {
    Gsp.Head bobHead = new Gsp.Head(ORG, 7, hashOf("seven"));
    Gsp.Head aliceHead = new Gsp.Head(ORG, 9, hashOf("nine"));

    // Changed in the hello: the responder signs what it read, which isn't what the initiator sent.
    GspInitiator i = new GspInitiator(bobSide(alice.id()).withHead(bobHead));
    ObjectNode hello = TeamsJson.parseObject(i.hello(), Gsp.MAX_HANDSHAKE_BYTES, "h");
    ((ObjectNode) hello.get("head")).put("seq", 8);
    byte[] reply = new GspResponder(aliceSide(bob.id()).withHead(aliceHead)).onHello(Jcs.bytes(hello));
    assertThatThrownBy(() -> i.onReply(reply)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("bad-signature");

    // Changed in the reply, or taken out of it.
    GspInitiator j = new GspInitiator(bobSide(alice.id()).withHead(bobHead));
    ObjectNode changed = TeamsJson.parseObject(new GspResponder(aliceSide(bob.id()).withHead(aliceHead))
        .onHello(j.hello()), Gsp.MAX_HANDSHAKE_BYTES, "r");
    ((ObjectNode) changed.get("head")).put("hash", hashOf("another nine"));
    assertThatThrownBy(() -> j.onReply(Jcs.bytes(changed))).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("bad-signature");
    GspInitiator k = new GspInitiator(bobSide(alice.id()).withHead(bobHead));
    ObjectNode removed = TeamsJson.parseObject(new GspResponder(aliceSide(bob.id()).withHead(aliceHead))
        .onHello(k.hello()), Gsp.MAX_HANDSHAKE_BYTES, "r");
    removed.remove("head");
    assertThatThrownBy(() -> k.onReply(Jcs.bytes(removed))).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("bad-signature");

    // Two sides of one share speak of one organization.
    GspInitiator other = new GspInitiator(bobSide(alice.id()).withHead(new Gsp.Head("og" + "b".repeat(23), 7,
        hashOf("seven"))));
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id()).withHead(aliceHead)).onHello(other.hello()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-session");
    GspInitiator l = new GspInitiator(bobSide(alice.id()).withHead(bobHead));
    byte[] fromAnother = new GspResponder(aliceSide(bob.id()).withHead(new Gsp.Head("og" + "b".repeat(23), 9,
        hashOf("nine")))).onHello(TeamsJson.parseObject(l.hello(), Gsp.MAX_HANDSHAKE_BYTES, "h").without("head")
            .toString().getBytes(StandardCharsets.UTF_8));
    assertThatThrownBy(() -> l.onReply(fromAnother)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("wrong-session");
  }

  @Test
  void aHeadThatIsntOneIsRefused() {
    Gsp.Head bobHead = new Gsp.Head(ORG, 7, hashOf("seven"), "aGVhZGVy.cGF5bG9hZA.c2lnbmF0dXJl");
    List<java.util.function.Consumer<ObjectNode>> spoiled = List.of(
        h -> h.put("extra", true),
        h -> h.put("seq", -1),
        h -> h.put("seq", "7"),
        h -> h.remove("seq"),
        h -> h.put("hash", "short"),
        h -> h.remove("hash"),
        h -> h.put("org", "acme"),
        h -> h.put("checkpoint", "not a checkpoint"),
        h -> h.put("checkpoint", "a.b"),
        h -> h.put("checkpoint", "a.".repeat(OrgCheckpoint.MAX_CHARS)));
    for (java.util.function.Consumer<ObjectNode> spoil : spoiled) {
      ObjectNode hello = TeamsJson.parseObject(new GspInitiator(bobSide(alice.id()).withHead(bobHead)).hello(),
          Gsp.MAX_HANDSHAKE_BYTES, "h");
      spoil.accept((ObjectNode) hello.get("head"));
      assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(Jcs.bytes(hello)))
          .as(hello.get("head").toString()).isInstanceOf(ProtocolException.class)
          .extracting("code").isEqualTo("malformed");
    }
    ObjectNode hello = TeamsJson.parseObject(new GspInitiator(bobSide(alice.id()).withHead(bobHead)).hello(),
        Gsp.MAX_HANDSHAKE_BYTES, "h");
    hello.put("head", "seven");
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(Jcs.bytes(hello)))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("malformed");
    assertThatThrownBy(() -> new Gsp.Head("acme", 1, hashOf("one"))).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> new Gsp.Head(ORG, 1, null)).isInstanceOf(ProtocolException.class);
  }

  @Test
  void theFirstFrameMustBeReadyAndReplaysReordersAndChangesAreRefused() {
    GspSession[] t = handshake();
    t[1].open(t[0].ready());
    byte[] one = t[0].seal(GspSession.DATA, new byte[] {1});
    byte[] two = t[0].seal(GspSession.DATA, new byte[] {2});
    assertThatThrownBy(() -> t[1].open(two)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("sequence");

    GspSession[] u = handshake();
    u[1].open(u[0].ready());
    byte[] frame = u[0].seal(GspSession.DATA, "secret".getBytes(StandardCharsets.UTF_8));
    byte[] changed = frame.clone();
    changed[changed.length - 3] ^= 1;
    assertThatThrownBy(() -> u[1].open(changed)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("decrypt");

    GspSession[] v = handshake();
    v[1].open(v[0].ready());
    byte[] data = v[0].seal(GspSession.DATA, new byte[] {7});
    v[1].open(data);
    assertThatThrownBy(() -> v[1].open(data)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("sequence");

    GspSession[] w = handshake();
    assertThatThrownBy(() -> w[0].seal(GspSession.DATA, new byte[] {1})).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void aFrameIsBoundToItsHeader() {
    GspSession[] s = handshake();
    s[1].open(s[0].ready());
    byte[] frame = s[0].seal(GspSession.DATA, new byte[] {1, 2, 3});
    byte[] retyped = frame.clone();
    retyped[0] = (byte) GspSession.CLOSE;
    assertThatThrownBy(() -> s[1].open(retyped)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("decrypt");
  }

  @Test
  void theResponderRefusesAHelloFromAnotherDeviceSessionOrPurpose() {
    GspInitiator mal = new GspInitiator(new Gsp.Params(mallory, null, SESSION, GRANT, Gsp.Purpose.REMOTE,
        alice.id(), pins, FP_B, FP_A, RANDOM));
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(mal.hello()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-peer");

    GspInitiator otherGrant = new GspInitiator(new Gsp.Params(bob, null, SESSION, "gr_another_grant_01",
        Gsp.Purpose.REMOTE, alice.id(), pins, FP_B, FP_A, RANDOM));
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(otherGrant.hello()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-session");

    GspInitiator transfer = new GspInitiator(new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.TRANSFER,
        alice.id(), pins, FP_B, FP_A, RANDOM));
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(transfer.hello()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("wrong-session");
  }

  @Test
  void substitutedDtlsCertificatesAreDetected() {
    String fpM = "sha-256 " + "CC:".repeat(31) + "CC";
    // A signaling server that replaced the certificates: Bob's stack saw M's fingerprint, not Alice's.
    GspInitiator i = new GspInitiator(new Gsp.Params(bob, null, SESSION, GRANT, Gsp.Purpose.REMOTE, alice.id(), pins,
        FP_B, fpM, RANDOM));
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(i.hello()))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("dtls-mismatch");
  }

  @Test
  void aReplyFromAnotherDeviceOrWithAChangedFieldIsRefused() {
    GspInitiator i = new GspInitiator(bobSide(alice.id()));
    byte[] hello = i.hello();
    byte[] fromMallory = new GspResponder(new Gsp.Params(mallory, null, SESSION, GRANT, Gsp.Purpose.REMOTE,
        bob.id(), pins, FP_A, FP_B, RANDOM)).onHello(hello);
    assertThatThrownBy(() -> i.onReply(fromMallory)).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("wrong-peer");

    GspInitiator j = new GspInitiator(bobSide(alice.id()));
    byte[] reply = new GspResponder(aliceSide(bob.id())).onHello(j.hello());
    ObjectNode r = TeamsJson.parseObject(reply, Gsp.MAX_HANDSHAKE_BYTES, "r");
    r.put("nonce", B64.encode(new byte[32]));
    assertThatThrownBy(() -> j.onReply(Jcs.bytes(r))).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("bad-signature");
  }

  @Test
  void aFinishThatDoesntMatchTheTranscriptIsRefused() {
    GspInitiator i = new GspInitiator(bobSide(alice.id()));
    GspResponder r = new GspResponder(aliceSide(bob.id()));
    byte[] reply = r.onHello(i.hello());
    i.onReply(reply);
    ObjectNode forged = TeamsJson.object();
    forged.put("sig", B64.encode(bob.sign("something else".getBytes(StandardCharsets.US_ASCII))));
    assertThatThrownBy(() -> r.onFinish(Jcs.bytes(forged))).isInstanceOf(ProtocolException.class)
        .extracting("code").isEqualTo("bad-signature");
    assertThatThrownBy(r::session).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void anotherSuiteIsNotNegotiated() {
    GspInitiator i = new GspInitiator(bobSide(alice.id()));
    ObjectNode hello = TeamsJson.parseObject(i.hello(), Gsp.MAX_HANDSHAKE_BYTES, "h");
    hello.put("suite", "x25519-only");
    assertThatThrownBy(() -> new GspResponder(aliceSide(bob.id())).onHello(Jcs.bytes(hello)))
        .isInstanceOf(ProtocolException.class).extracting("code").isEqualTo("unsupported");
  }

  @Test
  void aRekeyMovesBothDirectionsToNewKeys() {
    GspSession[] s = handshake();
    GspSession bobS = s[0];
    GspSession aliceS = s[1];
    aliceS.open(bobS.ready());
    bobS.open(aliceS.ready());

    byte[] rekey = bobS.startRekey(RANDOM);
    assertThatThrownBy(() -> bobS.seal(GspSession.DATA, new byte[] {1})).isInstanceOf(IllegalStateException.class);
    GspSession.Frame f = aliceS.open(rekey);
    assertThat(f.type()).isEqualTo(GspSession.REKEY);
    byte[] ack = aliceS.acceptRekey(f.payload(), RANDOM);
    byte[] afterRekey = aliceS.seal(GspSession.DATA, new byte[] {42});

    GspSession.Frame a = bobS.open(ack);
    assertThat(a.type()).isEqualTo(GspSession.REKEY_ACK);
    bobS.finishRekey(a.payload());
    assertThat(bobS.open(afterRekey).payload()).containsExactly(42);
    assertThat(aliceS.open(bobS.seal(GspSession.DATA, new byte[] {43})).payload()).containsExactly(43);
  }

  @Test
  void onlyTheInitiatorStartsARekey() {
    GspSession[] s = handshake();
    s[1].open(s[0].ready());
    s[0].open(s[1].ready());
    assertThatThrownBy(() -> s[1].startRekey(RANDOM)).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void xwingSharesASecretOnlyWithTheKeysHolder() {
    try (XWing.KeyPair pair = XWing.generate(RANDOM)) {
      assertThat(pair.publicKey()).hasSize(XWing.PUBLIC_KEY_BYTES);
      XWing.Encapsulation enc = XWing.encapsulate(pair.publicKey(), RANDOM);
      assertThat(enc.ciphertext()).hasSize(XWing.CIPHERTEXT_BYTES);
      assertThat(enc.sharedSecret()).hasSize(XWing.SHARED_SECRET_BYTES);
      assertThat(pair.decapsulate(enc.ciphertext())).isEqualTo(enc.sharedSecret());
      byte[] changed = enc.ciphertext().clone();
      changed[5] ^= 1;
      assertThat(Arrays.equals(pair.decapsulate(changed), enc.sharedSecret())).isFalse();
    }
  }
}
