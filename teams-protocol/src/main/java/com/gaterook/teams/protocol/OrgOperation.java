package com.gaterook.teams.protocol;

import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Operations of an organization's log (docs/teams.md §6): signed instructions that change an organization. An
 * operation is a compact JWS with ES256 and {@code typ} {@value #TYP}, under the strict profile of signed statements
 * ({@link Jws}): a canonical JCS payload, integers only, low-s signatures and no member this version doesn't know. Its
 * {@code kid} is the signer's id: a device id, or {@code recovery:} and the thumbprint of the organization's recovery
 * key. An operation that needs several signers travels as several JWS over byte-identical payloads.
 *
 * <p>Every key that may sign an operation is named in the log by a signer who verified it: a root signer's entry, the
 * device a member was admitted from ({@code member.add}) or that took its place ({@code member.device}), and the
 * computer a host role is for ({@code host.designate}), each written as {@code {"id", "jwk"}}. So a log verifies by
 * itself. A computer removed from its account leaves the log's attestations by {@code device.remove}, which names it by
 * its id alone.
 *
 * <p>An operation's id is the base64url SHA-256 of its canonical payload. Nobody chooses it, so nobody can take the
 * id of an operation that waits for its co-signers; a random {@code nonce} in the payload makes two operations that
 * say the same two operations. Other operations name an operation by this id.
 *
 * <p>Parsing here checks the form of an operation and of each of its fields; whether an operation applies to an
 * organization, and whether its signers may make it, is the replay's question ({@link OrgLog}).
 */
public final class OrgOperation {

  /** The {@code typ} of an operation's JWS. */
  public static final String TYP = "gaterook-org-op+jws";

  /** The largest operation, as a compact JWS. */
  public static final int MAX_CHARS = 16 * 1024;

  /** The most signers a root set holds. */
  public static final int MAX_SIGNERS = 32;

  /** The most sources a company binds. */
  public static final int MAX_SOURCES = 16;

  public static final int MAX_INVITATION_TEAMS = 64;

  /** How long an operation that one signer makes may wait to be appended. */
  public static final Duration TTL = Duration.ofDays(1);

  /** How long a root operation, which may wait for co-signers, may wait to be appended. */
  public static final Duration ROOT_TTL = Duration.ofDays(7);

  /** How far ahead an invitation may run. */
  public static final Duration INVITATION_TTL = Duration.ofDays(30);

  /** How far ahead a host designation may run. */
  public static final Duration DESIGNATION_TTL = Duration.ofDays(366);

  private static final Set<String> COMMON = Set.of("v", "type", "nonce", "org", "op", "iat", "exp", "base");
  private static final Set<String> DEVICE_SIGNER = Set.of("id", "jwk", "account", "address", "organization",
      "certificate");
  private static final Set<String> RECOVERY_SIGNER = Set.of("id", "jwk");
  private static final Set<String> DEVICE = Set.of("id", "jwk");
  private static final Set<String> ACCOUNT = Set.of("provider", "key");
  private static final Set<String> ADMISSION = Set.of("hosts");
  private static final Pattern PROVIDER = Pattern.compile("[a-z0-9][a-z0-9-]{0,31}");
  private static final Pattern TENANT = Pattern.compile(
      "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");

  /** The operations of docs/teams.md §6. */
  public enum Op {
    ORG_CREATE("org.create", Set.of("kind", "name", "roots", "k", "sources", "policy")),
    ROOT_CHANGE("root.change", Set.of("add", "remove", "k")),
    ORG_UPDATE("org.update", Set.of("name", "allowExternal", "admission")),
    ORG_DELETE("org.delete", Set.of()),
    COMPANY_DELETE("company.delete", Set.of()),
    SOURCE_ADD("source.add", Set.of("provider", "domain", "tenant")),
    SOURCE_REMOVE("source.remove", Set.of("provider", "domain", "tenant")),
    POLICY_SET("policy.set", Set.of("team", "policy", "version")),
    MEMBER_INVITE("member.invite", Set.of("address", "external", "team", "teams", "until")),
    MEMBER_INVITE_TEAMS("member.invite-teams", Set.of("invite", "teams")),
    MEMBER_UNINVITE("member.uninvite", Set.of("invite")),
    MEMBER_ADD("member.add", Set.of("account", "address", "external", "organization", "device", "certificate",
        "invite", "request", "offer")),
    MEMBER_REMOVE("member.remove", Set.of("account", "reason")),
    MEMBER_DEVICE("member.device", Set.of("account", "device", "certificate")),
    TEAM_CREATE("team.create", Set.of("team", "name")),
    TEAM_UPDATE("team.update", Set.of("team", "name")),
    TEAM_DELETE("team.delete", Set.of("team")),
    TEAM_ADD("team.add", Set.of("team", "account", "role")),
    TEAM_REMOVE("team.remove", Set.of("team", "account")),
    HOST_DESIGNATE("host.designate", Set.of("account", "team", "device", "certificate", "roles", "until")),
    SHARE_HOST("share.host", Set.of("share", "owner", "anchor", "baseRevision", "revision", "account", "address", "device", "role")),
    HOST_ACCEPT("host.accept", Set.of("designation", "device")),
    HOST_END("host.end", Set.of("account")),
    DEVICE_REMOVE("device.remove", Set.of("account", "device"));

    private final String wire;
    private final Set<String> fields;

    Op(String wire, Set<String> fields) {
      this.wire = wire;
      this.fields = fields;
    }

    public String wire() {
      return wire;
    }

    /** The members this operation may carry besides the common ones. */
    public Set<String> fields() {
      return fields;
    }

    /** Whether the operation needs signatures from the current root set. */
    public boolean root() {
      return this == ROOT_CHANGE || this == ORG_DELETE || this == COMPANY_DELETE;
    }

    /** How long after its {@code iat} the operation may be appended. */
    public Duration ttl() {
      return root() ? ROOT_TTL : TTL;
    }

    public static Op fromWire(String wire) {
      return Arrays.stream(values()).filter(o -> o.wire.equals(wire)).findFirst()
          .orElseThrow(() -> new ProtocolException("unsupported", "Unknown operation"));
    }
  }

  /** An account as the identity provider names it: its provider and its immutable account key. */
  public record Account(String provider, String key) {

    public ObjectNode toJson() {
      ObjectNode o = TeamsJson.object();
      o.put("provider", provider);
      o.put("key", key);
      return o;
    }
  }

  /** An operation whose form was checked: its common members and its payload. */
  public record Parsed(Op op, String id, String org, long iat, long exp, long base, ObjectNode payload,
      byte[] bytes) {

    public Instant issuedAt() {
      return Instant.ofEpochSecond(iat);
    }

    public Instant expiresAt() {
      return Instant.ofEpochSecond(exp);
    }

    /** The payload member {@code name}, or {@code null}. */
    public JsonNode get(String name) {
      return payload.get(name);
    }

    /** The payload's text member {@code name}, or {@code null}. */
    public String text(String name) {
      JsonNode v = payload.get(name);
      return v == null ? null : v.stringValue();
    }

    public Account account() {
      return OrgOperation.account(payload.get("account"));
    }
  }

  /** One JWS of an operation, its form checked and its signature not yet verified. */
  public record Signed(String jws, String signer, Parsed op, Jws.Parsed parsed) {

    /** Whether the signature verifies with {@code key}. */
    public boolean verifies(ECPublicKey key) {
      return EcKeys.verify(key, parsed.signingInput().getBytes(java.nio.charset.StandardCharsets.US_ASCII),
          parsed.signature());
    }
  }

  private OrgOperation() {}

  // --- Making operations ---------------------------------------------------------------------------------------

  /**
   * The payload of an operation: {@code fields} and the common members, with a fresh random {@code nonce}. {@code org}
   * and {@code base} are absent in {@code org.create} (pass {@code null} and {@code -1}); {@code exp} is {@code iat}
   * plus the operation's longest wait ({@link Op#ttl}).
   */
  public static ObjectNode payload(Op op, String org, long base, Instant iat, ObjectNode fields,
      SecureRandom random) {
    return payload(op, org, base, iat, iat.plus(op.ttl()), fields, random);
  }

  /** As {@link #payload(Op, String, long, Instant, ObjectNode, SecureRandom)}, with an explicit {@code exp}. */
  public static ObjectNode payload(Op op, String org, long base, Instant iat, Instant exp, ObjectNode fields,
      SecureRandom random) {
    ObjectNode p = fields == null ? TeamsJson.object() : fields.deepCopy();
    for (String reserved : COMMON) {
      if (p.has(reserved)) {
        throw new IllegalArgumentException("The operation's fields set the common member " + reserved);
      }
    }
    byte[] nonce = new byte[16];
    random.nextBytes(nonce);
    p.put("v", 1);
    p.put("type", "org-op");
    p.put("nonce", B64.encode(nonce));
    p.put("op", op.wire());
    p.put("iat", iat.getEpochSecond());
    p.put("exp", exp.getEpochSecond());
    if (op != Op.ORG_CREATE) {
      p.put("org", org);
      p.put("base", base);
    }
    parsePayload(Jcs.bytes(p));
    return p;
  }

  /** Signs {@code payload} with {@code signer}: one JWS of the operation. */
  public static String sign(OrgSigner signer, ObjectNode payload) {
    byte[] bytes = Jcs.bytes(payload);
    parsePayload(bytes);
    String jws = Jws.sign(signer.id(), signer::sign, TYP, bytes);
    if (jws.length() > MAX_CHARS) {
      throw new IllegalArgumentException("The operation is larger than " + MAX_CHARS + " characters");
    }
    return jws;
  }

  /** An account member. */
  public static ObjectNode account(String provider, String key) {
    return new Account(provider, key).toJson();
  }

  /**
   * A device's entry in a root set (docs/teams.md §6): its id, public key, account, the address and organization (a
   * Workspace domain or an Entra tenant; {@code null} for none) its enroll certificate names, and that certificate's
   * hash, as the signers verified them.
   */
  public static ObjectNode deviceSigner(ECPublicKey key, Account account, String address, String organization,
      String certificate) {
    ObjectNode o = TeamsJson.object();
    o.put("id", EcKeys.thumbprint(key));
    o.set("jwk", EcKeys.jwk(key));
    o.set("account", account.toJson());
    o.put("address", address);
    if (organization != null) {
      o.put("organization", organization);
    }
    o.put("certificate", certificate);
    return o;
  }

  /** The recovery key's entry in a root set. */
  public static ObjectNode recoverySigner(ECPublicKey key) {
    ObjectNode o = TeamsJson.object();
    o.put("id", OrgRecovery.signerId(key));
    o.set("jwk", EcKeys.jwk(key));
    return o;
  }

  /** A company's source: a Workspace domain, or an Entra tenant for {@code entra}. */
  public static ObjectNode source(String provider, String value) {
    ObjectNode o = TeamsJson.object();
    o.put("provider", provider);
    o.put(sourceMember(provider), value);
    return o;
  }

  /** {@code tenant} for Entra, whose organizations are tenants; {@code domain} for every other provider. */
  public static String sourceMember(String provider) {
    return "entra".equals(provider) ? "tenant" : "domain";
  }

  // --- Reading operations --------------------------------------------------------------------------------------

  /** Parses one JWS of an operation: header, payload and every field. The signature is not verified here. */
  public static Signed parse(String jws) {
    Jws.Parsed parsed = Jws.parse(jws, MAX_CHARS);
    if (!TYP.equals(parsed.typ())) {
      throw new ProtocolException("wrong-type", "Not an operation of an organization's log");
    }
    String kid = parsed.kid();
    if (!isDeviceId(kid) && !OrgRecovery.isSignerId(kid)) {
      throw new ProtocolException("malformed", "The operation's signer is not a device or a recovery key");
    }
    return new Signed(jws, kid, parsePayload(parsed.payload()), parsed);
  }

  /** Checks the form of an operation's payload: its common members and the fields its operation allows. */
  public static Parsed parsePayload(byte[] bytes) {
    ObjectNode p = TeamsJson.parseObject(bytes, MAX_CHARS, "The operation");
    if (!Arrays.equals(bytes, Jcs.bytes(p))) {
      throw new ProtocolException("malformed", "The operation is not in canonical form");
    }
    if (TeamsJson.integer(p, "v", "The operation") != 1
        || !"org-op".equals(TeamsJson.text(p, "type", 16, "The operation"))) {
      throw new ProtocolException("unsupported", "The operation has an unknown version");
    }
    Op op = Op.fromWire(TeamsJson.text(p, "op", 32, "The operation"));
    for (var member : p.properties()) {
      if (!COMMON.contains(member.getKey()) && !op.fields().contains(member.getKey())) {
        throw new ProtocolException("malformed", "The operation has an unexpected member");
      }
    }
    B64.decodeExact(TeamsJson.text(p, "nonce", 22, "The operation"), 16, "The operation's nonce");
    String id = id(bytes);
    long iat = TeamsJson.integer(p, "iat", "The operation");
    long exp = TeamsJson.integer(p, "exp", "The operation");
    if (iat <= 0 || exp <= iat || exp - iat > op.ttl().toSeconds()) {
      throw new ProtocolException("malformed", "The operation's validity is outside its bounds");
    }
    String org = null;
    long base = -1;
    if (op == Op.ORG_CREATE) {
      if (p.has("org") || p.has("base")) {
        throw new ProtocolException("malformed", "A genesis names no organization and no base");
      }
    } else {
      org = TeamsJson.text(p, "org", 32, "The operation");
      if (!OrgIds.isOrgId(org)) {
        throw new ProtocolException("malformed", "The operation's organization is not an organization id");
      }
      base = TeamsJson.integer(p, "base", "The operation");
      if (base < 0) {
        throw new ProtocolException("malformed", "The operation's base is negative");
      }
    }
    fields(op, p, iat);
    return new Parsed(op, id, org, iat, exp, base, p, bytes);
  }

  private static void fields(Op op, ObjectNode p, long iat) {
    switch (op) {
      case ORG_CREATE -> {
        String kind = TeamsJson.text(p, "kind", 16, "The genesis");
        if (!"company".equals(kind) && !"group".equals(kind)) {
          throw new ProtocolException("malformed", "An organization is a company or a group");
        }
        title(p, "name");
        signers(p, "roots", 1);
        count(p, "k", MAX_SIGNERS);
        JsonNode sources = array(p, "sources", 0, MAX_SOURCES);
        Set<String> seen = new HashSet<>();
        for (JsonNode s : sources) {
          if (!seen.add(sourceKey(s))) {
            throw new ProtocolException("malformed", "A source appears twice");
          }
        }
        policy(p);
      }
      case ROOT_CHANGE -> {
        signers(p, "add", 0);
        JsonNode remove = array(p, "remove", 0, MAX_SIGNERS);
        Set<String> seen = new HashSet<>();
        for (JsonNode id : remove) {
          if (!id.isString() || !(isDeviceId(id.stringValue()) || OrgRecovery.isSignerId(id.stringValue()))
              || !seen.add(id.stringValue())) {
            throw new ProtocolException("malformed", "A removed signer is not a signer id, or appears twice");
          }
        }
        for (JsonNode s : p.get("add")) {
          if (seen.contains(s.get("id").stringValue())) {
            throw new ProtocolException("malformed", "A signer is added and removed at once");
          }
        }
        count(p, "k", MAX_SIGNERS);
      }
      case ORG_UPDATE -> {
        if (!p.has("name") && !p.has("allowExternal") && !p.has("admission")) {
          throw new ProtocolException("malformed", "An update changes something");
        }
        if (p.has("name")) {
          title(p, "name");
        }
        if (p.has("allowExternal")) {
          bool(p, "allowExternal");
        }
        if (p.has("admission")) {
          JsonNode admission = p.get("admission");
          TeamsJson.onlyMembers(admission, ADMISSION, "The admission");
          String hosts = TeamsJson.text(admission, "hosts", 16, "The admission");
          if (!"none".equals(hosts) && !"internal".equals(hosts)) {
            throw new ProtocolException("malformed", "Hosts admit nobody or internal people");
          }
        }
      }
      case ORG_DELETE, COMPANY_DELETE -> {
        // No fields.
      }
      case SOURCE_ADD, SOURCE_REMOVE -> {
        String provider = TeamsJson.text(p, "provider", 32, "The operation");
        if (!PROVIDER.matcher(provider).matches()) {
          throw new ProtocolException("malformed", "The source's provider is malformed");
        }
        String member = sourceMember(provider);
        if (p.has("entra".equals(provider) ? "domain" : "tenant")) {
          throw new ProtocolException("malformed", "An Entra source is a tenant, every other one a domain");
        }
        organization(provider, TeamsJson.text(p, member, 253, "The operation"));
      }
      case POLICY_SET -> {
        if (p.has("team")) {
          TeamsJson.id(p, "team", "The operation");
        }
        policy(p);
        long version = TeamsJson.integer(p, "version", "The operation");
        if (version < 2 || version > Integer.MAX_VALUE) {
          throw new ProtocolException("malformed", "A policy's version is outside its bounds");
        }
      }
      case MEMBER_INVITE -> {
        address(p, "address");
        bool(p, "external");
        if (p.has("team")) {
          TeamsJson.id(p, "team", "The operation");
        }
        if (p.has("teams")) {
          if (p.has("team")) throw new ProtocolException("malformed", "An invitation has one team list");
          invitationTeams(p);
        }
        until(p, iat, INVITATION_TTL);
      }
      case MEMBER_INVITE_TEAMS -> {
        opId(p, "invite");
        invitationTeams(p);
      }
      case MEMBER_UNINVITE -> opId(p, "invite");
      case MEMBER_ADD -> {
        Account account = account(p.get("account"));
        address(p, "address");
        bool(p, "external");
        if (p.has("organization")) {
          organization(account.provider(), TeamsJson.text(p, "organization", 253, "The operation"));
        }
        deviceKey(p.get("device"));
        hash(p, "certificate");
        int ways = (p.has("invite") ? 1 : 0) + (p.has("request") ? 1 : 0) + (p.has("offer") ? 1 : 0);
        if (ways != 1) {
          throw new ProtocolException("malformed", "A member is added by one invitation, request or offer");
        }
        if (p.has("invite")) {
          opId(p, "invite");
        } else {
          TeamsJson.id(p, p.has("request") ? "request" : "offer", "The operation");
        }
      }
      case MEMBER_REMOVE -> {
        account(p.get("account"));
        String reason = TeamsJson.text(p, "reason", 16, "The operation");
        if (!"removed".equals(reason) && !"left".equals(reason)) {
          throw new ProtocolException("malformed", "A member is removed or leaves");
        }
      }
      case MEMBER_DEVICE -> {
        account(p.get("account"));
        deviceKey(p.get("device"));
        hash(p, "certificate");
      }
      case TEAM_CREATE, TEAM_UPDATE -> {
        TeamsJson.id(p, "team", "The operation");
        title(p, "name");
      }
      case TEAM_DELETE -> TeamsJson.id(p, "team", "The operation");
      case TEAM_ADD -> {
        TeamsJson.id(p, "team", "The operation");
        account(p.get("account"));
        String role = TeamsJson.text(p, "role", 16, "The operation");
        if (!"member".equals(role) && !"admin".equals(role)) {
          throw new ProtocolException("malformed", "A team's role is member or admin");
        }
      }
      case TEAM_REMOVE -> {
        TeamsJson.id(p, "team", "The operation");
        account(p.get("account"));
      }
      case HOST_DESIGNATE -> {
        account(p.get("account"));
        if (p.has("team")) {
          TeamsJson.id(p, "team", "The operation");
        }
        deviceKey(p.get("device"));
        hash(p, "certificate");
        JsonNode roles = array(p, "roles", 1, 2);
        String last = "";
        for (JsonNode r : roles) {
          String role = r.isString() ? r.stringValue() : "";
          if ((!"relay".equals(role) && !"serve".equals(role)) || role.compareTo(last) <= 0) {
            throw new ProtocolException("malformed", "A host's roles are relay and serve, in that order, once each");
          }
          last = role;
        }
        until(p, iat, DESIGNATION_TTL);
      }
      case SHARE_HOST -> {
        String root = TeamsJson.id(p, "share", "The share assignment");
        device(p, "owner");
        hash(p, "anchor");
        account(p.get("account"));
        address(p, "address");
        device(p, "device");
        String role = TeamsJson.text(p, "role", 6, "The share assignment");
        if (!root.startsWith("sh_") || !("host".equals(role) || "client".equals(role))
            || TeamsJson.integer(p, "revision", "The share assignment") < 1
            || TeamsJson.integer(p, "baseRevision", "The share assignment") < 1) {
          throw new ProtocolException("malformed", "The share role, root or revision is invalid");
        }
      }
      case HOST_ACCEPT -> {
        opId(p, "designation");
        device(p, "device");
      }
      case HOST_END -> account(p.get("account"));
      case DEVICE_REMOVE -> {
        account(p.get("account"));
        device(p, "device");
      }
      default -> throw new IllegalStateException("Unknown operation " + op);
    }
  }

  // --- Field forms ---------------------------------------------------------------------------------------------

  /** Reads an account member strictly. */
  public static Account account(JsonNode node) {
    TeamsJson.onlyMembers(node, ACCOUNT, "The account");
    String provider = TeamsJson.text(node, "provider", 32, "The account");
    String key = TeamsJson.text(node, "key", 320, "The account");
    if (!PROVIDER.matcher(provider).matches() || !key.startsWith(provider + ":") || key.length() == provider.length() + 1
        || !OrgText.isVisibleAscii(key, 320)) {
      throw new ProtocolException("malformed", "The account is not an identity provider's account key");
    }
    return new Account(provider, key);
  }

  /** Reads a root set's signer entry strictly: a device's, or the recovery key's. */
  public static ObjectNode signer(JsonNode node) {
    if (node == null || !node.isObject()) {
      throw new ProtocolException("malformed", "A signer is not an object");
    }
    String id = TeamsJson.text(node, "id", 64, "The signer");
    ECPublicKey key = EcKeys.fromJwk(node.get("jwk"));
    if (OrgRecovery.isSignerId(id)) {
      TeamsJson.onlyMembers(node, RECOVERY_SIGNER, "The recovery signer");
      if (!id.equals(OrgRecovery.signerId(key))) {
        throw new ProtocolException("malformed", "The recovery signer's id is not its key's");
      }
      return (ObjectNode) node;
    }
    TeamsJson.onlyMembers(node, DEVICE_SIGNER, "The signer");
    if (!id.equals(EcKeys.thumbprint(key))) {
      throw new ProtocolException("malformed", "The signer's id is not its key's thumbprint");
    }
    Account account = account(node.get("account"));
    address((ObjectNode) node, "address");
    if (node.has("organization")) {
      organization(account.provider(), TeamsJson.text(node, "organization", 253, "The signer"));
    }
    hash((ObjectNode) node, "certificate");
    return (ObjectNode) node;
  }

  /** A device as operations name one they attest: its id and its public key, whose thumbprint the id is. */
  public static ObjectNode device(ECPublicKey key) {
    ObjectNode o = TeamsJson.object();
    o.put("id", EcKeys.thumbprint(key));
    o.set("jwk", EcKeys.jwk(key));
    return o;
  }

  /** Reads a device strictly: nothing but its id and key, and the id the key's thumbprint. */
  public static ECPublicKey deviceKey(JsonNode node) {
    TeamsJson.onlyMembers(node, DEVICE, "The device");
    String id = TeamsJson.text(node, "id", 43, "The device");
    ECPublicKey key = EcKeys.fromJwk(node.get("jwk"));
    if (!isDeviceId(id) || !id.equals(EcKeys.thumbprint(key))) {
      throw new ProtocolException("malformed", "The device's id is not its key's thumbprint");
    }
    return key;
  }

  /** Whether {@code id} has the form of a device id (an RFC 7638 thumbprint: 32 bytes, base64url). */
  public static boolean isDeviceId(String id) {
    if (id == null || id.length() != 43 || !TeamsJson.isId(id)) {
      return false;
    }
    try {
      B64.decodeExact(id, 32, "The device id");
      return true;
    } catch (ProtocolException e) {
      return false;
    }
  }

  /** The id of the operation whose canonical payload is {@code payload}: its base64url SHA-256. */
  public static String id(byte[] payload) {
    return B64.encode(Hashes.sha256(payload));
  }

  /** Whether {@code id} has the form of an operation id (a SHA-256, base64url). */
  public static boolean isOpId(String id) {
    if (id == null || id.length() != 43) {
      return false;
    }
    try {
      B64.decodeExact(id, 32, "The operation id");
      return true;
    } catch (ProtocolException e) {
      return false;
    }
  }

  /** The value of a source: its domain or its tenant. */
  public static String sourceValue(JsonNode source) {
    return source.get(sourceMember(source.get("provider").stringValue())).stringValue();
  }

  /** Whether {@code value} is a text that people choose for a name: what {@code title} members take. */
  public static boolean isTitle(String value) {
    return OrgText.isName(value);
  }

  private static String sourceKey(JsonNode node) {
    if (node == null || !node.isObject()) {
      throw new ProtocolException("malformed", "A source is not an object");
    }
    String provider = TeamsJson.text(node, "provider", 32, "The source");
    if (!PROVIDER.matcher(provider).matches()) {
      throw new ProtocolException("malformed", "The source's provider is malformed");
    }
    String member = sourceMember(provider);
    TeamsJson.onlyMembers(node, Set.of("provider", member), "The source");
    String value = TeamsJson.text(node, member, 253, "The source");
    organization(provider, value);
    return provider + " " + value;
  }

  private static void organization(String provider, String value) {
    boolean ok = "entra".equals(provider) ? TENANT.matcher(value).matches() : Addresses.isDomain(value);
    if (!ok) {
      throw new ProtocolException("malformed", "An organization is a Workspace domain or an Entra tenant");
    }
  }

  static java.util.List<String> invitationTeams(ObjectNode payload) {
    if (!payload.has("teams") && payload.has("team")) return java.util.List.of(payload.get("team").stringValue());
    var ids = new java.util.LinkedHashSet<String>();
    for (var value : array(payload, "teams", 0, MAX_INVITATION_TEAMS)) {
      if (!value.isString() || !TeamsJson.isId(value.stringValue()) || !ids.add(value.stringValue())) {
        throw new ProtocolException("malformed", "An invitation requires distinct team identifiers");
      }
    }
    return java.util.List.copyOf(ids);
  }

  private static void signers(ObjectNode p, String name, int min) {
    JsonNode list = array(p, name, min, MAX_SIGNERS);
    Set<String> keys = new HashSet<>();
    for (JsonNode s : list) {
      signer(s);
      // One key is one signer, whatever id it comes under: a device's or the recovery key's.
      if (!keys.add(EcKeys.thumbprint(EcKeys.fromJwk(s.get("jwk"))))) {
        throw new ProtocolException("malformed", "A signer appears twice");
      }
    }
  }

  private static JsonNode array(ObjectNode p, String name, int min, int max) {
    JsonNode v = p.get(name);
    if (v == null || !v.isArray() || v.size() < min || v.size() > max) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not a list of its size");
    }
    return v;
  }

  private static void object(ObjectNode p, String name) {
    JsonNode v = p.get(name);
    if (v == null || !v.isObject()) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not an object");
    }
  }

  private static void bool(ObjectNode p, String name) {
    JsonNode v = p.get(name);
    if (v == null || !v.isBoolean()) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not true or false");
    }
  }

  private static void count(ObjectNode p, String name, int max) {
    long v = TeamsJson.integer(p, name, "The operation");
    if (v < 1 || v > max) {
      throw new ProtocolException("malformed", "The operation's " + name + " is outside its bounds");
    }
  }

  private static void title(ObjectNode p, String name) {
    if (!isTitle(TeamsJson.text(p, name, OrgText.MAX_NAME, "The operation"))) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not a name people can read");
    }
  }

  private static void address(ObjectNode p, String name) {
    if (!Addresses.isCanonical(TeamsJson.text(p, name, 320, "The operation"))) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not a normalized address");
    }
  }

  /** A policy an operation carries: an object at most {@value OrgText#MAX_POLICY_DEPTH} levels deep. */
  private static void policy(ObjectNode p) {
    object(p, "policy");
    if (deeper(p.get("policy"), OrgText.MAX_POLICY_DEPTH)) {
      throw new ProtocolException("malformed", "The operation's policy is nested too deeply");
    }
    checkHostingApproval(p.get("policy"), p.has("team"));
  }

  /** Checks the organization-wide setting that permits credential delivery without the endpoint owner online. */
  public static void checkHostingApproval(JsonNode policy, boolean team) {
    JsonNode hosting = policy.get("hosting");
    if (hosting == null) return;
    if (!hosting.isObject()) throw new ProtocolException("malformed", "The hosting policy must be an object");
    JsonNode approval = hosting.get("approval");
    if (approval == null) return;
    if (team) throw new ProtocolException("malformed", "Only the organization can set who approves share hosts");
    if (!approval.isString() || !Set.of("owner", "admins").contains(approval.stringValue())) {
      throw new ProtocolException("malformed", "Host approval must be owner or admins");
    }
  }

  /** Whether {@code node} holds objects or arrays more than {@code levels} deep, itself counted. */
  private static boolean deeper(JsonNode node, int levels) {
    if (!node.isContainer()) {
      return false;
    }
    if (levels == 0) {
      return true;
    }
    for (JsonNode child : node) {
      if (deeper(child, levels - 1)) {
        return true;
      }
    }
    return false;
  }

  private static void hash(ObjectNode p, String name) {
    B64.decodeExact(TeamsJson.text(p, name, 43, "The operation"), 32, "The operation's " + name);
  }

  private static void device(ObjectNode p, String name) {
    if (!isDeviceId(TeamsJson.text(p, name, 43, "The operation"))) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not a device id");
    }
  }

  private static String opId(ObjectNode p, String name) {
    String id = TeamsJson.text(p, name, 43, "The operation");
    if (!isOpId(id)) {
      throw new ProtocolException("malformed", "The operation's " + name + " is not an operation id");
    }
    return id;
  }

  private static void until(ObjectNode p, long iat, Duration most) {
    long until = TeamsJson.integer(p, "until", "The operation");
    if (until <= iat || until - iat > most.toSeconds()) {
      throw new ProtocolException("malformed", "The operation's end is outside its bounds");
    }
  }

}
