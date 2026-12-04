package com.gaterook.core.teams;

import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.DeviceKey;
import com.gaterook.teams.protocol.EcKeys;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.OrgEntry;
import com.gaterook.teams.protocol.OrgIds;
import com.gaterook.teams.protocol.OrgLog;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import mockwebserver3.MockResponse;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The organization logs of the fake Team Service (docs/teams.md §11). It keeps each organization as its entries,
 * replays every operation with the protocol library before it appends it, and signs a checkpoint of every head it
 * shows, as the real service does: nothing here decides who may sign. Tests reach into it to append what other
 * people's computers signed, and to make the service misbehave (a fork, a withheld entry, an entry kept past its
 * operation's end).
 */
final class FakeOrgLogs {

  /** One organization: its log and what the service keeps beside it. */
  static final class Org {
    final String id;
    final ArrayNode shareDirectory = TeamsJson.MAPPER.createArrayNode();
    final List<OrgEntry> entries = new CopyOnWriteArrayList<>();
    volatile OrgState state;
    /** Accepted invitations: the {@code member.invite} operation's id, and the account and device that accepted. */
    final Map<String, String[]> accepted = new ConcurrentHashMap<>();
    /**
     * The lowest version of the organization log's rules its entries need ({@link OrgLog#requiredVersion}): raised,
     * never lowered, as the service does.
     */
    volatile int requiredVersion = 1;
    /** Proposals by id: the JWS collected so far. */
    final Map<String, List<String>> proposals = new ConcurrentHashMap<>();
    /** Who was a member when the organization was deleted: as the service, they read its log while it is kept. */
    final java.util.Set<String> atDeletion = ConcurrentHashMap.newKeySet();

    Org(String id) {
      this.id = id;
    }
  }

  final TeamWorld world;
  final DeviceKey checkpointKey;
  final Map<String, Org> orgs = new ConcurrentHashMap<>();
  /** How many entries one page of a log carries. */
  volatile int page = 500;
  /** How many root entries one page of the first-contact view carries. */
  volatile int rootPage = 50;
  /** The computers that were removed from their accounts: an organization names the ones its root set still holds. */
  final java.util.Set<String> removedDevices = ConcurrentHashMap.newKeySet();
  /** Members the service stops serving as members, by account key, without any entry saying so: a service that lies. */
  final java.util.Set<String> hiddenFrom = ConcurrentHashMap.newKeySet();
  /** The time the service puts on entries and checkpoints; {@code null}: now. */
  volatile Instant time;
  /** The time the service puts on the checkpoints it signs; {@code null}: the time of its entries. */
  volatile Instant checkpointTime;
  /** While set, the service shows this head of the organization and nothing after it: it withholds. */
  final Map<String, Long> withheld = new ConcurrentHashMap<>();
  /** While set, the service shows this other history of the organization from a position on. */
  final Map<String, List<OrgEntry>> forked = new ConcurrentHashMap<>();
  private final SecureRandom random = new SecureRandom();

  FakeOrgLogs(TeamWorld world) {
    this.world = world;
    this.checkpointKey = DeviceKey.generate(random);
  }

  /** The thumbprint a build pins to trust this service's checkpoints. */
  String pin() {
    return checkpointKey.id();
  }

  Instant now() {
    Instant t = time;
    return (t == null ? Instant.now() : t).truncatedTo(ChronoUnit.SECONDS);
  }

  Org org(String id) {
    Org o = orgs.get(id);
    if (o == null) {
      throw new IllegalStateException("No organization " + id);
    }
    return o;
  }

  OrgState state(String id) {
    return org(id).state;
  }

  /** The service's account id of an account key, as a sign-in answers it. */
  static String accountId(String accountKey) {
    return "ac_" + accountKey.replace(":", "_");
  }

  /** The active organizations whose root set holds {@code device}, as the service names them in {@code root-device}. */
  tools.jackson.databind.node.ArrayNode rootOrgs(String device) {
    tools.jackson.databind.node.ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    orgs.values().stream().filter(o -> !o.state.deleted() && o.state.roots().containsKey(device))
        .forEach(o -> out.addObject().put("id", o.id).put("name", o.state.name()));
    return out;
  }

  /**
   * The admins (by account key) of the organizations whose log attests {@code device} for {@code account} outside
   * the root set: whom the service tells that it was removed.
   */
  java.util.Set<String> adminsAttesting(String device, String account) {
    java.util.Set<String> out = new java.util.LinkedHashSet<>();
    for (Org o : orgs.values()) {
      OrgState s = o.state;
      if (!s.deleted() && s.member(account) && !s.roots().containsKey(device)
          && s.devices(account, now()).containsKey(device)) {
        out.addAll(s.admins());
      }
    }
    return out;
  }

