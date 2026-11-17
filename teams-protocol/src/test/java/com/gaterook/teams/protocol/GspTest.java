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
