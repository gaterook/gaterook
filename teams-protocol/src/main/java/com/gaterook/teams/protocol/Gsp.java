package com.gaterook.teams.protocol;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.util.Arrays;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * GSP/1, the GateRook Share Protocol (docs/teams.md §10): a three-message handshake that authenticates two devices with
 * their device keys, agrees on keys with X-Wing, and binds the DTLS certificates of the data channel underneath,
 * followed by {@link GspSession} frames. Version 1 offers exactly one suite, so nothing can be negotiated down. Both
 * sides also say in the handshake how far they verified the history of the share's organization ({@link Head}), so
 * each learns of a newer history, or of another one.
 */
public final class Gsp {

  public static final String PROTO = "gsp/1";
  public static final String SUITE = "xwing-hkdf-sha256-aes256gcm";

  /** Largest {@code hello} or {@code reply}: an X-Wing key or ciphertext and a device certificate fit easily. */
  public static final int MAX_HANDSHAKE_BYTES = 24 * 1024;

  static final byte[] LABEL_TRANSCRIPT = ascii("gaterook.gsp.v1");
  static final byte[] LABEL_REPLY = ascii("gaterook.gsp.v1.reply");
  static final byte[] LABEL_FINISH = ascii("gaterook.gsp.v1.finish");
  static final byte[] INFO_I2R = ascii("gsp/1 i->r");
  static final byte[] INFO_R2I = ascii("gsp/1 r->i");
  static final byte[] LABEL_REKEY = ascii("gsp/1 rekey");

  private static final Pattern FINGERPRINT = Pattern.compile("sha-256 [0-9A-F]{2}(:[0-9A-F]{2}){31}");

  /** What a session is for; both sides must agree. */
  public enum Purpose {
    /** A Mode C transfer or update, started by the source. */
    TRANSFER("transfer"),
    /** Mode R calls, started by the recipient. */
    REMOTE("remote");

    private final String wire;

    Purpose(String wire) {
      this.wire = wire;
    }

    public String wire() {
      return wire;
    }
  }

  /** Resolves a peer device's key: from a pin, or from the certificate it sent, verified and pinned by the caller. */
  @FunctionalInterface
  public interface PeerKeys {
    /**
     * The verified key of {@code deviceId}, or a {@link ProtocolException} when neither a pin nor {@code certificate}
     * (which may be {@code null}) establishes that device.
     */
    ECPublicKey resolve(String deviceId, JsonNode certificate);
  }

  /**
   * The head of an organization's log as one side verified it (docs/teams.md §10, §11): the last entry by its
   * sequence number and hash, with the Team Service's checkpoint of that head when the side holds one. A side sends
   * it in {@code hello} or {@code reply}, where the handshake's signatures cover it. The checkpoint is carried as it
   * is: whoever receives it verifies it against the checkpoint keys its build pins.
   */
  public record Head(String org, long seq, String hash, String checkpoint) {

    private static final Set<String> MEMBERS = Set.of("org", "seq", "hash", "checkpoint");
    private static final Pattern JWS = Pattern.compile("[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+");

    public Head {
      if (!OrgIds.isOrgId(org)) {
        throw new ProtocolException("malformed", "The head names no organization");
      }
      if (seq < 0 || seq > Jcs.MAX_SAFE_INTEGER) {
        throw new ProtocolException("malformed", "The head's position is outside its bounds");
      }
      if (hash == null) {
        throw new ProtocolException("malformed", "The head has no hash");
      }
      B64.decodeExact(hash, 32, "The head's hash");
      if (checkpoint != null && (checkpoint.length() > OrgCheckpoint.MAX_CHARS
          || !JWS.matcher(checkpoint).matches())) {
        throw new ProtocolException("malformed", "The head's checkpoint is not a compact JWS");
      }
    }

    /** A head without a checkpoint. */
    public Head(String org, long seq, String hash) {
      this(org, seq, hash, null);
    }

    ObjectNode toJson() {
      ObjectNode node = TeamsJson.object();
      node.put("org", org);
      node.put("seq", seq);
      node.put("hash", hash);
      if (checkpoint != null) {
        node.put("checkpoint", checkpoint);
      }
      return node;
    }

    /** The head a message carries, or {@code null} when it carries none. */
    static Head parse(JsonNode node, String what) {
      if (node == null || node.isNull()) {
        return null;
      }
      String name = what + "'s head";
      TeamsJson.onlyMembers(node, MEMBERS, name);
      return new Head(TeamsJson.text(node, "org", 32, name), TeamsJson.integer(node, "seq", name),
          TeamsJson.text(node, "hash", 64, name),
          TeamsJson.optionalText(node, "checkpoint", OrgCheckpoint.MAX_CHARS, name));
    }

    /**
     * The other side's head of a message, checked against this side's: two sides of one share speak of one
     * organization.
     */
    static Head ofPeer(JsonNode node, Params p, String what) {
      Head peer = parse(node, what);
      if (peer != null && p.head() != null && !peer.org().equals(p.head().org())) {
        throw new ProtocolException("wrong-session", what + " is about another organization");
      }
      return peer;
    }
  }