  /** The organizations of {@code account}, as {@code GET /v1/me} lists them. */
  tools.jackson.databind.node.ArrayNode memberships(String account) {
    tools.jackson.databind.node.ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    for (Org o : orgs.values()) {
      if (o.state.member(account) && !hiddenFrom.contains(account)) {
        out.addObject().put("id", o.id).put("name", o.state.name()).put("kind", o.state.kind())
            .put("role", o.state.admin(account) ? "admin" : "member")
            .put("access", o.state.access(account, now()).orElseThrow().wire());
      }
    }
    return out;
  }

  // ── What a test does as the service, or as another person's computer ─────────────────────────────────────────

  /** A company whose only admin is {@code sub} on the computer of {@code root}, made as its genesis says. */
  String found(DeviceKey root, String sub, String name) {
    ObjectNode f = TeamsJson.object().put("kind", "company").put("name", name).put("k", 1);
    f.putArray("roots").add(rootEntry(sub, root.id()));
    f.putArray("sources").add(OrgOperation.source("test", "acme.test"));
    f.putObject("policy");
    return found(root, f);
  }

  /** An organization whose genesis the computer of {@code creator} signs with {@code f}, its root entries as written. */
  String found(DeviceKey creator, ObjectNode f) {
    ObjectNode payload = OrgOperation.payload(OrgOperation.Op.ORG_CREATE, null, -1, now(), f, random);
    String genesis = OrgOperation.sign(OrgSigner.of(creator), payload);
    Org o = new Org(OrgIds.orgId(com.gaterook.teams.protocol.Jcs.bytes(payload)));
    OrgEntry entry = OrgEntry.next(null, now(), List.of(genesis));
    o.state = OrgLog.apply(null, entry).state();
    o.entries.add(entry);
    orgs.put(o.id, o);
    return o.id;
  }

  /** The root set entry of {@code sub}'s computer {@code device}, with the certificate the service holds for it. */
  ObjectNode rootEntry(String sub, String device) {
    return OrgOperation.deviceSigner(world.deviceKeys.get(device), new OrgOperation.Account("test", "test:" + sub),
        world.addressOfAccount.getOrDefault("test:" + sub, sub + "@acme.test"),
        world.organizationOfAccount.get("test:" + sub), world.enrollHash(device));
  }

  /**
   * {@code admin} invites {@code sub} and admits the computer {@code device} they asked from. Somebody whose
   * address is of another domain than the company's sources comes in as an external member, where the company
   * allows that; where it doesn't, nobody is admitted.
   */
  void admit(String orgId, OrgSigner admin, String sub, String device) {
    String address = world.addressOfAccount.getOrDefault("test:" + sub, sub + "@acme.test");
    // What their certificate names: a Workspace domain, or nothing for a personal account.
    String organization = world.organizationOfAccount.get("test:" + sub);
    OrgState state = org(orgId).state;
    boolean external = state.company() && (organization == null
        || !state.sources().contains(new OrgState.Source("test", organization)));
    if (external && !state.allowExternal()) {
      // The tests' default organization takes everybody who signs in: for somebody outside its domain it allows
      // external members first.
      append(orgId, sign(orgId, OrgOperation.Op.ORG_UPDATE, TeamsJson.object().put("allowExternal", true), admin));
    }
    ObjectNode invite = TeamsJson.object().put("address", address).put("external", external)
        .put("until", now().plus(java.time.Duration.ofDays(7)).getEpochSecond());
    List<String> invited = sign(orgId, OrgOperation.Op.MEMBER_INVITE, invite, admin);
    append(orgId, invited);
    ObjectNode add = TeamsJson.object().put("address", address).put("external", external)
        .put("certificate", world.enrollHash(device))
        .put("invite", OrgOperation.parse(invited.getFirst()).op().id());
    if (organization != null) {
      add.put("organization", organization);
    }
    add.set("account", OrgOperation.account("test", "test:" + sub));
    add.set("device", OrgOperation.device(world.deviceKeys.get(device)));
    append(orgId, sign(orgId, OrgOperation.Op.MEMBER_ADD, add, admin));
  }

  /** {@code admin} puts {@code sub}'s computer {@code device} into the root set. */
  void makeAdmin(String orgId, OrgSigner admin, String sub, String device) {
    ObjectNode change = TeamsJson.object().put("k", org(orgId).state.k());
    change.putArray("add").add(rootEntry(sub, device));
    change.putArray("remove");
    append(orgId, sign(orgId, OrgOperation.Op.ROOT_CHANGE, change, admin));
  }

  /** {@code admin} takes every computer of {@code sub} out of the root set. */
  void makeClient(String orgId, OrgSigner admin, String sub) {
    OrgState s = org(orgId).state;
    ObjectNode change = TeamsJson.object().put("k", 1);
    change.putArray("add");
    ArrayNode remove = change.putArray("remove");
    s.rootDevices("test:" + sub).forEach(d -> remove.add(d.id()));
    if (!remove.isEmpty()) {
      append(orgId, sign(orgId, OrgOperation.Op.ROOT_CHANGE, change, admin));
    }
  }

