package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.teams.protocol.OrgOperation.Op;
import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Random;
import java.util.Set;
import java.util.TreeMap;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Review of the replay (docs/teams.md §11) by a generator of its own: random histories of companies and groups, with
 * operations signed by whoever might try (admins, former admins, team admins, hosts, the member, strangers, the
 * recovery key, one key under two ids), signed against old heads, kept and appended later, appended in any order and
 * at times around their validity. After every entry that applies, the table of operations is checked against the
 * state before and after it by code that doesn't share the replay's: who signed, each precondition, each effect; and
 * every state is checked against what the rules forbid. A rule that is broken is counted with its first example, and
 * the test fails with the list at the end, so one broken rule doesn't hide the others.
 *
 * <p>The number of histories is {@code review.histories} (200 by default); seeds are fixed, so an example repeats.
 */
class OrgLogReviewPropertyTest {

  private static final Op[] OPS = {Op.ROOT_CHANGE, Op.ROOT_CHANGE, Op.ORG_UPDATE, Op.SOURCE_ADD, Op.SOURCE_REMOVE,
      Op.POLICY_SET, Op.MEMBER_INVITE, Op.MEMBER_INVITE, Op.MEMBER_UNINVITE, Op.MEMBER_ADD, Op.MEMBER_ADD,
      Op.MEMBER_REMOVE, Op.TEAM_CREATE, Op.TEAM_UPDATE, Op.TEAM_DELETE, Op.TEAM_ADD, Op.TEAM_ADD, Op.TEAM_REMOVE,
      Op.HOST_DESIGNATE, Op.HOST_DESIGNATE, Op.HOST_ACCEPT, Op.HOST_ACCEPT, Op.HOST_END};
  private static final String[] TEAMS = {"tm_platform_01", "tm_data_team_02", "tm_mobile_t_03", "tm_ops_team_04"};
  private static final String[] DOMAINS = {"acme.com", "acme.io", "elsewhere.example"};

  private final Map<String, Integer> checked = new TreeMap<>();
  private final Map<String, Integer> broken = new TreeMap<>();
  private final Map<String, String> example = new TreeMap<>();
  private final Map<Op, int[]> outcomes = new java.util.EnumMap<>(Op.class);
  private String where = "";

  private void rule(String name, boolean holds, String detail) {
    checked.merge(name, 1, Integer::sum);
    if (!holds) {
      broken.merge(name, 1, Integer::sum);
      example.putIfAbsent(name, where + ": " + detail);
    }
  }

  @Test
  void randomHistoriesStayWithinTheTableOfOperations() {
    int histories = Integer.getInteger("review.histories", 200);
    int steps = Integer.getInteger("review.steps", 140);
    long entries = 0;
    long refused = 0;
    for (long seed = 1; seed <= histories; seed++) {
      History h = new History(seed);
      h.run(steps);
      entries += h.applied;
      refused += h.refused;
    }
    StringBuilder report = new StringBuilder();
    report.append(histories).append(" histories, ").append(entries).append(" entries applied, ").append(refused)
        .append(" refused\n");
    for (Op op : Op.values()) {
      int[] n = outcomes.getOrDefault(op, new int[2]);
      report.append(String.format(Locale.ROOT, "  %-16s applied %6d, refused %6d%n", op.wire(), n[0], n[1]));
    }
    report.append(checked.size()).append(" rules, ").append(broken.size())
        .append(" of them broken; each with the times it was checked and the times it was broken:\n");
    for (var e : checked.entrySet()) {
      report.append(String.format(Locale.ROOT, "  %-100s %9d %7d%n", e.getKey(), e.getValue(),
          broken.getOrDefault(e.getKey(), 0)));
    }
    System.out.println(report);
    StringBuilder failures = new StringBuilder();
    for (var e : broken.entrySet()) {
      failures.append("\n  ").append(e.getKey()).append(" (").append(e.getValue()).append(" times); first at ")
          .append(example.get(e.getKey()));
    }
    assertThat(broken).as("rules broken by entries that applied:%s", failures).isEmpty();
  }

  // --- One history -----------------------------------------------------------------------------------------------

  private record Invite(String address, Instant until, boolean[] done) {}

  private enum Kind { RECOVERY, ROOT_DEVICE, DEVICE, ENDED_DESIGNATION, NONE }

  /** A signer as the state before an entry names it, found without the replay's own lookup. */
  private record Who(Kind kind, String account, String key) {

    boolean device() {
      return kind == Kind.ROOT_DEVICE || kind == Kind.DEVICE || kind == Kind.ENDED_DESIGNATION;
    }

    boolean own(String accountKey) {
      return device() && accountKey.equals(account);
    }
  }

  private final class History {

    final long seed;
    final Random r;
    final OrgWorld w;
    final boolean company;
    final List<OrgWorld.Person> people = new ArrayList<>();
    final Map<String, OrgSigner> signers = new LinkedHashMap<>();
    final Set<String> teamIds = new HashSet<>();
    final Set<String> appliedIds = new HashSet<>();
    final Map<String, Invite> invites = new HashMap<>();
    final Map<String, Long> removedAt = new HashMap<>();
    final Map<String, Long> leftRootsAt = new HashMap<>();
    final List<List<String>> kept = new ArrayList<>();
    final List<OrgState> states = new ArrayList<>();
    int applied;
    int refused;
    int step;

    History(long seed) {
      this.seed = seed;
      this.r = new Random(seed);
      this.w = OrgWorld.seeded(seed);
      this.company = seed % 4 != 0;
      for (int i = 0; i < 7; i++) {
        people.add(person("p" + i, company ? DOMAINS[i == 5 ? 2 : i % 2] : (i % 2 == 0 ? "gmail.com" : DOMAINS[2])));
      }
    }

    OrgWorld.Person person(String name, String domain) {
      List<DeviceKey> devices = List.of(DeviceKey.generate(w.random), DeviceKey.generate(w.random),
          DeviceKey.generate(w.random));
      byte[] certificate = new byte[32];
      w.random.nextBytes(certificate);
      OrgWorld.Person p = new OrgWorld.Person(name,
          new OrgOperation.Account("google", "google:" + name + "-" + w.random.nextInt(1 << 30)), name + "@" + domain,
          domain, devices, B64.encode(certificate));
      for (DeviceKey d : devices) {
        signers.put(d.id(), OrgSigner.of(d));
      }
      return p;
    }

