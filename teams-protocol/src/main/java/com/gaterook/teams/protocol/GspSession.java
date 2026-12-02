package com.gaterook.teams.protocol;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * The frames of an established GSP/1 session (docs/teams.md §10). Each frame is a clear header ({@code type}, a 64-bit
 * {@code seq}, {@code len}) and an AES-256-GCM ciphertext with the header as associated data and the nonce
 * {@code nonce base XOR seq}. Sequence numbers start at 0 in each direction and only go up; a gap, a repeat or a failed
 * tag is a {@link ProtocolException}, and the session closes itself with it: nothing opens afterwards. The first frame
 * each way is {@link #READY}, which confirms the keys.
 *
 * <p>Only the initiator starts a rekey (a fresh X-Wing exchange under the current keys), after 2^20 frames or 60
 * minutes under one set of keys, and it sends nothing else until the acknowledgement arrives
 * ({@link #rekeyPending()}); both directions then move to new keys with sequence numbers back at 0.
 *
 * <p>Not thread-safe: the owner serializes sealing and opening.
 */
public final class GspSession implements AutoCloseable {

  public static final int READY = 1;
  public static final int DATA = 2;
  public static final int PART = 3;
  public static final int REKEY = 4;
  public static final int REKEY_ACK = 5;
  public static final int PING = 6;
  public static final int PONG = 7;
  public static final int CLOSE = 8;

  public static final int HEADER_BYTES = 13;
  public static final int TAG_BYTES = 16;
  public static final int MAX_PLAINTEXT = 64 * 1024;

  /** Frames under one set of keys before the initiator should rekey. */
  public static final long REKEY_AFTER_FRAMES = 1L << 20;

  /** How long one set of keys is used before the initiator should rekey. */
  public static final Duration REKEY_AFTER = Duration.ofMinutes(60);

  /** A decrypted frame. */
  public record Frame(int type, byte[] payload) {}

  private final boolean initiator;
  private byte[] sendKey;
  private byte[] sendNonce;
  private byte[] recvKey;
  private byte[] recvNonce;
  private long sendSeq;
  private long recvSeq;
  private byte[] transcript;
  private boolean readySent;
  private boolean readyReceived;
  private XWing.KeyPair rekeying;
  private long keysSinceNanos;
  private boolean closed;

  private GspSession(boolean initiator, byte[] i2r, byte[] r2i, byte[] transcript) {
    this.initiator = initiator;
    install(i2r, r2i);
    this.transcript = transcript.clone();
  }

  static GspSession derive(boolean initiator, byte[] sharedSecret, byte[] th3) {
    return new GspSession(initiator, Hkdf.derive(th3, sharedSecret, Gsp.concat(Gsp.INFO_I2R, th3), 44),
        Hkdf.derive(th3, sharedSecret, Gsp.concat(Gsp.INFO_R2I, th3), 44), th3);
  }

  private void install(byte[] i2r, byte[] r2i) {
    byte[] send = initiator ? i2r : r2i;
    byte[] recv = initiator ? r2i : i2r;
    Gsp.wipe(sendKey, sendNonce, recvKey, recvNonce);
    sendKey = Arrays.copyOfRange(send, 0, 32);
    sendNonce = Arrays.copyOfRange(send, 32, 44);
    recvKey = Arrays.copyOfRange(recv, 0, 32);
    recvNonce = Arrays.copyOfRange(recv, 32, 44);
    sendSeq = 0;
    recvSeq = 0;
    keysSinceNanos = System.nanoTime();
    Gsp.wipe(i2r, r2i);
  }

  /** The {@link #READY} frame, which must be the first frame this side sends. */
  public byte[] ready() {
    return seal(READY, new byte[0]);
  }

  /** Seals one frame of {@code type} with at most {@link #MAX_PLAINTEXT} bytes. */
  public byte[] seal(int type, byte[] plaintext) {
    if (closed) {
      throw new IllegalStateException("The session is closed");
    }
    if (type < READY || type > CLOSE || plaintext.length > MAX_PLAINTEXT) {
      throw new IllegalArgumentException("Not a frame this session can send");
    }
    if (readySent == (type == READY)) {
      throw new IllegalStateException(readySent ? "ready was already sent" : "The first frame must be ready");
    }
    if (rekeying != null) {
      throw new IllegalStateException("No frame may be sent while a rekey waits for its acknowledgement");
    }
    if (sendSeq == Long.MAX_VALUE) {
      throw new IllegalStateException("The session ran out of sequence numbers");
    }
    byte[] header = ByteBuffer.allocate(HEADER_BYTES).put((byte) type).putLong(sendSeq)
        .putInt(plaintext.length + TAG_BYTES).array();
    byte[] ct = crypt(Cipher.ENCRYPT_MODE, sendKey, nonce(sendNonce, sendSeq), header, plaintext);
    sendSeq++;
    readySent = true;
    return Gsp.concat(header, ct);
  }

  /** Seals a message of any size as {@link #PART} frames followed by one {@link #DATA} frame. */
  public List<byte[]> sealMessage(byte[] message) {
    List<byte[]> frames = new ArrayList<>();
    int offset = 0;
    while (message.length - offset > MAX_PLAINTEXT) {
      frames.add(seal(PART, Arrays.copyOfRange(message, offset, offset + MAX_PLAINTEXT)));
      offset += MAX_PLAINTEXT;
    }
    frames.add(seal(DATA, Arrays.copyOfRange(message, offset, message.length)));
    return frames;
  }

  /**
   * Opens the next frame from the peer. A frame that fails any check closes the session: its keys are wiped and
   * nothing opens or seals afterwards.
   */
  public Frame open(byte[] frame) {
    if (closed) {
      throw new IllegalStateException("The session is closed");
    }
    try {
      return opened(frame);
    } catch (ProtocolException e) {
      close();
      throw e;
    }
  }

  private Frame opened(byte[] frame) {
    if (frame == null || frame.length < HEADER_BYTES + TAG_BYTES) {
      throw new ProtocolException("malformed", "The frame is too short");
    }
    ByteBuffer header = ByteBuffer.wrap(frame, 0, HEADER_BYTES);
    int type = header.get();
    long seq = header.getLong();
    int len = header.getInt();
    if (type < READY || type > CLOSE) {
      throw new ProtocolException("malformed", "The frame has an unknown type");
    }
    if (len != frame.length - HEADER_BYTES || len > MAX_PLAINTEXT + TAG_BYTES) {
      throw new ProtocolException("malformed", "The frame's length doesn't match its header");
    }
    if (seq != recvSeq) {
      throw new ProtocolException("sequence", "A frame is missing, repeated or out of order");
    }
    byte[] plaintext = crypt(Cipher.DECRYPT_MODE, recvKey, nonce(recvNonce, seq),
        Arrays.copyOfRange(frame, 0, HEADER_BYTES), Arrays.copyOfRange(frame, HEADER_BYTES, frame.length));
    recvSeq++;
    if (!readyReceived) {
      if (type != READY) {
        throw new ProtocolException("state", "The peer's first frame must be ready");
      }
      readyReceived = true;
    } else if (type == READY) {
      throw new ProtocolException("state", "The peer sent ready twice");
    }
    if (type == REKEY && initiator) {
      throw new ProtocolException("state", "Only the initiator starts a rekey");
    }
    if (type == REKEY_ACK && rekeying == null) {
      throw new ProtocolException("state", "An acknowledgement arrived for no rekey");
    }
    return new Frame(type, plaintext);
  }

  /**
   * Whether the initiator should rekey now (docs/teams.md §10): after 2^20 frames or 60 minutes under the current
   * keys. Never while a rekey already waits for its acknowledgement.
   */
  public boolean needsRekey() {
    return needsRekey(System.nanoTime());
  }

  boolean needsRekey(long nowNanos) {
    return initiator && !closed && rekeying == null && readySent && readyReceived
        && (Math.max(sendSeq, recvSeq) >= REKEY_AFTER_FRAMES || nowNanos - keysSinceNanos >= REKEY_AFTER.toNanos());
  }

  /** Whether a rekey waits for its acknowledgement: until it arrives, this side seals nothing. */
  public boolean rekeyPending() {
    return rekeying != null;
  }

  /** The initiator's {@link #REKEY} frame; it then waits for {@link #finishRekey}. */
  public byte[] startRekey(SecureRandom random) {
    if (!initiator) {
      throw new IllegalStateException("Only the initiator starts a rekey");
    }
    if (!readySent || !readyReceived) {
      throw new IllegalStateException("A rekey needs a confirmed session");
    }
    if (rekeying != null) {
      throw new IllegalStateException("A rekey already waits for its acknowledgement");
    }
    XWing.KeyPair next = XWing.generate(random);
    try {
      byte[] frame = seal(REKEY, next.publicKey());
      rekeying = next;
      return frame;
    } catch (RuntimeException e) {
      next.close();
      throw e;
    }
  }

  /** The responder's answer to a {@link #REKEY} frame's payload: the acknowledgement, after which it uses new keys. */
  public byte[] acceptRekey(byte[] ephemeralKey, SecureRandom random) {
    if (initiator) {
      throw new IllegalStateException("Only the responder accepts a rekey");
    }
    if (closed || !readySent || !readyReceived) {
      throw new ProtocolException("state", "A rekey arrived before the session was confirmed");
    }
    XWing.Encapsulation enc = XWing.encapsulate(ephemeralKey, random);
    try {
      byte[] ack = seal(REKEY_ACK, enc.ciphertext());
      rekeyTo(enc.sharedSecret(), Hashes.sha256(transcript, Gsp.LABEL_REKEY, ephemeralKey, enc.ciphertext()));
      return ack;
    } finally {
      Gsp.wipe(enc.sharedSecret());
    }
  }

  /** The initiator's last step of a rekey, with the {@link #REKEY_ACK} frame's payload. */
  public void finishRekey(byte[] ciphertext) {
    if (rekeying == null) {
      throw new IllegalStateException("No rekey is waiting");
    }
    byte[] ek = rekeying.publicKey();
    byte[] ss = rekeying.decapsulate(ciphertext);
    try {
      rekeying.close();
      rekeying = null;
      rekeyTo(ss, Hashes.sha256(transcript, Gsp.LABEL_REKEY, ek, ciphertext));
    } finally {
      Gsp.wipe(ss);
    }
  }

  private void rekeyTo(byte[] sharedSecret, byte[] next) {
    install(Hkdf.derive(next, sharedSecret, Gsp.concat(Gsp.INFO_I2R, next), 44),
        Hkdf.derive(next, sharedSecret, Gsp.concat(Gsp.INFO_R2I, next), 44));
    Gsp.wipe(transcript);
    transcript = next;
  }

  /** Whether the session is closed: by its owner, or by a frame that failed its checks. */
  public boolean closed() {
    return closed;
  }

  @Override
  public void close() {
    closed = true;
    Gsp.wipe(sendKey, sendNonce, recvKey, recvNonce, transcript);
    if (rekeying != null) {
      rekeying.close();
    }
  }

  private static byte[] nonce(byte[] base, long seq) {
    byte[] n = base.clone();
    for (int i = 0; i < 8; i++) {
      n[n.length - 1 - i] ^= (byte) (seq >>> (8 * i));
    }
    return n;
  }

  private static byte[] crypt(int mode, byte[] key, byte[] nonce, byte[] aad, byte[] input) {
    try {
      Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
      c.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(TAG_BYTES * 8, nonce));
      c.updateAAD(aad);
      return c.doFinal(input);
    } catch (AEADBadTagException e) {
      throw new ProtocolException("decrypt", "A frame failed its integrity check");
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("AES-GCM is missing", e);
    }
  }

  /** Assembles {@link #PART} and {@link #DATA} frames into messages of at most {@code maxBytes}. */
  public static final class Assembler {

    private final int maxBytes;
    private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    private boolean failed;

    public Assembler(int maxBytes) {
      this.maxBytes = maxBytes;
    }

    /**
     * The complete message when {@code frame} ends one, otherwise {@code null}. After a message that was too large
     * the assembler takes nothing more: what follows would be the rest of that message.
     */
    public byte[] accept(Frame frame) {
      if (failed) {
        throw new ProtocolException("too-large", "An earlier message was larger than " + maxBytes + " bytes");
      }
      if (frame.type() != PART && frame.type() != DATA) {
        throw new ProtocolException("state", "Only message frames are assembled");
      }
      if (buffer.size() + frame.payload().length > maxBytes) {
        buffer.reset();
        failed = true;
        throw new ProtocolException("too-large", "The message is larger than " + maxBytes + " bytes");
      }
      buffer.writeBytes(frame.payload());
      if (frame.type() == PART) {
        return null;
      }
      byte[] message = buffer.toByteArray();
      buffer.reset();
      return message;
    }
  }
}
