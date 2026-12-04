package com.gaterook.teams.protocol;

import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * An organization's log for tests: people with devices, signing operations as GateRook does, and an append that
 * plays the Team Service, replaying each entry against the head before it keeps it. A person is admitted from their
 * first device unless a test says otherwise, so the second one is a computer the log doesn't name.
 */
final class OrgWorld {

  /** A person: an account with devices and the certificate an admitting signer verified. */
  record Person(String name, OrgOperation.Account account, String address, String organization,
      List<DeviceKey> devices, String certificate) {

    String key() {
      return account.key();
    }

    DeviceKey device() {
      return devices.getFirst();
    }

    OrgSigner signer() {
      return OrgSigner.of(device());
    }

    OrgSigner signer(int i) {
      return OrgSigner.of(devices.get(i));
    }

    ObjectNode rootEntry(int i) {
      return OrgOperation.deviceSigner(devices.get(i).publicKey(), account, address, organization, certificate);
    }

    /** The device as an operation names one it attests. */
    ObjectNode deviceEntry(int i) {
      return OrgOperation.device(devices.get(i).publicKey());
    }

    ObjectNode accountJson() {
      return account.toJson();
    }
  }

  final SecureRandom random;
  final List<OrgEntry> entries = new ArrayList<>();
  OrgState state;
  Instant now = Instant.parse("2026-11-18T12:00:00Z");

  OrgWorld() {
    this(new SecureRandom());
  }

  OrgWorld(SecureRandom random) {
    this.random = random;
  }