  /** Appends an operation other people's computers signed, as the service takes it; it must apply. */
  OrgEntry append(String orgId, List<String> jws) {
    Org o = org(orgId);
    synchronized (o) {
      OrgEntry entry = next(o, jws);
      OrgState before = o.state;
      o.state = OrgLog.apply(o.state, entry).state();
      deleted(o, before);
      o.entries.add(entry);
      tell(o);
      return entry;
    }
  }

  /** An operation on {@code orgId} at its head, signed by {@code signers}. */
  List<String> sign(String orgId, OrgOperation.Op op, ObjectNode fields, OrgSigner... signers) {
    return signAt(orgId, org(orgId).state.seq(), op, fields, signers);
  }

  /** As {@link #sign}, against the head at position {@code base}: what a computer that saw only that much signs. */
  List<String> signAt(String orgId, long base, OrgOperation.Op op, ObjectNode fields, OrgSigner... signers) {
    ObjectNode payload = OrgOperation.payload(op, orgId, base, now(), fields, random);
    List<String> out = new ArrayList<>();
    for (OrgSigner s : signers) {
      out.add(OrgOperation.sign(s, payload));
    }
    return out;
  }

  /**
   * From now on the service shows another history of the organization: its entries up to {@code keep}, and then
   * {@code jws} in place of what it showed before. Its checkpoints follow that history.
   */
  void fork(String orgId, long keep, List<String> jws) {
    Org o = org(orgId);
    List<OrgEntry> other = new ArrayList<>(o.entries.subList(0, (int) keep + 1));
    OrgState state = OrgLog.replay(other).state();
    OrgEntry entry = OrgEntry.next(other.getLast(), now(), jws);
    OrgLog.apply(state, entry);
    other.add(entry);
    forked.put(orgId, other);
  }

  /** From now on the service shows {@code entry} after its log, whether or not it applies. */
  void show(String orgId, List<String> jws) {
    Org o = org(orgId);
    List<OrgEntry> other = new ArrayList<>(o.entries);
    other.add(OrgEntry.next(other.getLast(), now(), jws));
    forked.put(orgId, other);
  }

  private OrgEntry next(Org o, List<String> jws) {
    OrgEntry last = o.entries.isEmpty() ? null : o.entries.getLast();
    Instant at = now();
    if (last != null && at.isBefore(last.at())) {
      at = last.at();
    }
    return OrgEntry.next(last, at, jws);
  }

  private void tell(Org o) {
    ObjectNode data = TeamsJson.object().put("org", o.id).put("seq", o.state.seq()).put("hash", o.state.head());
    world.deviceKeys.keySet().forEach(device -> world.push(device, "org.log", data));
  }

  String checkpoint(String orgId, long seq, String hash) {
    Instant at = checkpointTime;
    return OrgCheckpoint.sign(OrgSigner.of(checkpointKey), orgId, seq, hash, at == null ? now() : at);
  }

  // ── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** The key listing, which needs no session. */
  MockResponse keys() {
    return TeamWorld.json(200, OrgCheckpoint.keySet(List.of(checkpointKey.publicKey())));
  }

