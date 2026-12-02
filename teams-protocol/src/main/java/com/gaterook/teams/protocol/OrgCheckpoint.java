package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;
import java.time.Instant;
import java.util.Arrays;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Checkpoints (docs/teams.md §6): the Team Service's signed statement of the head of an organization's log, a compact
 * JWS with {@code typ} {@value #TYP} by its checkpoint key, whose payload is {@code {"v":1,"type":"org-checkpoint",
 * "org","seq","hash","at"}}. The checkpoint keys are published at {@code /.well-known/gaterook-teams-keys} and pinned in
 * the application's build; a GateRook verifies a checkpoint against its pins only. A checkpoint is always of the log's
 * head at the moment it was signed: an answer that stops before the head carries the head's checkpoint all the same,
 * and the service never signs an earlier position after a later one. Two verified checkpoints of one organization
 * for one position with different hashes prove that the service forked the log, and two where the one signed later
 * names the earlier position prove that it withheld entries.
 */
public final class OrgCheckpoint {

  public static final String TYP = "gaterook-org-checkpoint+jws";

  /** The largest checkpoint, as a compact JWS. */
  public static final int MAX_CHARS = 1024;

  private static final Set<String> MEMBERS = Set.of("v", "type", "org", "seq", "hash", "at");
  private static final Set<String> KEY_MEMBERS = Set.of("kty", "crv", "x", "y", "kid", "alg", "use");

  /** A verified checkpoint: the head it states, when the service signed it, and by which key. */
  public record Checkpoint(String org, long seq, String hash, Instant at, String kid, String jws) {

    /** Whether this checkpoint states the head of {@code state}. */
    public boolean covers(OrgState state) {
      return state != null && org.equals(state.id()) && seq == state.seq() && hash.equals(state.head());
    }

    /** Whether this checkpoint states {@code entry} of {@code org}. */
    public boolean states(String org, OrgEntry entry) {
      return this.org.equals(org) && seq == entry.seq() && hash.equals(entry.hash());
    }
  }

  private OrgCheckpoint() {}

  /** Signs the head {@code seq}, {@code hash} of {@code org} at {@code at} with the checkpoint key. */
  public static String sign(OrgSigner key, String org, long seq, String hash, Instant at) {
    ObjectNode p = TeamsJson.object();
    p.put("v", 1);
    p.put("type", "org-checkpoint");
    p.put("org", org);
    p.put("seq", seq);
    p.put("hash", hash);
    p.put("at", OrgEntry.formatTime(at));
    return Jws.sign(key.id(), key::sign, TYP, Jcs.bytes(p));
  }

  /**
   * Verifies a checkpoint against the pinned checkpoint keys, by key id (the key's RFC 7638 thumbprint).
   *
   * @throws ProtocolException when it doesn't verify
   */
  public static Checkpoint verify(String jws, Map<String, ECPublicKey> keys) {
    Jws.Parsed parsed = Jws.parse(jws, MAX_CHARS);
    if (!TYP.equals(parsed.typ())) {
      throw new ProtocolException("wrong-type", "Not a checkpoint");
    }
    ECPublicKey key = keys.get(parsed.kid());
    if (key == null || !EcKeys.thumbprint(key).equals(parsed.kid())) {
      throw new ProtocolException("unknown-key", "The checkpoint is signed by a key this build doesn't pin");
    }
    Jws.verify(parsed, key);
    ObjectNode p = TeamsJson.parseObject(parsed.payload(), MAX_CHARS, "The checkpoint");
    if (!Arrays.equals(parsed.payload(), Jcs.bytes(p))) {
      throw new ProtocolException("malformed", "The checkpoint is not in canonical form");
    }
    TeamsJson.onlyMembers(p, MEMBERS, "The checkpoint");
    if (TeamsJson.integer(p, "v", "The checkpoint") != 1
        || !"org-checkpoint".equals(TeamsJson.text(p, "type", 32, "The checkpoint"))) {
      throw new ProtocolException("unsupported", "The checkpoint has an unknown version");
    }
    String org = TeamsJson.text(p, "org", 32, "The checkpoint");
    if (!OrgIds.isOrgId(org)) {
      throw new ProtocolException("malformed", "The checkpoint's organization is not an organization id");
    }
    long seq = TeamsJson.integer(p, "seq", "The checkpoint");
    if (seq < 0) {
      throw new ProtocolException("malformed", "The checkpoint's position is negative");
    }
    String hash = TeamsJson.text(p, "hash", 43, "The checkpoint");
    B64.decodeExact(hash, 32, "The checkpoint's hash");
    Instant at = OrgEntry.parseTime(TeamsJson.text(p, "at", 20, "The checkpoint"));
    return new Checkpoint(org, seq, hash, at, parsed.kid(), jws);
  }

  /** Whether two verified checkpoints prove a fork: one organization, one position, two hashes. */
  public static boolean fork(Checkpoint a, Checkpoint b) {
    return a.org().equals(b.org()) && a.seq() == b.seq() && !a.hash().equals(b.hash());
  }

  /**
   * Whether two verified checkpoints prove that the service withheld entries: a checkpoint is of the log's head at
   * the moment it is signed, so one that was signed later never names an earlier position than one signed before.
   */
  public static boolean withheld(Checkpoint a, Checkpoint b) {
    return a.org().equals(b.org())
        && (a.at().isAfter(b.at()) && a.seq() < b.seq() || b.at().isAfter(a.at()) && b.seq() < a.seq());
  }

  /**
   * The document of {@code /.well-known/gaterook-teams-keys}: {@code {"keys": [...]}}, each a public P-256 JWK with
   * its thumbprint as {@code kid}, {@code alg} ES256 and {@code use} sig.
   */
  public static ObjectNode keySet(Collection<ECPublicKey> keys) {
    ObjectNode doc = TeamsJson.object();
    ArrayNode list = doc.putArray("keys");
    for (ECPublicKey key : keys) {
      ObjectNode jwk = EcKeys.jwk(key);
      jwk.put("kid", EcKeys.thumbprint(key));
      jwk.put("alg", "ES256");
      jwk.put("use", "sig");
      list.add(jwk);
    }
    return doc;
  }

  /** Reads a document of {@link #keySet} strictly: by key id, every key's {@code kid} its thumbprint. */
  public static Map<String, ECPublicKey> parseKeySet(JsonNode doc) {
    TeamsJson.onlyMembers(doc, Set.of("keys"), "The checkpoint keys");
    JsonNode list = doc.get("keys");
    if (list == null || !list.isArray() || list.size() > 16) {
      throw new ProtocolException("malformed", "The checkpoint keys are not a list");
    }
    Map<String, ECPublicKey> out = new LinkedHashMap<>();
    for (JsonNode k : list) {
      TeamsJson.onlyMembers(k, KEY_MEMBERS, "A checkpoint key");
      ObjectNode jwk = TeamsJson.object();
      for (String m : new String[] {"kty", "crv", "x", "y"}) {
        jwk.set(m, k.get(m));
      }
      ECPublicKey key = EcKeys.fromJwk(jwk);
      String kid = TeamsJson.text(k, "kid", 64, "A checkpoint key");
      if (!kid.equals(EcKeys.thumbprint(key))
          || (k.has("alg") && !"ES256".equals(TeamsJson.text(k, "alg", 16, "A checkpoint key")))
          || (k.has("use") && !"sig".equals(TeamsJson.text(k, "use", 8, "A checkpoint key")))) {
        throw new ProtocolException("malformed", "A checkpoint key's id, algorithm or use is wrong");
      }
      out.put(kid, key);
    }
    return out;
  }
}