    void run(int steps) {
      OrgSigner recovery = r.nextInt(3) == 0 ? null : OrgRecovery.signer(OrgRecovery.newCode(w.random));
      if (recovery != null) {
        signers.put(recovery.id(), recovery);
      }
      append(w.genesis(people.getFirst(), company ? "company" : "group", recovery), w.now);
      for (step = 1; step <= steps && w.state != null && !w.state.deleted(); step++) {
        int jump = r.nextInt(100);
        w.later(jump < 3 ? Duration.ofDays(25 + r.nextInt(20)) : jump < 13 ? Duration.ofDays(1 + r.nextInt(5))
            : Duration.ofMinutes(r.nextInt(90)));
        int batch = r.nextInt(5) == 0 ? 2 + r.nextInt(3) : 1;
        List<List<String>> ops = new ArrayList<>();
        for (int i = 0; i < batch; i++) {
          List<String> jws = randomOperation();
          if (jws == null) {
            continue;
          }
          if (r.nextInt(8) == 0) {
            kept.add(jws);
          } else {
            ops.add(jws);
          }
        }
        if (!kept.isEmpty() && r.nextInt(6) == 0) {
          ops.add(kept.remove(r.nextInt(kept.size())));
        }
        Collections.shuffle(ops, r);
        for (List<String> jws : ops) {
          int shift = r.nextInt(20);
          Instant at = shift == 0 ? w.now.minusSeconds(r.nextInt(900)) : shift == 1
              ? w.now.plusSeconds(r.nextInt(2 * 86_400)) : w.now;
          append(jws, at);
        }
      }
      end();
    }

    void append(List<String> jws, Instant at) {
      where = "seed " + seed + " step " + step;
      OrgEntry e = OrgEntry.next(w.entries.isEmpty() ? null : w.entries.getLast(), at, jws);
      if (e.seq() > 1 && r.nextInt(50) == 0) {
        // An entry that doesn't follow the head: a position ahead, or the hash of an earlier entry.
        e = r.nextBoolean() ? new OrgEntry(e.seq() + 1, e.prev(), e.at(), jws)
            : new OrgEntry(e.seq(), w.entries.get(r.nextInt(w.entries.size() - 1)).hash(), e.at(), jws);
      }
      OrgState before = w.state;
      Op op = OrgOperation.parse(jws.getFirst()).op().op();
      int[] counts = outcomes.computeIfAbsent(op, k -> new int[2]);
      OrgLog.Step result;
      try {
        result = OrgLog.apply(before, e);
      } catch (OrgLog.Refused refusal) {
        counts[1]++;
        refused++;
        rule("entry: a refused entry leaves the state as it was", w.state == before, op.wire());
        return;
      } catch (RuntimeException other) {
        rule("entry: an entry applies or is refused with a rule, and nothing else happens", false,
            op.wire() + " threw " + other);
        return;
      }
      counts[0]++;
      applied++;
      w.entries.add(e);
      w.state = result.state();
      states.add(w.state);
      if (e.at().isAfter(w.now)) {
        w.now = e.at();
      }
      checkEntry(this, before, w.state, result.applied());
      checkState(this, w.state);
    }

    /** What every history ends with: a replay of the entries alone gives the same state, byte for byte. */
    void end() {
      where = "seed " + seed + " end";
      int cut = r.nextInt(w.entries.size());
      byte[] json = written(w.state);
      byte[] at = written(states.get(cut));
      if (json == null || at == null) {
        return;
      }
      OrgLog.Result replay = OrgLog.replay(w.entries);
      rule("replay: a replay from the genesis is valid and gives the state the appends gave",
          replay.valid() && java.util.Arrays.equals(json, Jcs.bytes(replay.state().toJson())), "replay differs");
      OrgLog.Result prefix = OrgLog.replay(w.entries.subList(0, cut + 1));
      rule("replay: a replay of a prefix gives the state that position had",
          prefix.valid() && java.util.Arrays.equals(at, Jcs.bytes(prefix.state().toJson())), "prefix " + cut);
      rule("replay: extending a prefix's state gives the head's state", java.util.Arrays.equals(json, Jcs.bytes(
          OrgLog.extend(prefix.state(), w.entries.subList(cut + 1, w.entries.size())).state().toJson())), "");
      Locale locale = Locale.getDefault();
      try {
        Locale.setDefault(Locale.forLanguageTag(seed % 2 == 0 ? "fa-IR" : "th-TH-u-nu-thai"));
        rule("replay: a replay on a computer of another locale gives the same bytes",
            java.util.Arrays.equals(json, Jcs.bytes(OrgLog.replay(w.entries).state().toJson())), "locale");
      } finally {
        Locale.setDefault(locale);
      }
      // Read back from their JSON, the entries are the same entries.
      List<OrgEntry> read = new ArrayList<>();
      for (OrgEntry e : w.entries) {
        read.add(OrgEntry.fromJson(TeamsJson.parseObject(e.bytes(), OrgEntry.MAX_BYTES, "The entry")));
      }
      rule("entries: entries read back from their canonical JSON are the same entries", read.equals(w.entries), "");
    }

    /** The state's canonical JSON, or {@code null} when it can't be written, which is a broken rule by itself. */
    byte[] written(OrgState state) {
      try {
        byte[] json = Jcs.bytes(state.toJson());
        rule("replay: the state of a valid log can be written as canonical JSON, compared and hashed", true, "");
        return json;
      } catch (RuntimeException e) {
        rule("replay: the state of a valid log can be written as canonical JSON, compared and hashed", false,
            "the state at " + state.seq() + ": " + e);
        return null;
      }
    }

    // --- A random operation --------------------------------------------------------------------------------------

