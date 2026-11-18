package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The side that asked for a session (docs/teams.md §10): the source of a Mode C transfer, the recipient of Mode R
 * calls. It sends {@code hello} with an ephemeral X-Wing key, verifies {@code reply}, and answers with {@code finish}.
 * It sends nothing else before the reply verified, and clears its copies of the ephemeral key and of the shared secret
 * once the traffic keys exist, or when it is closed before that.
 */
public final class GspInitiator implements AutoCloseable {

  private static final Set<String> REPLY = Set.of("device", "nonce", "dtls", "ct", "cert", "head", "sig");

  private enum State { NEW, SENT_HELLO, DONE, FAILED }

  private final Gsp.Params p;
  private State state = State.NEW;
  private XWing.KeyPair ephemeral;
  private byte[] th1;
  private GspSession session;
  private Gsp.Head peerHead;

  public GspInitiator(Gsp.Params params) {
    this.p = params;
  }

  /** The {@code hello} message. */
  public byte[] hello() {
    if (state != State.NEW) {
      throw new IllegalStateException("hello was already sent");
    }
    ephemeral = XWing.generate(p.random());
    ObjectNode hello = TeamsJson.object();
    hello.put("proto", Gsp.PROTO);
    hello.put("suite", Gsp.SUITE);
    hello.put("session", p.session());
    hello.put("grant", p.grant());
    hello.put("purpose", p.purpose().wire());
    hello.put("device", p.self().id());
    hello.put("nonce", B64.encode(Gsp.random(p.random(), 32)));
    Gsp.putChannel(hello, p);
    hello.put("ek", B64.encode(ephemeral.publicKey()));
    if (p.selfCertificate() != null) {
      hello.set("cert", p.selfCertificate().deepCopy());
    }
    Gsp.putHead(hello, p);
    byte[] bytes = Jcs.bytes(hello);
    th1 = Hashes.sha256(Gsp.LABEL_TRANSCRIPT, bytes);
    state = State.SENT_HELLO;
    return bytes;
  }

  /** Verifies {@code reply} and returns {@code finish}; afterwards {@link #session()} is ready. */
  public byte[] onReply(byte[] replyBytes) {
    if (state != State.SENT_HELLO) {
      throw new IllegalStateException("No hello is waiting for a reply");
    }
    byte[] ss = null;
    try {
      ObjectNode reply = TeamsJson.parseCanonical(replyBytes, Gsp.MAX_HANDSHAKE_BYTES, "The reply");
      TeamsJson.onlyMembers(reply, REPLY, "The reply");
      String device = TeamsJson.text(reply, "device", 64, "The reply");
      B64.decodeExact(TeamsJson.text(reply, "nonce", 64, "The reply"), 32, "The reply's nonce");
      JsonNode dtls = reply.get("dtls");
      Gsp.checkDtls(dtls, p);
      byte[] ct = B64.decodeExact(TeamsJson.text(reply, "ct", 2 * XWing.CIPHERTEXT_BYTES, "The reply"),
          XWing.CIPHERTEXT_BYTES, "The reply's key encapsulation");
      byte[] sigR = B64.decodeExact(TeamsJson.text(reply, "sig", 128, "The reply"), 64, "The reply's signature");
      ECPublicKey peer = Gsp.peerKey(p, device, reply.get("cert"));
      Gsp.Head head = Gsp.Head.ofPeer(reply.get("head"), p, "The reply");
      ObjectNode signed = reply.deepCopy();
      signed.remove("sig");
      byte[] th2 = Hashes.sha256(th1, Jcs.bytes(signed));
      if (!EcKeys.verify(peer, Gsp.concat(Gsp.LABEL_REPLY, th2), sigR)) {
        throw new ProtocolException("bad-signature", "The reply isn't signed by the expected device");
      }
      byte[] th3 = Hashes.sha256(th2, sigR);
      byte[] sigI = p.self().sign(Gsp.concat(Gsp.LABEL_FINISH, th3));
      ss = ephemeral.decapsulate(ct);
      session = GspSession.derive(true, ss, th3);
      peerHead = head;
      ObjectNode finish = TeamsJson.object();
      finish.put("sig", B64.encode(sigI));
      state = State.DONE;
      return Jcs.bytes(finish);
    } catch (RuntimeException e) {
      state = State.FAILED;
      throw e;
    } finally {
      Gsp.wipe(ss);
      ephemeral.close();
    }
  }

  /** The session, once {@link #onReply} succeeded. */
  public GspSession session() {
    if (state != State.DONE) {
      throw new IllegalStateException("The handshake has not completed");
    }
    return session;
  }

  /**
   * The head of the share's organization the other side showed in its signed {@code reply}, once {@link #onReply}
   * succeeded; {@code null} when it showed none.
   */
  public Gsp.Head peerHead() {
    if (state != State.DONE) {
      throw new IllegalStateException("The handshake has not completed");
    }
    return peerHead;
  }

  /** Ends a handshake that didn't complete: its ephemeral key is cleared. A completed one is untouched. */
  @Override
  public void close() {
    if (ephemeral != null) {
      ephemeral.close();
    }
    if (state != State.DONE) {
      state = State.FAILED;
    }
  }
}
