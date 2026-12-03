package com.gaterook.teams.protocol;

import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Set;
import java.util.function.Function;
import tools.jackson.databind.node.ObjectNode;

/**
 * Signed statements (docs/teams.md §11): a JCS payload with {@code v}, {@code id}, {@code type}, {@code iat}, the
 * organization it belongs to ({@code org}) and, when it concerns one team, {@code team}, signed by a device as a
 * compact JWS whose {@code typ} names the type. A verifier states the type it expects and resolves the signer's key
 * from its own pins; a statement of another type, or one whose header and payload disagree, is refused.
 */
public final class Statements {

  /** Largest statement, as a compact JWS (docs/teams.md §11). */
  public static final int MAX_CHARS = 16 * 1024;

  /** The statement types of docs/teams.md §11. */
  public enum Type {
    OFFER("offer"),
    ACCESS_REQUEST("access-request"),
    SHARE_ROLE("share-role"),
    APPROVAL("approval"),
    CATALOG("catalog"),
    PACKAGE("package"),
    HOST_ARCHIVE("host-archive"),
    LEASE("lease"),
    REVOCATION("revocation"),
    RECEIPT("receipt"),
    WINDOW("window"),
    DEVICE_REVOCATION("device-revocation"),
    MEMBER_REMOVAL("member-removal"),
    PROXY_DESIGNATION("proxy-designation"),
    PROXY_ACCEPTANCE("proxy-acceptance");

    private final String wire;

    Type(String wire) {
      this.wire = wire;
    }

    public String wire() {
      return wire;
    }

    public String typ() {
      return "gaterook-" + wire + "+jws";
    }

    public static Type fromWire(String wire) {
      return Arrays.stream(values()).filter(t -> t.wire.equals(wire)).findFirst()
          .orElseThrow(() -> new ProtocolException("unsupported", "Unknown statement type"));
    }
  }

  /** A verified statement. */
  public record Statement(Type type, String signer, ObjectNode payload, String jws) {

    public String id() {
      return payload.get("id").stringValue();
    }

    public Instant issuedAt() {
      return Instant.ofEpochSecond(payload.get("iat").longValue());
    }

    public String org() {
      return payload.get("org").stringValue();
    }

    /** The team the statement concerns, or {@code null} for the whole organization. */
    public String team() {
      return payload.has("team") ? payload.get("team").stringValue() : null;
    }
  }

  private Statements() {}

  /**
   * Signs {@code body} as a statement of {@code type} in organization {@code org}, about team {@code team} or, when it
   * is {@code null}, the whole organization. The body must not set {@code v}, {@code id}, {@code type}, {@code iat},
   * {@code org} or {@code team}; they are added here.
   */
  public static Statement sign(DeviceKey key, Type type, String org, String team, ObjectNode body, Instant now,
      SecureRandom random) {
    for (String reserved : new String[] {"v", "id", "type", "iat", "org", "team"}) {
      if (body.has(reserved)) {
        throw new IllegalArgumentException("The statement body sets the reserved member " + reserved);
      }
    }
    if (!TeamsJson.isId(org)) {
      throw new IllegalArgumentException("Not an organization id: " + org);
    }
    if (team != null && !TeamsJson.isId(team)) {
      throw new IllegalArgumentException("Not a team id: " + team);
    }
    ObjectNode payload = body.deepCopy();
    byte[] id = new byte[16];
    random.nextBytes(id);
    payload.put("v", 1);
    payload.put("id", B64.encode(id));
    payload.put("type", type.wire());
    payload.put("iat", now.getEpochSecond());
    payload.put("org", org);
    if (team != null) {
      payload.put("team", team);
    }
    String jws = Jws.sign(key, type.typ(), Jcs.bytes(payload));
    if (jws.length() > MAX_CHARS) {
      throw new IllegalArgumentException("The statement is larger than " + MAX_CHARS + " characters");
    }
    return new Statement(type, key.id(), payload, jws);
  }

  /** How far in the verifier's future a statement's {@code iat} may lie. */
  public static final Duration CLOCK_SKEW = Duration.ofMinutes(5);

  /** The members every statement has, besides its own. */
  private static final Set<String> COMMON = Set.of("v", "id", "type", "iat", "org", "team");

  /**
   * Verifies a statement of the {@code expected} type whose body has no members but {@code members}, and that was
   * not issued after {@code now} (five minutes of clock difference aside). Use this for a statement another party
   * made: nothing its signer didn't mean, and this side doesn't know, rides along.
   */
  public static Statement verify(String jws, Type expected, Function<String, ECPublicKey> keyOfDevice,
      Set<String> members, Instant now) {
    Statement s = verify(jws, expected, keyOfDevice);
    for (var member : s.payload().properties()) {
      if (!COMMON.contains(member.getKey()) && !members.contains(member.getKey())) {
        throw new ProtocolException("malformed", "The statement has an unexpected member");
      }
    }
    if (s.issuedAt().isAfter(now.plus(CLOCK_SKEW))) {
      throw new ProtocolException("stale", "The statement was issued in the future");
    }
    return s;
  }

  /**
   * Verifies a statement of the {@code expected} type. {@code keyOfDevice} gives the pinned key of a device id, or
   * throws {@link ProtocolException} for a device this side doesn't trust for that statement; the key it gives must
   * be the one the id names.
   */
  public static Statement verify(String jws, Type expected, Function<String, ECPublicKey> keyOfDevice) {
    Jws.Parsed parsed = Jws.parse(jws, MAX_CHARS);
    if (!expected.typ().equals(parsed.typ())) {
      throw new ProtocolException("wrong-type", "The statement is not of the expected type");
    }
    ECPublicKey key = keyOfDevice.apply(parsed.kid());
    if (key == null || !EcKeys.thumbprint(key).equals(parsed.kid())) {
      throw new ProtocolException("unknown-device", "The statement's signer is not a known device");
    }
    Jws.verify(parsed, key);
    ObjectNode payload = TeamsJson.parseObject(parsed.payload(), MAX_CHARS, "The statement payload");
    if (TeamsJson.integer(payload, "v", "The statement") != 1) {
      throw new ProtocolException("unsupported", "The statement has an unsupported version");
    }
    TeamsJson.id(payload, "id", "The statement");
    if (Type.fromWire(TeamsJson.text(payload, "type", 40, "The statement")) != expected) {
      throw new ProtocolException("wrong-type", "The statement's header and payload disagree about its type");
    }
    if (TeamsJson.integer(payload, "iat", "The statement") <= 0) {
      throw new ProtocolException("malformed", "The statement has no issue time");
    }
    TeamsJson.id(payload, "org", "The statement");
    if (payload.has("team")) {
      TeamsJson.id(payload, "team", "The statement");
    }
    if (!Arrays.equals(parsed.payload(), Jcs.bytes(payload))) {
      throw new ProtocolException("malformed", "The statement payload is not in canonical form");
    }
    return new Statement(expected, parsed.kid(), payload, jws);
  }
}