  /**
   * What one side knows before a handshake: its own key and certificate, the rendezvous it was told about, the device
   * it must find at the other end, and the DTLS fingerprints of the channel as its own stack saw them. Through a
   * relay (docs/teams.md §10), each leg has DTLS of its own with the relay: both sides bind the relay's device id
   * instead, and the fingerprints are {@code null}. {@code head} is this side's head of the share's organization, or
   * {@code null} when it has none to show.
   */
  public record Params(DeviceKey self, ObjectNode selfCertificate, String session, String grant, Purpose purpose,
      String peerDevice, PeerKeys peerKeys, String localDtls, String remoteDtlsSeen, SecureRandom random,
      String relay, Head head) {

    public Params {
      Objects.requireNonNull(self, "self");
      Objects.requireNonNull(purpose, "purpose");
      Objects.requireNonNull(peerKeys, "peerKeys");
      Objects.requireNonNull(random, "random");
      if (!TeamsJson.isId(session) || !TeamsJson.isId(grant) || !TeamsJson.isId(peerDevice)) {
        throw new IllegalArgumentException("Session, grant and peer device must be identifiers");
      }
      if (relay != null) {
        if (!TeamsJson.isId(relay) || relay.equals(peerDevice) || relay.equals(self.id())) {
          throw new IllegalArgumentException("A relay is a third device");
        }
        localDtls = null;
        remoteDtlsSeen = null;
      } else {
        localDtls = fingerprint(localDtls);
        remoteDtlsSeen = fingerprint(remoteDtlsSeen);
      }
    }

    /** A session that shows no head, through {@code relay} when one is named. */
    public Params(DeviceKey self, ObjectNode selfCertificate, String session, String grant, Purpose purpose,
        String peerDevice, PeerKeys peerKeys, String localDtls, String remoteDtlsSeen, SecureRandom random,
        String relay) {
      this(self, selfCertificate, session, grant, purpose, peerDevice, peerKeys, localDtls, remoteDtlsSeen, random,
          relay, null);
    }

    /** A direct session, without a relay. */
    public Params(DeviceKey self, ObjectNode selfCertificate, String session, String grant, Purpose purpose,
        String peerDevice, PeerKeys peerKeys, String localDtls, String remoteDtlsSeen, SecureRandom random) {
      this(self, selfCertificate, session, grant, purpose, peerDevice, peerKeys, localDtls, remoteDtlsSeen, random,
          null, null);
    }

    /** The same session, showing {@code head} of the share's organization. */
    public Params withHead(Head head) {
      return new Params(self, selfCertificate, session, grant, purpose, peerDevice, peerKeys, localDtls,
          remoteDtlsSeen, random, relay, head);
    }
  }

  /** What a side says about the channel: its DTLS fingerprints, or the relay it goes through. */
  static void putChannel(ObjectNode message, Params p) {
    ObjectNode dtls = message.putObject("dtls");
    if (p.relay() != null) {
      dtls.put("relay", p.relay());
    } else {
      dtls.put("local", p.localDtls());
      dtls.put("remote", p.remoteDtlsSeen());
    }
  }

  /** What a side says about the organization's history: its head, when it has one to show. */
  static void putHead(ObjectNode message, Params p) {
    if (p.head() != null) {
      message.set("head", p.head().toJson());
    }
  }

  private Gsp() {}

  /** A DTLS fingerprint as SDP writes it ({@code sha-256 AB:CD:…}), normalized; only SHA-256 is accepted. */
  public static String fingerprint(String sdpFingerprint) {
    if (sdpFingerprint == null || sdpFingerprint.length() > 200) {
      throw new ProtocolException("malformed", "The DTLS fingerprint is missing or too long");
    }
    String s = sdpFingerprint.strip();
    int space = s.indexOf(' ');
    if (space <= 0) {
      throw new ProtocolException("malformed", "The DTLS fingerprint has no algorithm");
    }
    String normalized = s.substring(0, space).toLowerCase(Locale.ROOT) + " "
        + s.substring(space + 1).strip().toUpperCase(Locale.ROOT);
    if (!FINGERPRINT.matcher(normalized).matches()) {
      throw new ProtocolException("unsupported", "The DTLS fingerprint is not a SHA-256 fingerprint");
    }
    return normalized;
  }

  static void checkDtls(JsonNode dtls, Params p) {
    if (p.relay() != null || (dtls != null && dtls.has("relay"))) {
      TeamsJson.onlyMembers(dtls, Set.of("relay"), "The channel");
      if (p.relay() == null || !p.relay().equals(TeamsJson.id(dtls, "relay", "The channel"))) {
        throw new ProtocolException("dtls-mismatch", "The other side reached this session through another relay");
      }
      return;
    }
    TeamsJson.onlyMembers(dtls, Set.of("local", "remote"), "The DTLS fingerprints");
    String peerLocal = fingerprint(TeamsJson.text(dtls, "local", 200, "The DTLS fingerprints"));
    String peerSawUs = fingerprint(TeamsJson.text(dtls, "remote", 200, "The DTLS fingerprints"));
    if (!peerLocal.equals(p.remoteDtlsSeen()) || !peerSawUs.equals(p.localDtls())) {
      throw new ProtocolException("dtls-mismatch", "The data channel's certificates are not the ones the peer used");
    }
  }

  static ECPublicKey peerKey(Params p, String device, JsonNode certificate) {
    if (!device.equals(p.peerDevice())) {
      throw new ProtocolException("wrong-peer", "The other side is not the device this session is for");
    }
    ECPublicKey key = p.peerKeys().resolve(device, certificate == null || certificate.isNull() ? null : certificate);
    if (key == null || !EcKeys.thumbprint(key).equals(device)) {
      throw new ProtocolException("unknown-device", "The other device's key can't be established");
    }
    return key;
  }

  static byte[] concat(byte[]... parts) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (byte[] part : parts) {
      out.writeBytes(part);
    }
    return out.toByteArray();
  }

  static byte[] random(SecureRandom random, int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }

  static void wipe(byte[]... arrays) {
    for (byte[] a : arrays) {
      if (a != null) {
        Arrays.fill(a, (byte) 0);
      }
    }
  }

  private static byte[] ascii(String s) {
    return s.getBytes(StandardCharsets.US_ASCII);
  }
}