  /** A seeded world, for property tests that must be repeatable. */
  static OrgWorld seeded(long seed) {
    SecureRandom r;
    try {
      r = SecureRandom.getInstance("SHA1PRNG");
    } catch (java.security.NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
    r.setSeed(seed);
    return new OrgWorld(r);
  }

  Person person(String name, String domain) {
    List<DeviceKey> devices = List.of(DeviceKey.generate(random), DeviceKey.generate(random));
    byte[] cert = new byte[32];
    random.nextBytes(cert);
    return new Person(name, new OrgOperation.Account("google", "google:" + name + "-" + random.nextInt(1 << 30)),
        name + "@" + domain, domain, devices, B64.encode(cert));
  }

  // --- Operations ------------------------------------------------------------------------------------------------

  ObjectNode fields() {
    return TeamsJson.object();
  }

  /** The genesis of a company (or a group) whose creator's first device signs, with or without a recovery key. */
  List<String> genesis(Person creator, String kind, OrgSigner recovery) {
    ObjectNode f = fields();
    f.put("kind", kind);
    f.put("name", "Acme");
    ArrayNode roots = f.putArray("roots");
    roots.add(creator.rootEntry(0));
    if (recovery != null) {
      roots.add(OrgOperation.recoverySigner(recovery.publicKey()));
    }
    f.put("k", 1);
    ArrayNode sources = f.putArray("sources");
    if ("company".equals(kind)) {
      sources.add(OrgOperation.source("google", creator.organization()));
    }
    f.putObject("policy").put("sharing", true);
    ObjectNode payload = OrgOperation.payload(OrgOperation.Op.ORG_CREATE, null, -1, now, f, random);
    return List.of(OrgOperation.sign(creator.signer(), payload));
  }

  /** An operation on this organization at its head, signed by {@code signers}. */
  List<String> op(OrgOperation.Op op, ObjectNode f, OrgSigner... signers) {
    ObjectNode payload = OrgOperation.payload(op, state.id(), state.seq(), now, f, random);
    List<String> out = new ArrayList<>();
    for (OrgSigner s : signers) {
      out.add(OrgOperation.sign(s, payload));
    }
    return out;
  }

  /** The entry the service would append now. */
  OrgEntry next(List<String> jws) {
    return OrgEntry.next(entries.isEmpty() ? null : entries.getLast(), now, jws);
  }

  /** Appends as the service does: only when the entry applies. */
  OrgLog.Step append(List<String> jws) {
    OrgEntry e = next(jws);
    OrgLog.Step step = OrgLog.apply(state, e);
    entries.add(e);
    state = step.state();
    return step;
  }

  /** The refusal of an entry that must not apply; the state stays. */
  OrgLog.Refusal refused(List<String> jws) {
    return refused(next(jws));
  }

  OrgLog.Refusal refused(OrgEntry e) {
    OrgState before = state;
    try {
      OrgLog.apply(state, e);
    } catch (OrgLog.Refused r) {
      if (state != before) {
        throw new AssertionError("A refusal changed the state");
      }
      return r.refusal();
    }
    throw new AssertionError("The entry applied");
  }

  void later(Duration d) {
    now = now.plus(d);
  }

  // --- Field builders --------------------------------------------------------------------------------------------

  ObjectNode invite(String address, boolean external, String team, Duration lasts) {
    ObjectNode f = fields();
    f.put("address", address);
    f.put("external", external);
    if (team != null) {
      f.put("team", team);
    }
    f.put("until", now.plus(lasts).getEpochSecond());
    return f;
  }

  /** A member.add that admits {@code p} from their first device. */
  ObjectNode add(Person p, String way, String id, boolean external) {
    return add(p, 0, way, id, external);
  }

  ObjectNode add(Person p, int device, String way, String id, boolean external) {
    ObjectNode f = fields();
    f.set("account", p.accountJson());
    f.put("address", p.address());
    f.put("external", external);
    if (p.organization() != null) {
      f.put("organization", p.organization());
    }
    f.set("device", p.deviceEntry(device));
    f.put("certificate", p.certificate());
    f.put(way, id);
    return f;
  }

  /** A member.device that puts {@code p}'s computer {@code device} in the place of the one they were admitted from. */
  ObjectNode computer(Person p, int device) {
    ObjectNode f = account(p);
    f.set("device", p.deviceEntry(device));
    f.put("certificate", p.certificate());
    return f;
  }

  /** An operation signed against the head at {@code base}, as a computer that saw only that much signs it. */
  List<String> opAt(long base, OrgOperation.Op op, ObjectNode f, OrgSigner... signers) {
    ObjectNode payload = OrgOperation.payload(op, state.id(), base, now, f, random);
    List<String> out = new ArrayList<>();
    for (OrgSigner s : signers) {
      out.add(OrgOperation.sign(s, payload));
    }
    return out;
  }

  ObjectNode account(Person p) {
    ObjectNode f = fields();
    f.set("account", p.accountJson());
    return f;
  }

  ObjectNode remove(Person p, String reason) {
    ObjectNode f = account(p);
    f.put("reason", reason);
    return f;
  }

  ObjectNode team(String id, String name) {
    ObjectNode f = fields();
    f.put("team", id);
    if (name != null) {
      f.put("name", name);
    }
    return f;
  }

  ObjectNode teamMember(String team, Person p, String role) {
    ObjectNode f = account(p);
    f.put("team", team);
    if (role != null) {
      f.put("role", role);
    }
    return f;
  }

  /** A designation of the person's computer number {@code device}. */
  ObjectNode designate(Person p, String team, int device, Duration lasts, String... roles) {
    ObjectNode f = account(p);
    if (team != null) {
      f.put("team", team);
    }
    f.set("device", p.deviceEntry(device));
    f.put("certificate", p.certificate());
    ArrayNode r = f.putArray("roles");
    for (String role : roles) {
      r.add(role);
    }
    f.put("until", now.plus(lasts).getEpochSecond());
    return f;
  }

  ObjectNode accept(String designation, String device) {
    ObjectNode f = fields();
    f.put("designation", designation);
    f.put("device", device);
    return f;
  }

  ObjectNode rootChange(List<ObjectNode> add, List<String> remove, int k) {
    ObjectNode f = fields();
    ArrayNode a = f.putArray("add");
    add.forEach(a::add);
    ArrayNode r = f.putArray("remove");
    remove.forEach(r::add);
    f.put("k", k);
    return f;
  }

  /** The id of the operation an entry's JWS carry. */
  static String opId(List<String> jws) {
    return OrgOperation.parse(jws.getFirst()).op().id();
  }

  /** Admits {@code p} through an invitation: the invite, then the member.add, both by {@code admin}. */
  void admit(Person admin, Person p) {
    admit(admin, p, false);
  }

  /** As {@link #admit(Person, Person)}, for somebody whose certificate is of none of the company's sources. */
  void admit(Person admin, Person p, boolean external) {
    List<String> inv = op(OrgOperation.Op.MEMBER_INVITE, invite(p.address(), external, null, Duration.ofDays(7)),
        admin.signer());
    append(inv);
    append(op(OrgOperation.Op.MEMBER_ADD, add(p, "invite", opId(inv), external), admin.signer()));
  }
}