    List<String> randomOperation() {
      OrgState s = w.state;
      if (r.nextInt(300) == 0) {
        // A second genesis, which no log takes.
        return w.genesis(people.get(r.nextInt(people.size())), company ? "company" : "group", null);
      }
      Op op = r.nextInt(1500) == 0 ? Op.ORG_DELETE : OPS[r.nextInt(OPS.length)];
      List<OrgWorld.Person> members = people.stream().filter(p -> s.member(p.key())).toList();
      List<OrgWorld.Person> others = people.stream().filter(p -> !s.member(p.key())).toList();
      if (r.nextInt(10) == 0 && !others.isEmpty()) {
        // A host that serves admits someone who accepted its share, as a GateRook does; sometimes an external one.
        List<OrgState.HostRole> serving = s.hosts().values().stream()
            .filter(x -> x.serves(w.now) && signers.containsKey(x.device())).toList();
        if (!serving.isEmpty()) {
          ObjectNode admission = w.add(others.get(r.nextInt(others.size())), r.nextInt(3), "offer",
              "sh_0123456789abcdefgh", r.nextInt(6) == 0);
          try {
            ObjectNode payload = OrgOperation.payload(Op.MEMBER_ADD, s.id(), s.seq(), w.now, admission, w.random);
            return List.of(OrgOperation.sign(signers.get(serving.get(r.nextInt(serving.size())).device()), payload));
          } catch (ProtocolException e) {
            return null;
          }
        }
      }
      boolean sensible = r.nextInt(4) != 0;
      OrgWorld.Person target = people.get(r.nextInt(people.size()));
      if (sensible) {
        List<OrgWorld.Person> pool = op == Op.MEMBER_INVITE || op == Op.MEMBER_ADD ? others : members;
        if (!pool.isEmpty()) {
          target = pool.get(r.nextInt(pool.size()));
        }
      }
      String team = sensible && !s.teams().isEmpty() && op != Op.TEAM_CREATE
          ? new ArrayList<>(s.teams().keySet()).get(r.nextInt(s.teams().size())) : TEAMS[r.nextInt(TEAMS.length)];
      ObjectNode f = w.fields();
      List<OrgSigner> by = null;
      switch (op) {
        case ROOT_CHANGE -> {
          List<ObjectNode> add = new ArrayList<>();
          List<String> remove = new ArrayList<>();
          int kind = r.nextInt(6);
          if (kind == 0 || kind == 3) {
            add.add(target.rootEntry(r.nextInt(3)));
          }
          if (kind == 1 || kind == 3) {
            List<String> ids = new ArrayList<>(s.roots().keySet());
            remove.add(ids.get(r.nextInt(ids.size())));
          }
          if (kind == 4) {
            OrgSigner fresh = OrgRecovery.signer(OrgRecovery.newCode(w.random));
            signers.put(fresh.id(), fresh);
            add.add(OrgOperation.recoverySigner(fresh.publicKey()));
            s.recovery().ifPresent(old -> remove.add(old.id()));
          }
          if (kind == 5 && r.nextInt(3) == 0) {
            // The recovery key that is a device's key: one key under two ids.
            DeviceKey device = target.devices().get(r.nextInt(3));
            OrgSigner twin = twin(OrgRecovery.signerId(device.publicKey()), device);
            signers.put(twin.id(), twin);
            add.add(OrgOperation.recoverySigner(device.publicKey()));
            s.recovery().ifPresent(old -> remove.add(old.id()));
          }
          f = w.rootChange(add, remove, 1 + r.nextInt(3));
        }
        case ORG_UPDATE -> {
          switch (r.nextInt(3)) {
            case 0 -> f.put("name", "Acme " + r.nextInt(100));
            case 1 -> f.put("allowExternal", r.nextBoolean());
            default -> f.putObject("admission").put("hosts", r.nextInt(3) == 0 ? "none" : "internal");
          }
        }
        case ORG_DELETE -> {
          // No fields.
        }
        case SOURCE_ADD, SOURCE_REMOVE -> {
          f.put("provider", "google");
          f.put("domain", DOMAINS[r.nextInt(DOMAINS.length)]);
          List<OrgState.Signer> admins = s.roots().values().stream().filter(x -> !x.recovery()).toList();
          OrgState.Signer admin = admins.get(r.nextInt(admins.size()));
          if (r.nextInt(4) != 0 && signers.containsKey(admin.id())) {
            // As a GateRook does: an admin binds the domain of their own certificate, or unbinds a bound one.
            if (op == Op.SOURCE_ADD && admin.organization() != null) {
              f.put("domain", admin.organization());
            } else if (op == Op.SOURCE_REMOVE && !s.sources().isEmpty()) {
              f.put("domain", s.sources().get(r.nextInt(s.sources().size())).value());
            }
            by = List.of(signers.get(admin.id()));
          }
        }
        case POLICY_SET -> {
          boolean ofTeam = r.nextBoolean() && !s.teams().isEmpty();
          String t = ofTeam ? new ArrayList<>(s.teams().keySet()).get(r.nextInt(s.teams().size())) : null;
          int current = t == null ? s.policyVersion() : s.teams().get(t).policyVersion();
          if (t != null) {
            f.put("team", t);
          }
          ObjectNode level = f.putObject("policy");
          int depth = r.nextInt(12) == 0 ? 26 + r.nextInt(6) : r.nextInt(3);
          for (int i = 0; i < depth; i++) {
            level = level.putObject("a");
          }
          level.put("sharing", r.nextBoolean());
          f.put("version", r.nextInt(6) == 0 ? current + 2 : current + 1);
        }
        case MEMBER_INVITE -> f = w.invite(target.address(), r.nextInt(4) == 0, r.nextBoolean() ? team : null,
            Duration.ofHours(1 + r.nextInt(24 * 10)));
        case MEMBER_UNINVITE -> {
          if (r.nextInt(3) != 0) {
            return null; // Invitations should live long enough to be completed, too.
          }
          List<String> known = new ArrayList<>(invites.keySet());
          f.put("invite", !s.invitations().isEmpty() && r.nextInt(4) != 0
              ? new ArrayList<>(s.invitations().keySet()).get(r.nextInt(s.invitations().size()))
              : known.isEmpty() || r.nextBoolean() ? "CCCCCCCCCCCCCCCCCCCCCC" : known.get(r.nextInt(known.size())));
        }
        case MEMBER_ADD -> {
          int way = r.nextInt(3);
          boolean external = r.nextInt(5) == 0;
          if (way == 0 || sensible && !s.invitations().isEmpty() && r.nextBoolean()) {
            OrgState.Invitation open = s.invitations().isEmpty() ? null
                : new ArrayList<>(s.invitations().values()).get(r.nextInt(s.invitations().size()));
            OrgWorld.Person invited = open == null || r.nextInt(8) == 0 ? target : people.stream()
                .filter(p -> p.address().equals(open.address())).findFirst().orElse(target);
            f = w.add(invited, r.nextInt(3), "invite", open == null ? "AAAAAAAAAAAAAAAAAAAAAA" : open.id(),
                open != null && sensible ? open.external() : external);
          } else {
            f = w.add(target, r.nextInt(3), way == 1 ? "request" : "offer",
                way == 1 ? "jr_0123456789ab" : "sh_0123456789abcdefgh", external);
            if (way == 2 && r.nextInt(3) != 0) {
              by = hostOrAnyone();
            }
          }
          if (r.nextInt(10) == 0) {
            f.set("device", people.get(r.nextInt(people.size())).deviceEntry(r.nextInt(3)));
          }
          if (r.nextInt(40) == 0 && s.recovery().isPresent()) {
            // The recovery key named as the new member's computer.
            OrgState.Signer recovery = s.recovery().get();
            OrgSigner held = signers.get(recovery.id());
            if (held != null) {
              f.set("device", OrgOperation.device(recovery.key()));
              signers.put(EcKeys.thumbprint(recovery.key()), new OrgSigner() {
                @Override
                public String id() {
                  return EcKeys.thumbprint(recovery.key());
                }

                @Override
                public ECPublicKey publicKey() {
                  return recovery.key();
                }

                @Override
                public byte[] sign(byte[] data) {
                  return held.sign(data);
                }
              });
            }
          }
        }
        case MEMBER_REMOVE -> f = w.remove(target, r.nextBoolean() ? "left" : "removed");
        case TEAM_CREATE, TEAM_UPDATE -> f = w.team(team, "Team " + r.nextInt(100));
        case TEAM_DELETE -> {
          if (r.nextInt(3) != 0) {
            return null; // Teams should live long enough to get members, admins and hosts.
          }
          f = w.team(team, null);
        }
        case TEAM_ADD -> {
          f = w.teamMember(team, target, r.nextInt(3) == 0 ? "admin" : "member");
          if (r.nextInt(3) == 0) {
            by = teamAdminOrAnyone(team);
          }
        }
        case TEAM_REMOVE -> {
          f = w.teamMember(team, target, null);
          if (r.nextInt(3) == 0) {
            by = teamAdminOrAnyone(team);
          }
        }
        case HOST_DESIGNATE -> {
          String[][] roles = {{"serve"}, {"relay"}, {"relay", "serve"}, {"serve"}};
          f = w.designate(target, r.nextInt(3) == 0 ? team : null, r.nextInt(3),
              r.nextInt(3) == 0 ? Duration.ofMinutes(10 + r.nextInt(600)) : Duration.ofHours(1 + r.nextInt(24 * 20)),
              roles[r.nextInt(roles.length)]);
          if (r.nextInt(10) == 0) {
            f.set("device", people.get(r.nextInt(people.size())).deviceEntry(r.nextInt(3)));
          }
        }
        case HOST_ACCEPT -> {
          List<OrgState.HostRole> roles = new ArrayList<>(s.hosts().values());
          List<OrgState.HostRole> waiting = roles.stream().filter(x -> !x.accepted()).toList();
          OrgState.HostRole role = roles.isEmpty() || r.nextInt(8) == 0 ? null
              : !waiting.isEmpty() && r.nextInt(4) != 0 ? waiting.get(r.nextInt(waiting.size()))
              : roles.get(r.nextInt(roles.size()));
          String designation = role == null ? "BBBBBBBBBBBBBBBBBBBBBB" : role.designation();
          OrgWorld.Person host = role == null || r.nextInt(6) == 0 ? target
              : people.stream().filter(p -> p.key().equals(role.account())).findFirst().orElse(target);
          f = w.accept(designation, role != null && r.nextInt(5) != 0 ? role.device()
              : host.devices().get(r.nextInt(3)).id());
          if (r.nextInt(6) != 0 && signers.containsKey(f.get("device").stringValue())) {
            by = List.of(signers.get(f.get("device").stringValue()));
          }
        }
        case HOST_END -> f = w.account(target);
        default -> throw new IllegalStateException();
      }
      if (by == null) {
        by = chooseSigners(op, s, target, sensible);
      }
      // Mostly signed now against the head; sometimes earlier, later, against an older head or one ahead.
      int when = r.nextInt(30);
      Instant iat = when == 0 ? w.now.minusSeconds(r.nextInt(3 * 86_400)) : when == 1
          ? w.now.plusSeconds(r.nextInt(1200)) : w.now;
      long base = when == 2 ? r.nextInt((int) s.seq() + 1) : when == 3 ? s.seq() + 1 + r.nextInt(3) : s.seq();
      ObjectNode payload;
      try {
        payload = OrgOperation.payload(op, s.id(), base, iat, iat.plus(op.ttl()), f, w.random);
      } catch (ProtocolException e) {
        return null;
      }
      List<String> out = new ArrayList<>();
      for (OrgSigner signer : by) {
        out.add(OrgOperation.sign(signer, payload));
      }
      return out;
    }