  /**
   * Answers a route of the organization log, or {@code null} when {@code target} is none.
   *
   * @param device  the calling device
   * @param account the calling account, by the identity provider's key
   */
  MockResponse handle(String method, String target, byte[] body, String device, String account) {
    if (method.equals("POST") && target.equals("/v1/orgs")) {
      JsonNode b = TeamsJson.parseObject(body, 65536, "body");
      if (!b.path("genesis").isString()) {
        return problem(400, "op-required", "Every change of an organization is an operation");
      }
      return create(b.get("genesis").stringValue(), device);
    }
    if (method.equals("GET") && target.equals("/v1/orgs")) {
      ArrayNode list = TeamsJson.MAPPER.createArrayNode();
      orgs.values().stream().filter(o -> o.state.member(account) && !hiddenFrom.contains(account))
          .forEach(o -> list.add(view(o, account)));
      return TeamWorld.json(200, list);
    }
    if (method.equals("GET") && target.equals("/v1/org-invitations")) {
      return TeamWorld.json(200, invitationsOf(account));
    }
    java.util.regex.Matcher inv = java.util.regex.Pattern.compile(
        "/v1/org-invitations/(oi_[A-Za-z0-9_-]{43})/(acceptance|decline)").matcher(target);
    if (method.equals("POST") && inv.matches()) {
      return answerInvitation(inv.group(1).substring(3), inv.group(2), device, account);
    }
    java.util.regex.Matcher m = java.util.regex.Pattern.compile("/v1/orgs/(og[a-z2-7]{23})(/.*)?").matcher(target);
    if (!m.matches()) {
      return null;
    }
    Org o = orgs.get(m.group(1));
    String rest = m.group(2) == null ? "" : m.group(2);
    if (o == null) {
      return problem(404, "not-found", "Not found");
    }
    boolean member = o.state.member(account) && !hiddenFrom.contains(account);
    if (method.equals("GET") && rest.equals("/shares?view=directory")) {
      return member && o.state.admin(account) ? TeamWorld.json(200, o.shareDirectory)
          : problem(404, "not-found", "Not found");
    }
    if (method.equals("GET") && (rest.equals("/log/root") || rest.startsWith("/log/root?"))) {
      boolean formerMember = o.state.deleted() && o.atDeletion.contains(account) && !hiddenFrom.contains(account);
      if (!member && !formerMember && !invited(o, account)) {
        return problem(404, "not-found", "Not found");
      }
      long after = rest.contains("after=") ? Long.parseLong(rest.substring(rest.indexOf("after=") + 6)) : -1;
      return TeamWorld.json(200, rootPage(o, after));
    }
    if (!member) {
      // Somebody invited sees the organization's summary, nobody else anything.
      if (method.equals("GET") && rest.isEmpty() && invited(o, account)) {
        return TeamWorld.json(200, view(o, account));
      }
      // As the service: a former member reads the log through the entry that removed them, and nothing after it.
      Long removed = hiddenFrom.contains(account) ? null
          : o.state.deleted() && o.atDeletion.contains(account) ? Long.valueOf(Long.MAX_VALUE) : removalOf(o, account);
      if (method.equals("GET") && rest.startsWith("/log") && !rest.startsWith("/log/root") && removed != null) {
        long after = rest.contains("after=") ? Long.parseLong(rest.substring(rest.indexOf("after=") + 6)) : -1;
        return TeamWorld.json(200, logPage(o, after, removed));
      }
      return problem(404, "not-found", "Not found");
    }
    if (method.equals("GET") && rest.isEmpty()) {
      return TeamWorld.json(200, view(o, account));
    }
    if (method.equals("GET") && rest.equals("/log-readiness")) {
      if (!o.state.company() || !o.state.admin(account)) {
        return problem(403, "admin-required", "Only the company's admins may do this");
      }
      return TeamWorld.json(200, TeamsJson.object().put("version", OrgLog.VERSION).put("ready", behind(o).isEmpty())
          .set("behind", behind(o)));
    }
    if (method.equals("GET") && rest.startsWith("/log")) {
      long after = rest.contains("after=") ? Long.parseLong(rest.substring(rest.indexOf("after=") + 6)) : -1;
      return TeamWorld.json(200, logPage(o, after, Long.MAX_VALUE));
    }
    if (method.equals("POST") && rest.equals("/log")) {
      List<String> jws = new ArrayList<>();
      TeamsJson.parseObject(body, 262144, "body").path("op").forEach(j -> jws.add(j.stringValue()));
      return take(o, jws, device);
    }
    if (method.equals("GET") && rest.equals("/admissions")) {
      return TeamWorld.json(200, admissions(o, account));
    }
    java.util.regex.Matcher devices = java.util.regex.Pattern.compile("/members/(ac_[A-Za-z0-9_]+)/devices")
        .matcher(rest);
    if (method.equals("GET") && devices.matches()) {
      if (!o.state.admin(account)) {
        return problem(403, "forbidden", "Only the organization's admins may do this");
      }
      return memberDevices(o, devices.group(1));
    }
    if (method.equals("GET") && rest.equals("/proxies")) {
      // Who is online is the service's word, shown only: nobody here.
      return TeamWorld.json(200, TeamsJson.MAPPER.createArrayNode());
    }
    if (rest.startsWith("/proposals")) {
      return proposals(o, method, rest.substring("/proposals".length()), body, device, account);
    }
    return null;
  }

  private MockResponse create(String genesis, String device) {
    OrgOperation.Signed signed = OrgOperation.parse(genesis);
    if (!signed.signer().equals(device)) {
      return problem(403, "signer-not-allowed", "The calling device signs its organization's genesis");
    }
    String id = OrgIds.orgId(signed.op().bytes());
    if (orgs.containsKey(id)) {
      return problem(409, "exists", "This organization exists already");
    }
    Org o = new Org(id);
    OrgEntry entry = OrgEntry.next(null, now(), List.of(genesis));
    try {
      o.state = OrgLog.apply(null, entry).state();
    } catch (OrgLog.Refused refused) {
      return refusal(refused.refusal());
    }
    o.entries.add(entry);
    orgs.put(id, o);
    ObjectNode answer = view(o, world.accountOfDevice.get(device));
    answer.set("entry", entry.toJson());
    answer.put("checkpoint", checkpoint(id, entry.seq(), entry.hash()));
    return TeamWorld.json(201, answer);
  }

