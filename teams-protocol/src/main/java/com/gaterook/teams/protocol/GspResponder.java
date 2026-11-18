package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;
import java.util.Set;
import tools.jackson.databind.node.ObjectNode;

/**
 * The side that was asked for a session (docs/teams.md §10). It checks {@code hello} against the rendezvous it knows
 * of, encapsulates to the initiator's ephemeral key, signs {@code reply}, and accepts no application frame before
 * {@code finish} verified.
 */
public final class GspResponder implements AutoCloseable {

  private static final Set<String> HELLO = Set.of("proto", "suite", "session", "grant", "purpose", "device", "nonce",
      "dtls", "ek", "cert", "head");
  private static final Set<String> FINISH = Set.of("sig");

  private enum State { NEW, SENT_REPLY, DONE, FAILED }

  private final Gsp.Params p;
  private State state = State.NEW;
  private ECPublicKey peer;
  private byte[] th3;
  private GspSession pending;
  private Gsp.Head peerHead;

  public GspResponder(Gsp.Params params) {
    this.p = params;
  }

  /** Checks {@code hello} and returns {@code reply}. */
  public byte[] onHello(byte[] helloBytes) {
    if (state != State.NEW) {
      throw new IllegalStateException("A hello was already answered");
    }
    byte[] ss = null;
    try {
      ObjectNode hello = TeamsJson.parseCanonical(helloBytes, Gsp.MAX_HANDSHAKE_BYTES, "The hello");
      TeamsJson.onlyMembers(hello, HELLO, "The hello");
      if (!Gsp.PROTO.equals(TeamsJson.text(hello, "proto", 16, "The hello"))) {
        throw new ProtocolException("unsupported", "The other side speaks another protocol version");
      }
      if (!Gsp.SUITE.equals(TeamsJson.text(hello, "suite", 64, "The hello"))) {
        throw new ProtocolException("unsupported", "The other side offers another cipher suite");
      }
      if (!p.session().equals(TeamsJson.text(hello, "session", 64, "The hello"))
          || !p.grant().equals(TeamsJson.text(hello, "grant", 64, "The hello"))) {
        throw new ProtocolException("wrong-session", "The hello is for another session or grant");
      }
      if (!p.purpose().wire().equals(TeamsJson.text(hello, "purpose", 16, "The hello"))) {
        throw new ProtocolException("wrong-session", "The hello is for another purpose");
      }
      String device = TeamsJson.text(hello, "device", 64, "The hello");
      B64.decodeExact(TeamsJson.text(hello, "nonce", 64, "The hello"), 32, "The hello's nonce");
      Gsp.checkDtls(hello.get("dtls"), p);
      byte[] ek = B64.decodeExact(TeamsJson.text(hello, "ek", 2 * XWing.PUBLIC_KEY_BYTES, "The hello"),
          XWing.PUBLIC_KEY_BYTES, "The hello's ephemeral key");
      peer = Gsp.peerKey(p, device, hello.get("cert"));
      peerHead = Gsp.Head.ofPeer(hello.get("head"), p, "The hello");

      byte[] th1 = Hashes.sha256(Gsp.LABEL_TRANSCRIPT, Jcs.bytes(hello));
      XWing.Encapsulation enc = XWing.encapsulate(ek, p.random());
      ss = enc.sharedSecret();
      ObjectNode reply = TeamsJson.object();
      reply.put("device", p.self().id());
      reply.put("nonce", B64.encode(Gsp.random(p.random(), 32)));
      Gsp.putChannel(reply, p);
      reply.put("ct", B64.encode(enc.ciphertext()));
      if (p.selfCertificate() != null) {
        reply.set("cert", p.selfCertificate().deepCopy());
      }
      Gsp.putHead(reply, p);
      byte[] th2 = Hashes.sha256(th1, Jcs.bytes(reply));
      byte[] sigR = p.self().sign(Gsp.concat(Gsp.LABEL_REPLY, th2));
      reply.put("sig", B64.encode(sigR));
      th3 = Hashes.sha256(th2, sigR);
      pending = GspSession.derive(false, ss, th3);
      state = State.SENT_REPLY;
      return Jcs.bytes(reply);
    } catch (RuntimeException e) {
      state = State.FAILED;
      if (pending != null) {
        pending.close();
      }
      throw e;
    } finally {
      Gsp.wipe(ss);
    }
  }

  /** Verifies {@code finish}; afterwards {@link #session()} is ready. */
  public void onFinish(byte[] finishBytes) {
    if (state != State.SENT_REPLY) {
      throw new IllegalStateException("No reply is waiting for a finish");
    }
    try {
      ObjectNode finish = TeamsJson.parseCanonical(finishBytes, 1024, "The finish");
      TeamsJson.onlyMembers(finish, FINISH, "The finish");
      byte[] sigI = B64.decodeExact(TeamsJson.text(finish, "sig", 128, "The finish"), 64, "The finish signature");
      if (!EcKeys.verify(peer, Gsp.concat(Gsp.LABEL_FINISH, th3), sigI)) {
        throw new ProtocolException("bad-signature", "The finish isn't signed by the expected device");
      }
      state = State.DONE;
    } catch (RuntimeException e) {
      state = State.FAILED;
      pending.close();
      throw e;
    }
  }

  /** The session, once {@link #onFinish} succeeded. */
  public GspSession session() {
    if (state != State.DONE) {
      throw new IllegalStateException("The handshake has not completed");
    }
    return pending;
  }

  /**
   * The head of the share's organization the other side showed in {@code hello}, once {@link #onFinish} proved that
   * the expected device sent it; {@code null} when it showed none.
   */
  public Gsp.Head peerHead() {
    if (state != State.DONE) {
      throw new IllegalStateException("The handshake has not completed");
    }
    return peerHead;
  }

  /** Ends a handshake that didn't complete: the traffic keys it had derived are wiped. A completed one is untouched. */
  @Override
  public void close() {
    if (state != State.DONE) {
      state = State.FAILED;
      if (pending != null) {
        pending.close();
      }
    }
  }
}