    OrgSigner twin(String id, DeviceKey key) {
      return new OrgSigner() {
        @Override
        public String id() {
          return id;
        }

        @Override
        public ECPublicKey publicKey() {
          return key.publicKey();
        }

        @Override
        public byte[] sign(byte[] data) {
          return key.sign(data);
        }
      };
    }

    /** A computer of a host role: mostly one that accepted, sometimes one that only was designated. */
    List<OrgSigner> hostOrAnyone() {
      List<OrgSigner> hosts = new ArrayList<>();
      List<OrgSigner> accepted = new ArrayList<>();
      for (OrgState.HostRole role : w.state.hosts().values()) {
        if (signers.containsKey(role.device())) {
          hosts.add(signers.get(role.device()));
          if (role.accepted()) {
            accepted.add(signers.get(role.device()));
          }
        }
      }
      if (!accepted.isEmpty() && r.nextInt(5) != 0) {
        return List.of(accepted.get(r.nextInt(accepted.size())));
      }
      return hosts.isEmpty() ? null : List.of(hosts.get(r.nextInt(hosts.size())));
    }

    List<OrgSigner> teamAdminOrAnyone(String team) {
      OrgState.Team t = w.state.teams().get(team);
      if (t == null) {
        return null;
      }
      List<OrgSigner> admins = new ArrayList<>();
      for (var m : t.members().entrySet()) {
        if (m.getValue().equals("admin") || r.nextInt(6) == 0) {
          for (OrgWorld.Person p : people) {
            if (p.key().equals(m.getKey())) {
              admins.add(OrgSigner.of(p.devices().get(r.nextInt(3))));
            }
          }
        }
      }
      return admins.isEmpty() ? null : List.of(admins.get(r.nextInt(admins.size())));
    }