  /** Takes one operation as the service does: replayed against the head, and its own few checks on top. */
  private MockResponse take(Org o, List<String> jws, String poster) {
    synchronized (o) {
      OrgOperation.Parsed op;
      try {
        op = OrgOperation.parse(jws.getFirst()).op();
      } catch (ProtocolException e) {
        return problem(400, "malformed", e.getMessage());
      }
      if (op.op().root() && jws.size() < o.state.k()) {
        return problem(409, "proposal-required", "This operation needs " + o.state.k() + " root signers");
      }
      OrgEntry entry = next(o, jws);
      OrgLog.Step step;
      try {
        step = OrgLog.apply(o.state, entry);
      } catch (OrgLog.Refused refused) {
        return refusal(refused.refusal());
      }
      for (String signer : step.applied().signers()) {
        if (world.removedDevices.contains(signer)) {
          return problem(403, "device-revoked", "A computer that signed was removed from its account");
        }
      }
      int needs = OrgLog.requiredVersion(o.state, op, step.applied().signers().getFirst());
      MockResponse own = serviceChecks(o, op, needs);
      if (own != null) {
        return own;
      }
      OrgState before = o.state;
      o.state = step.state();
      o.requiredVersion = Math.max(o.requiredVersion, needs);
      deleted(o, before);
      o.entries.add(entry);
      tell(o);
      return TeamWorld.json(201, TeamsJson.object().put("checkpoint", checkpoint(o.id, entry.seq(), entry.hash()))
          .set("entry", entry.toJson()));
    }
  }

  /**
   * The members whose computers told an older version of the organization log's rules than a trusted domain needs, as
   * the service lists them: every active computer of every member counts.
   */
  private ArrayNode behind(Org o) {
    ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    for (OrgState.Member m : o.state.members().values()) {
      ArrayNode devices = TeamsJson.MAPPER.createArrayNode();
      world.accountOfDevice.forEach((device, account) -> {
        if (account.equals(m.account().key()) && !world.removedDevices.contains(device)
            && world.logVersion(device) < OrgLog.VERSION) {
          devices.add(TeamsJson.object().put("id", device).put("name", "Computer").put("appVersion", "2.0.0")
              .put("logVersion", world.logVersion(device)));
        }
      });
      if (!devices.isEmpty()) {
        out.add(TeamsJson.object().put("account", m.account().key()).put("address", m.address())
            .set("devices", devices));
      }
    }
    return out;
  }

  /**
   * What the service checks of its own before it appends an attestation (docs/teams.md §11). {@code needs}: the
   * version of the rules the entry needs; one that version 1 refuses is taken only once every member's computer reads
   * it.
   */
  private MockResponse serviceChecks(Org o, OrgOperation.Parsed op, int needs) {
    if (needs > 1 && !behind(o).isEmpty()) {
      return problem(409, "members-behind", "Members' computers need a newer GateRook");
    }
    // A computer leaves a log once it was removed from its account, never before.
    if (op.op() == OrgOperation.Op.DEVICE_REMOVE && !world.removedDevices.contains(op.text("device"))) {
      return problem(409, "wrong-device", "The operation names a computer that wasn't removed from its account");
    }
    if (op.op() == OrgOperation.Op.MEMBER_ADD || op.op() == OrgOperation.Op.HOST_DESIGNATE
        || op.op() == OrgOperation.Op.MEMBER_DEVICE) {
      String device = op.get("device").get("id").stringValue();
      String account = op.account().key();
      if (!account.equals(world.accountOfDevice.get(device)) || world.removedDevices.contains(device)) {
        return problem(409, "wrong-device", "The operation names no active computer of the account");
      }
      if (!certificateHashes(device).contains(op.text("certificate"))) {
        return problem(409, "unknown-certificate", "The certificate named is none of the device's");
      }
      // A computer that can't read the history it would join, or act in, waits for its update.
      if (Math.max(o.requiredVersion, needs) > world.logVersion(device)) {
        return problem(409, "update-required", "The computer named needs a newer GateRook");
      }
      if (op.payload().has("invite")) {
        String[] accepted = o.accepted.get(op.text("invite"));
        if (accepted == null || !accepted[0].equals(account)) {
          return problem(409, "invitation-not-accepted", "The invited person hasn't accepted this invitation");
        }
        if (!accepted[1].equals(device)) {
          return problem(409, "wrong-device", "Another computer than the one the person asked from");
        }
      }
      if (op.payload().has("request")) {
        // Joining is by invitation only: the service holds no request anybody could be admitted on.
        return problem(409, "request-not-pending", "There are no join requests");
      }
    }
    return null;
  }

  private List<String> certificateHashes(String device) {
    List<String> out = new ArrayList<>();
    for (Map<String, ObjectNode> held : List.of(world.enrollCertificates, world.reconfirmCertificates)) {
      ObjectNode cert = held.get(device);
      if (cert != null) {
        out.add(DeviceCertificates.Certificate.fromJson(cert).hash());
      }
    }
    out.addAll(world.acceptCertificateHashes.getOrDefault(device, List.of()));
    return out;
  }

  static MockResponse refusal(OrgLog.Refusal r) {
    int status = switch (r.rule()) {
      case SIGNER -> 403;
      case STALE, OVERTAKEN, PRECONDITION, REPLAYED, EXPIRED, CHAIN -> 409;
      case MALFORMED, SIGNATURE, ORG -> 400;
    };
    return problem(status, r.rule().wire(), r.message());
  }

  static MockResponse problem(int status, String code, String detail) {
    return TeamWorld.json(status, TeamsJson.object().put("code", code).put("title", "Refused").put("detail", detail));
  }

  // ── Pages ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The entries the service shows now: the log, another history when it forked, or less when it withholds. */
  private List<OrgEntry> shown(Org o) {
    List<OrgEntry> list = forked.getOrDefault(o.id, o.entries);
    Long upTo = withheld.get(o.id);
    return upTo == null ? list : list.subList(0, (int) Math.min(list.size(), upTo + 1));
  }

  private static void deleted(Org o, OrgState before) {
    if (o.state.deleted() && !before.deleted()) {
      o.atDeletion.addAll(before.members().keySet());
    }
  }

  /** The entry that removed the account last, when it isn't a member now. */
  private static Long removalOf(Org o, String account) {
    for (int i = o.entries.size() - 1; i >= 0; i--) {
      OrgEntry e = o.entries.get(i);
      OrgOperation.Parsed op = OrgOperation.parse(e.op().getFirst()).op();
      if (op.op() == OrgOperation.Op.MEMBER_REMOVE && op.account().key().equals(account)) {
        return e.seq();
      }
    }
    return null;
  }

  private ObjectNode logPage(Org o, long after, long upTo) {
    List<OrgEntry> all = shown(o);
    ObjectNode out = TeamsJson.object();
    ArrayNode list = out.putArray("entries");
    OrgEntry reach = null;
    for (OrgEntry e : all) {
      if (e.seq() > after && e.seq() <= upTo && list.size() < page) {
        list.add(e.toJson());
        reach = e;
      }
    }
    // As the service: a page carries the checkpoint of the log's head, also when it stops before the head.
    OrgEntry head = all.getLast();
    out.put("checkpoint", checkpoint(o.id, head.seq(), head.hash()));
    out.putObject("head").put("seq", head.seq()).put("hash", head.hash());
    return out;
  }

  /** As the service: the root entries after {@code after}, a page of them, with where the next page starts. */
  private ObjectNode rootPage(Org o, long after) {
    List<OrgEntry> all = shown(o);
    ObjectNode out = TeamsJson.object();
    ArrayNode list = out.putArray("entries");
    ObjectNode certificates = out.putObject("certificates");
    boolean more = false;
    long last = after;
    for (OrgEntry e : all) {
      OrgOperation.Parsed op = OrgOperation.parse(e.op().getFirst()).op();
      if (op.op() != OrgOperation.Op.ORG_CREATE && op.op() != OrgOperation.Op.ROOT_CHANGE || e.seq() <= after) {
        continue;
      }
      if (list.size() == rootPage) {
        more = true;
        break;
      }
      list.add(e.toJson());
      last = e.seq();
      JsonNode named = op.op() == OrgOperation.Op.ORG_CREATE ? op.get("roots") : op.get("add");
      for (JsonNode signer : named) {
        if (signer.has("certificate")) {
          ObjectNode cert = world.enrollCertificates.get(signer.get("id").stringValue());
          if (cert != null && DeviceCertificates.Certificate.fromJson(cert).hash()
              .equals(signer.get("certificate").stringValue())) {
            certificates.set(signer.get("certificate").stringValue(), cert);
          }
        }
      }
    }
    OrgEntry head = all.getLast();
    out.put("checkpoint", checkpoint(o.id, head.seq(), head.hash()));
    out.putObject("head").put("seq", head.seq()).put("hash", head.hash());
    if (more) {
      out.put("next", last);
    } else {
      out.putNull("next");
    }
    return out;
  }