    List<OrgSigner> chooseSigners(Op op, OrgState s, OrgWorld.Person target, boolean sensible) {
      List<String> roots = new ArrayList<>(s.roots().keySet());
      List<String> devices = roots.stream().filter(OrgOperation::isDeviceId).toList();
      List<String> all = new ArrayList<>(signers.keySet());
      if (op.root()) {
        List<String> pool = new ArrayList<>(roots);
        if (r.nextInt(5) == 0) {
          pool.add(all.get(r.nextInt(all.size())));
        }
        Collections.shuffle(pool, r);
        int n = Math.min(pool.size(), sensible ? Math.max(s.k(), 1 + r.nextInt(3)) : 1 + r.nextInt(3));
        List<OrgSigner> out = new ArrayList<>();
        for (String id : new LinkedHashSet<>(pool.subList(0, n))) {
          if (signers.containsKey(id)) {
            out.add(signers.get(id));
          }
        }
        return out.isEmpty() ? List.of(signers.get(all.get(r.nextInt(all.size())))) : out;
      }
      boolean own = op == Op.MEMBER_REMOVE || op == Op.TEAM_REMOVE || op == Op.HOST_END;
      int pick = r.nextInt(10);
      if (pick < (own ? 4 : 7)) {
        List<String> pool = sensible ? devices : roots;
        OrgSigner signer = signers.get(pool.get(r.nextInt(pool.size())));
        if (signer != null) {
          return r.nextInt(40) == 0 ? List.of(signer, OrgSigner.of(target.devices().get(0))) : List.of(signer);
        }
      }
      if (pick < 9) {
        return List.of(OrgSigner.of(target.devices().get(r.nextInt(3))));
      }
      return List.of(signers.get(all.get(r.nextInt(all.size()))));
    }
  }

  // --- The table of operations, checked against the state before and after an entry that applied ------------------

  private static Who who(OrgState before, String id, Instant at) {
    OrgState.Signer root = before.roots().get(id);
    if (root != null) {
      return new Who(root.recovery() ? Kind.RECOVERY : Kind.ROOT_DEVICE, root.recovery() ? null
          : root.account().key(), EcKeys.thumbprint(root.key()));
    }
    for (OrgState.Member m : before.members().values()) {
      if (m.device().equals(id)) {
        return new Who(Kind.DEVICE, m.account().key(), EcKeys.thumbprint(m.key()));
      }
    }
    for (OrgState.HostRole role : before.hosts().values()) {
      if (role.device().equals(id)) {
        return new Who(role.until().isAfter(at) ? Kind.DEVICE : Kind.ENDED_DESIGNATION, role.account(),
            EcKeys.thumbprint(role.key()));
      }
    }
    return new Who(Kind.NONE, null, null);
  }

  private static boolean servingHost(OrgState before, String device, Instant at) {
    for (OrgState.HostRole role : before.hosts().values()) {
      if (role.accepted() && role.device().equals(device) && role.until().isAfter(at)
          && role.roles().contains("serve")) {
        return true;
      }
    }
    return false;
  }

  private static boolean teamAdmin(OrgState before, Who x, String team) {
    return x != null && x.device() && x.account() != null && "admin".equals(before.teamRole(team, x.account()));
  }

  /** Whether the address is of a domain the company is bound to; unknown, so true, when a tenant is bound. */
  private static boolean internal(OrgState before, String address) {
    String domain = address.substring(address.indexOf('@') + 1);
    for (OrgState.Source source : before.sources()) {
      if (!source.provider().equals("google") || source.value().equals(domain)) {
        return true;
      }
    }
    return false;
  }