  /** The organization as the service answers it: a projection of the log's state. */
  ObjectNode view(Org o, String account) {
    OrgState s = o.state;
    Instant now = now();
    ObjectNode org = TeamsJson.object().put("id", o.id).put("kind", s.kind()).put("name", s.name());
    boolean member = account != null && s.member(account);
    if (member) {
      org.put("role", s.admin(account) ? "admin" : "member");
      org.put("access", s.access(account, now).orElseThrow().wire());
    } else {
      org.putNull("role");
    }
    org.put("allowExternal", s.allowExternal()).put("version", String.valueOf(s.seq()));
    org.put("memberLimit", world.memberLimit).put("memberCount", s.members().size() + s.invitations().size());
    if (!member) {
      return org;
    }
    ArrayNode removed = org.putArray("removedRootDevices");
    s.roots().keySet().stream().filter(removedDevices::contains).forEach(removed::add);
    if (s.admin(account)) {
      // The members' other attested computers that were removed, with the revocation that removed each.
      ArrayNode gone = org.putArray("removedDevices");
      java.util.Set<String> listed = new java.util.HashSet<>();
      for (OrgState.Member m : s.members().values()) {
        for (String d : s.devices(m.account().key(), now).keySet()) {
          String[] revocation = world.revocationOf.get(d);
          if (s.roots().containsKey(d) || revocation == null || !listed.add(d)) {
            continue;
          }
          ObjectNode r = gone.addObject().put("device", d).put("statement", revocation[0]);
          if (!revocation[1].equals(d)) {
            ObjectNode certificates = r.putObject("certificates");
            certificates.set("enroll", world.enrollCertificates.get(revocation[1]));
            certificates.set("reconfirm", world.reconfirmCertificates.get(revocation[1]));
          }
        }
      }
    }
    ArrayNode sources = org.putArray("sources");
    s.sources().forEach(src -> sources.addObject().put("id", src.provider() + "-" + src.value())
        .put("provider", src.provider()).put(OrgOperation.sourceMember(src.provider()), src.value()));
    ArrayNode members = org.putArray("members");
    for (OrgState.Member m : s.members().values()) {
      String key = m.account().key();
      ObjectNode row = members.addObject().put("role", s.admin(key) ? "admin" : "member")
          .put("external", m.external()).put("state", "active");
      OrgState.Access access = s.access(key, now).orElseThrow();
      row.put("access", access.wire()).put("hostTeam", access.team());
      row.set("account", person(key, m.address()));
    }
    ArrayNode teams = org.putArray("teams");
    for (OrgState.Team t : s.teams().values()) {
      ObjectNode team = teams.addObject().put("id", t.id()).put("org", o.id).put("name", t.name());
      team.put("role", t.members().get(account));
      ArrayNode tm = team.putArray("members");
      t.members().forEach((key, role) -> {
        ObjectNode row = tm.addObject().put("role", role);
        row.put("access", s.hostsFor(key, t.id(), now) ? (s.admin(key) ? "admin" : "host") : "client");
        row.set("account", person(key, s.members().get(key).address()));
      });
    }
    return org;
  }

  private ObjectNode person(String accountKey, String address) {
    return TeamsJson.object().put("id", accountId(accountKey)).put("accountKey", accountKey)
        .put("provider", accountKey.substring(0, accountKey.indexOf(':')))
        .put("name", accountKey.substring(accountKey.indexOf(':') + 1)).put("email", address);
  }

  // ── Invitations and admissions ───────────────────────────────────────────────────────────────────────────────

  private boolean invited(Org o, String account) {
    String address = world.addressOfAccount.get(account);
    return address != null && o.state.invitations().values().stream().anyMatch(i -> i.address().equals(address));
  }

  private ArrayNode invitationsOf(String account) {
    ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    String address = world.addressOfAccount.get(account);
    for (Org o : orgs.values()) {
      for (OrgState.Invitation i : o.state.invitations().values()) {
        if (i.address().equals(address) && !o.accepted.containsKey(i.id()) && !o.state.member(account)) {
          ObjectNode inv = out.addObject().put("id", "oi_" + i.id()).put("address", i.address())
              .put("role", "member").put("state", "sent").put("expiresAt", i.until().toString())
              .put("op", i.id()).put("external", i.external()).put("team", i.team());
          inv.putObject("org").put("id", o.id).put("name", o.state.name()).put("kind", o.state.kind());
          OrgState.Attested by = o.state.attested(i.by(), now()).orElse(null);
          OrgState.Member inviter = by == null ? null : o.state.members().get(by.account());
          inv.putObject("invitedBy").put("name", inviter == null ? "" : inviter.address())
              .put("email", inviter == null ? "" : inviter.address());
        }
      }
    }
    return out;
  }

  private MockResponse answerInvitation(String opId, String answer, String device, String account) {
    for (Org o : orgs.values()) {
      OrgState.Invitation i = o.state.invitations().get(opId);
      if (i != null && i.address().equals(world.addressOfAccount.get(account))) {
        if (answer.equals("decline")) {
          world.declinedInvitations.add(opId);
          return new MockResponse.Builder().code(204).build();
        }
        // As the service: a newcomer whose GateRook can't read the history they would join updates first.
        if (o.requiredVersion > world.logVersion(device)) {
          return problem(409, "update-required", "This organization's history needs a newer GateRook");
        }
        o.accepted.put(opId, new String[] {account, device});
        admission(o, "invitation", opId);
        ObjectNode out = TeamsJson.object().put("id", "oi_" + opId).put("state", "waiting");
        out.set("org", view(o, account));
        return TeamWorld.json(202, out);
      }
    }
    return problem(404, "not-found", "Not found");
  }

  /** Tells the admins' devices that somebody waits to be admitted. */
  private void admission(Org o, String kind, String id) {
    ObjectNode data = TeamsJson.object().put("org", o.id).put("kind", kind).put("id", id);
    o.state.admins().forEach(admin -> world.pushAccount(admin, "org.admission", data));
  }

  private ArrayNode admissions(Org o, String account) {
    ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    if (!o.state.admin(account)) {
      return out;
    }
    o.accepted.forEach((opId, who) -> {
      OrgState.Invitation i = o.state.invitations().get(opId);
      if (i != null && !o.state.member(who[0])) {
        ObjectNode a = admission("invitation", opId, who);
        a.put("invitation", "oi_" + opId).put("address", i.address()).put("team", i.team());
        out.add(a);
      }
    });
    return out;
  }

  private ObjectNode admission(String kind, String id, String[] who) {
    ObjectNode a = TeamsJson.object().put("kind", kind).put("id", id).put("device", who[1])
        .put("at", now().toString());
    a.set("account", person(who[0], world.addressOfAccount.get(who[0])));
    ObjectNode cert = world.enrollCertificates.get(who[1]);
    if (cert != null) {
      a.set("certificate", cert);
    }
    return a;
  }

  private MockResponse memberDevices(Org o, String accountId) {
    String key = o.state.members().keySet().stream().filter(k -> accountId(k).equals(accountId)).findFirst()
        .orElse(null);
    if (key == null) {
      return problem(404, "not-found", "Not found");
    }
    ArrayNode out = TeamsJson.MAPPER.createArrayNode();
    world.accountOfDevice.forEach((device, account) -> {
      if (account.equals(key) && !world.removedDevices.contains(device)) {
        ObjectNode d = out.addObject().put("id", device).put("name", world.deviceNames.getOrDefault(device,
            "Computer " + device.substring(0, 4))).put("platform", "darwin").put("state", "active");
        d.set("jwk", EcKeys.jwk(world.deviceKeys.get(device)));
        d.set("enroll", world.enrollCertificates.get(device));
        d.set("reconfirm", world.reconfirmCertificates.get(device));
      }
    });
    return TeamWorld.json(200, out);
  }

  // ── Proposals ────────────────────────────────────────────────────────────────────────────────────────────────

  private MockResponse proposals(Org o, String method, String rest, byte[] body, String device, String account) {
    if (method.equals("GET") && rest.isEmpty()) {
      ArrayNode out = TeamsJson.MAPPER.createArrayNode();
      o.proposals.forEach((id, jws) -> out.add(proposal(o, id, jws, "open")));
      return TeamWorld.json(200, out);
    }
    if (method.equals("POST") && rest.isEmpty()) {
      String jws = TeamsJson.parseObject(body, 65536, "body").path("op").asString("");
      String id = "pr_" + B64.encode(randomBytes(16));
      List<String> list = new CopyOnWriteArrayList<>(List.of(jws));
      o.proposals.put(id, list);
      MockResponse settled = settle(o, id, list, device);
      if (settled == null) {
        o.state.roots().values().stream().filter(s -> !s.recovery() && !s.id().equals(device))
            .forEach(s -> world.push(s.id(), "org.proposal", TeamsJson.object().put("org", o.id)
                .put("proposal", id)));
        return TeamWorld.json(201, proposal(o, id, list, "open"));
      }
      return settled;
    }
    java.util.regex.Matcher m = java.util.regex.Pattern.compile("/(pr_[A-Za-z0-9_-]{22})(/signatures)?")
        .matcher(rest);
    if (!m.matches() || !o.proposals.containsKey(m.group(1))) {
      return problem(410, "gone", "The proposal is no longer open");
    }
    List<String> list = o.proposals.get(m.group(1));
    if (method.equals("DELETE") && m.group(2) == null) {
      o.proposals.remove(m.group(1));
      return new MockResponse.Builder().code(204).build();
    }
    list.add(TeamsJson.parseObject(body, 65536, "body").path("op").asString(""));
    MockResponse settled = settle(o, m.group(1), list, device);
    return settled != null ? settled : TeamWorld.json(200, proposal(o, m.group(1), list, "open"));
  }

  private MockResponse settle(Org o, String id, List<String> jws, String device) {
    var first = OrgOperation.parse(jws.getFirst());
    if (!o.state.hasRootQuorum(first.op().op(), jws.stream().map(s -> OrgOperation.parse(s).signer()).toList())) {
      return null;
    }
    o.proposals.remove(id);
    MockResponse taken = take(o, jws, device);
    if (taken.getCode() != 201) {
      return taken;
    }
    ObjectNode view = proposal(o, id, jws, "appended");
    view.set("entry", o.entries.getLast().toJson());
    view.put("checkpoint", checkpoint(o.id, o.state.seq(), o.state.head()));
    return TeamWorld.json(200, view);
  }

  private ObjectNode proposal(Org o, String id, List<String> jws, String state) {
    OrgOperation.Parsed op = OrgOperation.parse(jws.getFirst()).op();
    ObjectNode p = TeamsJson.object().put("id", id).put("org", o.id).put("opId", op.id())
        .put("op", op.op().wire()).put("needed", o.state.k()).put("state", state)
        .put("expiresAt", op.expiresAt().toString());
    p.set("payload", op.payload().deepCopy());
    ArrayNode sigs = p.putArray("signatures");
    ArrayNode signers = p.putArray("signers");
    for (String j : jws) {
      sigs.add(j);
      signers.add(OrgOperation.parse(j).signer());
    }
    return p;
  }

  private byte[] randomBytes(int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }
}