  private void checkEntry(History h, OrgState before, OrgState after, OrgLog.Applied applied) {
    OrgOperation.Parsed op = applied.op();
    ObjectNode p = op.payload();
    OrgEntry entry = applied.entry();
    Instant at = entry.at();
    long t = at.getEpochSecond();
    String name = op.op().wire();
    rule("entry: an operation is appended between its iat less five minutes and its exp",
        t >= op.iat() - 300 && t <= op.exp(), name + " iat " + op.iat() + " exp " + op.exp() + " at " + t);
    rule("entry: an operation id applies once", h.appliedIds.add(op.id()), name);
    rule("operations: exp is at most a day after iat, seven days for a root operation",
        op.exp() - op.iat() <= (op.op().root() ? 7 : 1) * 86_400L && op.exp() > op.iat(), name);
    rule("replay: the head is the entry that applied", after.seq() == entry.seq() && after.head().equals(entry.hash())
        && after.headAt().equals(at), name);
    if (before == null) {
      rule("org.create: the first entry, at position 0, signed by one device of its root set",
          op.op() == Op.ORG_CREATE && entry.seq() == 0 && entry.prev() == null && applied.by().size() == 1
              && after.roots().containsKey(applied.by().getFirst().id())
              && !after.roots().get(applied.by().getFirst().id()).recovery(), name);
      rule("org.create: the creator is the admin and the only member, k is 1",
          after.k() == 1 && after.members().size() == 1 && after.admins().size() == 1
              && after.admins().getFirst().equals(applied.by().getFirst().account()), name);
      rule("ids: the organization id is derived from the genesis payload",
          after.id().equals(OrgIds.orgId(op.bytes())) && after.genesis().equals(entry.hash()), name);
      return;
    }
    rule("entry: position and previous hash follow the head",
        entry.seq() == before.seq() + 1 && before.head().equals(entry.prev()), name);
    rule("entries: an entry's time never goes back", !at.isBefore(before.headAt()), name);
    rule("entry: the operation names this organization", before.id().equals(op.org()), name);
    rule("entry: base is at most seq - 1", op.base() <= entry.seq() - 1, name + " base " + op.base());
    rule("org.delete: nothing applies after it", !before.deleted(), name);
    rule("org.create: a log has one genesis", op.op() != Op.ORG_CREATE, name);

    List<Who> who = new ArrayList<>();
    Set<String> keys = new HashSet<>();
    Set<String> recoveryKeys = new HashSet<>();
    before.recovery().ifPresent(x -> recoveryKeys.add(EcKeys.thumbprint(x.key())));
    for (OrgLog.SignedBy s : applied.by()) {
      Who x = who(before, s.id(), at);
      who.add(x);
      rule("entry: every signer is a key the log names", x.kind() != Kind.NONE, name + " by " + s.id());
      if (x.kind() == Kind.NONE) {
        continue;
      }
      rule("entry: the signers are distinct (one key is one signer)", keys.add(x.key()),
          name + " signed twice by the key " + x.key());
      rule("entry: a signer is reported with the account the log names for it",
          Objects.equals(x.account(), s.account()), name);
      rule("entry: a signer's account is a member", x.account() == null || before.members().containsKey(x.account()),
          name + " by " + x.account());
      rule("attested devices: a computer named only by a designation that ended signs nothing",
          x.kind() != Kind.ENDED_DESIGNATION, name + " by " + s.id() + " of " + x.account() + ", designated until "
              + (before.hosts().get(x.account()) == null ? "?" : before.hosts().get(x.account()).until()) + ", at "
              + at);
      if (!op.op().root()) {
        rule("root set: the recovery key signs root operations only, under any id", !recoveryKeys.contains(x.key()),
            name + " signed by the recovery key as " + s.id());
      }
    }
    if (who.stream().anyMatch(x -> x.kind() == Kind.NONE)) {
      return;
    }
    Who one = who.size() == 1 ? who.getFirst() : null;
    boolean oneAdmin = one != null && one.kind() == Kind.ROOT_DEVICE;
    String account = p.has("account") ? p.get("account").get("key").stringValue() : null;
    String team = p.has("team") ? p.get("team").stringValue() : null;

    switch (op.op()) {
      case ROOT_CHANGE -> {
        rule("root.change: signed by k root signers of the current set",
            who.size() >= before.k() && who.stream().allMatch(x -> x.kind() == Kind.RECOVERY
                || x.kind() == Kind.ROOT_DEVICE), name + " by " + who.size() + " at k " + before.k());
        Set<String> expected = new LinkedHashSet<>(before.roots().keySet());
        p.get("remove").forEach(id -> {
          expected.remove(id.stringValue());
          h.leftRootsAt.put(id.stringValue(), entry.seq());
        });
        for (JsonNode added : p.get("add")) {
          expected.add(added.get("id").stringValue());
          Long left = h.leftRootsAt.get(added.get("id").stringValue());
          rule("order: a root.change signed before a signer left the root set doesn't bring it back",
              left == null || op.base() >= left, name + " with base " + op.base() + " adds a signer removed at "
                  + left);
          if (added.has("account")) {
            rule("root.change: an added device's account is a member",
                before.member(added.get("account").get("key").stringValue()), name);
          }
        }
        rule("root.change: the root set and the threshold are what the operation says",
            after.roots().keySet().equals(expected) && after.k() == p.get("k").intValue(), name);
      }
      case ORG_DELETE -> {
        rule("org.delete: signed by k root signers",
            who.size() >= before.k() && who.stream().allMatch(x -> x.kind() == Kind.RECOVERY
                || x.kind() == Kind.ROOT_DEVICE), name);
        rule("org.delete: the organization ends with its members, teams and host roles",
            after.deleted() && after.members().isEmpty() && after.teams().isEmpty() && after.hosts().isEmpty()
                && after.invitations().isEmpty(), name);
      }
      case ORG_UPDATE -> {
        rule("org.update: signed by one admin", oneAdmin, name);
        rule("org.update: the settings change, and nothing it doesn't name",
            after.name().equals(p.has("name") ? p.get("name").stringValue() : before.name())
                && after.allowExternal() == (p.has("allowExternal") ? p.get("allowExternal").booleanValue()
                : before.allowExternal())
                && after.admissionHosts().equals(p.has("admission") ? p.get("admission").get("hosts").stringValue()
                : before.admissionHosts()), name);
      }
      case SOURCE_ADD -> {
        OrgState.Source source = new OrgState.Source(p.get("provider").stringValue(), OrgOperation.sourceValue(p));
        OrgState.Signer root = oneAdmin ? before.roots().get(applied.by().getFirst().id()) : null;
        // Since version 2 an admin trusts any domain (docs/teams.md §6); a tenant still only their own.
        rule("source.add: signed by one admin; a tenant only by an admin whose certificate names it",
            root != null && (source.domain() || root.account().provider().equals(source.provider())
                && source.value().equals(root.organization())), name);
        rule("source.add: not bound before, bound after",
            !before.sources().contains(source) && after.sources().contains(source), name);
      }
      case SOURCE_REMOVE -> {
        OrgState.Source source = new OrgState.Source(p.get("provider").stringValue(), OrgOperation.sourceValue(p));
        rule("source.remove: signed by one admin", oneAdmin, name);
        rule("source.remove: bound before, one source remains, unbound after",
            before.sources().contains(source) && before.sources().size() > 1 && !after.sources().contains(source),
            name);
      }
      case POLICY_SET -> {
        rule("policy.set: signed by one admin", oneAdmin, name);
        int current = team == null ? before.policyVersion()
            : before.teams().containsKey(team) ? before.teams().get(team).policyVersion() : -1;
        int now = team == null ? after.policyVersion()
            : after.teams().containsKey(team) ? after.teams().get(team).policyVersion() : -1;
        ObjectNode kept = team == null ? after.policy() : after.teams().get(team).policy();
        rule("policy.set: the version is the current one plus one, and the policy is kept as signed",
            current >= 1 && p.get("version").intValue() == current + 1 && now == current + 1
                && Jcs.text(kept).equals(Jcs.text(p.get("policy"))), name);
      }
      case MEMBER_INVITE -> {
        rule("member.invite: signed by one admin", oneAdmin, name);
        String address = p.get("address").stringValue();
        Instant until = Instant.ofEpochSecond(p.get("until").longValue());
        rule("member.invite: until is at most 30 days ahead and not over",
            p.get("until").longValue() - op.iat() <= 30 * 86_400L && until.isAfter(at), name);
        rule("member.invite: an invitation is open", after.invitations().containsKey(op.id()), name);
        h.invites.values().removeIf(i -> i.address().equals(address));
        h.invites.put(op.id(), new Invite(address, until, new boolean[1]));
      }
      case MEMBER_UNINVITE -> {
        rule("member.uninvite: signed by one admin", oneAdmin, name);
        Invite invite = h.invites.get(p.get("invite").stringValue());
        rule("member.uninvite: the invitation is open", invite != null && !invite.done()[0]
            && invite.until().isAfter(at) && before.invitations().containsKey(p.get("invite").stringValue()), name);
        rule("member.uninvite: the invitation is gone",
            !after.invitations().containsKey(p.get("invite").stringValue()), name);
        if (invite != null) {
          invite.done()[0] = true;
        }
      }
      case MEMBER_ADD -> {
        String address = p.get("address").stringValue();
        boolean external = p.get("external").booleanValue();
        String device = p.get("device").get("id").stringValue();
        rule("member.add: not a member before", !before.member(account), name);
        Long removed = h.removedAt.get(account);
        rule("order: a member.add signed before the member's removal doesn't undo it",
            removed == null || op.base() >= removed, name + " with base " + op.base() + " after a removal at "
                + removed);
        boolean host = p.has("offer") && one != null && servingHost(before, applied.by().getFirst().id(), at);
        rule("member.add: signed by one admin, or with an offer by a host that serves", oneAdmin || host, name);
        if (!oneAdmin && host) {
          rule("member.add by a host: admission.hosts is internal", "internal".equals(before.admissionHosts()),
              name);
          rule("member.add by a host: the person is not marked external", !external, name);
          rule("member.add by a host: the address is internal (of a bound domain)", internal(before, address),
              name + " of " + address + " with sources " + before.sources());
          rule("member.add by a host: a group admits invited addresses only", before.company(), name);
        }
        rule("member.add: a company that allows no external members admits none",
            !(external && before.company() && !before.allowExternal()), name);
        if (p.has("invite")) {
          Invite invite = h.invites.get(p.get("invite").stringValue());
          rule("member.add: the invitation is open, unexpired and names that address",
              invite != null && !invite.done()[0] && invite.until().isAfter(at) && invite.address().equals(address),
              name);
          if (invite != null) {
            invite.done()[0] = true;
          }
        }
        rule("member.add: a member, and the named device is attested for the account",
            after.member(account) && after.members().get(account).device().equals(device)
                && after.attested(device, after.headAt()).map(OrgState.Attested::account).filter(account::equals).isPresent(),
            name);
      }
      case MEMBER_REMOVE -> {
        boolean left = "left".equals(p.get("reason").stringValue());
        rule("member.remove: a member who is no admin", before.member(account) && !before.admin(account), name);
        h.removedAt.put(account, entry.seq());
        rule("member.remove: signed by one admin, or by the member's own attested device for left",
            oneAdmin || left && one != null && one.own(account), name);
        rule("member.remove: gone, with their team memberships, host role and devices",
            !after.member(account) && !after.hosts().containsKey(account) && after.devices(account, after.headAt()).isEmpty()
                && after.teams().values().stream().noneMatch(x -> x.members().containsKey(account)), name);
      }
      case TEAM_CREATE -> {
        rule("team.create: signed by one admin", oneAdmin, name);
        rule("team.create: the id was never used, and the team exists",
            h.teamIds.add(team) && after.teams().containsKey(team)
                && after.teams().get(team).name().equals(p.get("name").stringValue()), name);
      }
      case TEAM_UPDATE -> {
        rule("team.update: signed by one admin", oneAdmin, name);
        rule("team.update: renamed", before.teams().containsKey(team)
            && after.teams().get(team).name().equals(p.get("name").stringValue())
            && after.teams().get(team).members().equals(before.teams().get(team).members()), name);
      }
      case TEAM_DELETE -> {
        rule("team.delete: signed by one admin", oneAdmin, name);
        rule("team.delete: gone, with its hosts' roles for it", before.teams().containsKey(team)
            && !after.teams().containsKey(team)
            && after.hosts().values().stream().noneMatch(x -> team.equals(x.team())), name);
      }
      case TEAM_ADD -> {
        String role = p.get("role").stringValue();
        rule("team.add: a member of the organization, in a team that exists",
            before.member(account) && before.teams().containsKey(team), name);
        rule("team.add: signed by one admin, or for member by a team admin of that team",
            oneAdmin || role.equals("member") && teamAdmin(before, one, team), name);
        rule("team.add: in the team with that role", role.equals(after.teamRole(team, account)), name);
        rule("team.add by a team admin: adds a member, never changes a role",
            oneAdmin || before.teamRole(team, account) == null, name);
      }
      case TEAM_REMOVE -> {
        rule("team.remove: in the team", before.teamRole(team, account) != null, name);
        rule("team.remove: signed by one admin, a team admin or the member",
            oneAdmin || teamAdmin(before, one, team) || one != null && one.own(account), name);
        rule("team.remove: out of the team, and a host role for that team ends",
            after.teamRole(team, account) == null && (after.hosts().get(account) == null
                || !team.equals(after.hosts().get(account).team())), name);
      }
      case HOST_DESIGNATE -> {
        rule("host.designate: signed by one admin", oneAdmin, name);
        rule("host.designate: a member, of the team when one is named",
            before.member(account) && (team == null || before.teamRole(team, account) != null), name);
        rule("host.designate: until is at most 366 days ahead and not over",
            p.get("until").longValue() - op.iat() <= 366 * 86_400L && p.get("until").longValue() > t, name);
        OrgState.HostRole role = after.hosts().get(account);
        rule("host.designate: the account's one designation, of that computer, waiting for its acceptance",
            role != null && role.designation().equals(op.id()) && !role.accepted() && role.holder() == null
                && role.device().equals(p.get("device").get("id").stringValue()) && Objects.equals(team, role.team()),
            name);
      }
      case HOST_ACCEPT -> {
        OrgState.HostRole role = before.hosts().values().stream()
            .filter(x -> x.designation().equals(p.get("designation").stringValue())).findFirst().orElse(null);
        rule("host.accept: the designation is the account's current one, unexpired and not accepted yet",
            role != null && role.until().isAfter(at) && !role.accepted(), name);
        if (role != null) {
          rule("host.accept: signed by the device the designation names, which the operation names too",
              one != null && applied.by().getFirst().id().equals(role.device())
                  && role.device().equals(p.get("device").stringValue()), name);
          OrgState.HostRole held = after.hosts().get(role.account());
          rule("host.accept: the account is a host from now on, and that device holds the role",
              held != null && held.accepted() && role.device().equals(held.holder())
                  && held.designation().equals(role.designation()), name);
        }
      }
      case HOST_END -> {
        rule("host.end: a designation exists", before.hosts().containsKey(account), name);
        rule("host.end: signed by one admin, or by the member's own attested device",
            oneAdmin || one != null && one.own(account), name);
        rule("host.end: the host role ends", !after.hosts().containsKey(account), name);
      }
      default -> throw new IllegalStateException();
    }
  }

  // --- What every state satisfies --------------------------------------------------------------------------------

  private void checkState(History h, OrgState s) {
    if (s.deleted()) {
      rule("org.delete: a deleted organization has no members, admins or hosts",
          s.members().isEmpty() && s.teams().isEmpty() && s.hosts().isEmpty() && s.roots().values().stream()
              .noneMatch(x -> !x.recovery() && s.admin(x.account().key())), "deleted");
      return;
    }
    long devices = s.roots().values().stream().filter(x -> !x.recovery()).count();
    rule("root.change: at least one admin device remains", devices >= 1, "no admin device");
    rule("root.change: 1 <= k <= number of signers", s.k() >= 1 && s.k() <= s.roots().size(),
        "k " + s.k() + " of " + s.roots().size());
    rule("root set: a root set has at most one recovery key and at most 32 signers",
        s.roots().size() - devices <= 1 && s.roots().size() <= OrgOperation.MAX_SIGNERS, "");
    Set<String> rootKeys = new HashSet<>();
    for (OrgState.Signer root : s.roots().values()) {
      rule("root set: a root set names a key once: k distinct signers are k keys",
          rootKeys.add(EcKeys.thumbprint(root.key())),
          "the key " + EcKeys.thumbprint(root.key()) + " is in the root set twice, once as " + root.id());
      if (!root.recovery()) {
        rule("roles: every admin is a member", s.members().containsKey(root.account().key()), root.account().key());
      }
    }
    rule(h.company ? "sources: a company keeps a source, and at most 16" : "sources: a group has no sources",
        h.company ? !s.sources().isEmpty() && s.sources().size() <= OrgOperation.MAX_SOURCES : s.sources().isEmpty(),
        "sources " + s.sources());
    for (OrgState.Team t : s.teams().values()) {
      for (var m : t.members().entrySet()) {
        rule("team.add: every team member is a member of the organization, as member or admin",
            s.members().containsKey(m.getKey()) && (m.getValue().equals("member") || m.getValue().equals("admin")),
            t.id() + " has " + m.getKey());
      }
    }
    // A device id is attested for one account, whichever way the log names it.
    Map<String, String> named = new HashMap<>();
    boolean oneAccount = true;
    for (OrgState.Signer root : s.roots().values()) {
      if (!root.recovery()) {
        oneAccount &= root.account().key().equals(named.merge(root.id(), root.account().key(),
            (a, b) -> a.equals(b) ? a : "two accounts"));
      }
    }
    for (OrgState.Member m : s.members().values()) {
      oneAccount &= m.device().equals(EcKeys.thumbprint(m.key()));
      oneAccount &= m.account().key().equals(named.merge(m.device(), m.account().key(),
          (a, b) -> a.equals(b) ? a : "two accounts"));
    }
    Set<String> holders = new HashSet<>();
    for (OrgState.HostRole role : s.hosts().values()) {
      rule("roles: a host is a member, of the team its role is for", s.members().containsKey(role.account())
          && (role.team() == null || s.teamRole(role.team(), role.account()) != null), role.account());
      oneAccount &= role.device().equals(EcKeys.thumbprint(role.key()));
      oneAccount &= role.account().equals(named.merge(role.device(), role.account(),
          (a, b) -> a.equals(b) ? a : "two accounts"));
      rule("host.accept: a role is held by the device its designation names, one role a device",
          role.accepted() ? role.device().equals(role.holder()) && holders.add(role.holder())
              : role.holder() == null, role.account());
    }
    rule("attested devices: a device id is attested for one account, with the key it is the thumbprint of",
        oneAccount, "");
    for (var e : named.entrySet()) {
      rule("attested devices: the attested devices are the root devices, the admission devices and the designated ones",
          s.attested(e.getKey(), s.headAt()).map(OrgState.Attested::account).filter(e.getValue()::equals).isPresent()
              && s.devices(e.getValue(), s.headAt()).containsKey(e.getKey()), e.getKey());
    }
    Set<String> addresses = new HashSet<>();
    for (OrgState.Member m : s.members().values()) {
      addresses.add(m.address());
      rule("attested devices: a member's attested devices are named by the log", named.keySet().containsAll(
          s.devices(m.account().key(), s.headAt()).keySet()), m.account().key());
      // The role, derived here from the root set and the host roles.
      String key = m.account().key();
      OrgState.HostRole role = s.hosts().get(key);
      boolean admin = s.roots().values().stream().anyMatch(x -> !x.recovery() && x.account().key().equals(key));
      boolean host = role != null && role.accepted() && role.until().isAfter(s.headAt())
          && role.roles().contains("serve");
      OrgState.Access expected = admin ? OrgState.Access.ADMIN
          : host ? new OrgState.Access(OrgState.Access.Kind.HOST, role.team()) : OrgState.Access.CLIENT;
      rule("roles: admin by the root set, host by an accepted serve role before its end, client otherwise",
          s.access(key, s.headAt()).filter(expected::equals).isPresent(), key + " expected " + expected);
      if (role != null) {
        rule("roles: a host role doesn't hold at the second it ends, or before it is accepted",
            !role.holds(role.until()) && (role.accepted() || !role.holds(s.headAt()))
                && (admin || s.access(key, role.until()).filter(OrgState.Access.CLIENT::equals).isPresent()), key);
      }
    }
    for (OrgState.Invitation invitation : s.invitations().values()) {
      rule("member.invite: an open invitation hasn't ended", invitation.until().isAfter(s.headAt()),
          invitation.address());
      rule("member.invite: no open invitation names a member's address",
          !addresses.contains(invitation.address()), invitation.address() + " is a member and still invited");
    }
  }
}
